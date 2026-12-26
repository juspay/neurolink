/**
 * Path matching shared by the adapters' middleware `paths` / `excludePaths`
 * and the rate limiters' `skipPaths`.
 *
 * Every match is at a segment boundary: a pattern names the path itself and
 * what lies under it as a directory would, so `/api/health` covers
 * `/api/health` and `/api/health/live` but not `/api/healthz`. The plain
 * prefix test the adapters used to run let the second be exempted by the
 * first.
 *
 * @module server/utils/pathMatch
 */

/**
 * The request path without its query string or fragment, and without the
 * scheme and host of an absolute-form target, which routers do not route on.
 */
export function stripQuery(path: string): string {
  const own = path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "") || "/";
  const cut = own.search(/[?#]/);
  return cut === -1 ? own : own.slice(0, cut);
}

/** Collapse repeated slashes and drop a trailing one, keeping the root `/`. */
function normalize(path: string): string {
  const collapsed = path.replace(/\/{2,}/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

/**
 * `true` when `path` is `prefix`, or lies under `prefix` at a segment
 * boundary. `"*"`, `""` and `"/"` match every path. A trailing `/*` is
 * the same as the bare prefix.
 */
export function pathStartsWithSegment(path: string, prefix: string): boolean {
  if (prefix === "*" || prefix === "" || prefix === "/") {
    return true;
  }
  const target = normalize(stripQuery(path));
  const base = normalize(prefix.replace(/\/\*$/, ""));
  if (base === "" || base === "/") {
    return true;
  }
  return target === base || target.startsWith(`${base}/`);
}

/** `true` when any of `prefixes` matches `path` (see {@link pathStartsWithSegment}). */
export function pathMatchesAny(
  path: string,
  prefixes: readonly string[] | undefined,
): boolean {
  if (!prefixes || prefixes.length === 0) {
    return false;
  }
  return prefixes.some((prefix) => pathStartsWithSegment(path, prefix));
}

/** `undefined` for a path with a malformed percent escape. */
function decode(path: string): string | undefined {
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
}

/**
 * The ways one path or `paths` entry reads: as sent, decoded segment by segment
 * (an encoded slash stays in its segment) and decoded whole (it splits one),
 * each with its slashes as sent and tidied. `undefined` if it cannot be
 * decoded.
 */
function readingsOf(path: string): string[][] | undefined {
  const whole = decode(path);
  if (whole === undefined) {
    return undefined;
  }
  const bySegment = path
    .split("/")
    .map((segment) => decodeURIComponent(segment).replace(/\//g, "%2F"))
    .join("/");
  return [path, bySegment, whole].flatMap((reading) => [
    normalize(reading).split("/"),
    reading.split("/"),
  ]);
}

/** What makes a `paths` entry a pattern, in any of the four routers. */
const PATTERN_SIGN = /[:*{}\\"]/;

/** A segment read exactly: literal text, `:name`, `:name?` or `*`. */
const EXACT_SEGMENT = /^(?:[^:*{}\\"]*|:\w+\??|\*)$/;

/** Whether every segment of the entry is one of these forms. */
function consistsOf(entry: string, ...forms: RegExp[]): boolean {
  return entry
    .replace(/\/\*$/, "")
    .replace(/\{[^}]+\}/g, "{x}") // A constraint may hold a slash.
    .split("/")
    .every((segment) => forms.some((form) => form.test(segment)));
}

/**
 * The part of an entry that can be matched: all of it, or up to the first
 * segment holding other pattern syntax. `open` when that segment begins with
 * literal text, which a path's segment then only has to start with.
 */
function matchable(entry: string): { literal: string; open: boolean } {
  const segments = entry.replace(/\/\*$/, "").split("/");
  const at = segments.findIndex((segment) => !EXACT_SEGMENT.test(segment));
  if (at === -1) {
    return { literal: segments.join("/"), open: false };
  }
  const start = segments[at].slice(0, segments[at].search(PATTERN_SIGN));
  // `name{/...}` at the end of an entry ends the segment before the group.
  const rest = segments.slice(at).join("/").slice(start.length);
  const open = start !== "" && !/^\{\/[^{}]*\}$/.test(rest);
  return {
    literal: [...segments.slice(0, at), ...(start ? [start] : [])].join("/"),
    open,
  };
}

/** A segment that stands for any one segment of a path. */
const ANY_SEGMENT = /^(?::\w+\??|\*)$/;

/**
 * The ways an entry reads, as `readingsOf` reads a path. Whether a segment
 * stands for any other is decided before decoding, so an escaped `:` or `*` is
 * text: such a segment is an object here, and text is a string.
 */
function entryReadings(entry: string): (string | { optional: boolean })[][] {
  const read = (textOf: (segment: string) => string[]) =>
    entry
      .split("/")
      .flatMap<
        string | { optional: boolean }
      >((segment) => (ANY_SEGMENT.test(segment) ? [{ optional: segment.endsWith("?") }] : textOf(segment)));
  const sent = read((segment) => [segment]);
  if (decode(entry) === undefined) {
    return [sent];
  }
  const whole = read((segment) => decodeURIComponent(segment).split("/"));
  const tidied = whole.filter((segment, i) => i === 0 || segment !== "");
  if (tidied.length === 1 && whole.length > 1 && tidied[0] === "") {
    tidied.push(""); // The root.
  }
  return [
    sent,
    read((segment) => [decodeURIComponent(segment).replace(/\//g, "%2F")]),
    tidied,
    whole,
  ];
}

/**
 * Whether middleware limited to `paths` runs for this request path. It does
 * when any reading of the path lies under any reading of an entry, and whenever
 * the path cannot be decoded: in doubt it runs. A `:name` or `*` segment stands
 * for any one segment; an entry with other pattern syntax is matched on its
 * literal beginning. `ignoreCase` follows the router: Express and Koa ignore
 * letter case, Fastify and Hono do not. `routerSegment` is for a router that
 * matches patterns in `paths` itself: the segments it reads beyond the exact
 * ones. For an entry of such segments its own answer stands, as long as the
 * address reads one way.
 */
export function pathIsCovered(
  path: string,
  paths: readonly string[],
  ignoreCase: boolean,
  routerSegment?: RegExp,
): boolean {
  // Folded after decoding, so an escaped letter is folded too.
  const fold = (text: string): string =>
    ignoreCase ? text.toLowerCase() : text;
  const decoded = readingsOf(stripQuery(path));
  if (decoded === undefined) {
    return paths.length > 0;
  }
  const readings = decoded.map((segments) => segments.map(fold));
  const plain = readsOneWay(path) && !/%|.\/$/.test(stripQuery(path));
  return paths.some((entry) => {
    if (entry === "*" || entry === "" || entry === "/") {
      return true;
    }
    if (
      routerSegment &&
      plain &&
      !entry.includes("%") &&
      /[:*{]/.test(entry.replace(/\/\*$/, "")) &&
      consistsOf(entry, EXACT_SEGMENT, routerSegment)
    ) {
      return false;
    }
    const { literal, open } = matchable(entry);
    const wanted = entryReadings(normalize(literal));
    return readings.some((reading) =>
      wanted.some((segments) =>
        segments.every((segment, i) => {
          const sent = reading[i];
          if (typeof segment !== "string") {
            return sent !== undefined || segment.optional;
          }
          const text = fold(segment);
          if (sent === undefined) {
            return text === "";
          }
          return (
            text === sent ||
            (open && i === segments.length - 1 && sent.startsWith(text))
          );
        }),
      ),
    );
  });
}

/**
 * Whether a path reads one way only: no doubled or encoded slash, no `.` or
 * `..` segment, no backslash and no malformed escape. Only such a path can be
 * exempt from anything.
 */
export function readsOneWay(path: string): boolean {
  const sent = stripQuery(path);
  const whole = decode(sent);
  return (
    whole !== undefined &&
    !sent.includes("//") &&
    !/%2f/i.test(sent) &&
    !whole.includes("\\") &&
    !whole.split("/").some((segment) => segment === "." || segment === "..")
  );
}

/** Whether a request is exempt under `excludePaths` or `skipPaths`. */
export function pathIsExempt(
  path: string,
  exemptions: readonly string[] | undefined,
): boolean {
  return readsOneWay(path) && pathMatchesAny(path, exemptions);
}
