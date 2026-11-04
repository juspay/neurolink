/**
 * SSRF Guard — Safe URL Validation Utility
 *
 * Prevents Server-Side Request Forgery by:
 *  1. Enforcing HTTPS-only (no plain HTTP).
 *  2. Normalising encoded IPv4 forms (octal, hex, decimal integer, IPv4-mapped IPv6)
 *     to canonical dotted-decimal before rangechecking.
 *  3. Resolving the hostname for **both** A and AAAA families and rejecting
 *     requests to RFC 1918 private ranges, loopback, link-local, CGNAT,
 *     IPv6 link-local/ULA, and cloud metadata endpoints
 *     (AWS / GCP / Azure / Alibaba).
 *  4. Re-throwing on DNS failure rather than silently allowing the request.
 *
 * **DNS rebinding residual race:** `assertSafeUrl` validates the IP at the
 * moment of the lookup. If the resolver returns a public IP here and a private
 * IP at the actual `fetch()` call, the guard is bypassed. To eliminate the
 * race, use the companion `safeDownload` helper in `safeFetch.ts` which pins
 * the resolved IP onto the request via an undici Agent dispatcher.
 *
 * Usage:
 *   await assertSafeUrl(url);
 *   // ... or, for actual downloads: ...
 *   await safeDownload(url, { maxBytes, label });
 *
 * @module utils/ssrfGuard
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { PinnedAddress, SsrfGuardOptions } from "../types/index.js";
import { redactUrlForError } from "./logSanitize.js";

/**
 * The guard refused a URL: a disallowed scheme, a blocked address (literal or
 * resolved), an internal host name, or a host that does not resolve. Lets
 * callers tell a refusal from a transport or HTTP failure.
 */
export class SsrfRefusedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SsrfRefusedError";
  }
}

/**
 * Whether `error` is a refusal from this guard. Checks the name as well as the
 * class so a refusal thrown by another loaded copy of the module still counts.
 */
export function isSsrfRefusal(error: unknown): error is SsrfRefusedError {
  return (
    error instanceof SsrfRefusedError ||
    (error instanceof Error && error.name === "SsrfRefusedError")
  );
}

/**
 * Parse `url` and enforce the scheme rule. HTTPS only unless the caller
 * explicitly allowed `http:`; nothing else is ever a download URL.
 */
function parseGuardedUrl(url: string, options?: SsrfGuardOptions): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: "${url}"`);
  }
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (parsed.protocol === "http:" && options?.allowInsecure === true) {
    return parsed;
  }
  throw new SsrfRefusedError(
    options?.allowInsecure === true
      ? `Only HTTP(S) URLs are permitted; got "${parsed.protocol}//" in "${url}"`
      : `Only HTTPS URLs are permitted; got "${parsed.protocol}//" in "${url}"`,
  );
}

/**
 * Blocked IPv4 CIDRs.
 *
 * Each entry is a `[network, prefix]` pair. Membership is computed by
 * bitwise comparison of the 32-bit address vs the masked network.
 */
const BLOCKED_V4_CIDRS: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // CGNAT (RFC 6598)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (AWS/GCP/Azure metadata + APIPA)
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // protocol assignments
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking
  ["100.100.100.200", 32], // Alibaba Cloud metadata (NOT in 100.64/10 CGNAT)
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved
];

/**
 * Blocked IPv6 prefixes.
 *
 * Compared by lowercase prefix match on the expanded address form.
 * (`expandIPv6` normalizes `::1` to `0000:0000:...:0001` for unambiguous
 * prefix matching.)
 */
const BLOCKED_V6_PREFIXES: string[] = [
  "0000:0000:0000:0000:0000:0000:0000:0000", // :: (unspecified)
  "0000:0000:0000:0000:0000:0000:0000:0001", // ::1 (loopback)
  "fc", // fc00::/7 unique-local (covers fc and fd prefixes)
  "fd", // fd00::/8
  "fe8", // fe80::/10 link-local (covers fe8/fe9/fea/feb)
  "fe9",
  "fea",
  "feb",
];

function parseOctet(s: string): number | null {
  if (s.length === 0) {
    return null;
  }
  if (/^0x[0-9a-f]+$/i.test(s)) {
    return parseInt(s.slice(2), 16);
  }
  // Plain "0" is valid decimal zero; leading-zero forms (`0177`) are octal
  if (s.length > 1 && s.startsWith("0") && /^0[0-7]+$/.test(s)) {
    return parseInt(s.slice(1), 8);
  }
  if (/^\d+$/.test(s)) {
    return parseInt(s, 10);
  }
  return null;
}

/**
 * Normalize any IPv4-like host string to canonical dotted-decimal form, or
 * return `null` if it's not parseable as IPv4.
 *
 * Handles:
 *   - 127.0.0.1            (canonical)
 *   - 0177.0.0.1           (octal octets)
 *   - 0x7f.0.0.1           (hex octets)
 *   - 0x7f000001           (hex integer)
 *   - 2130706433           (decimal integer)
 *   - 0177.0.0.1           (mixed encodings)
 */
function normalizeIPv4(host: string): string | null {
  if (host.length === 0) {
    return null;
  }
  const parts = host.split(".");
  if (parts.length === 4) {
    const octets = parts.map(parseOctet);
    if (octets.some((o) => o === null || o < 0 || o > 255)) {
      return null;
    }
    return octets.join(".");
  }
  // Single integer form: 2130706433 or 0x7f000001
  if (parts.length === 1) {
    let n: number;
    if (/^0x[0-9a-f]+$/i.test(host)) {
      n = parseInt(host.slice(2), 16);
    } else if (/^\d+$/.test(host)) {
      n = parseInt(host, 10);
    } else {
      return null;
    }
    if (Number.isNaN(n) || n < 0 || n > 0xffffffff) {
      return null;
    }
    return [
      (n >>> 24) & 0xff,
      (n >>> 16) & 0xff,
      (n >>> 8) & 0xff,
      n & 0xff,
    ].join(".");
  }
  return null;
}

/**
 * Expand a compressed IPv6 address (`::1`) to full 8-group form
 * (`0000:0000:0000:0000:0000:0000:0000:0001`) for unambiguous prefix matching.
 *
 * Returns the expanded lowercased string, or `null` if `host` isn't IPv6.
 */
function expandIPv6(host: string): string | null {
  if (isIP(host) !== 6) {
    return null;
  }
  // Handle IPv4-mapped IPv6: ::ffff:127.0.0.1 → expand the IPv4 part to two groups
  const v4MappedMatch = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  let groups: string[];
  if (v4MappedMatch) {
    const v4 = normalizeIPv4(v4MappedMatch[1]);
    if (!v4) {
      return null;
    }
    const v4Octets = v4.split(".").map((n) => parseInt(n, 10));
    const high = ((v4Octets[0] << 8) | v4Octets[1]).toString(16);
    const low = ((v4Octets[2] << 8) | v4Octets[3]).toString(16);
    groups = ["0", "0", "0", "0", "0", "ffff", high, low];
  } else {
    const [head, tail = ""] = host.split("::");
    const headParts = head ? head.split(":") : [];
    const tailParts = tail ? tail.split(":") : [];
    const missing = 8 - headParts.length - tailParts.length;
    if (missing < 0) {
      return null;
    }
    groups = [...headParts, ...Array(missing).fill("0"), ...tailParts];
  }
  if (groups.length !== 8) {
    return null;
  }
  return groups.map((g) => g.toLowerCase().padStart(4, "0")).join(":");
}

/**
 * If `host` is an IPv4-mapped IPv6 address, return the embedded IPv4 in
 * canonical dotted-decimal form, or `null` otherwise.
 *
 * Handles both forms:
 *   - dotted-decimal IPv4 part: `::ffff:127.0.0.1`
 *   - hex-encoded IPv4 part:    `::ffff:7f00:1` / `::ffff:7f00:0001`
 *
 * Node's `URL` parser normalises bracketed `::ffff:127.0.0.1` to
 * `[::ffff:7f00:1]`, so the hex form is the one we actually receive after
 * `URL.hostname` + bracket stripping. Both paths must be covered.
 */
function extractIPv4FromMapped(host: string): string | null {
  // Form 1: `::ffff:127.0.0.1`
  const dottedMatch = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (dottedMatch) {
    return normalizeIPv4(dottedMatch[1]);
  }
  // Form 2: `::ffff:7f00:1` (two hex groups, optionally zero-padded)
  const hexMatch = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hexMatch) {
    const high = parseInt(hexMatch[1], 16);
    const low = parseInt(hexMatch[2], 16);
    if (
      Number.isNaN(high) ||
      Number.isNaN(low) ||
      high > 0xffff ||
      low > 0xffff
    ) {
      return null;
    }
    return [
      (high >> 8) & 0xff,
      high & 0xff,
      (low >> 8) & 0xff,
      low & 0xff,
    ].join(".");
  }
  return null;
}

function ipv4ToInt(ip: string): number {
  const [a, b, c, d] = ip.split(".").map((n) => parseInt(n, 10));
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function isBlockedIPv4(ip: string): boolean {
  const ipInt = ipv4ToInt(ip);
  for (const [network, prefix] of BLOCKED_V4_CIDRS) {
    const netInt = ipv4ToInt(network);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    if ((ipInt & mask) === (netInt & mask)) {
      return true;
    }
  }
  return false;
}

function isBlockedIPv6(expanded: string): boolean {
  return BLOCKED_V6_PREFIXES.some((prefix) => {
    if (prefix.length === 39) {
      // full-form exact match
      return expanded === prefix;
    }
    return expanded.startsWith(prefix);
  });
}

/**
 * Strip the IPv6 brackets that `URL.hostname` returns for IPv6 hosts
 * (Node behaviour varies — sometimes `[::1]`, sometimes `::1`).
 */
function stripBrackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.slice(1, -1);
  }
  return host;
}

/**
 * Internal check: given a host string (already bracket-stripped, lowercased),
 * return a reject reason or null if safe.
 *
 * Detects IP literals via every encoded form. Does NOT do DNS — that's the
 * caller's job.
 */
function checkHostLiteral(host: string): string | null {
  // IPv4 (including encoded forms)
  const v4 = normalizeIPv4(host);
  if (v4) {
    if (isBlockedIPv4(v4)) {
      return `IPv4 ${host} → ${v4} is in a blocked range`;
    }
    return null;
  }
  // IPv6 (including IPv4-mapped)
  if (host.includes(":")) {
    // First, check IPv4-mapped: convert and re-check via v4 path
    const v4FromMapped = extractIPv4FromMapped(host);
    if (v4FromMapped) {
      if (isBlockedIPv4(v4FromMapped)) {
        return `IPv4-mapped IPv6 ${host} → ${v4FromMapped} is in a blocked range`;
      }
      return null;
    }
    const expanded = expandIPv6(host);
    if (!expanded) {
      return `IPv6 ${host} could not be parsed`;
    }
    if (isBlockedIPv6(expanded)) {
      return `IPv6 ${host} is in a blocked range`;
    }
    return null;
  }
  // Not an IP literal — caller should fall through to DNS resolution
  return "not-an-ip";
}

/**
 * Assert that `url` is safe to fetch server-side.
 *
 * @throws {Error} when the URL is non-HTTPS, parses as a blocked IP literal,
 *   or resolves (A or AAAA) to a blocked IP. **Also throws on DNS lookup
 *   failure** (the previous behaviour of silently allowing was a bypass —
 *   an attacker-controlled resolver could force NXDOMAIN here and a private
 *   IP at the actual fetch).
 */
export async function assertSafeUrl(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: "${url}"`);
  }

  if (parsed.protocol !== "https:") {
    throw new SsrfRefusedError(
      `Only HTTPS URLs are permitted; got "${parsed.protocol}//" in "${url}"`,
    );
  }

  const host = stripBrackets(parsed.hostname).toLowerCase();

  // First, try as an IP literal (covers encoded forms + IPv4-mapped IPv6).
  const literalCheck = checkHostLiteral(host);
  if (literalCheck === null) {
    return; // routable IP literal — safe
  }
  if (literalCheck !== "not-an-ip") {
    throw new SsrfRefusedError(
      `URL "${redactUrlForError(url)}" rejected: ${literalCheck}`,
    );
  }

  // Hostname — resolve BOTH A and AAAA. Reject if either family yields a
  // blocked address (closes off the "publish AAAA public, A private" attack).
  await resolveAndValidateHost(url, host);
}

/**
 * Resolve `host` (both A and AAAA) and validate every returned address
 * against the block lists. Returns the full validated set so callers that
 * pin connections can offer the connect layer more than one address.
 *
 * @throws {Error} when resolution fails entirely or any address is blocked
 *   (all-must-pass — the caller may connect to any address in the set).
 */
async function resolveAndValidateHost(
  url: string,
  host: string,
  allowPrivate = false,
): Promise<{ v4: string[]; v6: string[] }> {
  const [a, aaaa] = await Promise.allSettled([
    lookup(host, { family: 4, all: true }),
    lookup(host, { family: 6, all: true }),
  ]);

  const v4Addresses: string[] = [];
  const v6Addresses: string[] = [];
  let hadAnySuccess = false;

  if (a.status === "fulfilled") {
    hadAnySuccess = true;
    for (const entry of a.value) {
      v4Addresses.push(entry.address);
    }
  }
  if (aaaa.status === "fulfilled") {
    hadAnySuccess = true;
    for (const entry of aaaa.value) {
      v6Addresses.push(entry.address);
    }
  }

  if (!hadAnySuccess) {
    // BOTH lookups failed — the host doesn't resolve at all. Re-throw with
    // a clear message rather than silently allowing the fetch (the prior
    // behaviour, which is the DNS-rebinding bypass).
    const aErr =
      a.status === "rejected"
        ? a.reason instanceof Error
          ? a.reason.message
          : String(a.reason)
        : "ok";
    const aaaaErr =
      aaaa.status === "rejected"
        ? aaaa.reason instanceof Error
          ? aaaa.reason.message
          : String(aaaa.reason)
        : "ok";
    // Keep the resolver's own error on the chain (and its code, e.g.
    // ENOTFOUND) so a caller's retry classification and cause-aware redaction
    // see the real failure rather than this wrapper.
    const resolverError =
      a.status === "rejected" && a.reason instanceof Error
        ? a.reason
        : aaaa.status === "rejected" && aaaa.reason instanceof Error
          ? aaaa.reason
          : undefined;
    const unresolved = new SsrfRefusedError(
      `URL "${redactUrlForError(url)}" rejected: hostname ${host} could not be resolved (A: ${aErr}; AAAA: ${aaaaErr})`,
      resolverError ? { cause: resolverError } : undefined,
    );
    const resolverCode = (resolverError as NodeJS.ErrnoException | undefined)
      ?.code;
    if (resolverCode !== undefined) {
      (unresolved as NodeJS.ErrnoException).code = resolverCode;
    }
    throw unresolved;
  }

  if (allowPrivate) {
    return { v4: v4Addresses, v6: v6Addresses };
  }
  for (const addr of v4Addresses) {
    if (isBlockedIPv4(addr)) {
      throw new SsrfRefusedError(
        `URL "${redactUrlForError(url)}" rejected: hostname ${host} resolves to ${addr} (IPv4 in blocked range)`,
      );
    }
  }
  for (const addr of v6Addresses) {
    // Re-use the literal check pipeline for IPv6 so IPv4-mapped resolved
    // addresses are caught.
    const reason = checkHostLiteral(addr.toLowerCase());
    if (reason && reason !== "not-an-ip") {
      throw new SsrfRefusedError(
        `URL "${redactUrlForError(url)}" rejected: hostname ${host} resolves to ${addr} (IPv6 ${reason})`,
      );
    }
  }

  return { v4: v4Addresses, v6: v6Addresses };
}

/**
 * Host-name endings that can only name a local or private target: the
 * special-use domains of RFC 6761 and RFC 8375 plus the common internal
 * suffix. `.invalid` and `.test` are deliberately absent: they never resolve
 * on the public internet and test fixtures use them.
 */
const INTERNAL_HOST_SUFFIXES: readonly string[] = [
  "localhost",
  "local",
  "localdomain",
  "internal",
  "home.arpa",
];

/**
 * Whether the URL's host is on the caller's `allowedPrivateHosts` list. An
 * entry is `host` (any port) or `host:port`; the URL host must equal it.
 */
function isAllowedPrivateHost(
  parsed: URL,
  entries: readonly string[] | undefined,
): boolean {
  if (!entries?.length) {
    return false;
  }
  const urlHost = stripBrackets(parsed.hostname).toLowerCase();
  const urlPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  for (const raw of entries) {
    const entry = raw.trim();
    const match =
      isIP(entry) === 6
        ? [entry, `[${entry}]`, undefined]
        : /^(\[[^\]]+\]|[^:[\]/@\s]+)(?::(\d{1,5}))?$/.exec(entry);
    if (!match?.[1]) {
      continue;
    }
    let host: string;
    try {
      host = stripBrackets(new URL(`http://${match[1]}`).hostname);
    } catch {
      continue;
    }
    if (
      host.toLowerCase() === urlHost &&
      (match[2] === undefined || String(Number(match[2])) === urlPort)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Validate `url` for a download that goes through an HTTP proxy.
 *
 * The proxy, not this process, resolves the host name and opens the
 * connection, so there is no local DNS answer to check or to pin. What can be
 * judged from the URL alone is judged: HTTPS only, blocked IP literals in any
 * encoding, and host names that can only mean something local or private (a
 * single-label name such as `intranet`, and the internal suffixes above).
 * What the proxy resolves any other name to is the proxy's egress policy to
 * enforce; that is the trade for using a proxy at all, and why this is only
 * used when one applies. Without a proxy {@link validateAndResolveUrl} runs
 * instead and the connection is pinned to the addresses it cleared.
 *
 * Same throw semantics as {@link assertSafeUrl}.
 */
export function assertSafeUrlForProxy(
  url: string,
  options?: SsrfGuardOptions,
): void {
  const parsed = parseGuardedUrl(url, options);
  const host = stripBrackets(parsed.hostname).toLowerCase();
  const allowPrivate =
    options?.allowPrivateNetwork === true ||
    isAllowedPrivateHost(parsed, options?.allowedPrivateHosts);
  const literalCheck = checkHostLiteral(host);
  if (literalCheck === null) {
    return; // routable IP literal
  }
  if (literalCheck !== "not-an-ip") {
    if (allowPrivate) {
      return; // a blocked range the caller explicitly opened
    }
    throw new SsrfRefusedError(
      `URL "${redactUrlForError(url)}" rejected: ${literalCheck}`,
    );
  }
  if (allowPrivate) {
    return; // internal names are exactly what the caller asked to reach
  }
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!name.includes(".")) {
    throw new SsrfRefusedError(
      `URL "${redactUrlForError(url)}" rejected: "${name}" is a single-label host name`,
    );
  }
  if (
    INTERNAL_HOST_SUFFIXES.some(
      (suffix) => name === suffix || name.endsWith(`.${suffix}`),
    )
  ) {
    throw new SsrfRefusedError(
      `URL "${redactUrlForError(url)}" rejected: "${name}" is an internal host name`,
    );
  }
}

/**
 * Validate `url` and return the resolved address set that should be used for
 * the actual fetch (companion to `safeFetch.ts:safeDownload`).
 *
 * For IP-literal hosts, `addresses` is the normalised IP as a singleton. For
 * hostnames it is **every** validated address, IPv4 first, so the connect
 * layer can race families (Happy Eyeballs). Pinning a single OS-preferred
 * address breaks every download on IPv4-only networks whenever the resolver
 * prefers AAAA: the pinned connection has no second address to fall back to,
 * so it times out where plain `curl` (which races both families) succeeds.
 * `ip`/`family` mirror the first entry for callers that need a single pin.
 *
 * Same throw semantics as {@link assertSafeUrl}.
 *
 * This is the canonical entry point for binary downloads where DNS-rebinding
 * pinning matters — see `safeFetch.ts`.
 */
export async function validateAndResolveUrl(
  url: string,
  options?: SsrfGuardOptions,
): Promise<{
  url: string;
  ip: string;
  family: 4 | 6;
  addresses: readonly PinnedAddress[];
}> {
  const parsed = parseGuardedUrl(url, options);
  const host = stripBrackets(parsed.hostname).toLowerCase();
  // Only an explicit opt-in relaxes the range check; the default stays the
  // server path's deny list. The resolve-and-pin step runs either way, so an
  // opened-up caller still gets rebinding protection.
  const allowPrivate =
    options?.allowPrivateNetwork === true ||
    isAllowedPrivateHost(parsed, options?.allowedPrivateHosts);

  // IP literal — normalise + check, return canonical form
  const v4 = normalizeIPv4(host);
  if (v4) {
    if (!allowPrivate && isBlockedIPv4(v4)) {
      throw new SsrfRefusedError(
        `URL "${redactUrlForError(url)}" rejected: IPv4 ${host} → ${v4} is in a blocked range`,
      );
    }
    return { url, ip: v4, family: 4, addresses: [{ ip: v4, family: 4 }] };
  }
  if (host.includes(":")) {
    const v4FromMapped = extractIPv4FromMapped(host);
    if (v4FromMapped) {
      if (!allowPrivate && isBlockedIPv4(v4FromMapped)) {
        throw new SsrfRefusedError(
          `URL "${redactUrlForError(url)}" rejected: IPv4-mapped IPv6 ${host} → ${v4FromMapped} is in a blocked range`,
        );
      }
      return {
        url,
        ip: v4FromMapped,
        family: 4,
        addresses: [{ ip: v4FromMapped, family: 4 }],
      };
    }
    const expanded = expandIPv6(host);
    if (!expanded) {
      throw new SsrfRefusedError(
        `URL "${redactUrlForError(url)}" rejected: IPv6 ${host} could not be parsed`,
      );
    }
    if (!allowPrivate && isBlockedIPv6(expanded)) {
      throw new SsrfRefusedError(
        `URL "${redactUrlForError(url)}" rejected: IPv6 ${host} is in a blocked range`,
      );
    }
    return { url, ip: host, family: 6, addresses: [{ ip: host, family: 6 }] };
  }

  // Hostname — resolve once, validate every address, and return the whole
  // set. Validating the same answer we hand to the connect layer also
  // removes the rebinding window the previous separate `lookup()` left
  // between validation and pinning.
  const { v4: v4Addresses, v6: v6Addresses } = await resolveAndValidateHost(
    url,
    host,
    allowPrivate,
  );
  const addresses: PinnedAddress[] = [
    ...v4Addresses.map((ip): PinnedAddress => ({ ip, family: 4 })),
    ...v6Addresses.map((ip): PinnedAddress => ({ ip, family: 6 })),
  ];
  const first = addresses[0];
  if (!first) {
    // Both lookups "succeeded" but returned zero addresses — treat exactly
    // like a resolution failure rather than pinning nothing.
    throw new SsrfRefusedError(
      `URL "${redactUrlForError(url)}" rejected: hostname ${host} resolved to an empty address set`,
    );
  }
  return { url, ip: first.ip, family: first.family, addresses };
}
