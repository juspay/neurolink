/**
 * The SSRF guard for base URLs a dashboard user types in: their own key's
 * base URL, and a custom OpenAI-compatible endpoint. The server dials those
 * URLs on the user's behalf (to list models, and on every chat turn), so a
 * user must not be able to point it at the server's own network: loopback,
 * RFC 1918, link-local (cloud metadata at 169.254.169.254 included), CGNAT,
 * IPv6 unique-local, link-local and site-local, the 6to4 and Teredo tunnel
 * prefixes, and the unspecified addresses are refused.
 *
 * The check runs when the URL is saved and again before every call, because
 * a name that resolved to a public address yesterday can resolve to a private
 * one today. Operators (`NEUROLINK_DASHBOARD_OPERATORS`) are exempt: they run
 * the server and may point it at a gateway on its own network.
 */

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { DashboardBaseUrlCheck } from "../../types/index.js";

const BLOCKED = new BlockList();
BLOCKED.addSubnet("0.0.0.0", 8, "ipv4");
BLOCKED.addSubnet("10.0.0.0", 8, "ipv4");
BLOCKED.addSubnet("100.64.0.0", 10, "ipv4");
BLOCKED.addSubnet("127.0.0.0", 8, "ipv4");
BLOCKED.addSubnet("169.254.0.0", 16, "ipv4");
BLOCKED.addSubnet("172.16.0.0", 12, "ipv4");
BLOCKED.addSubnet("192.0.0.0", 24, "ipv4");
BLOCKED.addSubnet("192.168.0.0", 16, "ipv4");
BLOCKED.addSubnet("198.18.0.0", 15, "ipv4");
BLOCKED.addSubnet("224.0.0.0", 4, "ipv4");
BLOCKED.addSubnet("240.0.0.0", 4, "ipv4");
BLOCKED.addAddress("::", "ipv6");
BLOCKED.addAddress("::1", "ipv6");
BLOCKED.addSubnet("::", 96, "ipv6");
BLOCKED.addSubnet("64:ff9b::", 96, "ipv6");
BLOCKED.addSubnet("2002::", 16, "ipv6");
BLOCKED.addSubnet("fc00::", 7, "ipv6");
BLOCKED.addSubnet("fe80::", 10, "ipv6");
// Deprecated site-local, still routed as private on some networks.
BLOCKED.addSubnet("fec0::", 10, "ipv6");
// Teredo: the IPv4 server and client addresses ride inside the IPv6 one.
BLOCKED.addSubnet("2001::", 32, "ipv6");
BLOCKED.addSubnet("ff00::", 8, "ipv6");

const MAX_URL_LENGTH = 2048;

/** An IPv4 address carried in IPv6 (`::ffff:a.b.c.d`), as its IPv4 form. */
function embeddedIpv4(address: string): string | undefined {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (match) {
    return match[1];
  }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (!hex) {
    return undefined;
  }
  const high = parseInt(hex[1], 16);
  const low = parseInt(hex[2], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

/** Whether `address` (a literal IP) is one the server must not dial for a user. */
export function isBlockedAddress(address: string): boolean {
  const mapped = embeddedIpv4(address);
  if (mapped) {
    return BLOCKED.check(mapped, "ipv4");
  }
  const family = isIP(address);
  if (family === 4) {
    return BLOCKED.check(address, "ipv4");
  }
  if (family === 6) {
    return BLOCKED.check(address, "ipv6");
  }
  return true;
}

/** Parse and normalize: http(s), no userinfo, no fragment, no trailing slash. */
export function parseBaseUrl(raw: string): DashboardBaseUrlCheck {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, reason: "the base URL is empty or too long" };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "the base URL is not a valid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "the base URL must use http or https" };
  }
  if (url.username || url.password) {
    return {
      ok: false,
      reason: "the base URL must not carry a user name or password",
    };
  }
  url.hash = "";
  const normalized = url.toString().replace(/\/+$/, "");
  return { ok: true, baseURL: normalized };
}

/**
 * Whether the server may dial `raw` for a non-operator: every address its
 * host resolves to must be public. The host is resolved here, so a name that
 * points at a private address is refused like the literal address would be.
 */
export async function checkUserBaseUrl(
  raw: string,
  options: { operator: boolean },
): Promise<DashboardBaseUrlCheck> {
  const parsed = parseBaseUrl(raw);
  if (!parsed.ok || options.operator) {
    return parsed;
  }
  const host = new URL(parsed.baseURL).hostname.replace(/^\[|\]$/g, "");
  if (host.length === 0) {
    return { ok: false, reason: "the base URL has no host" };
  }
  if (/^localhost$|\.localhost$/i.test(host)) {
    return {
      ok: false,
      reason: "the base URL points at this server's own network",
    };
  }
  let addresses: string[];
  if (isIP(host) !== 0) {
    addresses = [host];
  } else {
    try {
      const resolved = await lookup(host, { all: true, verbatim: true });
      addresses = resolved.map((entry) => entry.address);
    } catch {
      return { ok: false, reason: "the base URL's host does not resolve" };
    }
  }
  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    return {
      ok: false,
      reason:
        "the base URL points at a private, loopback or link-local address, which only an operator may use",
    };
  }
  return parsed;
}
