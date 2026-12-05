import { AsyncLocalStorage } from "node:async_hooks";
import type { TurnAttemptScope } from "../types/index.js";
import {
  clearTurnCommitted,
  currentCommitSequence,
  isTurnCommitted,
  markTurnCommitted,
  turnCommittedMark,
} from "./lifecycleCallbacks.js";

/**
 * The restart guard for generate() and stream() turns.
 *
 * A turn can be started again by many layers: the `modelChain` /
 * `providerFallback` walker, the direct-provider list, the ModelPool walk, the
 * MCP retries, context-overflow recovery, a provider's catalog fallback and
 * the stream fallbacks. Every one of them would run a tool a second time if
 * the failed attempt had already run it. So each attempt runs in a scope that
 * counts the tool executions starting inside it (in this scope and every
 * enclosing one), and an error leaving an attempt that ran a tool carries the
 * committed-turn mark. A layer may start the turn again only when
 * `canRestartTurn` says so.
 */
const attemptStore = new AsyncLocalStorage<TurnAttemptScope>();

/** Results (a stream result, for instance) mapped to the attempt that made them. */
const resultScopes = new WeakMap<object, TurnAttemptScope>();

/**
 * Count one tool execution against the current attempt and every attempt it
 * runs inside. Outside any attempt (a direct `executeTool()` call) it does
 * nothing.
 */
export function noteToolExecutionStarted(): void {
  for (let scope = attemptStore.getStore(); scope; scope = scope.parent) {
    scope.toolsStarted++;
  }
}

/**
 * Capture the attempt running now. The returned function runs another
 * function inside it, so work queued here and run elsewhere (a tool batch)
 * counts its tool starts against the attempt that submitted it.
 */
export function captureTurnAttempt(): <R>(fn: () => R) => R {
  const scope = attemptStore.getStore();
  return (fn) => (scope ? attemptStore.run(scope, fn) : fn());
}

/** Executors that count their own start, once any confirmation is granted. */
const selfCountingExecutors = new WeakSet<object>();

/**
 * Declare that an executor counts its own start (see noteToolExecutionStarted),
 * after any confirmation it asks for, so a refused call counts as none. A
 * layer that runs an executor it did not wrap counts the start itself.
 */
export function markExecutorCountsOwnStart<T extends object>(executor: T): T {
  selfCountingExecutors.add(executor);
  return executor;
}

/** Whether an executor counts its own start. */
export function executorCountsOwnStart(executor: unknown): boolean {
  return typeof executor === "function" && selfCountingExecutors.has(executor);
}

/** Whether a tool started in the attempt running now, or one inside it. */
export function currentAttemptRanTool(): boolean {
  return (attemptStore.getStore()?.toolsStarted ?? 0) > 0;
}

/** A new attempt scope nested in the current one. */
export function startTurnAttempt(): TurnAttemptScope {
  return {
    toolsStarted: 0,
    parent: attemptStore.getStore(),
    commitFloor: currentCommitSequence(),
  };
}

/**
 * Run one attempt of a turn. An error leaving it after a tool started is
 * marked committed (a thrown primitive is wrapped so it can carry the mark),
 * so no layer above restarts the turn. A result that is an object is bound to
 * the scope, so a layer that reads the result later (a stream consumed after
 * the call returned) can still ask whether a tool ran.
 */
export async function runTurnAttempt<T>(
  fn: () => Promise<T>,
  scope: TurnAttemptScope = startTurnAttempt(),
): Promise<T> {
  try {
    const result = await attemptStore.run(scope, fn);
    if (result !== null && typeof result === "object") {
      resultScopes.set(result, scope);
    }
    return result;
  } catch (error) {
    if (scope.toolsStarted > 0) {
      throw markTurnCommitted(error);
    }
    // No tool started in this attempt, so a mark the error carries stays only
    // if it was set after this attempt began: by a layer inside it, or by a
    // concurrent attempt that ran a tool. One set before it began belongs to
    // an earlier turn that reused this error object, and is cleared.
    const mark = turnCommittedMark(error);
    if (mark !== undefined && mark <= scope.commitFloor) {
      clearTurnCommitted(error);
    }
    throw error;
  }
}

/** Whether a tool started inside the attempt that produced this result. */
export function turnAttemptRanTool(result: unknown): boolean {
  if (result === null || typeof result !== "object") {
    return false;
  }
  return (resultScopes.get(result)?.toolsStarted ?? 0) > 0;
}

/**
 * Whether a layer may start the turn again after this error: never once a
 * tool of the failed attempt ran. Optionally also consults the attempt's
 * result (for a stream that failed while it was being read).
 */
export function canRestartTurn(error: unknown, result?: unknown): boolean {
  return !isTurnCommitted(error) && !turnAttemptRanTool(result);
}
