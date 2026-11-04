/**
 * Per-origin politeness for the web toolkit: a concurrency cap and a minimum
 * spacing between request starts, both keyed by URL origin. An origin's state
 * is dropped once nothing is queued or running for it.
 */

import pLimit from "p-limit";

/** Spacing timestamps kept before the expired ones are swept. */
const MAX_SPACING_ENTRIES = 500;

export class OriginLimiter {
  private readonly limits = new Map<string, ReturnType<typeof pLimit>>();
  private readonly inFlight = new Map<string, number>();
  private readonly nextStart = new Map<string, number>();

  constructor(
    private readonly concurrency: number,
    private readonly delayMs: number,
  ) {}

  async run<T>(url: string, task: () => Promise<T>): Promise<T> {
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return task();
    }
    let limit = this.limits.get(origin);
    if (!limit) {
      limit = pLimit(Math.max(1, this.concurrency));
      this.limits.set(origin, limit);
    }
    this.inFlight.set(origin, (this.inFlight.get(origin) ?? 0) + 1);
    try {
      return await limit(async () => {
        if (this.delayMs > 0) {
          const now = Date.now();
          const at = Math.max(now, this.nextStart.get(origin) ?? 0);
          this.nextStart.set(origin, at + this.delayMs);
          if (this.nextStart.size > MAX_SPACING_ENTRIES) {
            for (const [key, due] of this.nextStart) {
              if (due <= now) {
                this.nextStart.delete(key);
              }
            }
          }
          if (at > now) {
            await new Promise((resolve) => setTimeout(resolve, at - now));
          }
        }
        return task();
      });
    } finally {
      const remaining = (this.inFlight.get(origin) ?? 1) - 1;
      if (remaining > 0) {
        this.inFlight.set(origin, remaining);
      } else {
        this.inFlight.delete(origin);
        this.limits.delete(origin);
        if ((this.nextStart.get(origin) ?? 0) <= Date.now()) {
          this.nextStart.delete(origin);
        }
      }
    }
  }
}
