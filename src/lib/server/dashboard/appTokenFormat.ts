/**
 * The shape of an app access token, `nla~<base64url user id>~<random>.<hmac>`,
 * with nothing heavier than the HMAC check behind it, so the CLI's rate
 * limiter and the WebSocket gate can read it without loading the sign-in code.
 */

import { verifySignedValue } from "./store/crypto.js";

export const APP_ACCESS_TOKEN_PREFIX = "nla~";

/** Whether `token` has the shape of an app access token (it may still be invalid). */
export function looksLikeAppAccessToken(token: string): boolean {
  return token.startsWith(APP_ACCESS_TOKEN_PREFIX);
}

/**
 * The user id an access token was signed for, or `null` when it is not one of
 * ours. Pure and synchronous: the rate limiter's key, not a validity check.
 */
export function appAccessTokenUserId(
  tokenKey: Buffer,
  token: string,
): string | null {
  if (!looksLikeAppAccessToken(token)) {
    return null;
  }
  const value = verifySignedValue(tokenKey, token);
  if (!value) {
    return null;
  }
  const parts = value.split("~");
  if (parts.length !== 3) {
    return null;
  }
  const id = Buffer.from(parts[1], "base64url").toString("utf8");
  return id.length > 0 ? id : null;
}
