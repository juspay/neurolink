/**
 * The dashboard's authentication middleware. It resolves the session cookie
 * on every request and, when it stands for a signed-in person, sets
 * `ctx.user = { id, email, name, operator }` (never `shared`), so
 * `perUserAuth` scoping and `hasAuthenticationMiddleware()` both see a user.
 *
 * Four credentials admit a caller: the session cookie; an app access token
 * from app sign-in (`Authorization: Bearer nla~…`, see `appAuth.ts`), which
 * resolves to its person exactly as a session does; one of the server's API
 * keys, as a shared identity; and the monitor's token (see `monitor.ts`),
 * which opens only {@link MONITOR_ALLOWED} and nothing else. A bearer token is
 * not ambient, so no CSRF check applies to it.
 *
 * What it refuses: a request under the API (`<basePath>/*`), the
 * OpenAI-compatible `/v1/*` routes or `/opentelemetry/*` with no credential,
 * as a JSON 401 `DASHBOARD_UNAUTHENTICATED`; a person an operator disabled,
 * as a 403 `DASHBOARD_USER_DISABLED`, which also revokes that person's
 * session; a session whose person the allowlist no longer admits, which is
 * revoked and treated as signed out; and a cookie-authenticated mutation
 * whose `Origin` (or `Referer`) is not the dashboard's own public origin, as
 * a 403 `DASHBOARD_CSRF`. Public: the health probes, the sign-in steps
 * (`<basePath>/auth/google*`, `/auth/dev-login`, `/auth/app/authorize`,
 * `/auth/app/token`) and everything outside those prefixes (the static SPA).
 *
 * Registered through the CLI in place of the plain API-key middleware when
 * `--dashboard` is on: an API key still admits a caller here, as a shared
 * identity, so SDK clients keep working against a dashboard server.
 */

import { timingSafeEqual } from "node:crypto";
import type {
  DashboardApiErrorCode,
  DashboardAuthMiddlewareOptions,
  DashboardSessionAdmission,
  MiddlewareDefinition,
  ServerContext,
  ServerDashboardRuntime,
} from "../../types/index.js";
import { pathStartsWithSegment, stripQuery } from "../utils/pathMatch.js";
import { looksLikeAppAccessToken } from "./appTokenFormat.js";
import { decideAllowlist } from "./googleOidc.js";
import {
  csrfOriginAllowed,
  DASHBOARD_CSRF_GUARDED_PREFIXES,
  needsCsrfCheck,
} from "./sessionCookie.js";

/** `GET` on the OTLP ingestion base: answered with a redirect to the logs UI. */
const TELEMETRY_BROWSER_PATH = "/opentelemetry";

/** Metadata key the middleware sets when the caller presented the monitor's token. */
export const DASHBOARD_MONITOR_METADATA_KEY = "dashboardMonitor";

/** The only requests the monitor's token may make: its summary, and canary recordings. */
const MONITOR_ALLOWED = (
  basePath: string,
): readonly { method: string; path: string }[] => [
  { method: "GET", path: `${basePath}/monitor/summary` },
  { method: "POST", path: "/v1/audio/transcriptions" },
];

/** Whether the request came with the monitor's token (and so is the monitor). */
export function isDashboardMonitor(
  ctx: Pick<ServerContext, "metadata">,
): boolean {
  return ctx.metadata[DASHBOARD_MONITOR_METADATA_KEY] === true;
}

/** Metadata key the middleware sets when `ctx.user` came from the session cookie. */
export const DASHBOARD_SESSION_METADATA_KEY = "dashboardSession";
/** Metadata key the middleware sets to `{ grantId, clientId }` when `ctx.user` came from an app access token. */
export const DASHBOARD_APP_GRANT_METADATA_KEY = "dashboardAppGrant";

/** Whether `ctx.user` was set from a dashboard session cookie (and not an API key). */
export function isDashboardSessionUser(ctx: ServerContext): boolean {
  return ctx.metadata[DASHBOARD_SESSION_METADATA_KEY] === true;
}

/**
 * Whether `ctx.user` is a signed-in person: from a session cookie or from an
 * app access token. Both are held to that person's budget, own keys and
 * endpoint rules; an API key's shared identity and the monitor are not.
 */
export function isDashboardPersonUser(ctx: ServerContext): boolean {
  return (
    ctx.user !== undefined &&
    ctx.user.shared !== true &&
    (isDashboardSessionUser(ctx) || dashboardAppGrantOf(ctx) !== undefined)
  );
}

/** The app grant behind `ctx.user`, when the request came with an app access token. */
export function dashboardAppGrantOf(
  ctx: Pick<ServerContext, "metadata">,
): { grantId: string; clientId: string } | undefined {
  const value = ctx.metadata[DASHBOARD_APP_GRANT_METADATA_KEY];
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as { grantId?: unknown; clientId?: unknown };
  return typeof record.grantId === "string" &&
    typeof record.clientId === "string"
    ? { grantId: record.grantId, clientId: record.clientId }
    : undefined;
}

/**
 * The session a request's cookie names, re-checked on every request against
 * the user's stored record: an operator may have disabled the person since,
 * or the allowlist (`NEUROLINK_DASHBOARD_ALLOWED_DOMAINS` / `_EMAILS`) may no
 * longer admit them. Either revokes the session. One store read, no network.
 * A record without the Workspace domain (a session from before it was
 * stored) cannot pass a domain rule; a fresh sign-in records it.
 */
export async function resolveAdmittedSession(
  runtime: Pick<ServerDashboardRuntime, "sessions" | "store" | "config">,
  cookieHeader: string | undefined,
): Promise<DashboardSessionAdmission> {
  const session = await runtime.sessions.resolve(cookieHeader);
  if (!session) {
    return { state: "none" };
  }
  const record = await runtime.store.users.get(session.user.id);
  const allowed =
    record !== null &&
    record !== undefined &&
    decideAllowlist(
      { email: record.email, ...(record.hd ? { hd: record.hd } : {}) },
      runtime.config,
    ).allowed;
  if (!allowed) {
    await runtime.sessions.revoke(cookieHeader);
    return { state: "revoked" };
  }
  if (record.disabled) {
    await runtime.sessions.revoke(cookieHeader);
    return {
      state: "disabled",
      sessionId: session.sessionId,
      user: session.user,
    };
  }
  return {
    state: "admitted",
    sessionId: session.sessionId,
    user: session.user,
  };
}

function jsonError(
  ctx: ServerContext,
  status: number,
  code: DashboardApiErrorCode,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      error: { code, message },
      metadata: {
        requestId: ctx.requestId,
        timestamp: new Date().toISOString(),
      },
    }),
    {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...extraHeaders,
      },
    },
  );
}

function presentedApiKey(ctx: ServerContext): string | undefined {
  const bearer = /^Bearer\s+(\S.*)$/i.exec(ctx.headers["authorization"] ?? "");
  const token = bearer?.[1] ?? ctx.headers["x-api-key"];
  return token && token.length > 0 ? token : undefined;
}

function matchesAnyKey(keys: readonly Buffer[], presented: string): boolean {
  const candidate = Buffer.from(presented, "utf8");
  return keys.some(
    (key) => key.length === candidate.length && timingSafeEqual(key, candidate),
  );
}

export function createDashboardAuthMiddleware(
  runtime: ServerDashboardRuntime,
  options: DashboardAuthMiddlewareOptions,
): MiddlewareDefinition {
  const basePath = options.basePath.replace(/\/+$/, "") || "/api";
  const authPrefix = `${basePath}/auth`;
  const guardedPrefixes = [basePath, ...DASHBOARD_CSRF_GUARDED_PREFIXES];
  // The sign-in steps a caller reaches before it holds any credential.
  const signInPaths = [
    `${authPrefix}/google`,
    `${authPrefix}/dev-login`,
    `${authPrefix}/app/authorize`,
    `${authPrefix}/app/token`,
  ];
  const publicPaths = options.publicPaths ?? [];
  const apiKeys = (options.apiKeys ?? []).map((key) =>
    Buffer.from(key, "utf8"),
  );
  const publicUrl = runtime.config.publicUrl;
  const monitorAllowed = MONITOR_ALLOWED(basePath);

  return {
    name: "dashboard-session",
    order: 10,
    authenticates: true,
    handler: async (ctx, next) => {
      const path = stripQuery(ctx.path);
      let disabled = false;
      const admission = await resolveAdmittedSession(
        runtime,
        ctx.headers["cookie"],
      );
      // A session revoked just now (disabled, or no longer on the allowlist):
      // the browser is told to drop the cookie, whatever the answer is.
      const clearCookie: Record<string, string> = {};
      if (admission.state === "disabled" || admission.state === "revoked") {
        clearCookie["set-cookie"] = runtime.sessions.clearCookie();
        ctx.responseHeaders = {
          ...(ctx.responseHeaders ?? {}),
          "Set-Cookie": clearCookie["set-cookie"],
        };
      }
      if (admission.state === "disabled") {
        disabled = true;
      }
      const session =
        admission.state === "admitted"
          ? { sessionId: admission.sessionId, user: admission.user }
          : null;
      if (session) {
        ctx.user = {
          id: session.user.id,
          email: session.user.email,
          name: session.user.name,
          operator: session.user.operator,
          roles: [],
        };
        ctx.session = { id: session.sessionId };
        ctx.metadata[DASHBOARD_SESSION_METADATA_KEY] = true;
        if (
          needsCsrfCheck(ctx, basePath) &&
          // The app consent decision carries its own one-time token bound to this session and
          // request (checked by its handler), so a browser that sends `Origin: null` can allow.
          !(
            ctx.method.toUpperCase() === "POST" &&
            path === `${authPrefix}/app/authorize`
          ) &&
          !csrfOriginAllowed(ctx.headers, publicUrl)
        ) {
          return jsonError(
            ctx,
            403,
            "DASHBOARD_CSRF",
            "Cross-site request refused: a state-changing request from a dashboard session must come from the dashboard's own origin.",
          );
        }
      } else if (!disabled) {
        const presented = presentedApiKey(ctx);
        if (presented && runtime.monitor.tokenMatches(presented)) {
          const method = ctx.method.toUpperCase();
          const normalized = path.replace(/\/+$/, "") || "/";
          if (
            !monitorAllowed.some(
              (entry) => entry.method === method && entry.path === normalized,
            )
          ) {
            return jsonError(
              ctx,
              403,
              "DASHBOARD_FORBIDDEN",
              "The monitor's token reads the monitor summary and posts canary recordings; nothing else.",
            );
          }
          ctx.user = { id: "monitor", shared: true };
          ctx.metadata[DASHBOARD_MONITOR_METADATA_KEY] = true;
        } else if (presented && looksLikeAppAccessToken(presented)) {
          const resolved = await runtime.appAuth.resolveAccessToken(presented);
          if (resolved === "disabled") {
            disabled = true;
          } else if (resolved) {
            ctx.user = {
              id: resolved.user.id,
              email: resolved.user.email,
              name: resolved.user.name,
              operator: resolved.user.operator,
              roles: [],
            };
            ctx.metadata[DASHBOARD_APP_GRANT_METADATA_KEY] = {
              grantId: resolved.familyId,
              clientId: resolved.clientId,
            };
          }
        } else if (
          presented &&
          apiKeys.length > 0 &&
          matchesAnyKey(apiKeys, presented)
        ) {
          ctx.user = { id: "api-key", shared: true };
        }
      }

      const guarded = guardedPrefixes.some((prefix) =>
        pathStartsWithSegment(path, prefix),
      );
      const isPublic =
        !guarded ||
        signInPaths.some((prefix) => pathStartsWithSegment(path, prefix)) ||
        // Exact: the probes are public, `/health/detailed` (provider state) is not.
        publicPaths.includes(path.replace(/\/+$/, "") || "/") ||
        // A browser visiting the ingestion base is only redirected to the logs UI, which checks
        // the session itself; nothing under /opentelemetry is opened by this.
        (ctx.method.toUpperCase() === "GET" &&
          path.replace(/\/+$/, "") === TELEMETRY_BROWSER_PATH);
      if (disabled && !isPublic) {
        return jsonError(
          ctx,
          403,
          "DASHBOARD_USER_DISABLED",
          "This account is disabled on this server; ask an operator.",
          clearCookie,
        );
      }
      if (isPublic || (ctx.user && !disabled)) {
        if (disabled) {
          ctx.user = undefined;
        }
        return next();
      }
      return jsonError(
        ctx,
        401,
        "DASHBOARD_UNAUTHENTICATED",
        "Sign in to the dashboard, or present an app access token or a server API key, to use this route.",
        clearCookie,
      );
    },
  };
}
