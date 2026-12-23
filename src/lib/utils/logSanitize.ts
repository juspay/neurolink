/**
 * Shared log-sanitization helpers.
 *
 * Centralises truncate + secret-redaction patterns so every provider stays
 * consistent and any regex improvements only need one change.
 *
 * Coverage:
 *   - `Authorization: Bearer <token>` (with required whitespace)
 *   - `Authorization: Token <token>` (Replicate uses this, not Bearer)
 *   - `Authorization: Basic <base64>` (D-ID and similar)
 *   - Bare tokens by known provider prefix:
 *     sk-/pk- (OpenAI, Anthropic, Stability),
 *     r8_ (Replicate), gsk_ (Groq), csk- (Cerebras), xai- (xAI),
 *     tgp_ (Together), fw_ (Fireworks), pplx- (Perplexity), pa- (Voyage),
 *     jina_ (Jina), fish- (Fish Audio)
 *   - Generic key=value pairs: api_key=…, access_token: …, secret_key=…
 *   - Bare JWTs (`eyJ…` header, payload and signature)
 *   - Values of any key ending in `token`: breezeToken=…, "id_token": "…"
 */

import { createHash } from "crypto";
import { types } from "util";
import { basename, resolve as resolvePath } from "path";
import { ownedPrefix } from "./ownedString.js";
import type {
  LogValueNode,
  UrlAuthorityScan,
  UrlSecretSpan,
} from "../types/index.js";

const TOKEN_PREFIXES = [
  "sk",
  "pk",
  "r8",
  "gsk",
  "csk",
  "xai",
  "tgp",
  "fw",
  "pplx",
  "pa",
  "jina",
  "fish",
] as const;

const PREFIX_PATTERN = TOKEN_PREFIXES.join("|");

/**
 * Pattern matching common bearer/API-key tokens in plain text.
 *
 * Case-insensitive (`i` flag) since header names ("Authorization") and scheme
 * names ("Bearer", "Token", "Basic") are sometimes lower-cased in error
 * bodies. `g` flag for replace-all.
 */
const SECRET_PATTERN = new RegExp(
  // Authorization schemes — required whitespace between scheme and value
  "\\bBearer\\s+[A-Za-z0-9_\\-\\.]{8,}\\b" +
    "|\\bToken\\s+[A-Za-z0-9_\\-\\.]{8,}\\b" +
    "|\\bBasic\\s+[A-Za-z0-9+/=]{12,}\\b" +
    // Bare tokens by known prefix (e.g. `sk-abc…`, `r8_xyz…`)
    `|\\b(?:${PREFIX_PATTERN})[_\\-][A-Za-z0-9_\\-\\.]{8,}\\b` +
    // Generic key=value pairs (URL params, JSON bodies, header dumps)
    "|\\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|refresh[_-]?token)['\"]?\\s*[:=]\\s*['\"]?[^\\s,;'\"&]+" +
    // JWTs — the signature segment is empty on an unsigned token. A match
    // starts only where a run of token characters starts, so `eyJ-eyJ-…`
    // is scanned once rather than once per `eyJ`.
    "|(?<![A-Za-z0-9_\\-])eyJ[A-Za-z0-9_\\-]{8,}\\.[A-Za-z0-9_\\-]+\\.[A-Za-z0-9_\\-]*" +
    // Any other key ending in `token` (`breezeToken=…`, `"id_token":"…"`),
    // as isSensitiveLogKey masks object keys: the key is kept, and a value
    // that is a number, boolean or null is left alone
    "|\\b([A-Za-z0-9_]*token['\"]?\\s*[:=]\\s*)(?:(['\"])[^'\"]*|(?!(?:true|false|null|-?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)(?![^\\s,;'\"&}\\])]))[^\\s,;'\"&}\\])]+)",
  "gi",
);

/** Header names that should always be redacted regardless of value shape. */
const SENSITIVE_HEADER_NAMES = [
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "apikey",
  "x-auth-token",
  "x-csrf-token",
];

/** Object keys that should always be redacted regardless of value shape. */
const SENSITIVE_OBJECT_KEYS = [
  "apikey",
  "api_key",
  "apiKey",
  "access_token",
  "accessToken",
  "refresh_token",
  "refreshToken",
  "secret",
  "secretkey",
  "secret_key",
  "secretKey",
  "password",
  "authorization",
  "oauth",
  "oauthToken",
  "credentials",
  "authContext",
  "authToken",
  "sessionToken",
  "serviceAccountKey",
  "secretAccessKey",
  // PII, not a secret — but it has no business in debug log dumps.
  "userEmail",
  "phoneNumber",
];

/**
 * Whether `key` names a value that must never appear in a log: a key on the
 * list above, matched case-insensitively, or any key ending in `token`
 * (`breezeToken`, `id_token`) unless its value is a number or boolean
 * (`costPerToken`, `hasRefreshToken`).
 */
export function isSensitiveLogKey(key: string, value?: unknown): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_OBJECT_KEYS.some((name) => name.toLowerCase() === lower)) {
    return true;
  }
  return (
    lower.endsWith("token") &&
    typeof value !== "number" &&
    typeof value !== "boolean"
  );
}

/**
 * Truncate `text` to `maxLen` chars then replace embedded secrets with `***`.
 *
 * Use this for free-form text logged from response/request bodies. For
 * structured data (records, headers) prefer {@link sanitizeRecord} and
 * {@link sanitizeHeaders} which know to redact by key name as well.
 *
 * @param text   - Raw text to sanitize (typically an HTTP response body).
 * @param maxLen - Maximum number of characters to keep (default 500).
 */
export function sanitizeForLog(text: string, maxLen = 500): string {
  if (!text) {
    return text;
  }
  return ownedPrefix(text, maxLen).replace(
    SECRET_PATTERN,
    (_match, key?: string, quote?: string) =>
      key === undefined ? "***" : `${key}${quote ?? ""}***`,
  );
}

/**
 * Stringify non-string message/tool content without ever throwing.
 * JSON.stringify on a giant multimodal/tool-result payload can exceed V8's
 * maximum string length and throw `RangeError: Invalid string length` — a
 * generation turn must degrade to a placeholder, not abort, when that
 * happens. Shared by the SDK core and providers (single source of truth).
 */
export function stringifyContentSafe(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  try {
    return JSON.stringify(content) ?? String(content);
  } catch {
    return "[content too large to serialize]";
  }
}

/**
 * Serialize an arbitrary value for a debug log without ever throwing or
 * producing an unbounded string.
 *
 * `JSON.stringify` on a full options object (conversation history + tool
 * outputs) can exceed V8's maximum string length and throw
 * `RangeError: Invalid string length`, which — when evaluated eagerly inside
 * a logger call — aborts the surrounding generation turn (observed in
 * production). This helper caps the output and converts any stringify
 * failure (RangeError, circular structure, BigInt, …) into a placeholder.
 *
 * Callers MUST still gate on `logger.shouldLog("debug")` per the Logger
 * Guard rule — this helper makes serialization safe, not free.
 *
 * @param value  - Arbitrary value to serialize.
 * @param maxLen - Maximum number of characters to keep (default 10 000).
 */
export function safeDebugSerialize(value: unknown, maxLen = 10_000): string {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) {
      return String(value);
    }
    return json.length > maxLen
      ? `${ownedPrefix(json, maxLen)}…[truncated ${json.length - maxLen} chars]`
      : json;
  } catch (error) {
    return `[unserializable: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

/**
 * Strip embedded `user:pass@` credentials from a URL's authority component
 * before logging it or surfacing it in a user-facing error.
 *
 * Turns `https://user:secret@host/path` into `https://***@host/path` while
 * leaving credential-free URLs untouched, so the host/port/path stay useful
 * for diagnostics. Use this for any `baseURL`/endpoint a caller may have
 * supplied with inline credentials. The match is global, so every `//…@`
 * authority in the string is redacted (e.g. a proxy chain or a URL embedded
 * in a query parameter), not just the first. IPv6 literal hosts (`//u:p@[::1]/x`)
 * and percent-encoded userinfo (`//u:p%40x@host/x`) are handled naturally —
 * neither `[`/`]` nor `%` stop either pass below, so the bracketed host or
 * encoded byte just rides along as part of the (non-redacted) remainder.
 *
 * This is best-effort defense-in-depth for free-form logging, deliberately
 * regex-based so it can scrub *multiple* embedded authorities out of
 * arbitrary text (a real URL parser only ever parses one URL at a time).
 * It is NOT the primary protection for user-facing errors — that's
 * {@link redactUrlForError}, which parses the single input via `new URL()`
 * and reconstructs from protocol+host+pathname, never touching userinfo at
 * all. Prefer that function whenever the input is known to be exactly one
 * URL.
 *
 * Two passes, deliberately:
 *  1. Well-formed authorities — credentials with no raw `/` — bounded at the
 *     authority's first `/` (or string end). Greedy backtracking naturally
 *     absorbs multiple `@` segments within one authority (e.g. `//a@b@host`
 *     → `//***@host`) while leaving a second, separate `//...@` authority
 *     elsewhere in the string (e.g. one embedded in a query parameter)
 *     untouched, because pass 1's own exclusion of `/` stops it at the first
 *     `/`, before it can ever reach a nested authority.
 *  2. Malformed authorities whose credentials contain an unescaped `/`
 *     (e.g. `//user:sec/ret@host/path`) — pass 1 can't find an `@` before
 *     hitting that `/`, so this pass allows `/` and redacts up to the last
 *     remaining `@`. It stops before any *nested* `//` (via a negative
 *     lookahead) rather than excluding a specific character like `*` —
 *     excluding a literal character is what let a password containing both
 *     `/` and `*` (e.g. `//user:pa*ss/word@host/path`, legal under RFC 3986)
 *     slip through both passes entirely in an earlier version of this
 *     function.
 *
 * @param url - The URL (or URL-shaped string) to redact.
 */
export function redactUrlCredentials(url: string): string {
  const wellFormed = url.replace(/\/\/[^/\s"'<>]*@/g, "//***@");
  return wellFormed.replace(/\/\/(?:(?!\/\/)[^\s"'<>])*@/g, "//***@");
}

/**
 * Reduce a URL to its origin + pathname for safe inclusion in error messages
 * and logs, dropping the query string and fragment — where presigned-URL
 * signatures, SAS tokens, and other secrets commonly live — while keeping
 * enough of the URL (scheme, host, path) for the error to stay diagnostic.
 *
 * Falls back to a best-effort redacted string (query/fragment and
 * `user:pass@` stripped) when the input isn't a parseable absolute URL.
 * Either way the result is capped at 200 chars so a very long host/path
 * can't blow up the error message.
 *
 * @param url - The URL (or URL-shaped string) to redact.
 */
export function redactUrlForError(url: string): string {
  const truncate = (s: string): string =>
    s.length > 200 ? `${ownedPrefix(s, 200)}…` : s;
  try {
    const parsed = new URL(url);
    // `user:pass@host:80` has no `//`, so it is not an authority: it parses as
    // the scheme `user:` with the opaque path `pass@host:80`, and rebuilding it
    // from scheme and path would hand the password back. An opaque path that
    // holds an `@` is read as credentials and cut at the last one. A file URL
    // has a path that starts with `/`, and a Windows drive path has a one-letter
    // scheme, so neither is touched.
    if (
      parsed.host === "" &&
      !parsed.pathname.startsWith("/") &&
      parsed.pathname.includes("@") &&
      !/^[a-z]:$/i.test(parsed.protocol)
    ) {
      return truncate(
        `[redacted]@${parsed.pathname.slice(parsed.pathname.lastIndexOf("@") + 1)}`,
      );
    }
    // Reconstruct explicitly from protocol + host + pathname — never
    // parsed.username/parsed.password, and never parsed.href (which
    // re-serializes any embedded userinfo) — so a `user:pass@host` in the
    // input can't leak into a diagnostic error message.
    return truncate(`${parsed.protocol}//${parsed.host}${parsed.pathname}`);
  } catch {
    // Unparseable input: `new URL()` gave us nothing to work with, so
    // best-effort drop the query/fragment (where secrets like tokens live)
    // and strip any `//user:pass@` segment before falling back to the raw
    // string — never echo the input completely unredacted.
    const withoutQueryOrFragment = url.split(/[?#]/)[0];
    return truncate(redactUrlCredentials(withoutQueryOrFragment));
  }
}

/**
 * Query-parameter names that commonly carry authentication/signature
 * secrets in presigned URLs, matched case-insensitively: generic
 * `token`/`signature`, AWS SigV4 (`X-Amz-Signature`, `X-Amz-Credential`,
 * `X-Amz-Security-Token`, and the legacy `AWSAccessKeyId`/`Signature`/
 * `Expires` query-auth params), Azure SAS (`sig`/`se`/`sp`/`sr`/`sv`), and
 * GCS V4 signed URLs (`X-Goog-Signature`, `X-Goog-Credential`,
 * `X-Goog-Algorithm`, `X-Goog-Date`, `X-Goog-Expires`,
 * `X-Goog-SignedHeaders`).
 *
 * Unlike {@link redactUrlForError} (which drops the *entire* query string
 * for a one-off error message), this is used where a URL is normalized
 * into a long-lived in-memory cache key — content-varying query params
 * must survive so distinct resources still get distinct keys, but a
 * presigned URL's secret must never persist as a Map key for the process
 * lifetime.
 */
export const SENSITIVE_URL_QUERY_PARAM_DENYLIST: readonly string[] = [
  "token",
  "signature",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "awsaccesskeyid",
  "expires",
  "sig",
  "se",
  "sp",
  "sr",
  "sv",
  "x-goog-signature",
  "x-goog-credential",
  "x-goog-algorithm",
  "x-goog-date",
  "x-goog-expires",
  "x-goog-signedheaders",
];

/** Common tracking/analytics query params that don't affect the fetched
 * content, so two URLs differing only by these should map to the same
 * cache key rather than missing each other. */
const TRACKING_URL_QUERY_PARAMS: readonly string[] = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "_ga",
];

/**
 * Strip common tracking/analytics query params (`utm_*`, `fbclid`, `gclid`,
 * `_ga`) from `parsed` in place, so callers that build a cache key from a
 * URL don't miss a cache hit solely because two otherwise-identical URLs
 * carry different tracking noise.
 *
 * Shared by `ImageCache.normalizeUrl` and `fileDetector.cacheKeyForUrl` —
 * both build a long-lived in-memory cache key from a URL and should
 * normalize tracking params the same way. Call this before
 * {@link stripSensitiveUrlParamsForCacheKey} so both normalizations apply
 * consistently regardless of caller.
 *
 * @param parsed - A `URL` instance to strip tracking params from in place.
 */
export function stripTrackingParams(parsed: URL): void {
  TRACKING_URL_QUERY_PARAMS.forEach((param) =>
    parsed.searchParams.delete(param),
  );
}

/**
 * Build a secret-free, but still auth-context-distinct, cache key from a
 * URL that may carry presigned-URL secrets in its query string.
 *
 * Naively stripping {@link SENSITIVE_URL_QUERY_PARAM_DENYLIST} params before
 * using a URL as a long-lived cache key (an earlier version of this code did
 * exactly that) creates a correctness bug, not just a hygiene one: two
 * *different* presigned URLs for the same underlying object — e.g. one
 * whose signature has since expired or been revoked, and a fresh one —
 * strip down to the *same* key and collide. A cache populated under the
 * first would silently serve its bytes back for the second, without ever
 * revalidating against the origin.
 *
 * Fix: still remove the sensitive params from `parsed` in place (so the
 * plaintext key never retains a raw secret — the original goal), but fold a
 * short, non-reversible hash of the *removed* key=value pairs into the
 * returned suffix whenever any were present, so distinct auth contexts keep
 * distinct cache keys. Two requests presenting the exact same secret value
 * still collide (correct — that's genuinely the same authorized request);
 * two different secret values for the same object no longer do.
 *
 * Callers combine the return value with the now-stripped `parsed.toString()`
 * to form the final cache key (see `ImageCache.normalizeUrl` and
 * `fileDetector.cacheKeyForUrl`), rather than this function returning the
 * full key itself, so each caller can apply its own additional
 * normalization (e.g. tracking-param removal) in between.
 *
 * Matching against {@link SENSITIVE_URL_QUERY_PARAM_DENYLIST} is
 * case-insensitive (both the denylist lookup and the value folded into the
 * hash lower-case the param name), so the original casing of a sensitive
 * param's name is not preserved anywhere in the returned key. That's fine
 * here — this produces a cache key, not a user-facing URL, and the same
 * lower-cased name always hashes to the same suffix for the same value
 * regardless of how the caller happened to case it (`Token=` vs `token=`).
 * Non-sensitive params left on `parsed` keep their original casing untouched.
 *
 * @param parsed - A `URL` instance to strip sensitive params from in place.
 * @returns "" when no sensitive params were present; otherwise a short hex
 *   suffix — prefixed with `\0` (a byte `URL#toString()` never emits, since
 *   every URL component is percent-encoded, so it can't collide with real
 *   URL content) — to append to the caller's cache key.
 */
export function stripSensitiveUrlParamsForCacheKey(parsed: URL): string {
  const strippedPairs: string[] = [];
  const keysToDelete: string[] = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    if (SENSITIVE_URL_QUERY_PARAM_DENYLIST.includes(key.toLowerCase())) {
      strippedPairs.push(`${key.toLowerCase()}=${value}`);
      keysToDelete.push(key);
    }
  }
  if (strippedPairs.length === 0) {
    return "";
  }
  keysToDelete.forEach((key) => parsed.searchParams.delete(key));
  // Sort so key order in the original URL doesn't affect the hash — the
  // same *set* of secret values must always hash to the same suffix.
  strippedPairs.sort();
  const hash = createHash("sha256")
    .update(strippedPairs.join("&"))
    .digest("hex")
    .slice(0, 16);
  return `\0auth=${hash}`;
}

/**
 * Build a secret-free, auth-context-distinct cache key from a URL, for any
 * caller that needs a long-lived in-memory Map key derived from a URL.
 *
 * Centralizes the exact sequence both existing callers used independently:
 * parse via `new URL()`, strip tracking noise ({@link stripTrackingParams}),
 * then strip and hash-suffix sensitive auth params
 * ({@link stripSensitiveUrlParamsForCacheKey}) so distinct presigned URLs for
 * the same object don't collide (see that function's doc comment for why a
 * naive strip-only approach is a correctness bug, not just a hygiene one).
 *
 * Shared by `ImageCache.normalizeUrl` and `fileDetector.cacheKeyForUrl` — both
 * build a cache key from a URL and must normalize it identically, or the same
 * URL could hash to two different keys depending on which cache looked it up.
 *
 * Falls back to the raw `url` string unchanged when it isn't a parseable
 * absolute URL (mirrors both callers' pre-existing catch behavior).
 *
 * @param url - The URL (or URL-shaped string) to normalize into a cache key.
 */
export function normalizeUrlForCache(url: string): string {
  try {
    const parsed = new URL(url);
    stripTrackingParams(parsed);
    const authSuffix = stripSensitiveUrlParamsForCacheKey(parsed);
    return parsed.toString() + authSuffix;
  } catch {
    return url;
  }
}

/** Redacts every URL inside `text`. */
export function redactUrlsInText(text: string): string {
  // The optional `name:password@` group lets a password hold `)` or a quote,
  // which would otherwise end the URL in front of its `@`.
  return text.replace(
    /(^|[^a-zA-Z0-9+.-])([0-9+.-]*)([a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^\s/?#@:"'<>(),]*:[^\s/?#@,]*@)?[^\s"'<>)]+)/g,
    (_match, before: string, lead: string, url: string) =>
      `${before}${lead}${redactUrlForError(url)}`,
  );
}

// `://`, also as JSON writes it: `:\/\/`.
const HOLDS_URL = /:(?:\\?\/){2}/;
const MAY_HOLD_SECRET = /[@?#]/;
// A match starts only where a run of scheme characters does, so that a long
// run holding no `://` is read once.
const URL_START = /(?<![a-zA-Z0-9+.-])[a-zA-Z0-9+.-]*:(?:\\?\/){2}/g;
const NEXT_URL = /[a-zA-Z][a-zA-Z0-9+.-]{0,31}:(?:\\?\/){2}/y;
const SPECIAL_SCHEME = /^(?:https?|wss?|ftp|file)$/i;
/** `url` without the punctuation that belongs to the text around it. */
function bareLength(url: string): number {
  const trailing = url.includes("[") ? `.,;:!?)}"'\\` : `.,;:!?)]}"'\\`;
  let end = url.length;
  while (end > 0 && trailing.includes(url[end - 1])) {
    end--;
  }
  return end;
}

/** Whether the quote or bracket at `at` closes the URL rather than sits in it. */
function closesUrl(text: string, at: number): boolean {
  const after = text.slice(at + 1, at + 3);
  return (
    after === "" ||
    /^[\s,}\]:)<>"']/.test(after) ||
    /^[.;!?](?:\s|$)/.test(after)
  );
}

/** Whether another URL starts at `at`, which ends the one before it. */
function startsUrl(text: string, at: number): boolean {
  NEXT_URL.lastIndex = at;
  return NEXT_URL.test(text);
}

/** Whether a Markdown link's text ends at `at` and its target starts. */
function startsLinkTarget(text: string, at: number): boolean {
  return text.startsWith("](", at);
}

// What may follow `name:` as a port: digits, or a placeholder for one. Each
// part has a bounded length, so a match reads a bounded piece of text.
const PORT_AS_WRITTEN =
  /(?:\d{1,10}|\$\{\w{0,40}\}|\$\w{1,40}|\{{1,2}\w{0,40}\}{1,2}|<\w{0,40}>|%[A-Z_]{1,40}%|[A-Z_]{0,30}PORT[A-Z0-9_]{0,30})(?![\w.-])/y;
// The brackets of an IPv6 host.
const IPV6_HOST = /\[[\w:.%]{0,64}\]/y;
// Text that starts a field of its own after a `,`, `;`, `|` or `&`.
const NEXT_FIELD = /[\w.-]{0,40}[=:]|["'{[(<]/y;
const HOST_AS_WRITTEN = /^(?:localhost|[\w-]+(?:\.[\w-]+)+)(?::\d{1,10})?$/;
const CLOSER_OF: Record<string, string> = {
  "'": "'",
  '"': '"',
  "(": ")",
  "<": ">",
  "[": "]",
  "{": "}",
  "`": "`",
  "*": "*",
};
// The characters that stand around an address in the text that holds it.
const WRAPPERS = "\"'`()[]{}<>*";
// The rest of a name and then its password, after a character in the name.
// With no rest of a name, a `:` and a quote are a key and its value.
const PASSWORD_AHEAD =
  /(?!mailto:|:["'`])[\p{L}\p{N}_.%+'-]{0,64}:[^\s/?#@]{0,256}@/uy;

/**
 * What has been read of one authority. Each question about it is answered once
 * and kept, so that the whole text is read in linear time.
 */
function startAuthority(
  text: string,
  start: number,
  from: number,
): UrlAuthorityScan {
  IPV6_HOST.lastIndex = from;
  return {
    from,
    ipv6End: IPV6_HOST.test(text) ? IPV6_HOST.lastIndex : -1,
    opened: CLOSER_OF[text[start - 1] ?? ""],
    lastAt: -1,
    password: false,
    portEnd: -1,
    delimited: false,
    stop: -1,
    lastBreak: -1,
  };
}

/** Notes the `@` or `:` at `at`. */
function readAuthority(text: string, at: number, scan: UrlAuthorityScan): void {
  if (text[at] === "@") {
    scan.lastAt = at;
    scan.portEnd = -1;
    scan.delimited = false;
    return;
  }
  // The first `:` of `name:password`. The brackets of an IPv6 host are no name.
  if (
    text[at] === ":" &&
    scan.lastAt < 0 &&
    !scan.password &&
    scan.portEnd < 0 &&
    text[scan.from] !== "["
  ) {
    PORT_AS_WRITTEN.lastIndex = at + 1;
    if (PORT_AS_WRITTEN.test(text)) {
      scan.portEnd = PORT_AS_WRITTEN.lastIndex;
    } else {
      scan.password = true;
    }
  }
}

/**
 * Whether the password still runs past the wrapper at `at`: an `@` comes
 * before anything that would end the authority, and either a letter or digit
 * follows the wrapper or nothing before that `@` separates one value from the
 * next.
 */
function insidePassword(
  text: string,
  at: number,
  scan: UrlAuthorityScan,
): boolean {
  if (scan.stop <= at) {
    let next = at + 1;
    for (; next < text.length && !/[@/?#\s]/.test(text[next]); next++) {
      if (",:;|=&".includes(text[next])) {
        scan.lastBreak = next;
      }
    }
    scan.stop = next;
  }
  return (
    text[scan.stop] === "@" &&
    (scan.lastBreak <= at || /[\p{L}\p{N}]/u.test(text[at + 1] ?? ""))
  );
}

/**
 * Whether a password has clearly started: `name:` followed by what is not a
 * port, and no host after an `@` since.
 */
function passwordStarted(
  text: string,
  at: number,
  scan: UrlAuthorityScan,
): boolean {
  return (
    scan.password &&
    !(
      scan.lastAt >= 0 &&
      at - scan.lastAt <= 256 &&
      HOST_AS_WRITTEN.test(text.slice(scan.lastAt + 1, at))
    )
  );
}

/** Whether the wrapper at `at` ends the authority; see `endsAuthority`. */
function endsAtWrapper(
  text: string,
  at: number,
  scan: UrlAuthorityScan,
): boolean {
  // Inside a port written as a placeholder, or the brackets of an IPv6 host,
  // or directly before the `@` that ends the user info.
  if (at < scan.portEnd || at < scan.ipv6End || text[at + 1] === "@") {
    return false;
  }
  const char = text[at];
  if (!passwordStarted(text, at, scan)) {
    // The host wins, unless the name runs on to a password.
    if (scan.lastAt < 0 && scan.portEnd < 0) {
      PASSWORD_AHEAD.lastIndex = at + 1;
      return !PASSWORD_AHEAD.test(text);
    }
    return true;
  }
  if (insidePassword(text, at, scan)) {
    return false;
  }
  return (
    char === scan.opened || (!"]}`*".includes(char) && closesUrl(text, at))
  );
}

/**
 * Whether what stands before the delimiter at `at` is a host, so that the text
 * after it is something else.
 */
function endsHost(text: string, at: number, scan: UrlAuthorityScan): boolean {
  if (at < scan.portEnd) {
    return false;
  }
  if (at === scan.portEnd) {
    return true;
  }
  // Without a port, only the first delimiter after the name is asked.
  if (scan.password && scan.lastAt < 0) {
    // What follows a `:` and is no port is a password, after any name.
    return false;
  }
  if (scan.delimited) {
    return false;
  }
  scan.delimited = true;
  const from = scan.lastAt < 0 ? scan.from : scan.lastAt + 1;
  if (at - from > 255) {
    return false;
  }
  // A name with no password has no `,`, `;`, `|` or `&` in it.
  return scan.lastAt < 0 || HOST_AS_WRITTEN.test(text.slice(from, at));
}

/**
 * Whether the authority ends at `at`: at `/`, `?`, `#` or a space as in the
 * URL rules, or where the text around the URL takes over again.
 *
 * Where a password and a host followed by other text can be read either way,
 * one rule decides: once a password has clearly started, hiding it wins;
 * before that, the host wins.
 */
function endsAuthority(
  text: string,
  at: number,
  special: boolean,
  scan: UrlAuthorityScan,
): boolean {
  const char = text[at];
  if (char === "\\") {
    // An escape written into the text, such as `\/` or `\"`.
    return special || /[/"'\\nrt]/.test(text[at + 1] ?? "");
  }
  if (/[/?#\s]/.test(char) || startsLinkTarget(text, at)) {
    return true;
  }
  if (WRAPPERS.includes(char)) {
    return endsAtWrapper(text, at, scan);
  }
  if (",;|&".includes(char)) {
    NEXT_FIELD.lastIndex = at + 1;
    return (
      endsHost(text, at, scan) ||
      NEXT_FIELD.test(text) ||
      startsUrl(text, at + 1)
    );
  }
  return false;
}

/** Where the URL whose path starts at `from` stops. */
function urlEnd(text: string, from: number): number {
  let query = false;
  let at = from;
  for (; at < text.length && !/\s/.test(text[at]); at++) {
    const char = text[at];
    if (char === "?" || char === "#") {
      query = true;
    } else if (`"')<>`.includes(char)) {
      // Followed by more of the URL it is part of it.
      if (closesUrl(text, at)) {
        break;
      }
    } else if (
      !query &&
      (startsLinkTarget(text, at) ||
        (",;|/".includes(char) && startsUrl(text, at + 1)))
    ) {
      break;
    }
  }
  return at;
}

/**
 * Every URL in `text` that has something to remove, and what is left of it.
 * The user info ends at the last `@` of the authority, so the host that is
 * left is the one the URL named.
 */
function findUrlSecrets(text: string): UrlSecretSpan[] {
  const spans: UrlSecretSpan[] = [];
  const starts = new RegExp(URL_START);
  for (let match = starts.exec(text); match; match = starts.exec(text)) {
    const scheme = match[0].search(/[a-zA-Z]/);
    if (scheme < 0 || match[0][scheme] === ":") {
      continue;
    }
    const start = match.index + scheme;
    const authority = match.index + match[0].length;
    const special = SPECIAL_SCHEME.test(
      match[0].slice(scheme, match[0].indexOf(":")),
    );
    let host = authority;
    let at = authority;
    const scan = startAuthority(text, start, authority);
    for (; at < text.length && !endsAuthority(text, at, special, scan); at++) {
      readAuthority(text, at, scan);
      if (text[at] === "@") {
        host = at + 1;
      }
    }
    const stop = urlEnd(text, at);
    starts.lastIndex = Math.max(stop, authority);
    const end = start + bareLength(text.slice(start, stop));
    const url = text.slice(start, end);
    // `c://\\…` is a Windows drive path after a first pass, not an address.
    if (end <= authority || /^[a-z]:\/\/\\/i.test(url)) {
      continue;
    }
    const clean =
      text.slice(start, authority) + text.slice(host, end).split(/[?#]/, 1)[0];
    if (clean !== url) {
      spans.push({ start, end, clean });
    }
  }
  return spans;
}

function replaceSpans(text: string, spans: UrlSecretSpan[]): string {
  let result = "";
  let done = 0;
  for (const span of spans) {
    result += text.slice(done, span.start) + span.clean;
    done = span.end;
  }
  return result + text.slice(done);
}

/**
 * `text` with the user info, query and fragment removed from every URL in it,
 * and everything around them as written.
 */
export function redactUrlSecrets(text: string): string {
  // Without one of `@ ? #` there is no user info, query or fragment.
  return typeof text === "string" &&
    MAY_HOLD_SECRET.test(text) &&
    HOLDS_URL.test(text)
    ? replaceSpans(text, findUrlSecrets(text))
    : text;
}

// How much of one value is read. Past it nothing is passed on unread.
const MAX_LOG_VALUES = 500_000;
const NOT_READ = "[not logged: too large]";
// Errors keep these as own properties that `Object.keys` does not list.
const ERROR_KEYS = ["message", "stack", "cause", "errors"];

/** Also an error made in another realm, such as a `vm` context. */
function isErrorObject(value: unknown): value is Error {
  return value instanceof Error || types.isNativeError(value);
}

/** A property as read, or a placeholder where reading it throws. */
function readLogProperty(source: object, key: string): unknown {
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return "[unreadable]";
  }
}

function toJsonView(value: object): unknown {
  const toJSON = readLogProperty(value, "toJSON");
  if (typeof toJSON !== "function") {
    return value;
  }
  try {
    return toJSON.call(value);
  } catch {
    return "[unreadable]";
  }
}

/** A URL object, as the text a log line shows for it. */
function logText(value: unknown): unknown {
  return value instanceof URL ? value.href : value;
}

/** A list too long to read through. */
function isTooLong(value: unknown): boolean {
  return (
    (Array.isArray(value) && value.length >= MAX_LOG_VALUES) ||
    ((value instanceof Map || value instanceof Set) &&
      value.size >= MAX_LOG_VALUES)
  );
}

/**
 * What a log line would show of `value`, or undefined for a value that is left
 * alone. With `asPrinted`, an object that has `toJSON` is read as its result.
 */
function logNode(value: unknown, asPrinted: boolean): LogValueNode | undefined {
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  if (
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    value instanceof Date ||
    value instanceof RegExp
  ) {
    return undefined;
  }
  if (value instanceof Map) {
    return { shape: "map", entries: [...value] };
  }
  if (value instanceof Set) {
    return { shape: "set", entries: [...value].map((item) => [0, item]) };
  }
  if (value instanceof Headers || value instanceof URLSearchParams) {
    return { shape: "object", entries: [...value] };
  }
  if (Array.isArray(value)) {
    // Not `map`, which keeps the holes of a sparse array.
    return {
      shape: "array",
      entries: Array.from(value, (item, i) => [i, item]),
    };
  }
  const isError = isErrorObject(value);
  const proto = Object.getPrototypeOf(value);
  const view =
    asPrinted && !isError ? toJsonView(value) : (value as object | string);
  if (view !== value) {
    return (
      logNode(view, false) ?? { shape: "object", entries: [["value", view]] }
    );
  }
  const keys = isError
    ? [
        ...new Set([
          ...ERROR_KEYS.filter((key) => key in value),
          ...Object.keys(value),
        ]),
      ]
    : Object.keys(value);
  if (!isError && keys.length === 0 && proto !== Object.prototype) {
    return undefined;
  }
  return {
    shape: isError ? "error" : "object",
    entries: keys.map((key) => [key, readLogProperty(value, key)]),
  };
}

/**
 * Whether reading `value` again may give something else: it has a `toJSON` or a
 * getter of its own.
 */
function readsAnew(value: unknown): boolean {
  if (
    value === null ||
    typeof value !== "object" ||
    value instanceof Date ||
    value instanceof URL ||
    ArrayBuffer.isView(value)
  ) {
    return false;
  }
  try {
    return (
      typeof readLogProperty(value, "toJSON") === "function" ||
      Object.values(Object.getOwnPropertyDescriptors(value)).some(
        (field) => field.get !== undefined && field.enumerable,
      )
    );
  } catch {
    return true;
  }
}

/**
 * Whether `data` shows a URL secret, or is too large to be sure. With
 * `anew`, also whether a later reading of it may show something else.
 */
function mayHoldUrlSecret(data: unknown, anew = false): boolean {
  const seen = new Set<unknown>();
  const pending = [data];
  for (let read = 0; pending.length > 0; read++) {
    if (read >= MAX_LOG_VALUES) {
      return true;
    }
    const value = logText(pending.pop());
    if (typeof value === "string") {
      if (redactUrlSecrets(value) !== value) {
        return true;
      }
    } else if (isTooLong(value) || (anew && readsAnew(value))) {
      return true;
    } else if (!seen.has(value)) {
      seen.add(value);
      // Its own fields, which a sink can read, and what `toJSON` prints.
      const printsApart =
        value !== null &&
        typeof value === "object" &&
        typeof readLogProperty(value, "toJSON") === "function";
      for (const asPrinted of printsApart ? [false, true] : [false]) {
        for (const [key, item] of logNode(value, asPrinted)?.entries ?? []) {
          if (typeof key === "string" && redactUrlSecrets(key) !== key) {
            return true;
          }
          pending.push(key, item);
        }
      }
    }
  }
  return false;
}

function emptyCopy(node: LogValueNode): object {
  switch (node.shape) {
    case "error":
      return new Error();
    case "array":
      return [];
    case "map":
      return new Map();
    case "set":
      return new Set();
    default:
      return {};
  }
}

/**
 * `data` with the user info, query and fragment removed from every URL it
 * shows: in strings, keys, URL objects, arrays, objects, maps, sets and
 * errors. Data that shows none is returned as it is. Otherwise a copy is
 * returned, in which a class instance is a plain object: `data` is only read.
 * With `snapshot`, for data that is read again later, a copy is also returned
 * where a second reading could differ from the first.
 */
export function redactUrlSecretsInData(
  data: unknown,
  { snapshot = false } = {},
): unknown {
  if (!mayHoldUrlSecret(data, snapshot)) {
    return data;
  }
  // Without recursion, so that no depth of nesting overflows the stack.
  const copies = new Map<unknown, object>();
  const pending: [object, object, LogValueNode][] = [];
  let read = 0;
  const copyOf = (original: unknown): unknown => {
    if (read++ >= MAX_LOG_VALUES || isTooLong(original)) {
      return NOT_READ;
    }
    const value = logText(original);
    if (typeof value === "string") {
      return redactUrlSecrets(value);
    }
    const known = copies.get(value);
    if (known) {
      return known;
    }
    // What `toJSON` prints, asked for once.
    let shown = value;
    if (
      value !== null &&
      typeof value === "object" &&
      !isErrorObject(value) &&
      !(value instanceof Date) &&
      !ArrayBuffer.isView(value)
    ) {
      shown = logText(toJsonView(value));
      if (typeof shown === "string") {
        return redactUrlSecrets(shown);
      }
    }
    const node = logNode(shown, false);
    if (!node) {
      return shown;
    }
    const copy = emptyCopy(node);
    copies.set(value, copy);
    pending.push([value as object, copy, node]);
    return copy;
  };
  const result = copyOf(data);
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [source, copy, node] = next;
    const entries: [unknown, unknown][] =
      node.shape === "error"
        ? [["name", readLogProperty(source, "name")], ...node.entries]
        : node.entries;
    // The keys that stay as they are, which a cleaned one must not take.
    const kept = new Set<string>();
    for (const [key] of entries) {
      if (typeof key === "string" && redactUrlSecrets(key) === key) {
        kept.add(key);
      }
    }
    // The next number to try for each cleaned key, so that keys which clean
    // to the same text are not tried against one another again.
    const numbers = new Map<string, number>();
    const free = (key: string, taken: (name: string) => boolean): string => {
      const base = redactUrlSecrets(key);
      let name = base;
      if (base !== key) {
        let n = numbers.get(base) ?? 2;
        while (kept.has(name) || taken(name)) {
          name = `${base} (${n++})`;
        }
        numbers.set(base, n);
      }
      return name;
    };
    for (const [key, item] of entries) {
      const full = read >= MAX_LOG_VALUES;
      // A `toJSON` left on a copy would be asked again by whoever prints it.
      if (key === "toJSON" && typeof item === "function") {
        continue;
      }
      if (copy instanceof Map) {
        copy.set(
          typeof key === "string"
            ? free(key, (name) => copy.has(name))
            : copyOf(key),
          copyOf(item),
        );
      } else if (copy instanceof Set) {
        copy.add(copyOf(item));
      } else if (Array.isArray(copy)) {
        copy.push(copyOf(item));
      } else {
        const name = free(String(key), (next) => Object.hasOwn(copy, next));
        Object.defineProperty(copy, name, {
          value: copyOf(item),
          enumerable:
            node.shape !== "error" ||
            Object.prototype.propertyIsEnumerable.call(source, String(key)),
          writable: true,
          configurable: true,
        });
      }
      if (full) {
        break;
      }
    }
  }
  return result;
}

/**
 * Cleans, in `text`, the URLs that `quoted` also holds. A link that a message
 * adds itself, such as a help page with a query, is left alone.
 */
export function redactQuotedUrlSecrets(text: string, quoted: string): string {
  if (!HOLDS_URL.test(text) || !HOLDS_URL.test(quoted)) {
    return text;
  }
  const theirs = new Set(
    findUrlSecrets(quoted).map((span) => quoted.slice(span.start, span.end)),
  );
  return replaceSpans(
    text,
    findUrlSecrets(text).filter((span) =>
      theirs.has(text.slice(span.start, span.end)),
    ),
  );
}

// An error's own fields that hold what was thrown, as it was: callers read them.
const KEPT_ERROR_KEYS = new Set(["originalError"]);

// Past this many causes of causes, or errors in all, the rest is not read.
const MAX_CAUSE_DEPTH = 100;
const MAX_ERRORS = 10_000;

/**
 * Cleans the fields of `error`, handing the errors inside to `inner`. Returns
 * false where a field that had to change could not be written.
 */
function cleanErrorFields(
  error: Error,
  inner: (nested: Error) => unknown,
): boolean {
  let written = true;
  const keys = new Set([
    ...ERROR_KEYS.filter((key) => key in error),
    ...Object.keys(error),
  ]);
  const clean = (value: unknown): unknown =>
    isErrorObject(value) ? inner(value) : redactUrlSecretsInData(value);
  for (const key of keys) {
    if (
      KEPT_ERROR_KEYS.has(key) ||
      (key === "cause" && error.name === "SageMakerError")
    ) {
      continue;
    }
    const value = readLogProperty(error, key);
    try {
      let next: unknown;
      if (Array.isArray(value) && value.some(isErrorObject)) {
        const items = value.map(clean);
        next = items.every((item, i) => item === value[i]) ? value : items;
      } else {
        next = clean(value);
      }
      // A getter that no setter changes is covered by a property of its own.
      if (next !== value) {
        const stored = () => readLogProperty(error, key) === next;
        if (!Reflect.set(error, key, next) || !stored()) {
          Reflect.defineProperty(error, key, {
            value: next,
            writable: true,
            configurable: true,
          });
          written = stored() && written;
        }
      }
    } catch {
      written = false;
    }
  }
  return written;
}

/**
 * A copy of `error` that reads like it, or undefined where none can be made:
 * its class keeps private fields, or a getter does not answer on a copy.
 */
function copyError(error: Error): Error | undefined {
  try {
    const getters: string[] = [];
    for (
      let proto = Object.getPrototypeOf(error);
      proto && proto !== Error.prototype && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto)
    ) {
      if (/\.#[\w$]/.test(String(proto.constructor))) {
        return undefined;
      }
      for (const [key, field] of Object.entries(
        Object.getOwnPropertyDescriptors(proto),
      )) {
        if (field.get) {
          getters.push(key);
        }
      }
    }
    const copy = new Error();
    Object.setPrototypeOf(copy, Object.getPrototypeOf(error));
    const fields: PropertyDescriptorMap =
      Object.getOwnPropertyDescriptors(error);
    for (const field of Object.values(fields)) {
      field.configurable = true;
      if ("value" in field) {
        field.writable = true;
      }
    }
    Object.defineProperties(copy, fields);
    for (const key of ["name", "message", "stack"]) {
      Object.defineProperty(copy, key, {
        value: Reflect.get(error, key),
        enumerable: Object.prototype.propertyIsEnumerable.call(error, key),
        writable: true,
        configurable: true,
      });
    }
    for (const key of getters) {
      Reflect.get(copy, key);
    }
    return copy;
  } catch {
    return undefined;
  }
}

/**
 * A plain error that reads like `error`, for one that cannot be copied. It has
 * its name, message, stack, cause, code, status and retry hints, and nothing
 * that leads back to it. Its cause is cleaned by `inner`.
 * A `DOMException` stays one.
 */
function plainError(error: Error, inner: (cause: Error) => Error): Error {
  const text = (key: string): string | undefined => {
    const value = readLogProperty(error, key);
    return typeof value === "string" ? redactUrlSecrets(value) : undefined;
  };
  const message = text("message") ?? "";
  const name = text("name") ?? "Error";
  const domException = error instanceof DOMException;
  const plain = domException
    ? new DOMException(message, name)
    : new Error(message);
  const stack = text("stack") ?? `${name}: ${message}`;
  Object.defineProperty(plain, "stack", { value: stack, writable: true });
  if ("cause" in error) {
    const cause = readLogProperty(error, "cause");
    Object.defineProperty(plain, "cause", {
      value: isErrorObject(cause)
        ? inner(cause)
        : redactUrlSecretsInData(cause),
      writable: true,
      configurable: true,
    });
  }
  if (!domException) {
    Object.defineProperty(plain, "name", { value: name, writable: true });
  }
  const carried = ["isRetryable", "retriable", "retryAfterMs"];
  // A `DOMException` has its `code` from its name.
  carried.push(...(domException ? [] : ["code", "status", "statusCode"]));
  for (const key of carried) {
    const value = readLogProperty(error, key);
    if (["number", "string", "boolean"].includes(typeof value)) {
      Object.defineProperty(plain, key, {
        value: typeof value === "string" ? redactUrlSecrets(value) : value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return plain;
}

/**
 * `error` for code that runs before the error itself can be cleaned: a cleaned
 * copy of its class, so the original is only read. Where no copy of the class
 * can be made it is a plain error, which `instanceof` does not tell apart. It
 * is the same object when it shows no URL secret.
 */
export function cleanedError<T>(
  error: T,
  copies = new Map<Error, Error>(),
  depth = 0,
): T {
  if (!isErrorObject(error) || !mayHoldUrlSecret(error)) {
    return error;
  }
  const known = copies.get(error);
  if (known) {
    return known as T;
  }
  if (depth > MAX_CAUSE_DEPTH || copies.size >= MAX_ERRORS) {
    return new Error(NOT_READ) as T;
  }
  const copy = copyError(error);
  if (copy) {
    copies.set(error, copy);
    if (
      cleanErrorFields(copy, (nested) =>
        cleanedError(nested, copies, depth + 1),
      )
    ) {
      return copy as T;
    }
  }
  // Noted before its cause is read, which may lead back to it.
  const plain = plainError(error, (cause) => {
    copies.set(error, new Error(NOT_READ));
    return cleanedError(cause, copies, depth + 1);
  });
  copies.set(error, plain);
  return plain as T;
}

/**
 * Removes credentials in URLs from an error that is about to reach a caller:
 * its message, stack, cause and own fields. Returns what to throw: the same
 * object, so its class, name, code and status are what they were, or a cleaned
 * copy of one that cannot be written to.
 */
export function scrubErrorUrls(
  error: unknown,
  seen = new Map<Error, unknown>(),
  depth = 0,
): unknown {
  if (!isErrorObject(error)) {
    return error;
  }
  if (seen.has(error)) {
    return seen.get(error);
  }
  if (depth > MAX_CAUSE_DEPTH || seen.size >= MAX_ERRORS) {
    return new Error(NOT_READ);
  }
  seen.set(error, error);
  const inner = (nested: Error) => scrubErrorUrls(nested, seen, depth + 1);
  if (cleanErrorFields(error, inner)) {
    return error;
  }
  const copy = cleanedError(error);
  seen.set(error, copy);
  return copy;
}

// The fields of an event that say what went wrong.
const EVENT_ERROR_KEYS = ["error", "errorMessage", "lastError", "reason"];

/**
 * `payload` of the event `event` with URL secrets removed from what it says
 * went wrong. The text of an event that reports an error is also in `content`
 * and `message`; elsewhere those hold the conversation, and are left alone.
 * The payload itself is only read.
 */
export function cleanedEventPayload(
  event: string | symbol,
  payload: unknown,
): unknown {
  if (isErrorObject(payload)) {
    return cleanedError(payload);
  }
  if (typeof event !== "string" || !payload || typeof payload !== "object") {
    return payload;
  }
  const keys = /error|fail/i.test(event)
    ? [...EVENT_ERROR_KEYS, "content", "message"]
    : EVENT_ERROR_KEYS;
  let cleaned: Record<string, unknown> | undefined;
  for (const key of keys) {
    if (!(key in payload)) {
      continue;
    }
    const value = readLogProperty(payload, key);
    const next = isErrorObject(value)
      ? cleanedError(value)
      : redactUrlSecretsInData(value);
    if (next !== value) {
      cleaned ??= { ...(payload as Record<string, unknown>) };
      cleaned[key] = next;
    }
  }
  return cleaned ?? payload;
}

const scrubbed = new WeakSet<object>();

/** Cleans what reading `stream` throws, without replacing the object. */
export function scrubStreamErrors(stream: unknown): void {
  if (!stream || typeof stream !== "object" || scrubbed.has(stream)) {
    return;
  }
  scrubbed.add(stream);
  const target = stream as Record<PropertyKey, unknown>;
  for (const name of ["next", "return", "throw"]) {
    const original = target[name];
    if (typeof original === "function") {
      Reflect.set(
        target,
        name,
        async function (this: unknown, ...args: unknown[]) {
          try {
            return await original.apply(this, args);
          } catch (error) {
            throw scrubErrorUrls(error);
          }
        },
      );
    }
  }
  const open = target[Symbol.asyncIterator];
  if (typeof open === "function") {
    Reflect.set(target, Symbol.asyncIterator, function (this: unknown) {
      const iterator: unknown = open.call(this);
      scrubStreamErrors(iterator);
      return iterator;
    });
  }
}

/**
 * Makes every error `target`'s methods throw, at the call or while their stream
 * is read, pass through `scrubErrorUrls`.
 */
export function scrubErrorsFrom(target: object, methods: string[]): void {
  for (const name of methods) {
    const original: unknown = Reflect.get(target, name);
    if (typeof original !== "function") {
      continue;
    }
    Object.defineProperty(target, name, {
      configurable: true,
      writable: true,
      enumerable: false,
      value: async function (this: unknown, ...args: unknown[]) {
        try {
          const result = await original.apply(this, args);
          scrubStreamErrors(
            (result as { stream?: unknown } | undefined)?.stream,
          );
          return result;
        } catch (error) {
          throw scrubErrorUrls(error);
        }
      },
    });
  }
}

/**
 * Redact every occurrence of `filePath` from an error message, checking both
 * the path exactly as given and its `path.resolve()`'d form.
 *
 * Node's own fs errors (ENOENT/EACCES) embed the exact string passed to the
 * fs call, so a plain substring match usually suffices — but wrapped or
 * lower-level errors sometimes normalize the path first (relative→absolute,
 * trailing-slash variations), which an exact-match-only redaction would miss.
 * This is defense-in-depth, not a guarantee: a `realpath`-resolved (symlink-
 * following) variant can still differ from both forms and would slip through.
 *
 * @param message  - The error message to scrub.
 * @param filePath - The path to redact (both as given and resolved).
 */
export function redactPathFromMessage(
  message: string,
  filePath: string,
): string {
  const safeName = basename(filePath);
  // Longest-first: the resolved (absolute) form always contains the relative
  // form as a substring, so redacting the relative form first would only
  // strip the trailing segment of an absolute path and leave its parent
  // directory behind (e.g. "/Users/me/project/foo/bar.png" redacting
  // "foo/bar.png" first leaves "/Users/me/project/bar.png"). Redacting the
  // longer resolved variant first removes the whole absolute path in one
  // pass, so the shorter relative pass below has nothing left to match.
  return message
    .split(resolvePath(filePath))
    .join(safeName)
    .split(filePath)
    .join(safeName);
}

/**
 * Build a sanitized copy of a network/URL/file error, safe to attach as
 * `Error.cause` on a rethrow.
 *
 * Redacting only the OUTER thrown error's message isn't enough: if the RAW
 * underlying error is attached as `cause`, anything that walks the cause
 * chain (cause-aware logging, telemetry spans) can still recover an
 * unredacted URL/path/secret via `error.cause.message`. This returns a NEW
 * `Error` whose message has been through {@link redactUrlsInText} — and,
 * when `options.filePath` is supplied, {@link redactPathFromMessage} too, so
 * a filesystem error's ENOENT/EACCES text doesn't leak the host's directory
 * layout via the cause chain the way the outer message already avoids.
 * `.name` and `.code` (`NodeJS.ErrnoException`) are copied over so retry
 * classification (e.g. `isRetryableNetworkError`) still works when it
 * inspects the cause. The raw original is never referenced by the result.
 *
 * Handles non-`Error` thrown values too (a raw string/object can just as
 * easily carry an unredacted URL or path) by running their `String()` form
 * through the same redaction before wrapping.
 *
 * @param error   - The raw underlying error (or thrown value) to sanitize.
 * @param options - `filePath`: a known filesystem path to redact to its
 *                  basename, in addition to URL redaction.
 */
export function sanitizeErrorCause(
  error: unknown,
  options?: { filePath?: string },
): Error {
  const redact = (text: string): string => {
    const urlSafe = redactUrlsInText(text);
    return options?.filePath
      ? redactPathFromMessage(urlSafe, options.filePath)
      : urlSafe;
  };
  if (!(error instanceof Error)) {
    return new Error(redact(String(error)));
  }
  const sanitized = new Error(redact(error.message));
  sanitized.name = error.name;
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== undefined) {
    (sanitized as NodeJS.ErrnoException).code = code;
  }
  return sanitized;
}

/**
 * Recursively sanitize a record/array, returning a structurally identical
 * value with sensitive keys redacted and string values run through
 * {@link sanitizeForLog}.
 *
 * Safe to call on any JSON-shaped data. Cycles are detected and replaced
 * with the string `"[Circular]"` to avoid infinite recursion when logging
 * mid-stream objects that reference themselves.
 *
 * @param value - The value to sanitize.
 * @param maxStringLen - Per-string truncation cap (default 1000).
 */
export function sanitizeRecord<T>(value: T, maxStringLen = 1000): T {
  const seen = new WeakSet<object>();
  const walk = (v: unknown): unknown => {
    if (v === null || v === undefined) {
      return v;
    }
    if (typeof v === "string") {
      return sanitizeForLog(v, maxStringLen);
    }
    if (typeof v !== "object") {
      return v;
    }
    if (seen.has(v as object)) {
      return "[Circular]";
    }
    seen.add(v as object);
    if (Array.isArray(v)) {
      return v.map(walk);
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = isSensitiveLogKey(k, val) ? "***" : walk(val);
    }
    return out;
  };
  return walk(value) as T;
}

/**
 * Sanitize an HTTP headers object — redacts sensitive header names entirely
 * (`***`) and applies {@link sanitizeForLog} to remaining values.
 *
 * Accepts both `Headers` instances and plain-object header maps so providers
 * can log either shape uniformly.
 */
export function sanitizeHeaders(
  headers: Headers | Record<string, string | undefined> | undefined,
): Record<string, string> {
  if (!headers) {
    return {};
  }
  const out: Record<string, string> = {};
  const set = (name: string, value: string | undefined | null): void => {
    if (value === undefined || value === null) {
      return;
    }
    const lower = name.toLowerCase();
    if (SENSITIVE_HEADER_NAMES.includes(lower)) {
      out[name] = "***";
      return;
    }
    out[name] = sanitizeForLog(value, 500);
  };
  if (headers instanceof Headers) {
    headers.forEach((value, key) => set(key, value));
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    set(key, value);
  }
  return out;
}

/**
 * An error's message as a span status may carry it: secrets masked, URLs
 * stripped of credentials, and cut to a bounded length. A provider error can
 * hold the whole upstream response body, and a span leaves the process.
 * Never throws.
 */
export function spanErrorMessage(error: unknown): string {
  let text: string;
  try {
    text = error instanceof Error ? String(error.message) : String(error);
  } catch {
    return "[unprintable error]";
  }
  return sanitizeForLog(redactUrlsInText(text), 500);
}
