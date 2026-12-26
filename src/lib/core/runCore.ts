/**
 * Step 1 of "One stream core, rules as data": one `run()` that yields typed
 * events, and `generate()` built by collecting them.
 *
 * Text runs turn a StreamResult into the closed text event set. Tagged
 * non-text runs dispatch to separate adapters and share terminal events.
 *
 * The shared Chat Completions providers (descriptor `wire: "openai-chat"`)
 * answer `generate()` by collecting their stream engine's events inside their
 * own generate(); every other provider keeps the native generate loop.
 */
import { runDecide } from "./runDecide.js";
import { runEmbed } from "./runEmbed.js";
import { runImage } from "./runImage.js";
import { runSpeech } from "./runSpeech.js";
import { runTranscribe } from "./runTranscribe.js";
import { runVideo } from "./runVideo.js";
import { composeAbortSignalsScoped } from "../utils/timeout.js";
import type {
  GenerateResult,
  GenerateStopReason,
  RunCoreCollected,
  RunCoreStreamDetails,
  RunErrorEvent,
  RunEvent,
  RunExecution,
  DynamicOptions,
  RunNonTextRequest,
  RunOptions,
  RunPayloadEvent,
  RunRequest,
  RunRequestEvent,
  RunUsageEvent,
  StreamResult,
  TokenUsage,
} from "../types/index.js";

/**
 * Hidden key on a StreamResult's metadata under which a provider stream path
 * records RunCoreStreamDetails. Non-enumerable and symbol-keyed, so existing
 * stream() readers, spreads and JSON never see it.
 */
export const RUN_CORE_STREAM_DETAILS: unique symbol = Symbol.for(
  "neurolink.runCore.streamDetails",
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The run's token usage: the StreamResult's own field when a wrapper set one,
 * else the analytics the provider settles once the stream has drained, plus
 * the tokens a structured-output re-ask spent (the generate path counts them
 * in its usage too).
 */
async function settledUsage(
  result: StreamResult,
  metadata: Record<string, unknown> | undefined,
): Promise<TokenUsage | undefined> {
  let usage = result.usage;
  if (!usage) {
    const analytics = await Promise.resolve(result.analytics).catch(
      () => undefined,
    );
    usage = analytics?.tokenUsage;
  }
  const reask = metadata?.structuredDataUsage;
  if (!usage || !isRecord(reask)) {
    return usage;
  }
  const count = (value: unknown): number =>
    typeof value === "number" ? value : 0;
  const extraInput = count(reask.inputTokens);
  const extraOutput = count(reask.outputTokens);
  const extraCacheRead = count(reask.cacheReadTokens);
  const extraCacheWrite = count(reask.cacheCreationTokens);
  const extraReasoning = count(reask.reasoningTokens);
  if (
    extraInput === 0 &&
    extraOutput === 0 &&
    extraCacheRead === 0 &&
    extraCacheWrite === 0
  ) {
    return usage;
  }
  // The re-ask's cached prompt tokens are apart from its input count, as the
  // turn's are, so they join the total; reasoning is a part of the output.
  const cacheReadTokens = (usage.cacheReadTokens ?? 0) + extraCacheRead;
  const cacheCreationTokens =
    (usage.cacheCreationTokens ?? 0) + extraCacheWrite;
  const reasoning = (usage.reasoning ?? 0) + extraReasoning;
  return {
    ...usage,
    input: usage.input + extraInput,
    output: usage.output + extraOutput,
    total:
      usage.total + extraInput + extraOutput + extraCacheRead + extraCacheWrite,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
    ...(reasoning > 0 ? { reasoning } : {}),
  };
}

/** The details a provider stream path recorded for run(), if any. */
function streamDetails(
  metadata: Record<string, unknown> | undefined,
): RunCoreStreamDetails | undefined {
  const value: unknown = metadata
    ? Reflect.get(metadata, RUN_CORE_STREAM_DETAILS)
    : undefined;
  if (
    isRecord(value) &&
    typeof value.stepsUsed === "number" &&
    typeof value.stopReason === "string" &&
    Array.isArray(value.toolCallIds) &&
    Array.isArray(value.toolStartTimes) &&
    typeof value.finalStepText === "string"
  ) {
    // An attached object without per-call error flags reads as no errors,
    // instead of throwing on the first execution summary.
    return {
      ...(value as RunCoreStreamDetails),
      toolErrors: Array.isArray(value.toolErrors) ? value.toolErrors : [],
    };
  }
  return undefined;
}

/** The text and reasoning events one stream chunk carries. */
function* chunkEvents(part: unknown): Generator<RunEvent> {
  if (!isRecord(part)) {
    return;
  }
  if (typeof part.reasoning === "string" && part.reasoning.length > 0) {
    yield { type: "reasoning", delta: part.reasoning };
  }
  // Audio and image chunks carry no text; the text kind ignores them.
  if (
    part.type !== "audio" &&
    part.type !== "tts_audio" &&
    part.type !== "image" &&
    typeof part.content === "string" &&
    part.content.length > 0
  ) {
    yield { type: "text", delta: part.content };
  }
}

/**
 * Tool calls and their results, both taken from ONE record set so a result is
 * never paired with another attempt's call. A result whose `toolCalls` is set
 * (another provider, or the cross-provider fallback, which rebinds it) uses
 * that list with its `toolResults`; otherwise the executions this provider
 * recorded, with the call ids from its stream details.
 */
function* toolEvents(
  result: StreamResult,
  details: RunCoreStreamDetails | undefined,
): Generator<RunEvent> {
  const reported = result.toolCalls ?? [];
  if (reported.length > 0) {
    const results = result.toolResults ?? [];
    // Each result pairs with one call, each consumed at most once. A call
    // takes the result that carries its id first (an endpoint that reuses an
    // id pairs them in order). Failing that, it takes the result at its own
    // position, when that has no id, or, for a call with no id, an id no
    // other call claims: a result is never handed to a call that is not its
    // own.
    const claimed = new Set(
      reported.flatMap((call) => {
        const id = call.toolCallId ?? call.id;
        return id ? [id] : [];
      }),
    );
    const consumed = new Set<number>();
    for (const [index, call] of reported.entries()) {
      const toolCallId = call.toolCallId ?? call.id;
      yield {
        type: "tool-call",
        ...(toolCallId ? { toolCallId } : {}),
        toolName: call.toolName,
        args: (call.args ?? call.parameters ?? {}) as Record<string, unknown>,
      };
      // A repeated id cannot tell its calls apart, so each takes the result
      // at its own position first (when that one has no id or carries this
      // id); every other layout matches by id.
      const own = results[index];
      let matchIndex =
        toolCallId !== undefined &&
        own &&
        !consumed.has(index) &&
        (own.id === undefined || own.id === toolCallId) &&
        reported.filter((c) => (c.toolCallId ?? c.id) === toolCallId).length > 1
          ? index
          : -1;
      if (matchIndex < 0 && toolCallId !== undefined) {
        matchIndex = results.findIndex(
          (r, i) => !consumed.has(i) && r.id === toolCallId,
        );
      }
      if (matchIndex < 0 && index < results.length && !consumed.has(index)) {
        const at = results[index].id;
        if (
          at === undefined ||
          (toolCallId === undefined && !claimed.has(at))
        ) {
          matchIndex = index;
        }
      }
      if (matchIndex >= 0) {
        consumed.add(matchIndex);
      }
      const match = matchIndex >= 0 ? results[matchIndex] : undefined;
      if (match) {
        // A failed call stays failed: the collector counts only a result
        // without an error as a tool that ran.
        const failed =
          match.status === "failure" ||
          (typeof match.error === "string" && match.error.length > 0) ||
          (match as { isError?: unknown }).isError === true;
        yield {
          type: "tool-result",
          ...(toolCallId ? { toolCallId } : {}),
          toolName: match.toolName,
          // A failed result with no output carries its diagnostic in `error`.
          output:
            match.output === undefined && failed && match.error
              ? match.error
              : match.output,
          ...(typeof match.executionTime === "number"
            ? { durationMs: match.executionTime }
            : {}),
          ...(failed ? { isError: true } : {}),
        };
      }
    }
    return;
  }
  // Typed as ToolExecutionSummary[], but this stream path's live getter
  // returns {name, input, output, duration}, so the fields are read by guard.
  const executions = ((result.toolExecutions ?? []) as unknown[]).filter(
    isRecord,
  );
  for (const [index, execution] of executions.entries()) {
    const toolCallId = details?.toolCallIds[index] || undefined;
    const startedAt = details?.toolStartTimes[index];
    const toolName = String(execution.name ?? execution.toolName ?? "");
    yield {
      type: "tool-call",
      ...(toolCallId ? { toolCallId } : {}),
      toolName,
      args: (isRecord(execution.input) ? execution.input : {}) as Record<
        string,
        unknown
      >,
    };
    yield {
      type: "tool-result",
      ...(toolCallId ? { toolCallId } : {}),
      toolName,
      output: execution.output,
      ...(typeof execution.duration === "number"
        ? { durationMs: execution.duration }
        : {}),
      ...(typeof startedAt === "number" ? { startedAt } : {}),
      // A record that carries its own status (Bedrock's `success: false`)
      // is read by it, as the provider reports no `toolErrors` there.
      ...(details?.toolErrors?.[index] || execution.success === false
        ? { isError: true }
        : {}),
    };
  }
}

/**
 * Turn today's StreamResult into run events: start, the text and reasoning
 * deltas in order, then (once the stream has drained) the tool calls and
 * results, the object for a schema turn, usage and finish. A stream that
 * throws ends with an error event.
 *
 * The stream is pulled once before `start` is yielded, so a caller that stops
 * at any event (even the first) closes a started stream, whose own cleanup
 * then runs. Tool events come after the text because this stream path reports
 * tool executions on the result, not inline; a later step moves them inline.
 */
export async function* streamResultToRunEvents(
  result: StreamResult,
  requestId: string,
): AsyncGenerator<RunEvent> {
  const iterator = result.stream[Symbol.asyncIterator]();
  let drained = false;
  try {
    let next: IteratorResult<unknown>;
    try {
      next = await iterator.next();
    } catch (error) {
      drained = true;
      yield errorEvent(error);
      return;
    }
    yield {
      type: "start",
      provider: result.provider ?? "",
      model: result.model ?? "",
      requestId,
    };
    try {
      while (!next.done) {
        yield* chunkEvents(next.value);
        next = await iterator.next();
      }
      drained = true;
    } catch (error) {
      drained = true;
      yield errorEvent(error);
      return;
    }
  } finally {
    if (!drained) {
      await iterator.return?.(undefined);
    }
  }

  const metadata = result.metadata as Record<string, unknown> | undefined;
  const details = streamDetails(metadata);
  yield* toolEvents(result, details);

  if (metadata && metadata.structuredData !== undefined) {
    yield { type: "object", value: metadata.structuredData };
  }

  const usage = await settledUsage(result, metadata);
  if (usage) {
    yield { type: "usage", usage };
  }

  const reason =
    (typeof metadata?.finishReason === "string"
      ? metadata.finishReason
      : undefined) ??
    result.finishReason ??
    "stop";
  const rawReason =
    (typeof metadata?.rawFinishReason === "string"
      ? metadata.rawFinishReason
      : undefined) ?? result.rawFinishReason;
  const stopReason =
    details?.stopReason ??
    ((metadata?.stopReason ?? result.stopReason) as
      | GenerateStopReason
      | undefined);
  const stepsUsed =
    details?.stepsUsed ??
    (typeof metadata?.stepsUsed === "number" ? metadata.stepsUsed : undefined);
  yield {
    type: "finish",
    reason,
    ...(rawReason !== undefined ? { rawReason } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(stepsUsed !== undefined ? { stepsUsed } : {}),
    // The answer when it differs from the joined text deltas: generate()'s
    // schema recovery replaced it, or a multi-step turn's last step.
    ...(details?.answerText !== undefined
      ? { answerText: details.answerText }
      : details && details.stepsUsed > 1
        ? { answerText: details.finalStepText }
        : {}),
    ...(details?.answerReasoning !== undefined
      ? { answerReasoning: details.answerReasoning }
      : {}),
  };
}

function errorEvent(error: unknown): RunErrorEvent {
  return {
    type: "error",
    message: error instanceof Error ? error.message : String(error),
    error,
  };
}

function runSignal(request: RunNonTextRequest): AbortSignal | undefined {
  switch (request.kind) {
    case "decide":
      return request.options.signal;
    case "transcribe":
      return request.signal;
    default:
      return request.options.abortSignal;
  }
}

async function* dispatchRun(
  request: RunNonTextRequest,
  execute: RunExecution,
): AsyncGenerator<
  RunPayloadEvent | RunUsageEvent,
  GenerateResult | StreamResult | void
> {
  switch (request.kind) {
    case "decide":
      return yield* runDecide(request.options, execute.decide);
    case "transcribe":
      return yield* runTranscribe(request, execute);
    case "embed":
      return yield* runEmbed(request.options, execute.embeddingProvider);
    case "image":
      return yield* runImage(request.options, execute.generate);
    case "video":
      return yield* runVideo(request.options, execute.generate);
    case "speech":
      return yield* runSpeech(request, execute);
    default:
      throw new TypeError("Unsupported run request kind");
  }
}

/** An adapter can fail after yielding a payload. Only this layer ends the run. */
const NON_TEXT_RUN_KINDS: ReadonlySet<unknown> = new Set([
  "decide",
  "transcribe",
  "embed",
  "image",
  "video",
  "speech",
]);

/**
 * True only for a request tagged with one of the six non-text kinds. Any
 * other object, an untagged one or one whose kind is misspelt included,
 * stays on the text path that run() always took.
 */
export function isRunNonTextRequest(
  request: RunRequest | RunOptions | DynamicOptions,
): request is RunNonTextRequest {
  // `input: undefined` (left by an optional spread) counts as absent.
  return (
    !("input" in request && request.input !== undefined) &&
    "kind" in request &&
    NON_TEXT_RUN_KINDS.has(request.kind) &&
    "options" in request
  );
}

export async function* runNonText(
  request: RunNonTextRequest,
  execute: RunExecution,
): AsyncGenerator<RunRequestEvent<RunNonTextRequest["kind"]>> {
  let release: (() => void) | undefined;
  try {
    const signal = runSignal(request);
    // A transcription also takes `options.abortSignal`. Listen before `start`
    // goes out: the order of two aborts is only seen by a listener in place.
    const cancel = composeAbortSignalsScoped(
      signal,
      request.kind === "transcribe" ? request.options.abortSignal : undefined,
    );
    release = cancel.dispose;
    // `signal` alone decides whether these checks end the run; the reason is
    // that of whichever signal aborted first.
    const throwIfCancelled = (): void => {
      if (signal?.aborted) {
        cancel.signal?.throwIfAborted();
      }
    };
    const { options } = request;
    const requestId =
      "requestId" in options && typeof options.requestId === "string"
        ? options.requestId
        : `run-${crypto.randomUUID()}`;
    yield {
      type: "start",
      provider: options.provider ?? "",
      model: options.model ?? "",
      requestId,
    };
    throwIfCancelled();
    const result = yield* dispatchRun(request, execute);
    throwIfCancelled();
    if (!result) {
      yield { type: "finish", reason: "stop" };
      return;
    }

    const metadata = "stream" in result ? result.metadata : undefined;
    const details = streamDetails(metadata);
    const usage =
      "stream" in result ? await settledUsage(result, metadata) : result.usage;
    throwIfCancelled();
    if (usage) {
      yield { type: "usage", usage };
    }
    throwIfCancelled();
    const stopReason =
      details?.stopReason ?? metadata?.stopReason ?? result.stopReason;
    const rawReason = metadata?.rawFinishReason ?? result.rawFinishReason;
    const stepsUsed =
      details?.stepsUsed ??
      metadata?.stepsUsed ??
      ("stepsUsed" in result ? result.stepsUsed : undefined);
    yield {
      type: "finish",
      reason: metadata?.finishReason ?? result.finishReason ?? "stop",
      ...(rawReason !== undefined ? { rawReason } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(stepsUsed !== undefined ? { stepsUsed } : {}),
    };
  } catch (error) {
    // A fatal transcription event carries its message on the native event.
    if (isRecord(error) && typeof error.message === "string") {
      yield { type: "error", message: error.message, error };
    } else {
      yield errorEvent(error);
    }
  } finally {
    release?.();
  }
}

/**
 * Collect a run's events. An error event is rethrown as the error it carries,
 * so a caller of generate() sees the same failure the stream raised. The
 * content is the joined text, or a multi-step turn's answer text, which is
 * what generate() returns; reasoning accumulates across steps, as there.
 */
export async function collectRunEvents(
  events: AsyncIterable<RunEvent>,
): Promise<RunCoreCollected> {
  const collected: RunCoreCollected = {
    content: "",
    hasObject: false,
    reasoning: "",
    toolCalls: [],
    toolResults: [],
    toolExecutions: [],
    toolsUsed: [],
    toolsRan: false,
  };
  const latestCallById = new Map<
    string,
    (typeof collected.toolCalls)[number]
  >();
  for await (const event of events) {
    switch (event.type) {
      case "start":
        collected.provider = event.provider || undefined;
        collected.model = event.model || undefined;
        break;
      case "text":
        collected.content += event.delta;
        break;
      case "reasoning":
        collected.reasoning += event.delta;
        break;
      case "tool-call": {
        const call = {
          toolCallId: event.toolCallId ?? "",
          toolName: event.toolName,
          args: event.args,
        };
        collected.toolCalls.push(call);
        latestCallById.set(call.toolCallId, call);
        break;
      }
      case "tool-result": {
        collected.toolResults.push(event.output);
        // The most recent call with this id: a server can reuse an id across
        // steps, and each call is emitted directly before its result.
        const call = latestCallById.get(event.toolCallId ?? "");
        collected.toolExecutions.push({
          name: event.toolName,
          input: call?.args ?? {},
          output: event.output,
          duration: event.durationMs ?? 0,
          ...(event.startedAt !== undefined
            ? { startedAt: event.startedAt }
            : {}),
          // A call that failed (unregistered, rejected input, a throw) is an
          // error record, as generate()'s loop reports it with its `error`.
          ...(event.isError ? { isError: true } : {}),
        });
        // One entry per attempted call, as the generate path reports it.
        collected.toolsUsed.push(event.toolName);
        if (!event.isError) {
          collected.toolsRan = true;
        }
        break;
      }
      case "object":
        collected.structuredData = event.value;
        collected.hasObject = true;
        break;
      case "usage":
        collected.usage = event.usage;
        break;
      case "finish":
        collected.finishReason = event.reason;
        collected.rawFinishReason = event.rawReason;
        collected.stopReason = event.stopReason;
        collected.stepsUsed = event.stepsUsed;
        if (event.answerText !== undefined) {
          collected.content = event.answerText;
        }
        // A replaced answer brings its own reasoning, as generate() did.
        if (event.answerReasoning !== undefined) {
          collected.reasoning = event.answerReasoning;
        }
        break;
      case "error":
        throw event.error;
    }
  }
  return collected;
}
