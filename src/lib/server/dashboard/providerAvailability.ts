/**
 * Which providers a recent dashboard call found unusable, per credential
 * identity. A key whose budget or quota is spent, or that the provider
 * refused, keeps refusing for a while; the pickers stop offering it for ten
 * minutes with the reason, instead of letting every user find out by sending
 * a message. A successful call on the same credentials clears it at once.
 *
 * An identity is a digest of the provider, the base URL and the key, so two
 * users on the house key share one entry, and a user's own key has its own.
 * Nothing here blocks a call: it only changes what the pickers offer.
 */

import { createHash } from "node:crypto";
import type { DashboardProviderRefusal } from "../../types/index.js";
import {
  MODEL_UNAVAILABLE_CODE,
  QUOTA_EXCEEDED_CODE,
} from "../utils/clientError.js";

const REFUSAL_TTL_MS = 10 * 60_000;
const MAX_ENTRIES = 1_000;

/** The client-facing codes that say the credentials, not the request, are the problem. */
const LATCHING_CODES: ReadonlyMap<string, string> = new Map([
  [
    QUOTA_EXCEEDED_CODE,
    "this key has no budget or quota left; the provider refused the last call",
  ],
  ["PROVIDER_NOT_CONFIGURED", "the provider refused this key on the last call"],
]);

const REFUSALS = new Map<string, DashboardProviderRefusal>();

/** A stable, non-reversible name for the credentials a call to `provider` uses. */
export function credentialIdentity(
  provider: string,
  credentials: { baseURL?: string; apiKey?: string },
): string {
  return createHash("sha256")
    .update(provider)
    .update("\u0000")
    .update(credentials.baseURL ?? "")
    .update("\u0000")
    .update(credentials.apiKey ?? "")
    .digest("hex")
    .slice(0, 32);
}

/** The refusal on record for this identity, or `undefined` when there is none (or it expired). */
export function refusalOf(
  identity: string,
): DashboardProviderRefusal | undefined {
  const refusal = REFUSALS.get(identity);
  if (!refusal) {
    return undefined;
  }
  if (refusal.until <= Date.now()) {
    REFUSALS.delete(identity);
    return undefined;
  }
  return refusal;
}

/**
 * Record how a call on `identity` ended: a success clears any refusal, a
 * spent budget or a refused key is remembered for ten minutes, and anything
 * else (a refused model, a timeout) says nothing about the credentials.
 */
export function recordCallOutcome(
  identity: string,
  outcome: { ok: true } | { ok: false; code: string },
): void {
  if (outcome.ok) {
    REFUSALS.delete(identity);
    return;
  }
  if (outcome.code === MODEL_UNAVAILABLE_CODE) {
    return;
  }
  const reason = LATCHING_CODES.get(outcome.code);
  if (!reason) {
    return;
  }
  if (REFUSALS.size >= MAX_ENTRIES && !REFUSALS.has(identity)) {
    const oldest = REFUSALS.keys().next().value;
    if (oldest !== undefined) {
      REFUSALS.delete(oldest);
    }
  }
  REFUSALS.set(identity, {
    code: outcome.code,
    reason,
    until: Date.now() + REFUSAL_TTL_MS,
  });
}
