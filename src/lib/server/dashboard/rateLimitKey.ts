/**
 * The server-wide rate limiter's key on a dashboard server: per person, not
 * per address. An app access token counts against the user it was signed for
 * (read from its HMAC, no database read: the limiter runs before
 * authentication and must be synchronous); a session cookie against its
 * session; anything else against the client address, as before. A forged or
 * unknown credential falls through to the address.
 */

import type { DashboardConfig, ServerContext } from "../../types/index.js";
import { resolveClientAddress } from "../utils/clientAddress.js";
import { appAccessTokenUserId } from "./appTokenFormat.js";
import { DASHBOARD_SESSION_COOKIE, parseCookies } from "./sessionCookie.js";
import {
  deriveAppTokenKey,
  deriveCookieKey,
  verifySignedValue,
} from "./store/crypto.js";

export function createDashboardRateLimitKeyGenerator(
  config: Pick<DashboardConfig, "secret">,
  proxy: { trustProxy: boolean; trustedProxies: string[] },
): (ctx: ServerContext) => string {
  const tokenKey = deriveAppTokenKey(config.secret);
  const cookieKey = deriveCookieKey(config.secret);
  return (ctx) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(
      ctx.headers["authorization"] ?? "",
    )?.[1];
    if (bearer) {
      const userId = appAccessTokenUserId(tokenKey, bearer);
      if (userId) {
        return `user:${userId}`;
      }
    }
    const signed = parseCookies(ctx.headers["cookie"]).get(
      DASHBOARD_SESSION_COOKIE,
    );
    const sessionId = signed ? verifySignedValue(cookieKey, signed) : null;
    if (sessionId) {
      return `session:${sessionId}`;
    }
    return (
      resolveClientAddress({
        remoteAddress: ctx.remoteAddress,
        forwardedFor: ctx.headers["x-forwarded-for"],
        trustProxy: proxy.trustProxy,
        trustedProxies: proxy.trustedProxies,
      }) ?? ""
    );
  };
}
