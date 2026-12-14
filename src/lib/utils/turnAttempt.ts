import { AsyncLocalStorage } from "node:async_hooks";
import type { PauseDeadline, TurnAttemptScope } from "../types/index.js";
import {
  clearTurnCommitted,
  currentCommitSequence,
  isTurnCommitted,
  markTurnCommitted,
  turnCommittedMark,
} from "./lifecycleCallbacks.js";

/**
 * The restart guard for generate() and stream() turns. Many layers can start
 * a turn again (fallback walkers, the ModelPool, retries, overflow recovery),
 * and each would run a tool twice if the failed attempt had run it. Each
 * attempt runs in a scope counting the tool executions that start inside it
 * (and every enclosing scope); an error leaving an attempt that ran a tool
 * carries the committed-turn mark. A layer may restart the turn only when
 * `canRestartTurn` says so.
 */
const attemptStore = new AsyncLocalStorage<TurnAttemptScope>();

/** Results (a stream result, for instance) mapped to the attempt that made them. */
const resultScopes = new WeakMap<object, TurnAttemptScope>();

/** A re-wrapped result mapped to the result it was built from. */
const resultSources = new WeakMap<object, object>();

/** A tool must not start in an attempt that ended in an error: it would run twice. */
function assertAttemptLive(scope: TurnAttemptScope | undefined): void {
  for (let s = scope; s; s = s.parent) {
    if (s.abandoned) {
      throw new Error("The turn attempt ended before the queued tool started");
    }
  }
}

/**
 * Refuse, before anything else is touched, a call that belongs to an attempt
 * that already ended. For a layer (a circuit breaker) that would count the
 * refusal as the tool's own failure.
 */
export function assertCurrentAttemptLive(): void {
  assertAttemptLive(attemptStore.getStore());
}

/** The attempts that made this result, then each result it was built from. */
function* resultScopeChain(result: unknown): Generator<TurnAttemptScope> {
  let current = result;
  // A chain is short; the bound only guards against a rebinding cycle.
  for (
    let hops = 0;
    current !== null && typeof current === "object" && hops <= 16;
    hops++
  ) {
    const scope = resultScopes.get(current);
    if (scope) {
      yield scope;
    }
    current = resultSources.get(current);
  }
}

/**
 * End the attempt that made this result, and every attempt it was built from:
 * a tool one of them queued and has not started is refused, so a replacement
 * cannot repeat it. For a failure that arrives while the result is read.
 */
export function abandonResultAttempt(result: unknown): void {
  for (const scope of resultScopeChain(result)) {
    scope.abandoned = true;
  }
}

/**
 * Count one tool execution against the current attempt and every attempt it
 * runs inside (outside any, it counts nothing). Every executor calls it right
 * before it runs, so a tool held past its attempt is refused here.
 */
export function noteToolExecutionStarted(execOptions?: unknown): void {
  assertAttemptLive(attemptStore.getStore());
  for (let scope = attemptStore.getStore(); scope; scope = scope.parent) {
    scope.toolsStarted++;
  }
  // The calling loop hears of the start through its options too (the browser).
  (execOptions as { [TOOL_START_HOOK]?: () => void } | undefined)?.[
    TOOL_START_HOOK
  ]?.();
}

/** The execute option a loop passes to hear of a start the guard counted. */
export const TOOL_START_HOOK = "_onToolStart" as const;

/** Whether this runtime keeps async context (the browser build stubs it). */
export function attemptContextAvailable(): boolean {
  const probe = startTurnAttempt();
  return attemptStore.run(probe, () => attemptStore.getStore() === probe);
}

/**
 * Capture the attempt running now, or the one that made `result` (read when
 * the returned function runs: a catalog fallback re-binds it). Work run
 * elsewhere counts its tool starts against that attempt. `notification` work
 * (a lifecycle callback) runs even after the attempt ended, its tools still
 * refused at dispatch; `"fresh"` work (an `onError` callback) counts against
 * the nearest attempt still live, so its tool is not refused.
 */
export function captureTurnAttempt(
  result?: object,
  notification: boolean | "fresh" = false,
): <R>(fn: () => R) => R {
  const submitted = attemptStore.getStore();
  return (fn) => {
    // Fresh work started inside a tools-off replacement (its `onError`) is
    // still inside it: the turn's tool already ran, so it starts none.
    if (notification === "fresh" && insideToolsRefused()) {
      return attemptStore.run(refusingScope(), fn);
    }
    let scope = (result && resultScope(result)) || submitted;
    while (notification === "fresh" && scope?.abandoned) {
      scope = scope.parent;
    }
    if (!notification) {
      assertAttemptLive(scope);
    }
    return scope ? attemptStore.run(scope, fn) : attemptStore.exit(fn);
  };
}

/** A scope that has already ended and says so: any tool start in it is refused. */
function refusingScope(): TurnAttemptScope {
  return { ...startTurnAttempt(), abandoned: true, toolsRefused: true };
}

/** Whether the work running now is inside a scope made to refuse tool starts. */
function insideToolsRefused(): boolean {
  for (let scope = attemptStore.getStore(); scope; scope = scope.parent) {
    if (scope.toolsRefused) {
      return true;
    }
  }
  return false;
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

/**
 * A wrapper around an executor keeps that executor's counting duty: a wrapper
 * of a self-counting executor is self-counting, so the layer that runs it does
 * not count the start a refused call never made.
 */
export function carryExecutorCountMark<T extends object>(
  inner: unknown,
  wrapper: T,
): T {
  return executorCountsOwnStart(inner)
    ? markExecutorCountsOwnStart(wrapper)
    : wrapper;
}

/** Whether a tool started in the attempt running now, or one inside it. */
export function currentAttemptRanTool(): boolean {
  return (attemptStore.getStore()?.toolsStarted ?? 0) > 0;
}

/**
 * Register a whole-turn timer (a turn deadline, a stall watchdog, a stream's
 * idle window) with the attempt running now, so a tool call of that attempt
 * that waits for a person can pause it (`pauseTurnDeadlines`). Returns the
 * function that takes it out again once the timer is done. Outside any
 * attempt nothing is registered: the timer runs as it always did.
 */
export function registerTurnDeadline(pause: PauseDeadline): () => void {
  const scope = attemptStore.getStore();
  if (!scope) {
    return () => undefined;
  }
  (scope.deadlinePauses ??= new Set()).add(pause);
  return () => {
    scope.deadlinePauses?.delete(pause);
  };
}

/**
 * Pause every whole-turn timer of the attempt running now and of each attempt
 * it runs inside (a worker's tool call holds its host's turn too), and return
 * the function that resumes them with the time that was left. It acts once.
 * For a tool call that waits for a person: that wait is not the turn's time.
 */
export function pauseTurnDeadlines(): () => void {
  const resumes: Array<() => void> = [];
  for (let scope = attemptStore.getStore(); scope; scope = scope.parent) {
    for (const pause of scope.deadlinePauses ?? []) {
      resumes.push(pause());
    }
  }
  let resumed = false;
  return () => {
    if (resumed) {
      return;
    }
    resumed = true;
    for (const resume of resumes) {
      resume();
    }
  };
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
 * marked committed, so no layer above restarts the turn. An object result is
 * bound to the scope, so a layer that reads it later (a stream) can still ask
 * whether a tool ran.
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
    scope.abandoned = true;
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

/** Pull a stream with each step run by `run` (an attempt's context). */
async function* readUnder<T>(
  source: AsyncIterable<T>,
  run: <R>(fn: () => R) => R,
): AsyncGenerator<T> {
  const it = source[Symbol.asyncIterator]();
  try {
    for (;;) {
      const step = await run(() => it.next());
      if (step.done) {
        return;
      }
      yield step.value;
    }
  } finally {
    await run(async () => it.return?.());
  }
}

/**
 * Read a stream with each pull in the attempt that made `result`: a lazy
 * iterator that awaits a tool executor starts it inside that attempt.
 */
export const readInAttempt = <T>(
  source: AsyncIterable<T>,
  result: object,
): AsyncGenerator<T> => readUnder(source, captureTurnAttempt(result, true));

/**
 * Read a stream in an attempt that has already ended, so a tool that starts in
 * it (a `wrapStream` middleware calling `executeTool()`, which no
 * `disableTools` reaches) is refused instead of running a second time.
 */
export function readWithToolStartsRefused<T>(
  source: AsyncIterable<T>,
): AsyncGenerator<T> {
  const scope = refusingScope();
  return readUnder(source, (fn) => attemptStore.run(scope, fn));
}

/**
 * Run work in an attempt that has already ended, so a tool that starts in it
 * (a middleware calling `executeTool()`, which no tools-off request reaches) is
 * refused instead of running a second time.
 */
export function runWithToolStartsRefused<T>(fn: () => Promise<T>): Promise<T> {
  return attemptStore.run(refusingScope(), fn);
}

/**
 * A result built from another (a re-wrap) answers for whatever attempt that
 * other result answers for, read live: if the source is later rebound (a
 * fallback candidate took over the stream), the re-wrap follows it.
 */
export function carryTurnAttempt<T extends object>(
  source: object,
  target: T,
): T {
  if (source !== target) {
    resultSources.set(target, source);
  }
  return target;
}

/** The attempt that made this result, following re-wraps. */
function resultScope(result: unknown): TurnAttemptScope | undefined {
  return resultScopeChain(result).next().value;
}

/** Whether a tool started inside the attempt that produced this result, or one it was built from. */
export function turnAttemptRanTool(result: unknown): boolean {
  for (const scope of resultScopeChain(result)) {
    if (scope.toolsStarted > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a layer may start the turn again after this error: never once a
 * tool of the failed attempt ran. Optionally also consults the attempt's
 * result (for a stream that failed while it was being read).
 */
export function canRestartTurn(error: unknown, result?: unknown): boolean {
  return !isTurnCommitted(error) && !turnAttemptRanTool(result);
}
