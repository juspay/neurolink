import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AccountCoolingReason,
  PersistedAccountCooldown,
  RuntimeAccountState,
} from "../types/index.js";
import { AsyncMutex } from "../utils/asyncMutex.js";
import { logger } from "../utils/logger.js";
import {
  ACCOUNT_COOLING_REASONS,
  MAX_COOLDOWN_MS_BY_REASON,
} from "./routingEvidence.js";
import { writeJsonSnapshotAtomically } from "./snapshotPersistence.js";

const COOLDOWN_FILE = "account-cooldowns.json";
const VALID_REASONS = new Set<AccountCoolingReason>(ACCOUNT_COOLING_REASONS);

let customCooldownFilePath: string | null = null;
let cacheLoaded = false;
let cacheLoadPromise: Promise<void> | null = null;
let memoryCache: Record<string, PersistedAccountCooldown> = {};
const mutationMutex = new AsyncMutex();

export function initAccountCooldown(cooldownFilePath: string): void {
  customCooldownFilePath = cooldownFilePath;
  cacheLoaded = false;
  cacheLoadPromise = null;
  memoryCache = {};
}

function getCooldownFilePath(): string {
  return customCooldownFilePath ?? join(homedir(), ".neurolink", COOLDOWN_FILE);
}

function isPersistedCooldown(
  value: unknown,
): value is PersistedAccountCooldown {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<PersistedAccountCooldown>;
  return (
    typeof candidate.coolingUntil === "number" &&
    Number.isFinite(candidate.coolingUntil) &&
    typeof candidate.updatedAt === "number" &&
    Number.isFinite(candidate.updatedAt) &&
    typeof candidate.reason === "string" &&
    VALID_REASONS.has(candidate.reason as AccountCoolingReason)
  );
}

/** Keep the longer deadline at the top level for older readers. */
function combine(
  current: PersistedAccountCooldown | undefined,
  next: PersistedAccountCooldown,
): PersistedAccountCooldown {
  const sameDomain = (value: PersistedAccountCooldown) =>
    (value.reason === "auth") === (next.reason === "auth");
  const prior =
    current && sameDomain(current) ? current : current?.otherCooldown;
  if (current && prior && prior.coolingUntil > next.coolingUntil) {
    return current;
  }
  const other =
    current && !sameDomain(current) ? current : current?.otherCooldown;
  if (!other || other.coolingUntil <= next.updatedAt) {
    return next;
  }
  const { reason, coolingUntil, updatedAt } = other;
  const retained = { reason, coolingUntil, updatedAt };
  return coolingUntil > next.coolingUntil
    ? { ...retained, otherCooldown: next }
    : { ...next, otherCooldown: retained };
}

export function restriction(state: RuntimeAccountState, auth: boolean) {
  if (
    state.coolingUntil &&
    state.coolingReason &&
    (state.coolingReason === "auth") === auth
  ) {
    return { coolingUntil: state.coolingUntil, reason: state.coolingReason };
  }
  const other = state.otherCooldown;
  return other && (other.reason === "auth") === auth ? other : undefined;
}

export function extendCooldown(
  state: RuntimeAccountState,
  coolingUntil: number,
  reason: AccountCoolingReason,
  now = Date.now(),
): boolean {
  const existing = restriction(state, reason === "auth");
  if (existing && existing.coolingUntil >= coolingUntil) {
    return false;
  }
  const current =
    state.coolingUntil && state.coolingReason
      ? {
          coolingUntil: state.coolingUntil,
          reason: state.coolingReason,
          updatedAt: now,
          otherCooldown: state.otherCooldown,
        }
      : undefined;
  const hold = combine(current, { coolingUntil, reason, updatedAt: now });
  state.coolingUntil = hold.coolingUntil;
  state.coolingReason = hold.reason;
  state.otherCooldown = hold.otherCooldown;
  return true;
}

export function restoreCooldown(
  state: RuntimeAccountState,
  disk: PersistedAccountCooldown | undefined,
  now: number,
) {
  for (const block of [disk, disk?.otherCooldown]) {
    if (block && block.coolingUntil > now) {
      extendCooldown(state, block.coolingUntil, block.reason, now);
    }
  }
}

export function releaseCooldown(
  state: RuntimeAccountState,
  reason: AccountCoolingReason,
  now = Date.now(),
) {
  if (state.coolingReason === reason) {
    const remaining = state.otherCooldown;
    const active =
      remaining && remaining.coolingUntil > now ? remaining : undefined;
    state.coolingReason = active?.reason;
    state.coolingUntil = active?.coolingUntil;
    state.otherCooldown = undefined;
  } else if (state.otherCooldown?.reason === reason) {
    state.otherCooldown = undefined;
  }
}

function sanitizePair(key: string, entry: PersistedAccountCooldown) {
  const { otherCooldown, ...primary } = entry;
  const main = sanitizePersistedCooldown(key, primary);
  if (
    !isPersistedCooldown(otherCooldown) ||
    (main.reason === "auth") === (otherCooldown.reason === "auth")
  ) {
    return main;
  }
  const { coolingUntil, reason, updatedAt } = otherCooldown;
  const second = sanitizePersistedCooldown(key, {
    coolingUntil,
    reason,
    updatedAt,
  });
  return main.coolingUntil >= second.coolingUntil
    ? { ...main, otherCooldown: second }
    : { ...second, otherCooldown: main };
}

/**
 * Cap a persisted cooldown at what its reason can plausibly mean, measured from
 * when it was written.
 *
 * Entries written before per-reason ceilings existed can hold a wildly
 * out-of-range wait — a "session" cooldown running for days, from a single stale
 * reset timestamp. Clamping on load heals those without operator action.
 * Clamping rather than dropping keeps a legitimate long weekly cooldown intact.
 */
function sanitizePersistedCooldown(
  accountKey: string,
  entry: PersistedAccountCooldown,
): PersistedAccountCooldown {
  const ceiling = MAX_COOLDOWN_MS_BY_REASON[entry.reason];
  if (ceiling === undefined) {
    return entry;
  }
  const latest = entry.updatedAt + ceiling;
  if (entry.coolingUntil <= latest) {
    return entry;
  }
  // Announce it: an account silently parked far beyond what its reason can mean
  // is exactly the condition that is hard to diagnose from the outside, and this
  // runs once per process so it cannot become noise.
  const hours = (ms: number): string => (ms / 3_600_000).toFixed(1);
  logger.always(
    `[proxy] cooldown clamp: ${accountKey} ${entry.reason} entry healed from ` +
      `${hours(entry.coolingUntil - entry.updatedAt)}h to ` +
      `${hours(ceiling)}h — the stored wait exceeded what "${entry.reason}" can mean`,
  );
  return { ...entry, coolingUntil: latest };
}

/**
 * Read the cooldown file as it is now. A missing file is empty; any other
 * failure (unreadable, corrupt) returns `fallback`, so a write never discards
 * entries just because one read failed.
 */
async function readCooldownsFromDisk(
  fallback: Record<string, PersistedAccountCooldown>,
): Promise<Record<string, PersistedAccountCooldown>> {
  try {
    const parsed = JSON.parse(
      await readFile(getCooldownFilePath(), "utf8"),
    ) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(parsed)
        .filter((entry): entry is [string, PersistedAccountCooldown] =>
          isPersistedCooldown(entry[1]),
        )
        .map(([key, entry]) => [key, sanitizePair(key, entry)]),
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : fallback;
  }
}

async function ensureAccountCooldownsLoaded(): Promise<void> {
  if (!cacheLoaded) {
    if (!cacheLoadPromise) {
      cacheLoadPromise = (async () => {
        memoryCache = await readCooldownsFromDisk({});
        cacheLoaded = true;
      })().finally(() => {
        cacheLoadPromise = null;
      });
    }
    await cacheLoadPromise;
  }
}

export async function loadAccountCooldowns(): Promise<
  Record<string, PersistedAccountCooldown>
> {
  await ensureAccountCooldownsLoaded();
  return mutationMutex.runExclusive(async () => ({ ...memoryCache }));
}

export async function saveAccountCooldown(
  accountKey: string,
  coolingUntil: number,
  reason: AccountCoolingReason,
): Promise<void> {
  await mutationMutex.runExclusive(async () => {
    await ensureAccountCooldownsLoaded();
    // Another worker (a draining one during a rolling restart) may have written
    // the file since this one loaded it, so the change folds onto the file as
    // it is now rather than onto this worker's copy. Best-effort: the mutex is
    // per process, so two workers writing within the same few ms can still
    // lose one update.
    const onDisk = await readCooldownsFromDisk(memoryCache);
    memoryCache = onDisk;
    const current = onDisk[accountKey];
    const merged = combine(current, {
      coolingUntil,
      reason,
      updatedAt: Date.now(),
    });
    if (merged === current) {
      return;
    }
    memoryCache = { ...onDisk, [accountKey]: merged };
    await writeJsonSnapshotAtomically(getCooldownFilePath(), memoryCache);
  });
}

export async function clearAccountCooldown(
  accountKey: string,
  expectedCoolingUntil?: number,
  expectedReason?: AccountCoolingReason,
): Promise<void> {
  await mutationMutex.runExclusive(async () => {
    await ensureAccountCooldownsLoaded();
    // Compare against the file, not this worker's copy: another worker may
    // have extended this cooldown since, and that one must survive. Same
    // best-effort limit as saveAccountCooldown: no cross-process lock.
    const onDisk = await readCooldownsFromDisk(memoryCache);
    memoryCache = onDisk;
    const current = onDisk[accountKey];
    if (!current) {
      return;
    }
    const matches = (block: PersistedAccountCooldown) =>
      (expectedReason === undefined || block.reason === expectedReason) &&
      (expectedCoolingUntil === undefined ||
        block.coolingUntil === expectedCoolingUntil);
    const { otherCooldown, ...primary } = current;
    const next = { ...onDisk };
    if (matches(primary)) {
      if (
        (expectedReason || expectedCoolingUntil !== undefined) &&
        otherCooldown &&
        otherCooldown.coolingUntil > Date.now()
      ) {
        next[accountKey] = otherCooldown;
      } else {
        delete next[accountKey];
      }
    } else if (otherCooldown && matches(otherCooldown)) {
      next[accountKey] = primary;
    } else {
      return;
    }
    memoryCache = next;
    await writeJsonSnapshotAtomically(getCooldownFilePath(), memoryCache);
  });
}
