/**
 * The dashboard session: an opaque id in the `nl_dash_session` cookie, signed
 * with HMAC-SHA256 so a forged id is refused before any store lookup, backed
 * by the existing `SessionManager` (memory, or Redis when `REDIS_URL` is set).
 * Expiry slides: a request made in the last quarter of the TTL extends it.
 *
 * Also here: the cookie parser and serializer both dashboard cookies use, and
 * the CSRF rule for cookie-authenticated mutating requests.
 */

import type {
  AuthUser,
  DashboardConfig,
  DashboardUser,
  ServerContext,
} from "../../types/index.js";
import { SessionManager } from "../../auth/sessionManager.js";
import { logger } from "../../utils/logger.js";
import { pathStartsWithSegment, stripQuery } from "../utils/pathMatch.js";
import {
  deriveCookieKey,
  signValue,
  verifySignedValue,
} from "./store/crypto.js";

export const DASHBOARD_SESSION_COOKIE = "nl_dash_session";
export const DASHBOARD_OIDC_COOKIE = "nl_dash_oidc";

/** Methods that change state and therefore need the CSRF check. */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Prefixes a cookie-authenticated mutation must prove its origin under: the
 * API itself, the OpenAI-compatible `/v1` routes and the OTLP ingestion
 * routes. Everything else is the static SPA, which only ever answers `GET`.
 * The authentication middleware guards the same prefixes.
 */
export const DASHBOARD_CSRF_GUARDED_PREFIXES = [
  "/v1",
  "/opentelemetry",
] as const;

/** `name=value; Path=/; HttpOnly; SameSite=Lax[; Secure][; Max-Age=n]`. */
export function serializeCookie(
  name: string,
  value: string,
  options: { path?: string; maxAgeSeconds?: number; secure: boolean },
): string {
  const parts = [
    `${name}=${value}`,
    `Path=${options.path ?? "/"}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (options.secure) {
    parts.push("Secure");
  }
  if (options.maxAgeSeconds !== undefined) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  }
  return parts.join("; ");
}

/** The cookies of a `Cookie` header, by name; the first occurrence wins. */
export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && !cookies.has(name)) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

/** The first value of a header that may arrive once or many times. */
function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export class DashboardSessionService {
  private readonly manager: SessionManager;
  private readonly cookieKey: Buffer;
  private readonly ttlSeconds: number;
  private readonly secure: boolean;
  private readonly operators: ReadonlySet<string>;

  constructor(config: DashboardConfig) {
    this.cookieKey = deriveCookieKey(config.secret);
    this.ttlSeconds = config.sessionTtlSeconds;
    this.secure = config.secureCookies;
    this.operators = new Set(config.operators.map((e) => e.toLowerCase()));
    this.manager = new SessionManager({
      storage: config.redisUrl ? "redis" : "memory",
      duration: config.sessionTtlSeconds,
      autoRefresh: true,
      // Slide the expiry whenever less than three quarters of the TTL remain.
      refreshThreshold: Math.floor(config.sessionTtlSeconds * 0.75),
      ...(config.redisUrl
        ? {
            redis: {
              url: config.redisUrl,
              prefix: "neurolink:dashboard:session:",
            },
          }
        : {}),
    });
  }

  /** Whether `email` is listed in `NEUROLINK_DASHBOARD_OPERATORS`. */
  isOperator(email: string): boolean {
    return this.operators.has(email.toLowerCase());
  }

  /** Start a session for `user` and return the `Set-Cookie` value that carries it. */
  async create(
    user: Omit<DashboardUser, "operator">,
    meta?: { ipAddress?: string; userAgent?: string },
  ): Promise<{ sessionId: string; setCookie: string }> {
    const authUser: AuthUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      picture: user.picture,
      roles: [],
      permissions: [],
    };
    const session = await this.manager.createSession(authUser, meta);
    return {
      sessionId: session.id,
      setCookie: serializeCookie(
        DASHBOARD_SESSION_COOKIE,
        signValue(this.cookieKey, session.id),
        { maxAgeSeconds: this.ttlSeconds, secure: this.secure },
      ),
    };
  }

  /** The user a request's cookie stands for, or `null`. Never throws. */
  async resolve(
    cookieHeader: string | undefined,
  ): Promise<{ sessionId: string; user: DashboardUser } | null> {
    const signed = parseCookies(cookieHeader).get(DASHBOARD_SESSION_COOKIE);
    if (!signed) {
      return null;
    }
    const sessionId = verifySignedValue(this.cookieKey, signed);
    if (!sessionId) {
      return null;
    }
    try {
      const session = await this.manager.getSession(sessionId);
      if (
        !session ||
        !session.isValid ||
        session.expiresAt.getTime() <= Date.now()
      ) {
        return null;
      }
      const email = session.user.email ?? "";
      return {
        sessionId,
        user: {
          id: session.user.id,
          email,
          name: session.user.name ?? email,
          ...(session.user.picture ? { picture: session.user.picture } : {}),
          operator: this.isOperator(email),
        },
      };
    } catch (error) {
      logger.warn("[Dashboard] session lookup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** End the session the cookie names (if any) and return the `Set-Cookie` that clears it. */
  async revoke(cookieHeader: string | undefined): Promise<string> {
    const signed = parseCookies(cookieHeader).get(DASHBOARD_SESSION_COOKIE);
    const sessionId = signed ? verifySignedValue(this.cookieKey, signed) : null;
    if (sessionId) {
      try {
        await this.manager.destroySession(sessionId);
      } catch (error) {
        logger.warn("[Dashboard] session revoke failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return this.clearCookie();
  }

  /** A `Set-Cookie` value that removes the session cookie. */
  clearCookie(): string {
    return serializeCookie(DASHBOARD_SESSION_COOKIE, "", {
      maxAgeSeconds: 0,
      secure: this.secure,
    });
  }

  /** The signing key, shared with the OIDC state cookie. */
  get signingKey(): Buffer {
    return this.cookieKey;
  }
}

/** Whether this request changes state and sits under a prefix the CSRF rule covers. */
export function needsCsrfCheck(
  ctx: Pick<ServerContext, "method" | "path">,
  basePath: string,
): boolean {
  if (!MUTATING_METHODS.has(ctx.method.toUpperCase())) {
    return false;
  }
  const path = stripQuery(ctx.path);
  return [basePath, ...DASHBOARD_CSRF_GUARDED_PREFIXES].some((prefix) =>
    pathStartsWithSegment(path, prefix),
  );
}

/**
 * The CSRF rule: a cookie-authenticated mutation must carry an `Origin` (or,
 * failing that, a `Referer`) whose origin is the dashboard's own public
 * origin. A browser always sends one of them on a cross-site POST, so their
 * absence is refused too; only a same-origin page passes.
 */
export function csrfOriginAllowed(
  headers: Record<string, string | string[] | undefined>,
  publicUrl: string,
): boolean {
  let expected: string;
  try {
    expected = new URL(publicUrl).origin;
  } catch {
    return false;
  }
  const candidate =
    headerValue(headers, "origin") ?? headerValue(headers, "referer");
  if (!candidate || candidate === "null") {
    return false;
  }
  try {
    return new URL(candidate).origin === expected;
  } catch {
    return false;
  }
}
