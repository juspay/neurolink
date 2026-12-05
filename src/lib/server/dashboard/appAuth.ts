/**
 * App sign-in for native apps: OAuth 2.0 authorization code with PKCE (S256)
 * and a loopback redirect (RFC 8252 §7.3), issuing per-user tokens with the
 * dashboard's own Google sign-in behind them. An app never holds a Google
 * client, a secret or the server's API key: the browser signs in to the
 * dashboard, the person allows the app, and the app redeems a one-time code.
 *
 * - Codes live 60 s, are single-use and bound to the client, the exact
 *   redirect URI and the code challenge. A replayed code revokes the grant the
 *   first redemption produced (RFC 6749 §4.1.2).
 * - Access tokens live one hour; refresh tokens 60 days and rotate on every
 *   use. A rotated refresh token presented again revokes its whole family
 *   (OAuth 2.0 Security BCP §4.14), except a retry of a refresh whose answer
 *   the app never got (a device that slept mid-request, an app quit or updated):
 *   within {@link APP_REFRESH_RETRY_WINDOW_SECONDS} of the rotation, while
 *   nothing the rotation minted has been used, it gets a fresh pair and the
 *   unused replacement is retired. Presenting a retired replacement later
 *   means two parties hold the grant, and revokes it (`refresh_conflict`); so
 *   does a sign-in retried more than {@link APP_REFRESH_REISSUES_PER_DAY}
 *   times a day. Refreshes of one grant run one at a time. Every refresh
 *   re-checks the allowlist and the operator's disabled switch.
 * - At most two live sign-ins per app per named device (a released and a
 *   test build): a third sign-in retires the least recently used one
 *   (`superseded`), so reinstalling or signing in again does not leave old
 *   grants live for 60 days. Housekeeping (at start and
 *   on every sign-in) retires duplicates made before that rule and deletes
 *   dead token rows.
 * - Only SHA-256 hashes reach the store. An access token is
 *   `nla~<base64url user id>~<random>.<hmac>`: the HMAC (a key derived from
 *   the dashboard secret) lets the rate limiter attribute a request to its
 *   user without a database read; the store still decides whether it is valid.
 */

import { createHash } from "node:crypto";
import type {
  DashboardAppAuthorizeRefusal,
  DashboardAppAuthorizeRequest,
  DashboardAppClient,
  DashboardAppFamilyRow,
  DashboardAppGrant,
  DashboardAppHousekeeping,
  DashboardAppTokenError,
  DashboardAppTokenIdentity,
  DashboardAppTokenLookupRow,
  DashboardAppTokenResponse,
  DashboardConfig,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { decideAllowlist } from "./googleOidc.js";
import {
  APP_REFRESH_REISSUES_PER_DAY,
  APP_REFRESH_RETRY_WINDOW_SECONDS,
} from "./store/appRepositories.js";
import type { DashboardStore } from "./store/dashboardStore.js";
import {
  APP_ACCESS_TOKEN_PREFIX as ACCESS_PREFIX,
  appAccessTokenUserId,
} from "./appTokenFormat.js";
import {
  deriveAppTokenKey,
  hashToken,
  randomToken,
  signValue,
} from "./store/crypto.js";

export const APP_CODE_TTL_SECONDS = 60;
export const APP_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const APP_REFRESH_TOKEN_TTL_SECONDS = 60 * 24 * 60 * 60;
/** `last_used_at` is written at most this often per grant. */
const TOUCH_INTERVAL_SECONDS = 60;

const REFRESH_PREFIX = "nlr~";
const CODE_PREFIX = "nlc~";
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const MAX_STATE_LENGTH = 512;
const MAX_DEVICE_NAME_LENGTH = 100;

/**
 * A loopback redirect URI an app may receive the code at: `http`, host
 * `127.0.0.1` or `[::1]`, any port and path, no credentials and no fragment.
 * `localhost` is refused (RFC 8252 §8.3: it may resolve elsewhere).
 */
export function isLoopbackRedirectUri(value: string): boolean {
  if (value.length > 2048) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "[::1]") &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    !value.includes("#")
  );
}

function s256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

function tokenError(
  error: DashboardAppTokenError["error"],
  errorDescription: string,
  status: DashboardAppTokenError["status"] = 400,
): DashboardAppTokenError {
  return { error, errorDescription, status };
}

export function isDashboardAppTokenError(
  value: unknown,
): value is DashboardAppTokenError {
  return (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    "errorDescription" in value
  );
}

export class DashboardAppAuthService {
  private readonly tokenKey: Buffer;
  private readonly clients: ReadonlyMap<string, DashboardAppClient>;
  /** The tail of each grant's queue of refreshes: one at a time per grant. */
  private readonly familyLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly config: DashboardConfig,
    private readonly store: DashboardStore,
    private readonly isOperator: (email: string) => boolean,
  ) {
    this.tokenKey = deriveAppTokenKey(config.secret);
    this.clients = new Map(config.appClients.map((c) => [c.id, c]));
  }

  /** The registered client, or `undefined`. */
  client(clientId: string | undefined): DashboardAppClient | undefined {
    return clientId ? this.clients.get(clientId) : undefined;
  }

  /**
   * Validate `GET /api/auth/app/authorize`'s query. An unknown client or an
   * unusable redirect URI is never redirected to (RFC 6749 §4.1.2.1); any
   * other problem may be.
   */
  validateAuthorize(
    query: Record<string, string | undefined>,
  ): DashboardAppAuthorizeRequest | DashboardAppAuthorizeRefusal {
    const client = this.client(query.client_id);
    if (!client) {
      return {
        redirectable: false,
        error: "unauthorized_client",
        description: "This app is not registered with this server.",
      };
    }
    const redirectUri = query.redirect_uri ?? "";
    if (!isLoopbackRedirectUri(redirectUri)) {
      return {
        redirectable: false,
        error: "invalid_request",
        description:
          "redirect_uri must be a loopback address: http://127.0.0.1:<port>/<path> or http://[::1]:<port>/<path>.",
      };
    }
    if (query.response_type !== undefined && query.response_type !== "code") {
      return {
        redirectable: true,
        error: "invalid_request",
        description: "response_type must be code.",
      };
    }
    if (query.code_challenge_method !== "S256") {
      return {
        redirectable: true,
        error: "invalid_request",
        description: "code_challenge_method must be S256.",
      };
    }
    if (!CHALLENGE_PATTERN.test(query.code_challenge ?? "")) {
      return {
        redirectable: true,
        error: "invalid_request",
        description:
          "code_challenge must be the base64url SHA-256 of the code verifier (43 characters).",
      };
    }
    if (query.state !== undefined && query.state.length > MAX_STATE_LENGTH) {
      return {
        redirectable: true,
        error: "invalid_request",
        description: `state must be at most ${MAX_STATE_LENGTH} characters.`,
      };
    }
    const deviceName = [...(query.device_name ?? "")]
      .map((char) =>
        char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? " " : char,
      )
      .join("")
      .trim()
      .slice(0, MAX_DEVICE_NAME_LENGTH);
    return {
      clientId: client.id,
      clientName: client.name,
      redirectUri,
      codeChallenge: query.code_challenge ?? "",
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(deviceName ? { deviceName } : {}),
    };
  }

  /** Mint the single-use code the consent step sends to the loopback URI. */
  async issueCode(
    userId: string,
    request: DashboardAppAuthorizeRequest,
  ): Promise<string> {
    const code = `${CODE_PREFIX}${randomToken(32)}`;
    await this.store.appAuth.pruneCodes().catch(() => undefined);
    await this.housekeeping();
    await this.store.appAuth.createCode({
      codeHash: hashToken(code),
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      userId,
      ...(request.deviceName ? { deviceName: request.deviceName } : {}),
      ttlSeconds: APP_CODE_TTL_SECONDS,
    });
    return code;
  }

  /** `grant_type=authorization_code`. */
  async exchangeCode(form: {
    code?: string;
    codeVerifier?: string;
    redirectUri?: string;
    clientId?: string;
  }): Promise<DashboardAppTokenResponse | DashboardAppTokenError> {
    const client = this.client(form.clientId);
    if (!client) {
      return tokenError("invalid_client", "Unknown client_id.", 401);
    }
    if (!form.code || !form.codeVerifier || !form.redirectUri) {
      return tokenError(
        "invalid_request",
        "code, code_verifier and redirect_uri are required.",
      );
    }
    if (!VERIFIER_PATTERN.test(form.codeVerifier)) {
      return tokenError(
        "invalid_request",
        "code_verifier must be 43 to 128 characters of [A-Za-z0-9-._~].",
      );
    }
    const codeHash = hashToken(form.code);
    const { firstUse, replayOf } =
      await this.store.appAuth.redeemCode(codeHash);
    if (!firstUse) {
      if (replayOf) {
        await this.store.appAuth.revokeFamily(replayOf, "code_replayed");
        logger.warn(
          "[Dashboard] app sign-in code presented twice; grant revoked",
        );
      }
      return tokenError("invalid_grant", "The code is unknown or was used.");
    }
    if (
      firstUse.expired ||
      firstUse.client_id !== client.id ||
      firstUse.redirect_uri !== form.redirectUri ||
      firstUse.code_challenge !== s256(form.codeVerifier)
    ) {
      return tokenError(
        "invalid_grant",
        "The code is expired, or does not match this client, redirect_uri or code_verifier.",
      );
    }
    const admitted = await this.admitUser(firstUse.user_id);
    if (isDashboardAppTokenError(admitted)) {
      return admitted;
    }
    const familyId = await this.store.appAuth.createFamily({
      userId: firstUse.user_id,
      clientId: client.id,
      ...(firstUse.device_name ? { deviceName: firstUse.device_name } : {}),
    });
    await this.store.appAuth.linkCodeToFamily(codeHash, familyId);
    const superseded = await this.store.appAuth
      .supersede({
        userId: firstUse.user_id,
        clientId: client.id,
        ...(firstUse.device_name ? { deviceName: firstUse.device_name } : {}),
        keepId: familyId,
      })
      .catch(() => 0);
    if (superseded > 0) {
      logger.info(
        `[Dashboard] app sign-in replaced ${superseded} older sign-in(s) on the same device`,
      );
    }
    return this.mintPair(familyId, admitted);
  }

  /** `grant_type=refresh_token`: rotate, or revoke the family on reuse. */
  async refresh(form: {
    refreshToken?: string;
    clientId?: string;
  }): Promise<DashboardAppTokenResponse | DashboardAppTokenError> {
    const client = this.client(form.clientId);
    if (!client) {
      return tokenError("invalid_client", "Unknown client_id.", 401);
    }
    const token = form.refreshToken ?? "";
    if (!token.startsWith(REFRESH_PREFIX)) {
      return tokenError("invalid_grant", "The refresh token is not valid.");
    }
    const tokenHash = hashToken(token);
    const first = await this.store.appAuth.lookup(tokenHash);
    if (!first || first.kind !== "refresh" || first.client_id !== client.id) {
      return tokenError("invalid_grant", "The refresh token is not valid.");
    }
    // Read again inside the lock: a refresh of the same grant may have changed it meanwhile.
    return this.withFamilyLock(first.family_id, async () => {
      const row = await this.store.appAuth.lookup(tokenHash);
      if (!row || row.kind !== "refresh" || row.client_id !== client.id) {
        return tokenError("invalid_grant", "The refresh token is not valid.");
      }
      return this.refreshLocked(row, tokenHash);
    });
  }

  private async refreshLocked(
    row: DashboardAppTokenLookupRow,
    tokenHash: string,
  ): Promise<DashboardAppTokenResponse | DashboardAppTokenError> {
    if (row.revoked) {
      return tokenError(
        "invalid_grant",
        "This sign-in was revoked; sign in again.",
      );
    }
    if (row.superseded) {
      // Only whoever received this token can present it, and the app that retried never did.
      await this.store.appAuth.revokeFamily(row.family_id, "refresh_conflict");
      logger.error(
        "[Dashboard] a refresh token replaced after a retried refresh was presented; grant revoked",
      );
      return tokenError(
        "invalid_grant",
        "The refresh token was already used; this sign-in is revoked. Sign in again.",
      );
    }
    if (row.rotated) {
      const verdict = await this.retryVerdict(row, tokenHash);
      if (verdict === "retry") {
        const admitted = await this.admitUser(row.user_id);
        if (isDashboardAppTokenError(admitted)) {
          await this.store.appAuth.revokeFamily(row.family_id, "not_allowed");
          return admitted;
        }
        await this.store.appAuth.supersedeReplacements(
          row.family_id,
          tokenHash,
        );
        await this.store.appAuth.touchFamily(row.family_id);
        logger.info(
          `[Dashboard] app refresh retried after a lost answer (${Math.round(Number(row.rotated_age_s))} s after its rotation); reissued`,
        );
        return this.mintPair(row.family_id, admitted);
      }
      if (verdict === "expired") {
        return tokenError(
          "invalid_grant",
          "The refresh token expired; sign in again.",
        );
      }
      await this.store.appAuth.revokeFamily(
        row.family_id,
        verdict === "limit" ? "refresh_retry_limit" : "refresh_reused",
      );
      logger.warn(
        "[Dashboard] a rotated app refresh token was presented again; grant revoked",
      );
      return tokenError(
        "invalid_grant",
        "The refresh token was already used; this sign-in is revoked. Sign in again.",
      );
    }
    if (!(await this.store.appAuth.markRotated(tokenHash))) {
      await this.store.appAuth.revokeFamily(row.family_id, "refresh_reused");
      logger.warn(
        "[Dashboard] a rotated app refresh token was presented again; grant revoked",
      );
      return tokenError(
        "invalid_grant",
        "The refresh token was already used; this sign-in is revoked. Sign in again.",
      );
    }
    if (row.expired) {
      return tokenError(
        "invalid_grant",
        "The refresh token expired; sign in again.",
      );
    }
    const admitted = await this.admitUser(row.user_id);
    if (isDashboardAppTokenError(admitted)) {
      await this.store.appAuth.revokeFamily(row.family_id, "not_allowed");
      return admitted;
    }
    await this.store.appAuth.touchFamily(row.family_id);
    await this.store.appAuth
      .retireForks(row.family_id, tokenHash)
      .catch(() => undefined);
    return this.mintPair(row.family_id, admitted);
  }

  /**
   * Retire duplicate sign-ins and delete dead token rows. Never throws: a
   * failed pass is logged and the next one tries again.
   */
  async housekeeping(): Promise<DashboardAppHousekeeping | null> {
    try {
      const done = await this.store.appAuth.housekeeping();
      if (done.superseded + done.deletedFamilies > 0) {
        logger.info(
          `[Dashboard] app sign-in housekeeping: ${done.superseded} superseded, ${done.deletedFamilies} dead sign-in(s) and ${done.deletedTokens} expired token(s) deleted`,
        );
      }
      return done;
    } catch (error) {
      logger.warn(
        `[Dashboard] app sign-in housekeeping failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * A rotated refresh token presented again: `retry` when the app most likely
   * never got the answer (within the window, the replacement never used and
   * its access row still there to prove it), `expired` when the token ran
   * out (refused, the grant kept), `limit` past the daily reissues, otherwise
   * `reuse`. Only the newest rotated token can qualify: an older one's
   * replacement is itself a rotated, so used, refresh token.
   */
  private async retryVerdict(
    row: DashboardAppTokenLookupRow,
    tokenHash: string,
  ): Promise<"retry" | "expired" | "limit" | "reuse"> {
    const age =
      row.rotated_age_s === null ? Number.NaN : Number(row.rotated_age_s);
    if (!(age >= 0 && age < APP_REFRESH_RETRY_WINDOW_SECONDS)) {
      return "reuse";
    }
    const replacement = await this.store.appAuth.replacementState(
      row.family_id,
      tokenHash,
    );
    if (replacement.used || !replacement.accessKept) {
      return "reuse";
    }
    if (row.expired) {
      return "expired";
    }
    if (
      (await this.store.appAuth.recentReissues(row.family_id)) >=
      APP_REFRESH_REISSUES_PER_DAY
    ) {
      return "limit";
    }
    return "retry";
  }

  /** Runs `task` once no other refresh of `familyId` is running in this process. */
  private async withFamilyLock<T>(
    familyId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.familyLocks.get(familyId) ?? Promise.resolve();
    let release = (): void => undefined;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => mine);
    this.familyLocks.set(familyId, tail);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.familyLocks.get(familyId) === tail) {
        this.familyLocks.delete(familyId);
      }
    }
  }

  /**
   * The person an access token stands for, `disabled` when an operator
   * switched them off, or `null` (unknown, expired, revoked or forged).
   */
  async resolveAccessToken(
    token: string,
  ): Promise<DashboardAppTokenIdentity | "disabled" | null> {
    if (!this.userIdOf(token)) {
      return null;
    }
    const row = await this.store.appAuth.lookup(hashToken(token));
    if (!row || row.kind !== "access" || row.expired || row.revoked) {
      return null;
    }
    if (row.disabled === true) {
      return "disabled";
    }
    if (!row.used) {
      // Awaited (once per token): a refresh retried right after must see it.
      await this.store.appAuth
        .markUsed(hashToken(token))
        .catch(() => undefined);
    }
    if (Number(row.last_used_age_s) >= TOUCH_INTERVAL_SECONDS) {
      void this.store.appAuth.touchFamily(row.family_id).catch(() => undefined);
    }
    return {
      user: {
        id: row.user_id,
        email: row.email,
        name: row.name || row.email,
        operator: this.isOperator(row.email),
      },
      familyId: row.family_id,
      clientId: row.client_id,
    };
  }

  /**
   * The user id an access token was minted for, from its signature alone, or
   * `null`. Says nothing about whether the token is still valid; the rate
   * limiter uses it to count per user without a database read.
   */
  userIdOf(token: string): string | null {
    return appAccessTokenUserId(this.tokenKey, token);
  }

  /**
   * Revoke a grant. With a refresh token (RFC 7009 style): its own family.
   * With a grant id: that grant, if it is `userId`'s.
   */
  async revoke(options: {
    userId: string;
    grantId?: string;
    refreshToken?: string;
  }): Promise<boolean> {
    if (options.refreshToken) {
      const row = await this.store.appAuth.lookup(
        hashToken(options.refreshToken),
      );
      if (!row || row.user_id !== options.userId) {
        return false;
      }
      return this.store.appAuth.revokeFamily(
        row.family_id,
        "revoked",
        options.userId,
      );
    }
    if (options.grantId && /^[0-9a-f-]{36}$/i.test(options.grantId)) {
      return this.store.appAuth.revokeFamily(
        options.grantId,
        "revoked",
        options.userId,
      );
    }
    return false;
  }

  /** The user's live grants, for the Settings list. */
  async grants(userId?: string): Promise<DashboardAppGrant[]> {
    const rows = await this.store.appAuth.activeFamilies(userId);
    return rows.map((row) => this.toGrant(row));
  }

  async grant(familyId: string): Promise<DashboardAppGrant | null> {
    const row = await this.store.appAuth.getFamily(familyId);
    return row ? this.toGrant(row) : null;
  }

  toGrant(row: DashboardAppFamilyRow): DashboardAppGrant {
    return {
      id: row.id,
      clientId: row.client_id,
      clientName: this.client(row.client_id)?.name ?? row.client_id,
      ...(row.device_name ? { deviceName: row.device_name } : {}),
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      refreshExpiresAt: row.refresh_expires_at ?? row.last_used_at,
    };
  }

  /** The user as the token response names them, when the allowlist and the disabled switch still admit them. */
  private async admitUser(
    userId: string,
  ): Promise<
    { id: string; email: string; name: string } | DashboardAppTokenError
  > {
    const user = await this.store.users.get(userId);
    if (!user) {
      return tokenError("invalid_grant", "The user no longer exists.");
    }
    if (user.disabled) {
      return tokenError(
        "access_denied",
        "This account is disabled on this server.",
        403,
      );
    }
    const decision = decideAllowlist(
      { email: user.email, ...(user.hd ? { hd: user.hd } : {}) },
      this.config,
    );
    if (!decision.allowed) {
      return tokenError(
        "access_denied",
        "This account is not allowed on this server any more.",
        403,
      );
    }
    return { id: user.id, email: user.email, name: user.name || user.email };
  }

  private async mintPair(
    familyId: string,
    user: { id: string; email: string; name: string },
  ): Promise<DashboardAppTokenResponse> {
    const access = signValue(
      this.tokenKey,
      `${ACCESS_PREFIX}${Buffer.from(user.id, "utf8").toString("base64url")}~${randomToken(32)}`,
    );
    const refresh = `${REFRESH_PREFIX}${randomToken(32)}`;
    await this.store.appAuth.addToken({
      tokenHash: hashToken(access),
      familyId,
      kind: "access",
      ttlSeconds: APP_ACCESS_TOKEN_TTL_SECONDS,
    });
    await this.store.appAuth.addToken({
      tokenHash: hashToken(refresh),
      familyId,
      kind: "refresh",
      ttlSeconds: APP_REFRESH_TOKEN_TTL_SECONDS,
    });
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: APP_ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refresh,
      refresh_expires_in: APP_REFRESH_TOKEN_TTL_SECONDS,
      user,
    };
  }
}
