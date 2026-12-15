import { createHash } from "node:crypto";

// Share discoveries across equivalent clients without retaining credentials.
export function discoveryScope(
  url: string,
  headers: Record<string, string>,
): string {
  return createHash("sha256")
    .update(JSON.stringify([url, headers]))
    .digest("hex");
}

export function createRosterCache() {
  const entries = new Map<
    string,
    { models: string[]; time: number; expires: number }
  >();
  return {
    get(scope: string, now: number) {
      const entry = entries.get(scope);
      return entry?.models.length && now < entry.expires ? entry : undefined;
    },
    set(scope: string, models: string[], time: number, duration: number) {
      for (const [key, entry] of entries) {
        if (entry.expires <= time) {
          entries.delete(key);
        }
      }
      entries.set(scope, { models, time, expires: time + duration });
    },
    clear() {
      entries.clear();
    },
  };
}
