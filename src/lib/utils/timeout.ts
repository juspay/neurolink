/**
 * Timeout utilities for NeuroLink
 *
 * Provides flexible timeout parsing and error handling for AI operations.
 * Supports multiple time formats: milliseconds, seconds, minutes, hours.
 */

import type { TimeoutConfig, TimeoutResult } from "../types/index.js";
import { TimeoutError as BaseTimeoutError } from "./async/withTimeout.js";
import { registerTurnDeadline } from "./turnAttempt.js";

/**
 * Custom error class for timeout operations.
 *
 * Extends the base {@link BaseTimeoutError} (from `./async/withTimeout.js`)
 * rather than `Error` directly, merging what were two independent internal
 * `TimeoutError` classes onto one prototype chain — an `instanceof` check
 * against either module's `TimeoutError` now recognizes errors thrown by
 * this class. Constructor signature, `.name`, and the extra
 * `timeout`/`provider`/`operation` fields are unchanged so all 15 existing
 * `instanceof TimeoutError` call sites keep working exactly as before;
 * `super(message, timeout)` additionally populates the base class's
 * `timeoutMs` field (equal to `timeout`) as a byproduct.
 */
export class TimeoutError extends BaseTimeoutError {
  constructor(
    message: string,
    public readonly timeout: number,
    public readonly provider?: string,
    public readonly operation?: "generate" | "stream",
  ) {
    super(message, timeout);
    this.name = "TimeoutError";
    // Maintains proper stack trace for where error was thrown
    if (typeof Error.captureStackTrace === "function") {
      Error.captureStackTrace(this, TimeoutError);
    }
  }
}

/**
 * Parse timeout value from various formats
 * @param timeout - Can be number (ms), string with unit, or undefined
 * @returns Parsed timeout in milliseconds or undefined
 * @throws Error if format is invalid
 *
 * Examples:
 * - parseTimeout(5000) => 5000
 * - parseTimeout('30s') => 30000
 * - parseTimeout('2m') => 120000
 * - parseTimeout('1.5h') => 5400000
 * - parseTimeout(undefined) => undefined
 */
export function parseTimeout(
  timeout: number | string | undefined,
): number | undefined {
  if (timeout === undefined) {
    return undefined;
  }

  if (typeof timeout === "number") {
    if (timeout <= 0) {
      throw new Error(`Timeout must be positive, got: ${timeout}`);
    }
    return timeout; // Assume milliseconds
  }

  if (typeof timeout === "string") {
    // Match number (including decimals) followed by optional unit
    const match = timeout.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
    if (!match) {
      throw new Error(
        `Invalid timeout format: ${timeout}. Use formats like '30s', '2m', '500ms', or '1.5h'`,
      );
    }

    const value = parseFloat(match[1]);
    if (value <= 0) {
      throw new Error(`Timeout must be positive, got: ${value}`);
    }

    const unit = match[2] || "ms";

    switch (unit) {
      case "ms":
        return value;
      case "s":
        return value * 1000;
      case "m":
        return value * 60 * 1000;
      case "h":
        return value * 60 * 60 * 1000;
      default:
        return value; // Should never reach here due to regex
    }
  }

  throw new Error(`Invalid timeout type: ${typeof timeout}`);
}

/**
 * Default timeout configurations for different providers and operations
 */
export const DEFAULT_TIMEOUTS = {
  global: "30s", // Default for all providers
  streaming: "2m", // Longer timeout for streaming operations
  providers: {
    openai: "30s", // OpenAI typically responds quickly
    bedrock: "45s", // AWS can be slower, especially for cold starts
    vertex: "60s", // Google Cloud can be slower
    anthropic: "60s", // Increased timeout for Anthropic API stability
    azure: "30s", // Azure OpenAI similar to OpenAI
    "google-ai": "60s", // gemini-3.8-flash with tools and a schema can exceed 30s
    huggingface: "2m", // Open source models vary significantly
    ollama: "5m", // Local models need more time, especially large ones
    mistral: "45s", // Mistral AI moderate speed
    litellm: "5m", // Self-hosted proxy over arbitrary backends, same variable-latency profile as ollama
  },
  tools: {
    default: "10s", // Default timeout for MCP tool execution
    filesystem: "5s", // File operations should be quick
    network: "30s", // Network requests might take longer
    computation: "2m", // Heavy computation tools need more time
  },
};

/**
 * Get default timeout for a specific provider
 * @param provider - Provider name
 * @param operation - Operation type (generate or stream)
 * @returns Default timeout string
 */
export function getDefaultTimeout(
  provider: string,
  operation: "generate" | "stream" = "generate",
): string {
  const providerKey = provider.toLowerCase().replace("_", "-");
  const providerDefault =
    DEFAULT_TIMEOUTS.providers[
      providerKey as keyof typeof DEFAULT_TIMEOUTS.providers
    ] || DEFAULT_TIMEOUTS.global;
  if (operation === "stream") {
    // A stream never gets less than its provider's own budget, so slow-first-
    // token providers (ollama, litellm: 5m) keep theirs instead of dropping
    // to the shared streaming default.
    return (parseTimeout(providerDefault) ?? 0) >
      (parseTimeout(DEFAULT_TIMEOUTS.streaming) ?? 0)
      ? providerDefault
      : DEFAULT_TIMEOUTS.streaming;
  }
  return providerDefault;
}

/**
 * Create a timeout promise that rejects after specified duration
 * @param timeout - Timeout duration
 * @param provider - Provider name for error message
 * @param operation - Operation type for error message
 * @returns Promise that rejects with TimeoutError
 */
export function createTimeoutPromise(
  timeout: number | string | undefined,
  provider: string,
  operation: "generate" | "stream",
): Promise<never> | null {
  const timeoutMs = parseTimeout(timeout);

  if (!timeoutMs) {
    return null; // No timeout
  }

  return new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      reject(
        new TimeoutError(
          `${provider} ${operation} operation timed out after ${timeout}`,
          timeoutMs,
          provider,
          operation,
        ),
      );
    }, timeoutMs);

    // Unref the timer so it doesn't keep the process alive (Node.js only)
    if (
      typeof timer === "object" &&
      timer &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      (timer as NodeJS.Timeout).unref();
    }
  });
}

/**
 * Enhanced timeout manager with proper cleanup and abort controller integration
 * Consolidated from timeout-manager.ts
 */
export class TimeoutManager {
  private activeTimeouts: Map<
    string,
    {
      timer: NodeJS.Timeout;
      controller: AbortController;
      cleanup: () => void;
    }
  > = new Map();

  /**
   * Execute operation with timeout and proper cleanup
   */
  async executeWithTimeout<T>(
    operation: () => Promise<T>,
    config: TimeoutConfig,
  ): Promise<TimeoutResult<T>> {
    const startTime = Date.now();
    const operationId = this.generateOperationId(config.operation);
    let retriesUsed = 0;
    const maxRetries = config.retryOnTimeout ? (config.maxRetries ?? 1) : 0;

    while (retriesUsed <= maxRetries) {
      try {
        const result = await this.performSingleOperation(
          operation,
          config,
          operationId,
        );

        return {
          success: true,
          data: result,
          timedOut: false,
          executionTime: Date.now() - startTime,
          retriesUsed,
        };
      } catch (error) {
        this.cleanup(operationId);

        if (error instanceof TimeoutError && retriesUsed < maxRetries) {
          retriesUsed++;
          continue;
        }

        return {
          success: false,
          error: error instanceof Error ? error : new Error(String(error)),
          timedOut: error instanceof TimeoutError,
          executionTime: Date.now() - startTime,
          retriesUsed,
        };
      }
    }

    return {
      success: false,
      error: new Error("Maximum retries exceeded"),
      timedOut: true,
      executionTime: Date.now() - startTime,
      retriesUsed,
    };
  }

  private async performSingleOperation<T>(
    operation: () => Promise<T>,
    config: TimeoutConfig,
    operationId: string,
  ): Promise<T> {
    const timeoutMs = this.getTimeoutMs(config);

    if (!timeoutMs) {
      return await operation();
    }

    const controller = new AbortController();
    const existingSignal = config.abortSignal;

    if (existingSignal) {
      existingSignal.addEventListener("abort", () => {
        controller.abort(existingSignal.reason);
      });

      if (existingSignal.aborted) {
        throw new Error("Operation aborted before execution");
      }
    }

    const timeoutPromise = this.createTimeoutPromise(timeoutMs, operationId);
    this.registerTimeout(operationId, timeoutPromise.timer, controller, () => {
      clearTimeout(timeoutPromise.timer);
    });

    try {
      return await Promise.race([operation(), timeoutPromise.promise]);
    } finally {
      this.cleanup(operationId);
    }
  }

  private getTimeoutMs(config: TimeoutConfig): number | undefined {
    return parseTimeout(config.timeout);
  }

  private generateOperationId(operation: string): string {
    return `${operation}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  private createTimeoutPromise(timeoutMs: number, _operationId: string) {
    let timer: NodeJS.Timeout | undefined;
    const promise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new TimeoutError(`Operation timeout after ${timeoutMs}ms`, timeoutMs),
        );
      }, timeoutMs);
    });

    if (!timer) {
      throw new Error("Failed to create timeout timer");
    }

    return { promise, timer };
  }

  private registerTimeout(
    operationId: string,
    timer: NodeJS.Timeout,
    controller: AbortController,
    cleanup: () => void,
  ): void {
    this.activeTimeouts.set(operationId, { timer, controller, cleanup });
  }

  cleanup(operationId: string): void {
    const timeoutInfo = this.activeTimeouts.get(operationId);
    if (timeoutInfo) {
      timeoutInfo.cleanup();
      this.activeTimeouts.delete(operationId);
    }
  }

  gracefulShutdown(): void {
    for (const [operationId] of this.activeTimeouts) {
      this.cleanup(operationId);
    }
  }
}

/**
 * Wrapper functions consolidated from timeout-wrapper.ts
 */

/**
 * Wrap a promise with timeout
 * @param promise - The promise to wrap
 * @param timeout - Timeout duration (number in ms or string with unit)
 * @param provider - Provider name for error messages
 * @param operation - Operation type (generate or stream)
 * @returns The result of the promise or throws TimeoutError
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeout: number | string | undefined,
  provider: string,
  operation: "generate" | "stream",
): Promise<T> {
  const timeoutMs = parseTimeout(timeout);

  if (!timeoutMs) {
    return promise;
  }

  // The handle is captured, unref'd and cleared — the same shape
  // `createTimeoutPromise` above already uses. `Promise.race` settles on the
  // first outcome but cancels nothing, so an uncaptured timer stayed pending
  // for its full duration after the wrapped promise had already resolved: one
  // live timer per call, each holding the event loop open until it fired. The
  // `finally` clears it the moment the race is decided, which is what makes
  // this safe to wrap around something invoked once per tool call.
  let timeoutHandle: NodeJS.Timeout | number | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      reject(
        new TimeoutError(
          `${provider} ${operation} operation timed out after ${timeoutMs}ms`,
          timeoutMs,
          provider,
          operation,
        ),
      );
    }, timeoutMs);
    timeoutHandle = timer;

    // Unref the timer so it doesn't keep the process alive (Node.js only)
    if (
      typeof timer === "object" &&
      timer &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      (timer as NodeJS.Timeout).unref();
    }
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle as NodeJS.Timeout);
    }
  }
}

/**
 * Wrap a streaming async generator with timeout
 * @param generator - The async generator to wrap
 * @param timeout - Timeout duration for the entire stream
 * @param provider - Provider name for error messages
 * @returns Wrapped async generator that respects timeout
 */
export async function* withStreamingTimeout<T>(
  generator: AsyncGenerator<T>,
  timeout: number | string | undefined,
  provider: string,
): AsyncGenerator<T> {
  const timeoutMs = parseTimeout(timeout);

  if (!timeoutMs) {
    yield* generator;
    return;
  }

  let timeoutId: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(
        new TimeoutError(
          `${provider} streaming operation timed out after ${timeoutMs}ms`,
          timeoutMs,
          provider,
          "stream",
        ),
      );
    }, timeoutMs);
  });

  try {
    for await (const item of generator) {
      const raceResult = await Promise.race([
        Promise.resolve(item),
        timeoutPromise,
      ]);
      yield raceResult;
    }
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * Create an abort controller with timeout
 * @param timeout - Timeout duration
 * @param provider - Provider name for error messages
 * @param operation - Operation type
 * @returns AbortController and cleanup function
 */
export function createTimeoutController(
  timeout: number | string | undefined,
  provider: string,
  operation: "generate" | "stream",
): {
  controller: AbortController;
  cleanup: () => void;
  /**
   * Re-arm the timeout window from now. Streaming consumers call this on
   * every chunk so the timeout bounds *idle* time rather than total
   * duration — a slow-but-alive upstream is not killed mid-generation.
   * No-op once the controller has already aborted.
   */
  reset: () => void;
  timeoutMs: number;
} | null {
  const timeoutMs = parseTimeout(timeout);

  if (!timeoutMs) {
    return null;
  }

  const controller = new AbortController();

  // The window is a clock a tool call can pause while it waits for a person
  // (`pauseTurnDeadlines`): the wait is not the turn's time, and resuming
  // keeps what was left. Pauses nest; the clock runs once all have resumed.
  let remaining = timeoutMs;
  let armedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pauses = 0;
  let cleaned = false;
  let unregister: () => void = () => undefined;

  const fire = () => {
    unregister();
    // NOTE: we cannot stamp the AI SDK's ai.streamText/ai.generateText span
    // from here — the setTimeout callback runs in the async context captured
    // at schedule time, which is BEFORE the AI SDK span exists. Instead we
    // rely on the AI SDK propagating the TimeoutError through its recordSpan
    // wrapper, which sets span.status = ERROR + message. NeuroLink's own
    // spans the error passes through (withGeneration, withSpan) record it
    // in markFailure as level=ERROR + status_message, and
    // ExporterSpanProcessor exports them.
    controller.abort(
      new TimeoutError(
        `${provider} ${operation} operation timed out after ${timeout}`,
        timeoutMs,
        provider,
        operation,
      ),
    );
  };

  const arm = () => {
    armedAt = Date.now();
    timer = setTimeout(fire, Math.max(0, remaining));
  };

  const pause = (): (() => void) => {
    if (cleaned || controller.signal.aborted) {
      return () => undefined;
    }
    if (pauses === 0) {
      clearTimeout(timer);
      remaining -= Date.now() - armedAt;
    }
    pauses++;
    let resumed = false;
    return () => {
      if (resumed) {
        return;
      }
      resumed = true;
      pauses--;
      if (pauses === 0 && !cleaned && !controller.signal.aborted) {
        arm();
      }
    };
  };

  arm();
  unregister = registerTurnDeadline(pause);

  const cleanup = () => {
    cleaned = true;
    clearTimeout(timer);
    unregister();
  };

  const reset = () => {
    if (controller.signal.aborted) {
      return;
    }
    clearTimeout(timer);
    remaining = timeoutMs;
    // Paused: the full window starts when the pause ends.
    if (pauses === 0) {
      arm();
    }
  };

  return { controller, cleanup, reset, timeoutMs };
}

/**
 * How many times the per-step idle window a single streamed model call may
 * last in total. The idle window re-arms on every received byte, so on its
 * own a stream that keeps delivering keep-alive frames (or a model emitting
 * one token a minute) is never bounded per call; this multiple is the
 * absolute wall-clock ceiling that closes that gap.
 */
export const STEP_HARD_CAP_MULTIPLIER = 3;

/**
 * Absolute wall-clock ceiling (ms) for ONE streamed model call, derived from
 * its idle window: `STEP_HARD_CAP_MULTIPLIER` x the window. A slow-but-alive
 * completion still gets several idle windows of room, but can never outlive
 * the cap, so the whole-turn deadline is no longer the only thing that stops
 * a runaway step.
 */
export function getStepHardCapTimeout(
  idleTimeout: number | string | undefined,
): number | undefined {
  const idleMs = parseTimeout(idleTimeout);
  return idleMs ? idleMs * STEP_HARD_CAP_MULTIPLIER : undefined;
}

/** Keep a stream's idle deadline alive for every received wire chunk. */
export function monitorStreamActivity(
  body: ReadableStream<Uint8Array>,
  onActivity: () => void,
): ReadableStream<Uint8Array> {
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        onActivity();
        controller.enqueue(chunk);
      },
    }),
  );
}

/**
 * Hard lifetime cap for a live stream, separate from its resettable idle
 * deadline. Opt-in: only an explicit positive `turnTimeoutMs` sets one;
 * otherwise there is no cap, so long but active streams are not cut off.
 */
export function getStreamLifetimeTimeout(
  turnTimeoutMs?: number | null,
): number | undefined {
  return typeof turnTimeoutMs === "number" &&
    Number.isFinite(turnTimeoutMs) &&
    turnTimeoutMs > 0
    ? turnTimeoutMs
    : undefined;
}

/**
 * Compose an external abort signal with a timeout controller's signal.
 * Returns a single AbortSignal that fires when either signal aborts.
 * If only one signal is present, returns it directly without wrapping.
 *
 * @param externalSignal - User-provided AbortSignal (e.g., from options.abortSignal)
 * @param timeoutSignal - Timeout controller's signal
 * @returns Combined AbortSignal, or undefined if neither is present
 */
export function composeAbortSignals(
  externalSignal?: AbortSignal,
  timeoutSignal?: AbortSignal,
): AbortSignal | undefined {
  if (externalSignal && timeoutSignal) {
    return AbortSignal.any([externalSignal, timeoutSignal]);
  }
  return externalSignal ?? timeoutSignal;
}

/**
 * Scoped variant of {@link composeAbortSignals} for per-step / per-request
 * composition against a LONG-LIVED external signal (e.g. the generate-call
 * signal inside a multi-step agent loop). `AbortSignal.any` keeps its source
 * registration alive until the derived signal is GC'd, so composing per step
 * accumulates listeners on the outer signal for the whole turn
 * (MaxListenersExceededWarning at 10+ steps). This helper registers plain
 * listeners instead and returns a `dispose()` that removes them the moment
 * the step settles.
 */
export function composeAbortSignalsScoped(
  externalSignal?: AbortSignal,
  timeoutSignal?: AbortSignal,
): { signal: AbortSignal | undefined; dispose: () => void } {
  if (!externalSignal || !timeoutSignal) {
    return { signal: externalSignal ?? timeoutSignal, dispose: () => {} };
  }
  const controller = new AbortController();
  const sources = [externalSignal, timeoutSignal];
  const listeners: Array<{ source: AbortSignal; listener: () => void }> = [];
  const dispose = () => {
    for (const { source, listener } of listeners) {
      source.removeEventListener("abort", listener);
    }
    listeners.length = 0;
  };
  const onAbort = (source: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason);
    }
    // Self-clean on abort: once the composed signal fired, no source
    // listener has any work left — detach from the OTHER source too (the
    // firing one auto-removed via `once`), so callers that only observe
    // `signal.aborted` and never reach their dispose() leave nothing behind.
    dispose();
  };
  for (const source of sources) {
    const listener = () => onAbort(source);
    source.addEventListener("abort", listener, { once: true });
    listeners.push({ source, listener });
  }
  for (const source of sources) {
    if (source.aborted) {
      onAbort(source);
      break;
    }
  }
  return { signal: controller.signal, dispose };
}

/**
 * `response.json()` that settles when `signal` aborts, even if `fetch` lost
 * the abort.
 *
 * Node 22's built-in fetch (undici 6) can drop the abort for a body that is
 * still streaming when the request used `redirect: "error"` and the garbage
 * collector runs during the read: the signal fires, the read never ends.
 * Measured on Node 22.23.4 under forced GC, 8 hangs in 8; Node 26 is not
 * affected. Listening on the signal here and cancelling the body does not
 * depend on fetch's own link, so the read rejects with the signal's reason,
 * which is what fetch rejects with when the link holds.
 */
export function readJsonWithSignal(
  response: Response,
  signal: AbortSignal,
): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const onAbort = () => {
      response.body?.cancel(signal.reason).catch(() => undefined);
      reject(signal.reason);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    response
      .json()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Merge abort signals (for combining user abort with timeout)
 *
 * Implemented via `AbortSignal.any` with a single once-listener forward, so
 * no per-source listeners are left behind on long-lived input signals once
 * the merged controller becomes unreachable (registrations are released with
 * the derived signal). The previous implementation attached one permanent
 * listener per source per call — repeated stream calls sharing one caller
 * signal accumulated listeners for the life of that signal.
 *
 * @param signals - Array of abort signals to merge
 * @returns Combined abort controller
 */
export function mergeAbortSignals(
  signals: (AbortSignal | undefined)[],
): AbortController {
  const controller = new AbortController();
  const active = signals.filter((s): s is AbortSignal => s !== undefined);

  const aborted = active.find((s) => s.aborted);
  if (aborted) {
    controller.abort(aborted.reason);
    return controller;
  }
  if (active.length === 0) {
    return controller;
  }

  const merged = AbortSignal.any(active);
  merged.addEventListener(
    "abort",
    () => {
      if (!controller.signal.aborted) {
        controller.abort(merged.reason);
      }
    },
    { once: true },
  );
  // Pin the derived signal to the returned controller: sources hold only
  // weak refs to `any()` dependents, so without this strong ref the derived
  // signal (and the forward listener with it) could be GC'd before firing.
  (
    controller as AbortController & { __nlMergedSignal?: AbortSignal }
  ).__nlMergedSignal = merged;

  return controller;
}
