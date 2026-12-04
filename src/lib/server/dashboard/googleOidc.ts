/**
 * Google sign-in for the dashboard: OpenID Connect, Authorization Code with
 * PKCE (S256). Discovery is read once from the issuer and cached; the ID
 * token is verified with `jose` against the issuer's JWKS, checking `iss`,
 * `aud`, `exp`, the `nonce` the redirect chose and `email_verified`. The
 * issuer is configurable so the end-to-end suite can stand in a loopback
 * server for Google; nothing else about the flow changes.
 *
 * `state`, `nonce` and the PKCE verifier travel in the `nl_dash_oidc` cookie,
 * signed with the dashboard secret and refused after ten minutes, so the
 * callback can tie the browser that comes back to the redirect that left.
 */

import { createHash } from "node:crypto";
import * as jose from "jose";
import type {
  DashboardAllowlistDecision,
  DashboardConfig,
  DashboardIdentity,
  DashboardOidcDiscovery,
  DashboardOidcState,
} from "../../types/index.js";
import { createProxyFetch } from "../../proxy/proxyFetch.js";
import { logger } from "../../utils/logger.js";
import {
  DASHBOARD_OIDC_COOKIE,
  parseCookies,
  serializeCookie,
} from "./sessionCookie.js";
import { randomToken, signValue, verifySignedValue } from "./store/crypto.js";

/** How long the redirect → callback round trip may take. */
export const DASHBOARD_OIDC_STATE_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const OIDC_SCOPES = "openid email profile";
const CALLBACK_PATH = "/api/auth/google/callback";

export class DashboardOidcError extends Error {
  constructor(
    message: string,
    readonly reason:
      | "discovery"
      | "state"
      | "exchange"
      | "token"
      | "not_allowlisted",
  ) {
    super(message);
    this.name = "DashboardOidcError";
  }
}

function base64urlSha256(input: string): string {
  return createHash("sha256").update(input).digest("base64url");
}

/**
 * A `return_to` the callback may redirect to: a path on this origin
 * (`/agents/42?tab=runs`), never a scheme, host or protocol-relative `//`.
 * Control characters and backslashes are refused anywhere, since browsers
 * drop tabs and newlines and read `\` as `/` (`/\t/evil.com` would become
 * `//evil.com`), and the result must resolve to this origin.
 */
export function safeReturnPath(value: string | undefined): string | undefined {
  if (!value || value.length > 2048) {
    return undefined;
  }
  if (!value.startsWith("/") || value.startsWith("//")) {
    return undefined;
  }
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  if (/[\u0000-\u001f\u007f\\]/.test(value)) {
    return undefined;
  }
  const probeOrigin = "https://return-to.invalid";
  try {
    if (new URL(value, probeOrigin).origin !== probeOrigin) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return value;
}

/** Whether `email`'s domain is exactly `domain` (case-insensitive); never a substring. */
export function emailDomainIs(email: string, domain: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) {
    return false;
  }
  return email.slice(at + 1).toLowerCase() === domain.toLowerCase();
}

/**
 * The allowlist: the account's hosted domain (`hd`) or the email's own domain
 * is an allowed domain, or the email is listed. Domain matches are exact.
 */
export function decideAllowlist(
  identity: Pick<DashboardIdentity, "email" | "hd">,
  config: Pick<DashboardConfig, "allowedDomains" | "allowedEmails">,
): DashboardAllowlistDecision {
  const email = identity.email.toLowerCase();
  const hd = identity.hd?.toLowerCase();
  // A domain admits only accounts its Google Workspace manages: Google sets `hd` for those
  // alone. A personal Google account registered on a company address carries no `hd`, and
  // outlives the person's Workspace account when they leave, so the address is not enough.
  for (const domain of config.allowedDomains) {
    const wanted = domain.toLowerCase();
    if (hd === wanted && emailDomainIs(email, wanted)) {
      return { allowed: true, matchedBy: "domain" };
    }
  }
  if (config.allowedEmails.some((listed) => listed.toLowerCase() === email)) {
    return { allowed: true, matchedBy: "email" };
  }
  return { allowed: false };
}

export class DashboardOidcClient {
  private readonly fetchFn: typeof fetch;
  private discovery?: { value: DashboardOidcDiscovery; fetchedAt: number };
  private jwks?: ReturnType<typeof jose.createRemoteJWKSet>;

  constructor(
    private readonly config: DashboardConfig,
    private readonly cookieKey: Buffer,
    fetchFn?: typeof fetch,
  ) {
    this.fetchFn = fetchFn ?? createProxyFetch();
  }

  /** `<publicUrl>/api/auth/google/callback`: must match the OAuth client's registered redirect URI. */
  get redirectUri(): string {
    return `${this.config.publicUrl.replace(/\/+$/, "")}${CALLBACK_PATH}`;
  }

  /** The issuer's discovery document, read once an hour. */
  async discover(): Promise<DashboardOidcDiscovery> {
    if (
      this.discovery &&
      Date.now() - this.discovery.fetchedAt < DISCOVERY_TTL_MS
    ) {
      return this.discovery.value;
    }
    const issuer = this.config.google.issuer.replace(/\/+$/, "");
    const url = `${issuer}/.well-known/openid-configuration`;
    let body: unknown;
    try {
      const response = await this.fetchFn(url, {
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      body = await response.json();
    } catch (error) {
      throw new DashboardOidcError(
        `OIDC discovery at ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
        "discovery",
      );
    }
    const doc = body as Record<string, unknown> | null;
    const pick = (key: string): string => {
      const value = doc?.[key];
      if (typeof value !== "string" || value.length === 0) {
        throw new DashboardOidcError(
          `OIDC discovery document lacks ${key}`,
          "discovery",
        );
      }
      return value;
    };
    const value: DashboardOidcDiscovery = {
      issuer: pick("issuer"),
      authorizationEndpoint: pick("authorization_endpoint"),
      tokenEndpoint: pick("token_endpoint"),
      jwksUri: pick("jwks_uri"),
    };
    this.discovery = { value, fetchedAt: Date.now() };
    this.jwks = undefined;
    return value;
  }

  /**
   * Where to send the browser, and the `Set-Cookie` that remembers the
   * `state`, `nonce` and PKCE verifier for the callback.
   */
  async beginLogin(
    returnTo?: string,
  ): Promise<{ location: string; setCookie: string }> {
    const discovery = await this.discover();
    const safeReturnTo = safeReturnPath(returnTo);
    const state: DashboardOidcState = {
      state: randomToken(24),
      nonce: randomToken(24),
      codeVerifier: randomToken(48),
      issuedAt: Date.now(),
      ...(safeReturnTo ? { returnTo: safeReturnTo } : {}),
    };
    const url = new URL(discovery.authorizationEndpoint);
    url.searchParams.set("client_id", this.config.google.clientId);
    url.searchParams.set("redirect_uri", this.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", OIDC_SCOPES);
    url.searchParams.set("state", state.state);
    url.searchParams.set("nonce", state.nonce);
    url.searchParams.set("code_challenge", base64urlSha256(state.codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    if (
      this.config.allowedDomains.length === 1 &&
      this.config.allowedEmails.length === 0
    ) {
      // A hint for Google's account chooser; the allowlist still decides. With individual
      // emails allowlisted it is left off, or the chooser would hide those accounts.
      url.searchParams.set("hd", this.config.allowedDomains[0]);
    }
    const payload = Buffer.from(JSON.stringify(state), "utf8").toString(
      "base64url",
    );
    return {
      location: url.toString(),
      setCookie: serializeCookie(
        DASHBOARD_OIDC_COOKIE,
        signValue(this.cookieKey, payload),
        {
          path: "/api/auth",
          maxAgeSeconds: Math.floor(DASHBOARD_OIDC_STATE_TTL_MS / 1000),
          secure: this.config.secureCookies,
        },
      ),
    };
  }

  /** A `Set-Cookie` that removes the OIDC state cookie once the callback has used it. */
  clearStateCookie(): string {
    return serializeCookie(DASHBOARD_OIDC_COOKIE, "", {
      path: "/api/auth",
      maxAgeSeconds: 0,
      secure: this.config.secureCookies,
    });
  }

  /** The state the browser's cookie carries, if it is ours, intact and fresh. */
  readState(cookieHeader: string | undefined): DashboardOidcState | null {
    const signed = parseCookies(cookieHeader).get(DASHBOARD_OIDC_COOKIE);
    if (!signed) {
      return null;
    }
    const payload = verifySignedValue(this.cookieKey, signed);
    if (!payload) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(
        Buffer.from(payload, "base64url").toString("utf8"),
      );
      if (typeof parsed !== "object" || parsed === null) {
        return null;
      }
      const record = parsed as Record<string, unknown>;
      if (
        typeof record.state !== "string" ||
        typeof record.nonce !== "string" ||
        typeof record.codeVerifier !== "string" ||
        typeof record.issuedAt !== "number"
      ) {
        return null;
      }
      if (Date.now() - record.issuedAt > DASHBOARD_OIDC_STATE_TTL_MS) {
        return null;
      }
      const returnTo = safeReturnPath(
        typeof record.returnTo === "string" ? record.returnTo : undefined,
      );
      return {
        state: record.state,
        nonce: record.nonce,
        codeVerifier: record.codeVerifier,
        issuedAt: record.issuedAt,
        ...(returnTo ? { returnTo } : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * Finish the flow: check `state`, redeem the code, verify the ID token and
   * return the identity it asserts. Throws `DashboardOidcError`; the route
   * turns the reason into a redirect.
   */
  async completeLogin(
    query: Record<string, string | undefined>,
    cookieHeader: string | undefined,
  ): Promise<{ identity: DashboardIdentity; returnTo?: string }> {
    const saved = this.readState(cookieHeader);
    if (!saved) {
      throw new DashboardOidcError(
        "The sign-in attempt is missing or expired; start again",
        "state",
      );
    }
    if (!query.state || query.state !== saved.state) {
      throw new DashboardOidcError("state mismatch", "state");
    }
    if (query.error) {
      throw new DashboardOidcError(
        `the identity provider refused: ${query.error}`,
        "exchange",
      );
    }
    if (!query.code) {
      throw new DashboardOidcError("no authorization code", "exchange");
    }
    const discovery = await this.discover();
    const idToken = await this.exchangeCode(
      discovery.tokenEndpoint,
      query.code,
      saved.codeVerifier,
    );
    const identity = await this.verifyIdToken(idToken, discovery, saved.nonce);
    return { identity, returnTo: saved.returnTo };
  }

  private async exchangeCode(
    tokenEndpoint: string,
    code: string,
    codeVerifier: string,
  ): Promise<string> {
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.redirectUri,
      client_id: this.config.google.clientId,
      client_secret: this.config.google.clientSecret,
      code_verifier: codeVerifier,
    });
    let body: unknown;
    try {
      const response = await this.fetchFn(tokenEndpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: form.toString(),
      });
      body = await response.json().catch(() => null);
      if (!response.ok) {
        const detail =
          typeof body === "object" && body !== null && "error" in body
            ? String((body as { error: unknown }).error)
            : `HTTP ${response.status}`;
        throw new Error(detail);
      }
    } catch (error) {
      throw new DashboardOidcError(
        `code exchange failed: ${error instanceof Error ? error.message : String(error)}`,
        "exchange",
      );
    }
    const idToken =
      typeof body === "object" && body !== null
        ? (body as { id_token?: unknown }).id_token
        : undefined;
    if (typeof idToken !== "string" || idToken.length === 0) {
      throw new DashboardOidcError(
        "token response carries no id_token",
        "exchange",
      );
    }
    return idToken;
  }

  private async verifyIdToken(
    idToken: string,
    discovery: DashboardOidcDiscovery,
    nonce: string,
  ): Promise<DashboardIdentity> {
    if (!this.jwks) {
      this.jwks = jose.createRemoteJWKSet(new URL(discovery.jwksUri), {
        [jose.customFetch]: this.fetchFn,
      });
    }
    let payload: jose.JWTPayload;
    try {
      const verified = await jose.jwtVerify(idToken, this.jwks, {
        issuer: [discovery.issuer, this.config.google.issuer],
        audience: this.config.google.clientId,
      });
      payload = verified.payload;
    } catch (error) {
      throw new DashboardOidcError(
        `ID token rejected: ${error instanceof Error ? error.message : String(error)}`,
        "token",
      );
    }
    if (typeof payload.exp !== "number") {
      throw new DashboardOidcError("ID token has no exp", "token");
    }
    if (payload.nonce !== nonce) {
      throw new DashboardOidcError("ID token nonce mismatch", "token");
    }
    if (payload.email_verified !== true) {
      throw new DashboardOidcError("email is not verified", "token");
    }
    const email = typeof payload.email === "string" ? payload.email.trim() : "";
    const sub = typeof payload.sub === "string" ? payload.sub : "";
    if (!email || !sub) {
      throw new DashboardOidcError("ID token lacks sub or email", "token");
    }
    const name =
      typeof payload.name === "string" && payload.name.trim().length > 0
        ? payload.name.trim()
        : email;
    const picture =
      typeof payload.picture === "string" ? payload.picture : undefined;
    const hd = typeof payload.hd === "string" ? payload.hd : undefined;
    logger.debug("[Dashboard] ID token verified", { sub: sub.slice(0, 6) });
    return {
      id: sub,
      email,
      name,
      ...(picture ? { picture } : {}),
      ...(hd ? { hd } : {}),
    };
  }
}
