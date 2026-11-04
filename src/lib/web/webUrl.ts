/**
 * URL helpers for the web toolkit: normalisation, origin checks and the
 * include / exclude glob matcher used by `webCrawl`.
 */

/** Tracking parameters dropped during normalisation. */
const TRACKING_PARAMS = /^(utm_[a-z]+|gclid|fbclid|mc_cid|mc_eid|msclkid)$/i;

/**
 * Normalise a URL: lower-case scheme/host, default port, fragment and
 * userinfo dropped, and tracking parameters too unless `keepTracking` is set.
 * Returns null for anything that is not an absolute http(s) URL.
 */
export function normalizeWebUrl(
  raw: string,
  base?: string,
  keepTracking = false,
): string | null {
  let parsed: URL;
  try {
    parsed = base ? new URL(raw, base) : new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  parsed.hash = "";
  parsed.username = "";
  parsed.password = "";
  if (!keepTracking) {
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_PARAMS.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
  }
  // URL already lower-cases the host and drops a default port.
  return parsed.toString();
}

export function isSameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Longest include/exclude pattern accepted. */
export const MAX_URL_PATTERN_LENGTH = 100;
/** Most include (or exclude) patterns accepted per call. */
export const MAX_URL_PATTERNS = 20;
/** A path (plus query) longer than this matches no pattern. */
const MAX_GLOB_VALUE_LENGTH = 2048;

/**
 * Whether `glob` matches the whole of `value`: `**` spans path segments, `*`
 * stays within one, `?` is any one character. Patterns are untrusted, so the
 * match is a table bounded by pattern length × value length.
 */
export function matchesGlob(glob: string, value: string): boolean {
  const length = value.length;
  if (length > MAX_GLOB_VALUE_LENGTH) {
    return false;
  }
  let reachable = new Array<boolean>(length + 1).fill(false);
  reachable[0] = true;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    const next = new Array<boolean>(length + 1).fill(false);
    let any = false;
    if (ch === "*") {
      const spansSegments = glob[i + 1] === "*";
      if (spansSegments) {
        while (glob[i + 1] === "*") {
          i++;
        }
      }
      for (let j = 0; j <= length; j++) {
        next[j] =
          reachable[j] === true ||
          (j > 0 &&
            next[j - 1] === true &&
            (spansSegments || value[j - 1] !== "/"));
        any = any || next[j] === true;
      }
    } else {
      for (let j = 0; j < length; j++) {
        if (reachable[j] === true && (ch === "?" || value[j] === ch)) {
          next[j + 1] = true;
          any = true;
        }
      }
    }
    if (!any) {
      return false;
    }
    reachable = next;
  }
  return reachable[length] === true;
}

/**
 * Compile include/exclude globs, each tested against the URL's path and its
 * path plus query string (`/blog/**`, `/products/*?page=*`). Throws for an
 * empty or over-long pattern, or too many patterns.
 */
export function compileUrlPatterns(
  patterns: string[] | undefined,
): Array<(url: string) => boolean> {
  const list = patterns ?? [];
  if (list.length > MAX_URL_PATTERNS) {
    throw new Error(`at most ${MAX_URL_PATTERNS} patterns are accepted`);
  }
  return list.map((raw) => {
    const pattern = raw.trim();
    if (!pattern) {
      throw new Error("a pattern must not be empty");
    }
    if (pattern.length > MAX_URL_PATTERN_LENGTH) {
      throw new Error(
        `a pattern must be at most ${MAX_URL_PATTERN_LENGTH} characters`,
      );
    }
    return (url: string) => {
      try {
        const parsed = new URL(url);
        return (
          matchesGlob(pattern, parsed.pathname) ||
          (parsed.search !== "" &&
            matchesGlob(pattern, parsed.pathname + parsed.search))
        );
      } catch {
        return false;
      }
    };
  });
}
