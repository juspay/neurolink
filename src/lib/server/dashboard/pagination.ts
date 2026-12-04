/**
 * Cursor pagination for the dashboard's list routes.
 *
 * A cursor is the sort key of the last item a page returned, base64url-encoded
 * JSON, so it is opaque to clients and stable while the list changes: the next
 * page starts strictly after that key in the list's own order. Every list
 * sorts on a total order (its key ends with an id), so a walk returns each
 * item exactly once with no gaps, even when items are added in front.
 */

import type { DashboardPage, DashboardPageKey } from "../../types/index.js";

export const DASHBOARD_PAGE_DEFAULT_LIMIT = 50;
export const DASHBOARD_PAGE_MAX_LIMIT = 200;

/** `?limit=`: a positive integer, capped at `max`; anything else is the default. */
export function parsePageLimit(
  raw: string | undefined,
  defaultLimit: number = DASHBOARD_PAGE_DEFAULT_LIMIT,
  max: number = DASHBOARD_PAGE_MAX_LIMIT,
): number {
  const value = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(value) || value < 1) {
    return Math.min(defaultLimit, max);
  }
  return Math.min(value, max);
}

export function encodeCursor(key: DashboardPageKey): string {
  return Buffer.from(JSON.stringify(key), "utf8").toString("base64url");
}

/**
 * The key a `?cursor=` names: `undefined` when there is none (the first page),
 * `null` when it cannot be read (the route answers 400).
 */
export function decodeCursor(
  raw: string | undefined,
): DashboardPageKey | undefined | null {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (raw.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    );
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.length <= 8 &&
      parsed.every(
        (part) =>
          (typeof part === "string" && part.length <= 512) ||
          (typeof part === "number" && Number.isFinite(part)),
      )
    ) {
      return parsed as DashboardPageKey;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Order of two keys under `directions` (one per element; missing ones are
 * ascending). Negative when `a` comes first.
 */
export function compareKeys(
  a: DashboardPageKey,
  b: DashboardPageKey,
  directions: ReadonlyArray<"asc" | "desc"> = [],
): number {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index++) {
    const left = a[index];
    const right = b[index];
    if (left === right) {
      continue;
    }
    if (left === undefined) {
      return -1;
    }
    if (right === undefined) {
      return 1;
    }
    let order: number;
    if (typeof left === "number" && typeof right === "number") {
      order = left - right;
    } else {
      const l = String(left);
      const r = String(right);
      order = l < r ? -1 : l > r ? 1 : 0;
    }
    if (order !== 0) {
      return directions[index] === "desc" ? -order : order;
    }
  }
  return 0;
}

/**
 * One page of `items`: sorted by `keyOf` under `directions`, starting after
 * `cursor`, at most `limit` long, with `nextCursor` when more remain.
 */
export function paginate<T>(
  items: readonly T[],
  keyOf: (item: T) => DashboardPageKey,
  directions: ReadonlyArray<"asc" | "desc">,
  limit: number,
  cursor: DashboardPageKey | undefined,
): DashboardPage<T> {
  const keyed = items.map((item) => ({ item, key: keyOf(item) }));
  keyed.sort((a, b) => compareKeys(a.key, b.key, directions));
  const start =
    cursor === undefined
      ? 0
      : (() => {
          const index = keyed.findIndex(
            (entry) => compareKeys(entry.key, cursor, directions) > 0,
          );
          return index === -1 ? keyed.length : index;
        })();
  const slice = keyed.slice(start, start + limit);
  const last = slice[slice.length - 1];
  return {
    items: slice.map((entry) => entry.item),
    ...(start + limit < keyed.length && last
      ? { nextCursor: encodeCursor(last.key) }
      : {}),
  };
}
