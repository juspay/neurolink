/**
 * The web toolkit's shared runtime: config defaults, URL vetting, robots.txt,
 * per-origin politeness, the fetcher fallback chain and page normalisation.
 * One runtime is created per `createWebTools()` call and shared by its tools.
 */

import type {
  WebFetchAttempt,
  WebFetcher,
  WebFetcherResponse,
  WebFetchFormat,
  WebPageMetadata,
  WebPageResult,
  WebRawBody,
  WebToolsConfig,
  WebToolsResolvedConfig,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { safeDownloadWithMeta } from "../utils/safeFetch.js";
import {
  assertSafeUrlForProxy,
  validateAndResolveUrl,
} from "../utils/ssrfGuard.js";
import { withTimeout } from "../utils/async/withTimeout.js";
import {
  extractFromHtml,
  linksFromMarkdown,
  markdownToText,
} from "./htmlExtract.js";
import { OriginLimiter } from "./originLimiter.js";
import { RobotsCache } from "./robots.js";
import {
  WebFetchAbortedError,
  WebFetchChainError,
  WebFetchSafetyError,
  WebRobotsBlockedError,
  asSafetyError,
  errorMessage,
  throwIfAborted,
} from "./webErrors.js";
import { WebFetcherRegistry } from "./webFetcherRegistry.js";
import { isSameOrigin, normalizeWebUrl } from "./webUrl.js";
import { ownedPrefix } from "../utils/ownedString.js";

export const DEFAULT_WEB_USER_AGENT =
  "Mozilla/5.0 (compatible; NeuroLinkBot/1.0; +https://github.com/juspay/neurolink)";

const HARD_MAX_CHARS = 2_000_000;
const MAX_BODY_BYTES = 50 * 1024 * 1024;
/**
 * Most HTML handed to the parser, in characters. Parsing is synchronous and
 * cannot be timed out, so a larger document is cut here first.
 */
const MAX_PARSE_CHARS = 2 * 1024 * 1024;

const ROBOTS_DISALLOWED = "Blocked by robots.txt for this user agent";
const ROBOTS_UNREADABLE =
  "Blocked: robots.txt for this origin answered 5xx or could not be fetched";
const MAX_LINKS = 1000;

/** The metadata fields a backend may supply; anything else it sends is dropped. */
const METADATA_KEYS = [
  "canonical",
  "lang",
  "ogTitle",
  "ogImage",
  "ogDescription",
] as const;

/** Statuses that mean "this backend was blocked", worth another backend. */
function isBlockedStatus(status: number): boolean {
  return (
    status === 401 ||
    status === 403 ||
    status === 407 ||
    status === 429 ||
    status === 451 ||
    status >= 500
  );
}

function emptyMetadata(): WebPageMetadata {
  return {
    canonical: null,
    lang: null,
    ogTitle: null,
    ogImage: null,
    ogDescription: null,
  };
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function resolveWebToolsConfig(
  config: WebToolsConfig = {},
): WebToolsResolvedConfig {
  // Fetcher names are case-insensitive everywhere, so the option keys are
  // lower-cased the same way the names are.
  const fetchers: WebToolsResolvedConfig["fetchers"] = {};
  for (const [name, options] of Object.entries(config.fetchers ?? {})) {
    fetchers[name.trim().toLowerCase()] = options;
  }
  return {
    fetcher: (config.fetcher ?? "builtin").trim().toLowerCase(),
    fetchers,
    fallback: (config.fallback ?? []).map((name) => name.trim().toLowerCase()),
    timeoutMs: clampInt(config.timeoutMs, 30_000, 1_000, 600_000),
    maxChars: clampInt(config.maxChars, 100_000, 100, HARD_MAX_CHARS),
    maxBytes: clampInt(config.maxBytes, 10 * 1024 * 1024, 1024, MAX_BODY_BYTES),
    userAgent: config.userAgent?.trim() || DEFAULT_WEB_USER_AGENT,
    respectRobotsTxt: config.respectRobotsTxt !== false,
    maxCrawlChars: clampInt(config.maxCrawlChars, 300_000, 1_000, 20_000_000),
    crawlTimeoutMs: clampInt(config.crawlTimeoutMs, 300_000, 1_000, 3_600_000),
    perOriginConcurrency: clampInt(config.perOriginConcurrency, 2, 1, 64),
    perOriginDelayMs: clampInt(config.perOriginDelayMs, 0, 0, 60_000),
    allowPrivateNetwork: config.allowPrivateNetwork === true,
    allowedPrivateHosts: (config.allowedPrivateHosts ?? [])
      .filter((host) => typeof host === "string")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
    allowHttp: config.allowHttp !== false,
    neurolink: config.neurolink,
    extract: config.extract ?? {},
  };
}

function truncate(
  value: string,
  maxChars: number,
): { value: string; truncated: boolean } {
  return value.length > maxChars
    ? { value: ownedPrefix(value, maxChars), truncated: true }
    : { value, truncated: false };
}

export class WebToolkitRuntime {
  readonly config: WebToolsResolvedConfig;
  private readonly limiter: OriginLimiter;
  private readonly robots: RobotsCache;
  private readonly fetchers = new Map<string, Promise<WebFetcher>>();

  constructor(config: WebToolsConfig = {}) {
    this.config = resolveWebToolsConfig(config);
    this.limiter = new OriginLimiter(
      this.config.perOriginConcurrency,
      this.config.perOriginDelayMs,
    );
    this.robots = new RobotsCache(this.config.userAgent, (url, maxBytes) =>
      this.fetchRaw(url, maxBytes),
    );
  }

  /**
   * Normalise and vet a caller-supplied URL. Throws `WebFetchSafetyError` for
   * a URL the SSRF guard refuses, before any backend — local or remote — sees it.
   */
  async vetUrl(raw: string): Promise<string> {
    // Requested as written: tracking parameters are stripped only from
    // discovered links.
    const url = normalizeWebUrl(raw.trim(), undefined, true);
    if (!url) {
      throw new WebFetchSafetyError(
        `Not an absolute http(s) URL: "${raw.slice(0, 200)}"`,
      );
    }
    const guard = {
      allowInsecure: this.config.allowHttp,
      allowPrivateNetwork: this.config.allowPrivateNetwork,
      allowedPrivateHosts: this.config.allowedPrivateHosts,
    };
    try {
      const { getProxyDispatcherForUrl } =
        await import("../proxy/proxyFetch.js");
      if (await getProxyDispatcherForUrl(url)) {
        assertSafeUrlForProxy(url, guard);
      } else {
        await validateAndResolveUrl(url, guard);
      }
    } catch (error) {
      throw new WebFetchSafetyError(errorMessage(error));
    }
    return url;
  }

  async isAllowedByRobots(url: string): Promise<boolean> {
    return (await this.robotsRefusal(url)) === null;
  }

  /** Why robots.txt refuses `url`, or null when it may be fetched. */
  async robotsRefusal(url: string): Promise<string | null> {
    if (!this.config.respectRobotsTxt) {
      return null;
    }
    const verdict = await this.robots.check(url);
    if (verdict === "allowed") {
      return null;
    }
    return verdict === "unreadable" ? ROBOTS_UNREADABLE : ROBOTS_DISALLOWED;
  }

  /**
   * Vet a redirect target before it is requested: the SSRF guard first, then
   * the target's robots.txt. Throws when either refuses it.
   */
  private async checkRedirect(target: string): Promise<void> {
    const vetted = await this.vetUrl(target);
    const refusal = await this.robotsRefusal(vetted);
    if (refusal) {
      throw new WebRobotsBlockedError(vetted, refusal);
    }
  }

  /**
   * Whether a page requested as `url` and served from `finalUrl` may be used.
   * Covers backends that follow redirects themselves: a landing on another
   * origin is checked against that origin's robots.txt.
   */
  async isFinalUrlAllowed(url: string, finalUrl: string): Promise<boolean> {
    if (!this.config.respectRobotsTxt || isSameOrigin(url, finalUrl)) {
      return true;
    }
    try {
      return await this.robots.isAllowed(finalUrl);
    } catch {
      return false;
    }
  }

  async sitemapsFromRobots(origin: string): Promise<string[]> {
    return (await this.robots.get(origin)).sitemaps;
  }

  /** GET a raw body through the guarded downloader (robots.txt, sitemaps). */
  async fetchRaw(
    url: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<WebRawBody> {
    try {
      const result = await this.limiter.run(url, () =>
        safeDownloadWithMeta(url, {
          label: "web resource",
          maxBytes,
          signal,
          timeoutMs: this.config.timeoutMs,
          maxRedirects: 5,
          allowInsecure: this.config.allowHttp,
          allowPrivateNetwork: this.config.allowPrivateNetwork,
          allowedPrivateHosts: this.config.allowedPrivateHosts,
          acceptErrorStatus: true,
          headers: { "User-Agent": this.config.userAgent },
        }),
      );
      return {
        status: result.status,
        contentType: result.contentType,
        finalUrl: result.finalUrl,
        body: result.buffer,
      };
    } catch (error) {
      throw asSafetyError(error);
    }
  }

  private getFetcher(name: string): Promise<WebFetcher> {
    let fetcher = this.fetchers.get(name);
    if (!fetcher) {
      fetcher = WebFetcherRegistry.getInstance().create(
        name,
        this.config.fetchers[name] ?? {},
      );
      // A failed construction is not cached; the next call retries it.
      fetcher.catch(() => this.fetchers.delete(name));
      this.fetchers.set(name, fetcher);
    }
    return fetcher;
  }

  private async attempt(
    name: string,
    url: string,
    format: WebFetchFormat,
    signal: AbortSignal | undefined,
  ): Promise<WebFetcherResponse> {
    const fetcher = await this.getFetcher(name);
    const timeoutMs = this.config.timeoutMs;
    // The timeout starts when the request leaves the per-origin queue, so
    // time spent waiting behind the concurrency cap does not count.
    return this.limiter.run(url, async () => {
      throwIfAborted(signal);
      const controller = new AbortController();
      const onAbort = (): void => controller.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await withTimeout(
          fetcher.fetch({
            url,
            format,
            timeoutMs,
            maxBytes: this.config.maxBytes,
            userAgent: this.config.userAgent,
            allowPrivateNetwork: this.config.allowPrivateNetwork,
            allowedPrivateHosts: this.config.allowedPrivateHosts,
            allowHttp: this.config.allowHttp,
            signal: controller.signal,
            onRedirect: (target) => this.checkRedirect(target),
          }),
          timeoutMs + 2_000,
          `web fetcher "${name}" timed out after ${timeoutMs}ms`,
        );
      } finally {
        signal?.removeEventListener("abort", onAbort);
        controller.abort();
      }
    });
  }

  /**
   * Fetch `url` (already vetted) through the primary fetcher, falling back
   * along `config.fallback` on errors, blocked statuses and empty pages.
   * A safety or robots.txt refusal, or a fired `signal`, ends the chain.
   */
  async fetchPage(
    url: string,
    format: WebFetchFormat,
    maxChars: number = this.config.maxChars,
    signal?: AbortSignal,
  ): Promise<WebPageResult> {
    const chain = [...new Set([this.config.fetcher, ...this.config.fallback])];
    const attempts: WebFetchAttempt[] = [];
    let lastBlocked: WebPageResult | null = null;
    const withAttempts = (page: WebPageResult): WebPageResult =>
      attempts.length ? { ...page, attempts: [...attempts] } : page;

    for (let i = 0; i < chain.length; i++) {
      const name = chain[i] as string;
      const isLast = i === chain.length - 1;
      throwIfAborted(signal);
      let page: WebPageResult;
      try {
        const response = await this.attempt(name, url, format, signal);
        page = await this.normalize(url, name, response, format, maxChars);
      } catch (error) {
        if (
          error instanceof WebFetchSafetyError ||
          error instanceof WebRobotsBlockedError ||
          error instanceof WebFetchAbortedError
        ) {
          throw error;
        }
        if (signal?.aborted) {
          throw new WebFetchAbortedError();
        }
        attempts.push({ fetcher: name, error: errorMessage(error) });
        if (logger.shouldLog("debug")) {
          logger.debug("[webTools] fetcher failed", {
            fetcher: name,
            error: errorMessage(error),
          });
        }
        continue;
      }
      // Judged on the derived content, so a page whose HTML is all chrome or
      // an unrendered application shell counts as empty too.
      const empty = !(page[format] ?? "").trim();
      if ((isBlockedStatus(page.status) || empty) && !isLast) {
        attempts.push({
          fetcher: name,
          error: empty ? "empty response" : `HTTP ${page.status}`,
        });
        lastBlocked = page;
        continue;
      }
      return withAttempts(page);
    }
    if (lastBlocked) {
      return withAttempts(lastBlocked);
    }
    throw new WebFetchChainError(attempts);
  }

  private async normalize(
    url: string,
    fetchedWith: string,
    response: WebFetcherResponse,
    format: WebFetchFormat,
    maxChars: number,
  ): Promise<WebPageResult> {
    const finalUrl = response.finalUrl || url;
    const parseTruncated =
      response.html !== undefined && response.html.length > MAX_PARSE_CHARS;
    const extracted = response.html
      ? await extractFromHtml(
          parseTruncated
            ? response.html.slice(0, MAX_PARSE_CHARS)
            : response.html,
          finalUrl,
        )
      : null;
    const markdown = response.markdown ?? extracted?.markdown ?? "";
    const metadata = { ...emptyMetadata(), ...(extracted?.metadata ?? {}) };
    for (const key of METADATA_KEYS) {
      const value = response.metadata?.[key];
      if (typeof value === "string" && value) {
        metadata[key] = value;
      }
    }
    const links = (
      response.links ??
      extracted?.links ??
      linksFromMarkdown(markdown, finalUrl)
    )
      .map((link) => ({
        url: normalizeWebUrl(link.url, finalUrl) ?? "",
        text: link.text,
      }))
      .filter((link) => link.url)
      .slice(0, MAX_LINKS);

    let content: string;
    if (format === "html") {
      // A body that is not HTML (plain text, JSON) is returned as it came.
      content = response.html ?? response.text ?? markdown;
    } else if (format === "text") {
      content = response.text ?? extracted?.text ?? markdownToText(markdown);
    } else {
      content = markdown;
    }
    const cut = truncate(content, Math.min(maxChars, HARD_MAX_CHARS));

    return {
      url,
      finalUrl,
      status: response.status,
      contentType: response.contentType,
      title: response.title ?? extracted?.title ?? metadata.ogTitle ?? null,
      description:
        response.description ??
        extracted?.description ??
        metadata.ogDescription ??
        null,
      [format]: cut.value,
      links,
      metadata,
      fetchedWith,
      truncated: cut.truncated || parseTruncated,
      ...(parseTruncated ? { parseTruncated } : {}),
    };
  }
}
