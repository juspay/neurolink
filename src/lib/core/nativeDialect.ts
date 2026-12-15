import type {
  NativeLoopTurn,
  NativeRunContext,
  RunCoreCollected,
  RunEvent,
} from "../types/index.js";
import { collectRunEvents } from "./runCore.js";

/** Adapt an existing loop without replaying a step or starting another request. */
export async function* nativeLoopEvents<TConversation>(
  turn: NativeLoopTurn<TConversation>,
  context: NativeRunContext,
): AsyncGenerator<RunEvent> {
  // A failed loop can reject both the channel and the result promise.
  // Observe the promise even if the consumer stops reading the channel.
  void turn.resultPromise.catch(() => undefined);
  try {
    const iterator = turn.stream[Symbol.asyncIterator]();
    let drained = false;
    // True while a next() the consumer cannot cancel is still in flight.
    let pending = false;
    try {
      // Start the channel so its finally runs even on a break at start.
      // Observe rejection while paused without delaying the start event.
      const first = iterator.next();
      void first.catch(() => undefined);
      pending = true;
      yield {
        type: "start",
        provider: context.provider,
        model: context.model,
        requestId: context.requestId,
      };
      let next = await first;
      pending = false;
      while (!next.done) {
        const chunk = next.value;
        if (chunk.reasoning) {
          yield { type: "reasoning", delta: chunk.reasoning };
        }
        if (chunk.content) {
          yield { type: "text", delta: chunk.content };
        }
        next = await iterator.next();
      }
      drained = true;
    } finally {
      if (!drained && pending) {
        // An async generator queues return() behind its running next(), so
        // awaiting it here would hold the consumer until the first chunk.
        // The queued return still closes the stream once that chunk lands.
        void Promise.resolve(iterator.return?.()).catch(() => undefined);
      } else if (!drained) {
        await iterator.return?.();
      }
    }
    const result = await turn.resultPromise;
    // Keep each result beside its call when a server reuses a call id.
    for (const execution of result.toolExecutions) {
      const { id, name, input, output, error, startTime, endTime } = execution;
      yield {
        type: "tool-call",
        toolCallId: id,
        toolName: name,
        args: input,
      };
      yield {
        type: "tool-result",
        toolCallId: id,
        toolName: name,
        output,
        ...(error !== undefined ? { isError: true } : {}),
        ...(startTime ? { startedAt: startTime.getTime() } : {}),
        ...(startTime && endTime
          ? { durationMs: endTime.getTime() - startTime.getTime() }
          : {}),
      };
    }
    yield { type: "usage", usage: context.usage(result.usage) };
    const stopReason = result.aborted ? "aborted" : result.stopReason;
    yield {
      type: "finish",
      reason: result.finishReason,
      answerText: result.text,
      ...(result.rawStopReason !== undefined
        ? { rawReason: result.rawStopReason }
        : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(context.stepsUsed ? { stepsUsed: context.stepsUsed() } : {}),
    };
  } catch (error) {
    yield {
      type: "error",
      message: error instanceof Error ? error.message : String(error),
      error,
    };
  }
}

export function collectNativeLoop<TConversation>(
  turn: NativeLoopTurn<TConversation>,
  context: NativeRunContext,
): Promise<RunCoreCollected> {
  return collectRunEvents(nativeLoopEvents(turn, context));
}
