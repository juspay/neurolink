/**
 * App sign-in routes (OAuth 2.0 for native apps, RFC 8252 + PKCE S256), on
 * the dashboard's Google sign-in:
 *
 *   GET  <base>/auth/app/authorize  validate, sign in through Google if needed, show the consent page
 *   POST <base>/auth/app/authorize  the consent decision; redirects to the loopback URI with a code
 *   POST <base>/auth/app/token      authorization_code / refresh_token → tokens (RFC 6749 §5 bodies)
 *   GET  <base>/auth/app/me         the person (and grant) behind the credential
 *   POST <base>/auth/app/revoke     end a grant: the caller's own token's, one named by id, or by refresh token
 *   GET  <base>/dashboard/apps      the signed-in person's apps, for Settings
 *
 * The first three are public in the authentication middleware (an app has
 * no credential yet); the consent POST still needs the session cookie and
 * passes the middleware's CSRF check like any cookie-authenticated mutation.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  DashboardAppAuthorizeRefusal,
  DashboardAppConsentDetails,
  DashboardAppAuthorizeRequest,
  DashboardAppGrant,
  DashboardAppMe,
  DashboardAppTokenError,
  DashboardAppTokenResponse,
  DashboardPage,
  RouteGroup,
  ServerContext,
  ServerDashboardRuntime,
} from "../../types/index.js";
import { isDashboardAppTokenError } from "../dashboard/appAuth.js";
import {
  dashboardAppGrantOf,
  isDashboardSessionUser,
} from "../dashboard/dashboardAuthMiddleware.js";
import { decideAllowlist } from "../dashboard/googleOidc.js";
import {
  decodeCursor,
  paginate,
  parsePageLimit,
} from "../dashboard/pagination.js";
import { logger } from "../../utils/logger.js";
import {
  dashboardError,
  isErrorResult,
  redirect,
  sessionUser,
} from "./dashboardRoutes.js";

/** The dashboard SPA route that shows the consent card. */
const CONSENT_PAGE = "/authorize";
/** How long the consent page's one-time token stays valid. */
const CONSENT_TOKEN_TTL_MS = 10 * 60 * 1000;

const AUTHORIZE_PARAMS = [
  "client_id",
  "redirect_uri",
  "response_type",
  "code_challenge",
  "code_challenge_method",
  "state",
  "device_name",
] as const;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** A server-rendered page that cannot be framed and runs no script. */
function htmlPage(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>
:root{color-scheme:light dark;--bg:#f7f7f5;--fg:#1c1c1a;--muted:#5d5d58;--card:#fff;--line:#deded8;--accent:#1f5eff}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--fg:#ededea;--muted:#a3a39d;--card:#1d1d1b;--line:#33332f;--accent:#7aa2ff}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:420px;margin:16px;padding:28px;background:var(--card);border:1px solid var(--line);border-radius:14px}
h1{font-size:20px;margin:0 0 8px}p{margin:0 0 16px;color:var(--muted)}b{color:var(--fg)}
.row{display:flex;gap:12px;margin-top:20px}button{flex:1;font:inherit;padding:10px 14px;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--fg);cursor:pointer}
button.allow{background:var(--accent);border-color:var(--accent);color:#fff}
</style></head><body><main>${body}</main></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        "referrer-policy": "no-referrer",
      },
    },
  );
}

/** RFC 6749 §5 JSON, never cached. */
function oauthJson(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      pragma: "no-cache",
    },
  });
}

function tokenErrorResponse(error: DashboardAppTokenError): Response {
  return oauthJson(error.status, {
    error: error.error,
    error_description: error.errorDescription,
  });
}

function isRefusal(
  value: DashboardAppAuthorizeRequest | DashboardAppAuthorizeRefusal,
): value is DashboardAppAuthorizeRefusal {
  return "redirectable" in value;
}

/** `redirectUri` with `params` added to its query, keeping what it already had. */
function loopbackRedirect(
  redirectUri: string,
  params: Record<string, string | undefined>,
): Response {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      url.searchParams.set(key, value);
    }
  }
  return redirect(url.toString());
}

/** Body fields as strings: a url-encoded form or a JSON object. */
function formOf(body: unknown): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return out;
  }
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  return out;
}

function pickAuthorizeParams(
  source: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const key of AUTHORIZE_PARAMS) {
    if (typeof source[key] === "string") {
      out[key] = source[key];
    }
  }
  return out;
}

export function createDashboardAppRoutes(
  basePath: string,
  deps: ServerDashboardRuntime,
): RouteGroup {
  const base = basePath.replace(/\/+$/, "");
  const auth = `${base}/auth`;
  const { appAuth, store, budget } = deps;
  const consentKey = createHash("sha256")
    .update(`neurolink-app-consent:${deps.config.secret}`)
    .digest();
  /** Consent tokens already spent, until they expire. */
  const spentConsent = new Map<string, number>();

  /** What a consent token is bound to: the browser session and every field of the request. */
  function consentSubject(
    sessionId: string,
    request: DashboardAppAuthorizeRequest,
  ): string {
    return [
      sessionId,
      request.clientId,
      request.redirectUri,
      request.codeChallenge,
      request.state ?? "",
      request.deviceName ?? "",
    ].join("\n");
  }

  function issueConsentToken(
    sessionId: string,
    request: DashboardAppAuthorizeRequest,
  ): string {
    const expires = Date.now() + CONSENT_TOKEN_TTL_MS;
    const mac = createHmac("sha256", consentKey)
      .update(`${expires}\n${consentSubject(sessionId, request)}`)
      .digest("base64url");
    return `${expires}.${mac}`;
  }

  /** Valid, unexpired, for this session and request, and not used before; spends it. */
  function spendConsentToken(
    token: string | undefined,
    sessionId: string,
    request: DashboardAppAuthorizeRequest,
  ): boolean {
    const now = Date.now();
    for (const [used, until] of spentConsent) {
      if (until < now) {
        spentConsent.delete(used);
      }
    }
    const [expiresText, mac] = (token ?? "").split(".");
    const expires = Number(expiresText);
    if (
      !mac ||
      !Number.isFinite(expires) ||
      expires < now ||
      spentConsent.has(mac)
    ) {
      return false;
    }
    const expected = createHmac("sha256", consentKey)
      .update(`${expires}\n${consentSubject(sessionId, request)}`)
      .digest();
    const given = Buffer.from(mac, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return false;
    }
    spentConsent.set(mac, expires);
    return true;
  }

  /** A refused request the app cannot be told about: the dashboard's consent page explains it. */
  function refusalPage(refusal: DashboardAppAuthorizeRefusal): Response {
    const query = new URLSearchParams({
      refused: refusal.error,
      message: refusal.description,
    });
    return redirect(`${CONSENT_PAGE}?${query.toString()}`);
  }

  /** Signed in, allowed and not disabled, or the redirect / page to answer with. */
  async function signedInUser(
    ctx: ServerContext,
    returnTo: string,
  ): Promise<{ id: string; email: string; name: string } | Response> {
    const user = ctx.user;
    if (
      !user ||
      user.shared === true ||
      !isDashboardSessionUser(ctx) ||
      typeof user.id !== "string"
    ) {
      return redirect(
        `${auth}/google?return_to=${encodeURIComponent(returnTo)}`,
      );
    }
    const record = await store.users.get(user.id);
    if (!record || record.disabled) {
      return htmlPage(
        403,
        "Account disabled",
        "<h1>This account is disabled</h1><p>Ask an operator of this server to enable it.</p>",
      );
    }
    // A session minted before the Workspace domain was stored has no `hd` to re-check: a fresh
    // sign-in records it (and refuses an account the allowlist no longer admits).
    if (
      !decideAllowlist(
        { email: record.email, ...(record.hd ? { hd: record.hd } : {}) },
        deps.config,
      ).allowed
    ) {
      return redirect(
        `${auth}/google?return_to=${encodeURIComponent(returnTo)}`,
      );
    }
    return { id: record.id, email: record.email, name: record.name };
  }

  async function handleAuthorizePage(ctx: ServerContext): Promise<Response> {
    const params = pickAuthorizeParams(ctx.query);
    const validated = appAuth.validateAuthorize(params);
    if (isRefusal(validated)) {
      if (validated.redirectable && params.redirect_uri) {
        return loopbackRedirect(params.redirect_uri, {
          error: validated.error,
          error_description: validated.description,
          state: params.state,
        });
      }
      return refusalPage(validated);
    }
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        query.set(key, value);
      }
    }
    const user = await signedInUser(
      ctx,
      `${auth}/app/authorize?${query.toString()}`,
    );
    if (user instanceof Response) {
      return user;
    }
    // The consent page is the dashboard's own (`/authorize`); it reads the checked details from
    // `authorize/details` and posts the decision back here. `user` is checked above so a signed-out
    // browser goes through Google first.
    return redirect(`${CONSENT_PAGE}?${query.toString()}`);
  }

  /** The consent page's data: the request re-checked, and who is signed in. Never redirects. */
  async function handleAuthorizeDetails(ctx: ServerContext): Promise<Response> {
    const user = await signedInUser(ctx, CONSENT_PAGE);
    if (user instanceof Response) {
      const disabled = user.status === 403;
      return oauthJson(disabled ? 403 : 401, {
        error: {
          code: disabled ? "DASHBOARD_FORBIDDEN" : "DASHBOARD_UNAUTHENTICATED",
          message: disabled
            ? "This account is disabled. Ask an operator of this server to enable it."
            : "Sign in to the dashboard first.",
        },
      });
    }
    // Validated after the sign-in check: an anonymous caller learns nothing about the request.
    const params = pickAuthorizeParams(ctx.query);
    const validated = appAuth.validateAuthorize(params);
    if (isRefusal(validated)) {
      return oauthJson(400, {
        error: { code: validated.error, message: validated.description },
      });
    }
    const details: DashboardAppConsentDetails = {
      consentToken: issueConsentToken(ctx.session?.id ?? "", validated),
      client: { id: validated.clientId, name: validated.clientName },
      ...(validated.deviceName ? { deviceName: validated.deviceName } : {}),
      user: { email: user.email, name: user.name },
    };
    return oauthJson(200, { data: details });
  }

  async function handleAuthorizeDecision(
    ctx: ServerContext,
  ): Promise<Response> {
    const form = formOf(ctx.body);
    const params = pickAuthorizeParams(form);
    const validated = appAuth.validateAuthorize(params);
    if (isRefusal(validated)) {
      if (validated.redirectable && params.redirect_uri) {
        return loopbackRedirect(params.redirect_uri, {
          error: validated.error,
          error_description: validated.description,
          state: params.state,
        });
      }
      return refusalPage(validated);
    }
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        query.set(key, value);
      }
    }
    const user = await signedInUser(
      ctx,
      `${auth}/app/authorize?${query.toString()}`,
    );
    if (user instanceof Response) {
      return user;
    }
    if (
      !spendConsentToken(form.consent_token, ctx.session?.id ?? "", validated)
    ) {
      const query = new URLSearchParams({
        refused: "consent_expired",
        message:
          "This approval page expired or was already used. Start the sign-in again from the app.",
      });
      return redirect(`${CONSENT_PAGE}?${query.toString()}`);
    }
    if (form.decision !== "allow") {
      return loopbackRedirect(validated.redirectUri, {
        error: "access_denied",
        error_description: "The person declined.",
        state: validated.state,
      });
    }
    const code = await appAuth.issueCode(user.id, validated);
    logger.debug("[Dashboard] app sign-in code issued", {
      requestId: ctx.requestId,
      client: validated.clientId,
    });
    return loopbackRedirect(validated.redirectUri, {
      code,
      state: validated.state,
    });
  }

  async function handleToken(ctx: ServerContext): Promise<Response> {
    const form = formOf(ctx.body);
    let result: DashboardAppTokenResponse | DashboardAppTokenError;
    if (form.grant_type === "authorization_code") {
      result = await appAuth.exchangeCode({
        code: form.code,
        codeVerifier: form.code_verifier,
        redirectUri: form.redirect_uri,
        clientId: form.client_id,
      });
    } else if (form.grant_type === "refresh_token") {
      result = await appAuth.refresh({
        refreshToken: form.refresh_token,
        clientId: form.client_id,
      });
    } else {
      return tokenErrorResponse({
        error: form.grant_type ? "unsupported_grant_type" : "invalid_request",
        errorDescription:
          "grant_type must be authorization_code or refresh_token (application/x-www-form-urlencoded or JSON).",
        status: 400,
      });
    }
    return isDashboardAppTokenError(result)
      ? tokenErrorResponse(result)
      : oauthJson(200, result);
  }

  async function handleMe(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const grantRef = dashboardAppGrantOf(ctx);
    const grant = grantRef ? await appAuth.grant(grantRef.grantId) : null;
    const client = grantRef ? appAuth.client(grantRef.clientId) : undefined;
    const me: DashboardAppMe = {
      user,
      ...(client ? { client } : {}),
      ...(grant ? { grant } : {}),
      budget: await budget.status(user.id),
    };
    return me;
  }

  async function handleRevoke(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const form = formOf(ctx.body);
    const own = dashboardAppGrantOf(ctx);
    const grantId =
      form.id ?? form.grant_id ?? (form.token ? undefined : own?.grantId);
    if (!grantId && !form.token) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "Name the grant to revoke ({ id }) or pass its refresh token ({ token }); with an app access token the grant behind it is revoked.",
      );
    }
    const revoked = await appAuth.revoke({
      userId: user.id,
      ...(grantId ? { grantId } : {}),
      ...(form.token ? { refreshToken: form.token } : {}),
    });
    return { revoked };
  }

  async function handleListApps(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const cursor = decodeCursor(ctx.query.cursor);
    if (cursor === null) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "cursor is not one this server issued; start again without it.",
      );
    }
    const page: DashboardPage<DashboardAppGrant> = paginate(
      await appAuth.grants(user.id),
      (grant) => [grant.lastUsedAt, grant.id],
      ["desc", "asc"],
      parsePageLimit(ctx.query.limit),
      cursor,
    );
    return page;
  }

  return {
    prefix: base,
    routes: [
      {
        method: "GET",
        path: `${auth}/app/authorize`,
        handler: handleAuthorizePage,
        description:
          "App sign-in (RFC 8252 + PKCE S256): validate, sign in with Google if needed, and show the consent page",
        tags: ["dashboard", "auth", "app"],
      },
      {
        method: "GET",
        path: `${auth}/app/authorize/details`,
        handler: handleAuthorizeDetails,
        description:
          "The consent page's data: the authorize request re-checked, the app's name and device, and the signed-in person",
        tags: ["dashboard", "auth", "app"],
      },
      {
        method: "POST",
        path: `${auth}/app/authorize`,
        handler: handleAuthorizeDecision,
        description:
          "The consent decision: redirects to the app's loopback redirect_uri with a 60-second single-use code, or error=access_denied",
        tags: ["dashboard", "auth", "app"],
      },
      {
        method: "POST",
        path: `${auth}/app/token`,
        handler: handleToken,
        description:
          "grant_type=authorization_code (code, code_verifier, redirect_uri, client_id) or refresh_token (refresh_token, client_id) → access and refresh tokens",
        tags: ["dashboard", "auth", "app"],
      },
      {
        method: "GET",
        path: `${auth}/app/me`,
        handler: handleMe,
        description:
          "The person behind the credential, the app grant and the budget",
        tags: ["dashboard", "auth", "app"],
      },
      {
        method: "POST",
        path: `${auth}/app/revoke`,
        handler: handleRevoke,
        description:
          "Revoke an app grant: the one behind the bearer token, { id } of one of yours, or { token } (a refresh token)",
        tags: ["dashboard", "auth", "app"],
      },
      {
        method: "GET",
        path: `${base}/dashboard/apps`,
        handler: handleListApps,
        description:
          "The signed-in person's apps (client, device, last used), a page at a time: { items, nextCursor } (?limit=50&cursor=)",
        tags: ["dashboard", "auth", "app"],
      },
    ],
  };
}
