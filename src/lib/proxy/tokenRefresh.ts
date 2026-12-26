import { logger } from "../utils/logger.js";
import { tokenStore } from "../auth/tokenStore.js";
import {
  ANTHROPIC_TOKEN_URL,
  ANTHROPIC_TOKEN_URL_FALLBACK,
  CLAUDE_CLI_USER_AGENT,
  CLAUDE_CODE_CLIENT_ID,
} from "../auth/anthropicOAuth.js";
import { writeJsonSnapshotAtomically } from "./snapshotPersistence.js";
import { withTimeout } from "../utils/async/withTimeout.js";
import { redactUrlForError } from "../utils/logSanitize.js";
import { fetchProxyAware } from "./proxyFetch.js";
import type {
  RefreshableAccount,
  RefreshResult,
  SharedRefreshResult,
  StoredOAuthTokens,
  TokenPersistTarget,
} from "../types/index.js";

const BUFFER_MS = 5 * 60 * 1000;
/** The background sweep runs every 30s and refreshes this far ahead, so a
 *  token is normally renewed long before a live request would have to. */
const BACKGROUND_REFRESH_BUFFER_MS = 10 * 60 * 1000;
/** A request refreshes inline only this close to expiry, i.e. when the sweep
 *  has not managed to, so the refresh round trip stays off the hot path. */
const INLINE_REFRESH_BUFFER_MS = 2 * 60 * 1000;
const SUCCESS_CACHE_MS = 60_000;
// Bound the best-effort persisted-credential reconciliation read so a hung or
// slow token-store decrypt can never stall (or abort) a live token refresh.
const PEEK_TOKENS_TIMEOUT_MS = 2_000;

const refreshesInFlight = new Map<string, Promise<SharedRefreshResult>>();
// Both the old and rotated grant can point to this promise. Retain its input
// only until the promise leaves the bounded success cache.
const submitted = new WeakMap<
  Promise<SharedRefreshResult>,
  RefreshableAccount
>();

function sameGeneration(
  a: RefreshableAccount,
  b: Pick<RefreshableAccount, "token" | "refreshToken" | "expiresAt">,
): boolean {
  return (
    a.token === b.token &&
    a.refreshToken === b.refreshToken &&
    a.expiresAt === b.expiresAt
  );
}

/**
 * An upstream refresh error body is logged for diagnosis, never verbatim: a
 * token endpoint can echo the grant it rejected, and anything that looks like
 * a credential is masked before the line is written.
 */
export function redactRefreshErrorBody(body: string): string {
  return body
    .replace(
      /("?(?:access_token|refresh_token|id_token|client_secret|code)"?\s*[:=]\s*"?)[^",\s]+/gi,
      "$1[REDACTED]",
    )
    .replace(/\bsk-ant-[A-Za-z0-9_-]+/g, "sk-ant-[REDACTED]")
    .replace(/\b[A-Za-z0-9_-]{64,}\b/g, "[REDACTED]")
    .slice(0, 300);
}

function expiresWithin(account: RefreshableAccount, bufferMs: number): boolean {
  return !!(
    account.expiresAt &&
    account.expiresAt <= Date.now() + bufferMs &&
    account.refreshToken
  );
}

export function needsRefresh(account: RefreshableAccount): boolean {
  return expiresWithin(account, BUFFER_MS);
}

export function needsBackgroundRefresh(account: RefreshableAccount): boolean {
  return expiresWithin(account, BACKGROUND_REFRESH_BUFFER_MS);
}

export function needsInlineRefresh(account: RefreshableAccount): boolean {
  return expiresWithin(account, INLINE_REFRESH_BUFFER_MS);
}

const REJECTED_GRANTS = new Set([
  "invalid_grant",
  "refresh_token_expired",
  "refresh_token_reused",
  "refresh_token_invalidated",
]);

/** Parse before truncating the diagnostic. A gateway error alone is not evidence of revocation. */
function rejectedGrant(status: number, raw: string): string | undefined {
  if (status < 400 || status >= 500) {
    return undefined;
  }
  try {
    const body: unknown = JSON.parse(raw);
    if (!body || typeof body !== "object" || !("error" in body)) {
      return undefined;
    }
    const error = body.error;
    const codes =
      error && typeof error === "object"
        ? [
            "code" in error ? error.code : undefined,
            "type" in error ? error.type : undefined,
          ]
        : [error];
    return codes.find(
      (code): code is string =>
        typeof code === "string" && REJECTED_GRANTS.has(code),
    );
  } catch {
    return undefined;
  }
}

export function isPermanentRefreshFailure(result: RefreshResult): boolean {
  return !result.success && result.rejectedGrant !== undefined;
}

async function performTokenRefresh(
  account: RefreshableAccount,
): Promise<RefreshResult> {
  if (!account.refreshToken) {
    return { success: false, error: "No refresh token available" };
  }

  // OAuth 2.0 token endpoints require an `application/x-www-form-urlencoded`
  // request body (RFC 6749 §6); a JSON body is nonstandard for this grant and
  // is rejected by RFC-compliant endpoints. Mirror the interactive auth flow
  // in `anthropicOAuth.ts::_refreshAccessToken`.
  const requestBody = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: account.refreshToken,
    client_id: CLAUDE_CODE_CLIENT_ID,
  }).toString();

  const headers = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "User-Agent": CLAUDE_CLI_USER_AGENT,
  };

  const urls = [ANTHROPIC_TOKEN_URL, ANTHROPIC_TOKEN_URL_FALLBACK];

  for (const url of urls) {
    try {
      const resp = await fetchProxyAware(url, {
        method: "POST",
        headers,
        body: requestBody,
        signal: AbortSignal.timeout(10_000),
      });

      if (!resp.ok) {
        const errorBody = await resp.text();
        const rejection = rejectedGrant(resp.status, errorBody);
        const diagnostic = rejection ?? redactRefreshErrorBody(errorBody);
        logger.warn(
          `[token-refresh] failed for ${account.label} at ${redactUrlForError(url)}`,
          {
            status: resp.status,
            error: diagnostic,
          },
        );
        const failure = {
          success: false,
          rejectedGrant: rejection,
          error: diagnostic,
          status: resp.status,
        } satisfies RefreshResult;
        if (isPermanentRefreshFailure(failure)) {
          return failure;
        }
        // If primary URL returned a non-ok status, try fallback.
        if (url === ANTHROPIC_TOKEN_URL) {
          continue;
        }
        return failure;
      }

      const data = (await resp.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (typeof data.access_token !== "string" || !data.access_token.trim()) {
        return {
          success: false,
          error: "Token response is missing an access token",
        };
      }
      account.token = data.access_token;
      account.expiresAt =
        data.expires_in !== undefined
          ? Date.now() + data.expires_in * 1000
          : Date.now() + 55 * 60 * 1000;
      if (data.refresh_token) {
        account.refreshToken = data.refresh_token;
      }
      logger.debug(`[token-refresh] refreshed for ${account.label}`);
      return { success: true };
    } catch (e) {
      logger.warn(
        `[token-refresh] exception for ${account.label} at ${redactUrlForError(url)}`,
        {
          error: String(e),
        },
      );
      // If primary URL threw, try fallback
      if (url === ANTHROPIC_TOKEN_URL) {
        continue;
      }
      return { success: false, error: String(e) };
    }
  }

  return { success: false, error: "No refresh URLs available" };
}

/**
 * Serialize refreshes by refresh-token value. OAuth refresh tokens may rotate,
 * so concurrent refreshes with the same old token can make all but the first
 * request fail with invalid_grant. A short success cache covers callers that
 * loaded either the old token or the newly rotated token around persistence.
 */
export async function refreshToken(
  account: RefreshableAccount,
): Promise<RefreshResult> {
  if (!account.refreshToken) {
    return { success: false, error: "No refresh token available" };
  }

  const lockKey = account.refreshToken;
  let sharedPromise = refreshesInFlight.get(lockKey);
  if (!sharedPromise) {
    const refreshAccount: RefreshableAccount = { ...account };
    const createdPromise = performTokenRefresh(refreshAccount).then(
      (result) => {
        const shared = {
          result,
          token: refreshAccount.token,
          refreshToken: refreshAccount.refreshToken,
          expiresAt: refreshAccount.expiresAt,
        };
        if (result.success) {
          const cachedKeys = new Set([lockKey]);
          const rotatedKey = refreshAccount.refreshToken;
          if (
            rotatedKey &&
            rotatedKey !== lockKey &&
            !refreshesInFlight.has(rotatedKey)
          ) {
            refreshesInFlight.set(rotatedKey, createdPromise);
            cachedKeys.add(rotatedKey);
          }
          const timer = setTimeout(() => {
            for (const key of cachedKeys) {
              if (refreshesInFlight.get(key) === createdPromise) {
                refreshesInFlight.delete(key);
              }
            }
          }, SUCCESS_CACHE_MS);
          timer.unref?.();
        } else if (refreshesInFlight.get(lockKey) === createdPromise) {
          refreshesInFlight.delete(lockKey);
        }
        return shared;
      },
      (error) => {
        if (refreshesInFlight.get(lockKey) === createdPromise) {
          refreshesInFlight.delete(lockKey);
        }
        throw error;
      },
    );
    submitted.set(createdPromise, { ...account });
    refreshesInFlight.set(lockKey, createdPromise);
    sharedPromise = createdPromise;
  }

  const shared = await sharedPromise;
  const original = submitted.get(sharedPromise);
  // Another login may retain its grant while replacing the access token.
  // Never replay a result (including a rejection) for that different generation.
  if (
    original &&
    !sameGeneration(account, original) &&
    !(shared.result.success && sameGeneration(account, shared))
  ) {
    if (refreshesInFlight.get(lockKey) === sharedPromise) {
      refreshesInFlight.delete(lockKey);
    }
    return refreshToken(account);
  }
  if (shared.result.success) {
    account.token = shared.token;
    account.refreshToken = shared.refreshToken;
    account.expiresAt = shared.expiresAt;
  }
  return shared.result;
}

async function reloadPersistedTokenStoreAccount(
  account: RefreshableAccount,
  target: TokenPersistTarget | undefined,
): Promise<boolean> {
  if (!target || typeof target === "string" || !("providerKey" in target)) {
    return false;
  }
  // Best-effort, bounded reconciliation: this only adopts a newer persisted
  // credential generation if one exists. A decryption/IO failure — or a hung
  // read — must NOT abort the caller, which can still refresh with the
  // already-loaded token. Swallow the failure and treat it as "no newer
  // persisted generation found" so refresh proceeds instead of the account
  // being spuriously disabled.
  let stored: StoredOAuthTokens | null;
  try {
    stored = await withTimeout(
      tokenStore.peekTokens(target.providerKey),
      PEEK_TOKENS_TIMEOUT_MS,
      "[token-refresh] peekTokens reconciliation timed out",
    );
  } catch (err) {
    logger.debug(
      "[token-refresh] skipping persisted-state reconciliation (peek failed)",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return false;
  }
  if (
    !stored ||
    // An expired replacement can still be the only valid source of the next grant.
    (!usable(stored) &&
      !(
        stored.tokenType === "Bearer" &&
        Number.isFinite(stored.expiresAt) &&
        stored.expiresAt <= Date.now() &&
        typeof stored.refreshToken === "string" &&
        stored.refreshToken.trim()
      )) ||
    stored.expiresAt <= (account.expiresAt ?? 0) ||
    (stored.accessToken === account.token &&
      stored.refreshToken === account.refreshToken &&
      stored.expiresAt === account.expiresAt)
  ) {
    return false;
  }
  // A peek can return a disabled account. Check the same generation before
  // borrowing it, including when a failed refresh races another writer.
  try {
    const inventory = await withTimeout(
      tokenStore.getProviderSnapshot(),
      PEEK_TOKENS_TIMEOUT_MS,
      "Credential status reconciliation timed out",
    );
    const current = inventory[target.providerKey];
    if (
      !current ||
      current.disabled ||
      current.tokens.tokenType !== "Bearer" ||
      current.tokens.accessToken !== stored.accessToken ||
      current.tokens.refreshToken !== stored.refreshToken ||
      current.tokens.expiresAt !== stored.expiresAt
    ) {
      return false;
    }
  } catch {
    return false;
  }
  account.token = stored.accessToken;
  account.refreshToken = stored.refreshToken;
  account.expiresAt = stored.expiresAt;
  return true;
}

function usable(tokens: StoredOAuthTokens): boolean {
  return (
    tokens.tokenType === "Bearer" &&
    typeof tokens.accessToken === "string" &&
    tokens.accessToken.trim().length > 0 &&
    Number.isFinite(tokens.expiresAt) &&
    tokens.expiresAt > Date.now()
  );
}

/** A late save and winner adoption may both confirm the same operation. */
function onceRecovered(onSaved?: () => Promise<void>): () => Promise<void> {
  let cleanup: Promise<void> | undefined;
  return () => {
    cleanup ??= Promise.resolve()
      .then(onSaved)
      .catch(() => {
        logger.warn(
          "[token-refresh] credential confirmed but auth cooldown cleanup failed",
        );
      });
    return cleanup;
  };
}

/**
 * Refreshes against the latest persisted credential generation. Queued
 * requests can otherwise reject a rotated refresh token and disable a newer
 * login that was saved while they were waiting.
 */
export async function refreshTokenFromLatest(
  account: RefreshableAccount,
  target?: TokenPersistTarget,
  onSaved?: () => Promise<void>,
): Promise<RefreshResult> {
  const recovered = onceRecovered(onSaved);
  const providerKey =
    target && typeof target !== "string" && "providerKey" in target
      ? target.providerKey
      : undefined;
  const reloadedBeforeRefresh = await reloadPersistedTokenStoreAccount(
    account,
    target,
  );
  if (
    reloadedBeforeRefresh &&
    (account.expiresAt ?? 0) > Date.now() &&
    !needsRefresh(account)
  ) {
    await recovered();
    return { success: true };
  }

  // The compared generation must be the one sent, after reconciliation. Never
  // republish credentials that we only adopted from another writer.
  const expected: StoredOAuthTokens = {
    accessToken: account.token,
    expiresAt: account.expiresAt ?? 0,
    refreshToken: account.refreshToken,
    tokenType: "Bearer",
  };
  const rotated = { ...account };
  const result = await refreshToken(rotated);
  if (!result.success) {
    if (providerKey && (await adoptWinner(account, providerKey, expected))) {
      await recovered();
      return { success: true };
    }
    return result;
  }
  if (target && !(await persistTokens(target, rotated, expected, recovered))) {
    if (providerKey && (await adoptWinner(account, providerKey, expected))) {
      await recovered();
      return { success: true };
    }
    return {
      success: false,
      notPersisted: true,
      error: "Credential update could not be confirmed",
    };
  }
  account.token = rotated.token;
  account.refreshToken = rotated.refreshToken;
  account.expiresAt = rotated.expiresAt;
  return result;
}

/** After a lost write, use only a confirmed, enabled replacement. */
async function adoptWinner(
  account: RefreshableAccount,
  key: string,
  expected: StoredOAuthTokens,
): Promise<boolean> {
  try {
    const providers = await withTimeout(
      tokenStore.getProviderSnapshot(),
      PEEK_TOKENS_TIMEOUT_MS,
      "Credential reconciliation timed out",
    );
    const entry = providers[key];
    if (!entry || entry.disabled) {
      return false;
    }
    const winner = entry.tokens;
    if (
      !usable(winner) ||
      (winner.accessToken === expected.accessToken &&
        winner.refreshToken === expected.refreshToken &&
        winner.expiresAt === expected.expiresAt)
    ) {
      return false;
    }
    account.token = winner.accessToken;
    account.refreshToken = winner.refreshToken;
    account.expiresAt = winner.expiresAt;
    return true;
  } catch {
    return false;
  }
}

export function clearRefreshStateForTests(): void {
  refreshesInFlight.clear();
}

export async function persistTokens(
  target: TokenPersistTarget,
  account: RefreshableAccount,
  expected?: StoredOAuthTokens,
  onSaved?: () => Promise<void>,
): Promise<boolean> {
  if (typeof target !== "string" && "providerKey" in target) {
    return persistTokenStoreAccount(
      target.providerKey,
      account,
      expected,
      onSaved,
    );
  }

  const credPath = typeof target === "string" ? target : target.credPath;
  const saved = await persistLegacyCredentials(credPath, account, expected);
  if (saved) {
    await onceRecovered(onSaved)();
  }
  return saved;
}

async function persistLegacyCredentials(
  credPath: string,
  account: RefreshableAccount,
  expected?: StoredOAuthTokens,
): Promise<boolean> {
  try {
    const fs = await import("fs/promises");
    const existing = JSON.parse(await fs.readFile(credPath, "utf8"));
    if (
      expected &&
      (existing.oauth?.accessToken !== expected.accessToken ||
        existing.oauth?.refreshToken !== expected.refreshToken ||
        (existing.oauth?.expiresAt ?? 0) !== expected.expiresAt)
    ) {
      // A concurrent caller may have committed our shared rotation already.
      // Only an exact, still usable generation counts. Never overwrite a different login.
      const winner = existing.oauth;
      return (
        !!winner &&
        !existing.disabled &&
        !winner.disabled &&
        typeof account.token === "string" &&
        account.token.trim().length > 0 &&
        winner.accessToken === account.token &&
        winner.refreshToken === account.refreshToken &&
        Number.isFinite(winner.expiresAt) &&
        winner.expiresAt > Date.now() &&
        winner.expiresAt === account.expiresAt
      );
    }
    existing.oauth = {
      ...existing.oauth,
      accessToken: account.token,
      expiresAt: account.expiresAt,
      refreshToken: account.refreshToken,
    };
    existing.updatedAt = Date.now();
    await writeJsonSnapshotAtomically(credPath, existing, 0o600);
    return true;
  } catch (err) {
    logger.warn("[token-refresh] Failed to persist legacy credentials", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

async function persistTokenStoreAccount(
  providerKey: string,
  account: RefreshableAccount,
  expected?: StoredOAuthTokens,
  onSaved?: () => Promise<void>,
): Promise<boolean> {
  try {
    const existing = await withTimeout(
      tokenStore.peekTokens(providerKey),
      PEEK_TOKENS_TIMEOUT_MS,
      "[token-refresh] peekTokens for persistence timed out",
    );
    const merged: StoredOAuthTokens = {
      accessToken: account.token,
      refreshToken: account.refreshToken ?? existing?.refreshToken,
      expiresAt:
        account.expiresAt ?? existing?.expiresAt ?? Date.now() + 55 * 60 * 1000,
      tokenType: existing?.tokenType ?? "Bearer",
      ...(existing?.scope ? { scope: existing.scope } : {}),
    };
    if (expected) {
      // The timeout only bounds our wait. A delayed write can still commit under the lock.
      const pending = tokenStore.saveTokensIf(
        providerKey,
        merged,
        (providers) => {
          const entry = providers[providerKey];
          return (
            !!entry &&
            !entry.disabled &&
            entry.tokens.accessToken === expected.accessToken &&
            entry.tokens.refreshToken === expected.refreshToken &&
            entry.tokens.expiresAt === expected.expiresAt
          );
        },
      );
      return await withTimeout(
        pending.then(async (saved) => {
          if (saved) {
            await onceRecovered(onSaved)();
          }
          return saved;
        }),
        PEEK_TOKENS_TIMEOUT_MS,
        "[token-refresh] conditional save timed out",
      );
    }
    await withTimeout(
      tokenStore.saveTokens(providerKey, merged),
      PEEK_TOKENS_TIMEOUT_MS,
      "[token-refresh] saveTokens timed out",
    );
    return true;
  } catch (err) {
    logger.warn("[token-refresh] Failed to persist TokenStore credentials", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
