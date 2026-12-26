/**
 * robots.txt support for the web toolkit (RFC 9309 subset): groups by
 * user-agent, Allow/Disallow with `*` and `$`, longest match wins with Allow
 * winning ties, and `Sitemap:` lines. One fetch per origin, cached.
 *
 * A missing robots.txt (4xx) allows everything; one that answers 5xx or
 * cannot be reached disallows everything. Patterns are matched without regular expressions: robots.txt
 * is untrusted input and a backtracking matcher can be stalled by it.
 */

import type {
  WebRawBody,
  WebRobotsRule,
  WebRobotsRules,
} from "../types/index.js";
import { logger } from "../utils/logger.js";

const CACHE_TTL_MS = 60 * 60 * 1000;
/** A robots.txt that could not be read is retried sooner than a good one. */
const FAILED_TTL_MS = 5 * 60 * 1000;
const MAX_ROBOTS_BYTES = 512 * 1024;
/** Rules kept per robots.txt; a file with more is cut here. */
const MAX_RULES = 2000;
/** Wildcards honoured per pattern; a pattern with more never matches. */
const MAX_WILDCARDS = 16;
/** Origins remembered per runtime; the oldest is dropped beyond this. */
const MAX_CACHED_ORIGINS = 500;

/**
 * The robots product token for a User-Agent, lower-cased: the first
 * `Name/version` product whose name contains "bot", else the first product
 * that is not `Mozilla`, else the first word.
 */
export function robotsToken(userAgent: string): string {
  const products = Array.from(
    userAgent.matchAll(/([A-Za-z][A-Za-z0-9_-]*)\/\d/g),
    (match) => match[1] as string,
  );
  const chosen =
    products.find((name) => /bot/i.test(name)) ??
    products.find((name) => name.toLowerCase() !== "mozilla") ??
    products[0] ??
    userAgent.trim().split(/[\s/]/)[0];
  return (chosen || "*").toLowerCase();
}

/** Parse a robots.txt body for one user-agent token. */
export function parseRobotsTxt(body: string, token: string): WebRobotsRules {
  const groups: Array<{ agents: string[]; rules: WebRobotsRule[] }> = [];
  const sitemaps: string[] = [];
  let current: { agents: string[]; rules: WebRobotsRule[] } | null = null;
  let lastWasAgent = false;

  for (const rawLine of body.split(/\r?\n/)) {
    // A comment runs to the end of the line. `.` stops at a lone CR, so match
    // every `#` run once and drop only the one that reaches the end.
    const line = rawLine
      .replace(/#.*/g, (comment, offset: number) =>
        offset + comment.length === rawLine.length ? "" : comment,
      )
      .trim();
    const sep = line.indexOf(":");
    if (sep <= 0) {
      continue;
    }
    const key = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim();
    if (key === "sitemap") {
      if (value) {
        sitemaps.push(value);
      }
      continue;
    }
    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      if (value) {
        current.agents.push(value.toLowerCase());
      }
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) {
      continue;
    }
    if (key === "allow" || key === "disallow") {
      // An empty Disallow means "allow everything" — no rule to add.
      if (value) {
        current.rules.push({ allow: key === "allow", pattern: value });
      }
    }
  }

  // A group applies when it names our product token exactly; substring
  // matching would let an unrelated short name claim us.
  const specific = groups.filter((g) => g.agents.includes(token));
  const chosen = specific.length
    ? specific
    : groups.filter((g) => g.agents.includes("*"));
  return {
    rules: chosen.flatMap((g) => g.rules).slice(0, MAX_RULES),
    sitemaps,
  };
}

/**
 * Whether a robots.txt path pattern (`*` wildcard, trailing `$` anchor)
 * matches `path` from its start. Linear in the path per wildcard and never
 * backtracks, so a hostile pattern cannot stall the process.
 */
export function matchesRobotsPattern(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split(/\*+/);
  if (parts.length - 1 > MAX_WILDCARDS) {
    return false;
  }
  const first = parts[0] ?? "";
  if (!path.startsWith(first)) {
    return false;
  }
  if (parts.length === 1) {
    return anchored ? path.length === first.length : true;
  }
  let position = first.length;
  const lastIndex = parts.length - 1;
  for (let i = 1; i < lastIndex; i++) {
    const part = parts[i] as string;
    const found = path.indexOf(part, position);
    if (found < 0) {
      return false;
    }
    position = found + part.length;
  }
  const last = parts[lastIndex] as string;
  if (anchored) {
    return path.length - last.length >= position && path.endsWith(last);
  }
  return path.indexOf(last, position) >= 0;
}

/** Whether `url` may be fetched under `rules`. */
export function isAllowedByRobots(rules: WebRobotsRules, url: string): boolean {
  let path: string;
  try {
    const parsed = new URL(url);
    path = parsed.pathname + parsed.search;
  } catch {
    return false;
  }
  if (path === "/robots.txt") {
    return true;
  }
  if (rules.unreadable) {
    return false;
  }
  let best: WebRobotsRule | null = null;
  for (const rule of rules.rules) {
    if (!matchesRobotsPattern(rule.pattern, path)) {
      continue;
    }
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow)
    ) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

/** Per-origin robots.txt cache. */
export class RobotsCache {
  private readonly entries = new Map<
    string,
    { expires: number; rules: Promise<WebRobotsRules> }
  >();

  constructor(
    private readonly userAgent: string,
    private readonly fetchRaw: (
      url: string,
      maxBytes: number,
    ) => Promise<WebRawBody>,
  ) {}

  get(origin: string): Promise<WebRobotsRules> {
    const cached = this.entries.get(origin);
    if (cached && Date.now() < cached.expires) {
      return cached.rules;
    }
    this.entries.delete(origin);
    const entry = {
      expires: Date.now() + CACHE_TTL_MS,
      rules: this.load(origin, () => {
        // Unreadable: disallow for now, but look again soon.
        entry.expires = Date.now() + FAILED_TTL_MS;
      }),
    };
    this.entries.set(origin, entry);
    while (this.entries.size > MAX_CACHED_ORIGINS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.entries.delete(oldest);
    }
    return entry.rules;
  }

  async isAllowed(url: string): Promise<boolean> {
    return (await this.check(url)) === "allowed";
  }

  /** The verdict for `url`, telling a rule apart from an unreadable file. */
  async check(url: string): Promise<"allowed" | "disallowed" | "unreadable"> {
    const rules = await this.get(new URL(url).origin);
    if (isAllowedByRobots(rules, url)) {
      return "allowed";
    }
    return rules.unreadable ? "unreadable" : "disallowed";
  }

  private async load(
    origin: string,
    onUnreadable: () => void,
  ): Promise<WebRobotsRules> {
    const unreadable: WebRobotsRules = {
      rules: [],
      sitemaps: [],
      unreadable: true,
    };
    try {
      const raw = await this.fetchRaw(`${origin}/robots.txt`, MAX_ROBOTS_BYTES);
      if (raw.status >= 500) {
        onUnreadable();
        return unreadable;
      }
      if (raw.status < 200 || raw.status >= 300) {
        return { rules: [], sitemaps: [] };
      }
      return parseRobotsTxt(
        raw.body.toString("utf-8"),
        robotsToken(this.userAgent),
      );
    } catch (error) {
      onUnreadable();
      if (logger.shouldLog("debug")) {
        logger.debug("[webTools] robots.txt unreachable; disallowing all", {
          origin,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return unreadable;
    }
  }
}
