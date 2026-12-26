/**
 * At most N requests in flight to one STT engine server, with live speech
 * served first.
 *
 * Some self-hosted engines answer a fixed number of requests at a time.
 * Without a gate every request is sent at once and the engine serves
 * whatever arrived first, so one whole-file pass stalls every live caption
 * behind it. With `maxConcurrent` set on an endpoint, this process holds the
 * overflow itself and releases live passes before file work. It cannot
 * interrupt a request the engine is already running: long files should
 * reach a one-at-a-time engine as short pieces (`chunking: "utterances"`),
 * so the most a live pass waits is one piece. With a limit above one, file
 * work never takes the last slot.
 *
 * One gate per base URL for the whole process: every endpoint name and
 * every `NeuroLink` instance that points at a server shares its limit, since
 * the limit is the server's and a host may build an instance per call. When
 * endpoints give the same server different limits, the lowest holds: a
 * server one endpoint says takes one request at a time must not be sent four
 * because another endpoint said four.
 *
 * @module voice/engineGate
 */

const gates = new Map<string, EngineGate>();

function gateKey(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/u, "").toLowerCase();
}

/**
 * The gate for `baseUrl`. With a limit it is created, or its limit lowered
 * to this one when this one is lower; without one, the gate another endpoint on the same server set up is
 * returned, so every name on that server shares the limit; `undefined` when
 * nobody configured one.
 */
export function engineGateFor(
  baseUrl: string,
  maxConcurrent: number | undefined,
): EngineGate | undefined {
  const key = gateKey(baseUrl);
  if (
    maxConcurrent === undefined ||
    !Number.isFinite(maxConcurrent) ||
    maxConcurrent < 1
  ) {
    return gates.get(key);
  }
  const limit = Math.floor(maxConcurrent);
  const existing = gates.get(key);
  if (existing) {
    if (limit < existing.limit) {
      existing.setLimit(limit);
    }
    return existing;
  }
  const gate = new EngineGate(limit);
  gates.set(key, gate);
  return gate;
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  const error = new Error("This operation was aborted");
  error.name = "AbortError";
  return error;
}

export class EngineGate {
  /** Slots taken, including slots handed straight to a waiter. */
  private active = 0;
  /** Of those, batch work. */
  private activeBatch = 0;
  private readonly live: Array<() => void> = [];
  private readonly batch: Array<() => void> = [];

  constructor(private currentLimit: number) {}

  /** Requests allowed in flight at once. */
  get limit(): number {
    return this.currentLimit;
  }

  /**
   * Batch work may hold every slot but one when there is more than one, so a
   * live pass finds a free slot instead of waiting out a long file.
   */
  private get batchLimit(): number {
    return this.limit > 1 ? this.limit - 1 : 1;
  }

  setLimit(limit: number): void {
    if (limit === this.currentLimit) {
      return;
    }
    this.currentLimit = limit;
    this.dispatch();
  }

  /** Requests waiting, by priority. */
  get waiting(): { live: number; batch: number } {
    return { live: this.live.length, batch: this.batch.length };
  }

  /** Requests holding a slot. */
  get inFlight(): number {
    return this.active;
  }

  /**
   * Run `task` once a slot is free; live tasks are let through before batch
   * ones. A request whose `signal` aborts while it waits leaves the queue
   * and rejects with the signal's reason, without ever taking a slot; the
   * caller's timeout is such a signal, so time spent waiting counts
   * against it.
   */
  async run<T>(
    priority: "live" | "batch",
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw abortReason(signal);
    }
    const isBatch = priority === "batch";
    if (this.canStart(isBatch)) {
      this.take(isBatch);
    } else {
      await this.wait(isBatch, signal);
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

  /** Resolves when a slot has been taken for this waiter; rejects when its signal aborts first. */
  private wait(
    isBatch: boolean,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const queue = isBatch ? this.batch : this.live;
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const at = queue.indexOf(admit);
        if (at >= 0) {
          queue.splice(at, 1);
        }
        reject(signal ? abortReason(signal) : new Error("aborted"));
      };
      // The slot is taken for the waiter when it is let through: no gap for
      // a newcomer, and no abort after that point.
      const admit = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      queue.push(admit);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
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
