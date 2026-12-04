/**
 * At most N requests in flight to one STT engine server, with live speech
 * served first.
 *
 * Some self-hosted engines answer one request at a time, so a short caption
 * pass can wait many seconds behind a multi-minute file. Without a gate the server sends them everything at once
 * and the engine serves whatever arrived first, so a whole-file pass stalls
 * every live caption and dictation behind it. With `maxConcurrent` set on the
 * endpoint, this process holds the overflow itself and releases live passes
 * before batch work. It cannot interrupt a request the engine is already
 * running: long files should reach a one-at-a-time engine as short pieces
 * (`chunking: "utterances"`), so the most a live pass waits is one piece.
 * With a limit above one, batch work never takes the last slot.
 *
 * One gate per base URL, shared by every named endpoint on that server
 * (several endpoint names may point at one machine with different models).
 */

const gates = new Map<string, EngineGate>();

/**
 * The gate for `baseUrl`. With a limit it is created (or its limit updated);
 * without one, the gate another endpoint on the same server set up is
 * returned, so every name on that server (and a per-call endpoint pointing at
 * it) shares the operator's limit; `undefined` when nobody configured one.
 */
export function engineGateFor(
  baseUrl: string,
  maxConcurrent: number | undefined,
): EngineGate | undefined {
  const key = baseUrl.replace(/\/+$/, "");
  if (
    maxConcurrent === undefined ||
    !Number.isFinite(maxConcurrent) ||
    maxConcurrent < 1
  ) {
    return gates.get(key);
  }
  const existing = gates.get(key);
  if (existing) {
    existing.setLimit(Math.floor(maxConcurrent));
    return existing;
  }
  const gate = new EngineGate(Math.floor(maxConcurrent));
  gates.set(key, gate);
  return gate;
}

export class EngineGate {
  /** Slots taken, including slots handed straight to a waiter. */
  private active = 0;
  /** Of those, batch work. */
  private activeBatch = 0;
  private readonly live: Array<() => void> = [];
  private readonly batch: Array<() => void> = [];

  constructor(private limit: number) {}

  /**
   * Batch work may hold every slot but one when there is more than one, so a
   * live pass always finds a free slot instead of waiting out a long file.
   */
  private get batchLimit(): number {
    return this.limit > 1 ? this.limit - 1 : 1;
  }

  setLimit(limit: number): void {
    this.limit = limit;
    this.dispatch();
  }

  /** Requests waiting, by priority. */
  get waiting(): { live: number; batch: number } {
    return { live: this.live.length, batch: this.batch.length };
  }

  /** Run `task` once a slot is free; live tasks are let through before batch ones. */
  async run<T>(priority: "live" | "batch", task: () => Promise<T>): Promise<T> {
    const isBatch = priority === "batch";
    if (this.canStart(isBatch)) {
      this.take(isBatch);
    } else {
      // The slot is taken for the waiter when it is let through: no gap for a newcomer.
      await new Promise<void>((resolve) =>
        (isBatch ? this.batch : this.live).push(resolve),
      );
    }
    try {
      return await task();
    } finally {
      this.active -= 1;
      if (isBatch) {
        this.activeBatch -= 1;
      }
      this.dispatch();
    }
  }

  private canStart(isBatch: boolean): boolean {
    return (
      this.active < this.limit &&
      (!isBatch || this.activeBatch < this.batchLimit)
    );
  }

  private take(isBatch: boolean): void {
    this.active += 1;
    if (isBatch) {
      this.activeBatch += 1;
    }
  }

  /** Let waiters through while slots allow: live first, then batch within its share. */
  private dispatch(): void {
    for (;;) {
      if (this.live.length > 0 && this.canStart(false)) {
        this.take(false);
        this.live.shift()?.();
        continue;
      }
      if (this.batch.length > 0 && this.canStart(true)) {
        this.take(true);
        this.batch.shift()?.();
        continue;
      }
      return;
    }
  }
}
