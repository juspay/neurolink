/**
 * The Chat Completions engine's model-middleware adapter: each step of the
 * loop as one call of a V3 model the caller's middleware wraps (see
 * createChatCompletionsStepMiddleware).
 */

import type {
  LanguageModel,
  LanguageModelV3StreamPart,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  MiddlewareReplayRecord,
  OpenAICompatChatTool,
  OpenAICompatMessage,
  OpenAICompatMiddlewareStep,
  OpenAICompatResponseFormat,
  OpenAICompatSSEResult,
  OpenAICompatUsage,
  OpenAICompatStepRewrite,
  OpenAICompatStepRun,
  OpenAICompatStreamChunk,
  OpenAICompatToolChoiceWire,
  StreamOptions,
  Tool,
  OpenAICompatStreamRun,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { ScopedStorage } from "../utils/scopedStorage.js";
import {
  applyReplayToolEdits,
  awaitStartingStreams,
  getSentMiddlewareReplayRecords,
  noteStreamCall,
  runWithMiddlewareReplay,
  startingStreamCalls,
  unsentToolEdits,
  wrapsReplayLayer,
} from "../middleware/wrapLanguageModel.js";
import { deferredToolNames } from "../tools/toolDiscovery.js";
import {
  buildAddedToolNameMaps,
  MAX_COPY_VISITS,
  mergeUsage,
  messageBuilderToOpenAI,
  openAIToMessageBuilder,
  v3ResponseFormatToOpenAI,
  v3ToolChoiceToOpenAI,
  v3ToolsToOpenAI,
} from "./openaiChatCompletionsClient.js";
import { createStreamChannel } from "../core/streamChannel.js";
import { readWireUsage, splitIncludedPart } from "./rules/wireUsage.js";
import {
  CHAT_USAGE,
  TOOL_MESSAGE_OUTPUTS,
  toUnifiedFinishReason,
  withBoundedCacheRead,
} from "./chatCompletionsStepLoop.js";

/**
 * Which inner stream a part came from. An own, enumerable property, so a
 * middleware that copies the part (`{ ...part }`) keeps it; module-private, so
 * nothing outside this file can read or forge it. Its value is an empty frozen
 * token, never the run record itself: a middleware that deep-freezes the parts
 * it buffers must not freeze the record the step still writes to. Only the
 * step that started the stream can turn the token back into its run (its own
 * map), so a part a middleware keeps after the step holds nothing of it.
 */
const STREAM_RUN_OF_PART = Symbol("openaiCompatStreamRunOfPart");

const streamTokenOfPart = (
  part: LanguageModelV3StreamPart,
): object | undefined => {
  const tagged: unknown = Reflect.get(part, STREAM_RUN_OF_PART);
  return typeof tagged === "object" && tagged !== null ? tagged : undefined;
};

// Pull one native chunk at a time and forward cancellation to its iterator.
const chunksToV3Stream = (
  source: AsyncIterable<OpenAICompatStreamChunk>,
  completion: Promise<LanguageModelV3StreamPart>,
  // May return what to do once the cancel has settled.
  cancel: () => (() => void) | undefined,
  tag: (part: LanguageModelV3StreamPart) => LanguageModelV3StreamPart,
): ReadableStream<LanguageModelV3StreamPart> => {
  const iterator = source[Symbol.asyncIterator]();
  // A cancel after the provider settled (a middleware that stops reading
  // before the finish part) closes only the reader: it is not the caller's
  // cancel, and the step's completed tool calls still run.
  let settled = false;
  const markSettled = () => {
    settled = true;
  };
  void completion.then(markSettled, markSettled);
  return new ReadableStream<LanguageModelV3StreamPart>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          controller.enqueue(await completion);
          controller.close();
        } else if (next.value.reasoning) {
          controller.enqueue(
            tag({
              type: "reasoning-delta",
              delta: next.value.reasoning,
            }),
          );
        } else {
          controller.enqueue(
            tag({ type: "text-delta", delta: next.value.content }),
          );
        }
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      const afterwards = settled ? undefined : cancel();
      try {
        await iterator.return?.();
      } finally {
        afterwards?.();
      }
    },
  });
};

/**
 * Settle with `promise`, or reject with the signal's reason once it aborts:
 * a middleware awaiting something of its own before (or while) it streams
 * must not hold the turn past its deadline or the caller's cancel.
 */
function untilAborted<T>(
  pending: PromiseLike<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  const promise = Promise.resolve(pending);
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => undefined);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function* v3StreamToChunks(
  stream: ReadableStream<LanguageModelV3StreamPart>,
  onFinish: (
    part: Extract<LanguageModelV3StreamPart, { type: "finish" }>,
  ) => void,
  // The token of each tagged part this reader takes. The step that owns this
  // reader resolves it against its own streams: another turn (or a later
  // step) may pass on a part one of this module's streams produced.
  onToken: (token: object) => void,
  signal?: AbortSignal,
): AsyncIterable<OpenAICompatStreamChunk> {
  const reader = stream.getReader();
  let done = false;
  try {
    while (true) {
      const next = await untilAborted(reader.read(), signal);
      if (next.done) {
        done = true;
        return;
      }
      const part = next.value;
      const token = streamTokenOfPart(part);
      if (token) {
        onToken(token);
      }
      if (part.type === "text-delta") {
        yield { content: part.delta };
      } else if (part.type === "reasoning-delta") {
        yield { content: "", reasoning: part.delta };
      } else if (part.type === "finish") {
        onFinish(part);
      } else if (part.type === "error") {
        throw part.error;
      }
    }
  } finally {
    try {
      if (!done) {
        // Never waited for: a middleware stream whose cancel does not settle
        // must not hold the abort, the deadline or the stream's own error. Its
        // failure is observed, not raised.
        void reader.cancel(signal?.reason).catch(() => undefined);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // A read still pending on an aborted stream: nothing left to release.
      }
    }
  }
}

/** A number, or undefined for anything else (a cleared or absent field). */
function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/**
 * Whether `b` is still the reply a request produced: that very object, or a
 * shallow copy sharing its content, with content and finish unchanged since
 * it was handed to the middleware (an edit, or a finish the middleware chose,
 * makes the answer the middleware's own).
 */
function sameReply(
  run: { returned?: object; returnedPrint?: string },
  b: object,
): boolean {
  const a = run.returned;
  const { content, finishReason } = b as {
    content?: unknown;
    finishReason?: unknown;
  };
  return (
    a !== undefined &&
    (a === b || (a as { content?: unknown }).content === content) &&
    promptPrint([content, finishReason]) === run.returnedPrint
  );
}

/** A middleware's V3 usage as the chat wire spells it. */
function wireUsageOfV3(
  usage: Extract<LanguageModelV3StreamPart, { type: "finish" }>["usage"],
): OpenAICompatUsage {
  // A negative count is a gateway's "unknown": it is left out, so adding this
  // request to another never subtracts from that one's count, and the total
  // counts only the known counts.
  const known = (count: number | undefined): number | undefined =>
    count === undefined ? 0 : count >= 0 ? count : undefined;
  const input = known(usage.inputTokens.total);
  const output = known(usage.outputTokens.total);
  // A cache count is part of its own request's prompt total: none without one.
  const cacheRead = Math.max(
    0,
    Math.min(usage.inputTokens.cacheRead ?? 0, input ?? 0),
  );
  const reasoning =
    output === undefined ? 0 : (usage.outputTokens.reasoning ?? 0);
  return {
    ...(input !== undefined ? { prompt_tokens: input } : {}),
    ...(output !== undefined ? { completion_tokens: output } : {}),
    total_tokens: (input ?? 0) + (output ?? 0),
    ...(cacheRead > 0
      ? { prompt_tokens_details: { cached_tokens: cacheRead } }
      : {}),
    ...(reasoning > 0
      ? { completion_tokens_details: { reasoning_tokens: reasoning } }
      : {}),
  };
}

/** The sum of some requests' usage, or undefined when there were none. */
function sumUsages(
  usages: OpenAICompatUsage[] | undefined,
): OpenAICompatUsage | undefined {
  return usages?.reduce<OpenAICompatUsage | undefined>(
    (sum, usage) => mergeUsage(sum, usage),
    undefined,
  );
}

/** The tool calls a reply carries, as one comparable string. */
function replyToolCallIds(reply: object | undefined): string {
  const content = (reply as { content?: unknown } | undefined)?.content;
  return JSON.stringify(
    (Array.isArray(content) ? content : [])
      .filter((part) => part?.type === "tool-call")
      .map((part) => part.toolCallId),
  );
}

/**
 * The request a generate() step's middleware answered with: the one whose
 * reply it returned (by identity or a shallow copy), else the one whose tool
 * calls it returned, else the latest that succeeded. Only the first match
 * means the answer is that request's own reply.
 */
function chooseGenerateRun<
  T extends {
    settled?: { ok: boolean; order: number };
    returned?: object;
    returnedPrint?: string;
  },
>(
  runs: T[],
  returned: object | undefined,
): { run: T; ownReply: boolean } | undefined {
  const latestFirst = runs
    .filter((run) => run.settled?.ok === true)
    .sort((a, b) => (b.settled?.order ?? 0) - (a.settled?.order ?? 0));
  const own = latestFirst.find(
    (run) => returned !== undefined && sameReply(run, returned),
  );
  if (own) {
    return { run: own, ownReply: true };
  }
  const calls = replyToolCallIds(returned);
  const run =
    (calls === "[]"
      ? undefined
      : latestFirst.find((r) => replyToolCallIds(r.returned) === calls)) ??
    latestFirst[0];
  return run ? { run, ownReply: false } : undefined;
}

let unprintable = 0;

/**
 * A prompt's or reply's fingerprint for edit detection: a bigint prints apart
 * from the string of its digits, and a value that cannot print (a cycle, a
 * throwing getter, a graph past the visit budget) gets a fingerprint nothing
 * else equals, so it reads as edited.
 */
function promptPrint(prompt: unknown): string {
  let visits = 0;
  try {
    return JSON.stringify(prompt, (_key, value) => {
      if (++visits > MAX_COPY_VISITS) {
        throw new RangeError("prompt fingerprint over budget");
      }
      return typeof value === "bigint" ? { bigint: `${value}` } : value;
    });
  } catch {
    return `unprintable:${unprintable++}`;
  }
}

/**
 * A tool message rebuilt from an edited prompt keeps the structured output its
 * original carried, unless a middleware changed its text. Results sharing a
 * call id and wire text (`1` and `"1"`) are told apart by the part each came
 * from, and by order where a middleware rebuilt the part; when an edit dropped
 * or added one, they keep the wire text.
 */
function carryToolOutputs<M extends object>(
  rebuilt: M[],
  from: ReadonlyArray<Record<string, unknown>>,
  origins: WeakMap<object, Record<string, unknown>>,
): M[] {
  const keyOf = (m: Record<string, unknown>): string =>
    JSON.stringify([m.tool_call_id, m.content]);
  const sources = new Map<string, Array<Record<string, unknown>>>();
  for (const m of from) {
    if (m.role === "tool" && TOOL_MESSAGE_OUTPUTS.has(m)) {
      const key = keyOf(m);
      sources.set(key, [...(sources.get(key) ?? []), m]);
    }
  }
  const survivors = new Map<string, number>();
  // The sources some survivor still names as where it came from.
  const claimed = new Set<Record<string, unknown>>();
  const ownSource = (
    message: Record<string, unknown>,
    key: string,
  ): Record<string, unknown> | undefined => {
    const source = origins.get(message);
    return source && sources.get(key)?.includes(source) ? source : undefined;
  };
  for (const message of rebuilt as Array<Record<string, unknown>>) {
    if (message.role === "tool") {
      const key = keyOf(message);
      survivors.set(key, (survivors.get(key) ?? 0) + 1);
      const source = ownSource(message, key);
      if (source) {
        claimed.add(source);
      }
    }
  }
  const used = new Map<string, number>();
  for (const message of rebuilt as Array<Record<string, unknown>>) {
    if (message.role !== "tool") {
      continue;
    }
    const key = keyOf(message);
    const candidates = sources.get(key);
    // One source, or as many survivors as sources.
    if (
      !candidates ||
      (candidates.length > 1 && candidates.length !== survivors.get(key))
    ) {
      continue;
    }
    // A survivor that still names its source takes that one, wherever a
    // middleware moved it. The others take the sources nobody named, in
    // order: with none named that is every source in order, as before.
    let source = ownSource(message, key);
    if (!source) {
      let index = used.get(key) ?? 0;
      while (index < candidates.length && claimed.has(candidates[index])) {
        index++;
      }
      used.set(key, index + 1);
      source = candidates[index];
    }
    if (source) {
      TOOL_MESSAGE_OUTPUTS.set(message, TOOL_MESSAGE_OUTPUTS.get(source));
    }
  }
  return rebuilt;
}

/**
 * A step's provider result with its tool calls replaced by those a
 * `wrapGenerate` middleware returned; no calls left means the step did not
 * stop for tools.
 */
function withMiddlewareToolCalls(
  result: OpenAICompatSSEResult,
  calls: Array<{ toolCallId: string; toolName: string; input: string }>,
  toWire: Map<string, string> | undefined,
  middlewareFinish?: string,
): OpenAICompatSSEResult {
  const toolCalls: OpenAICompatSSEResult["toolCalls"] = new Map();
  calls.forEach((call, index) => {
    toolCalls.set(index, {
      id: call.toolCallId,
      name: toWire?.get(call.toolName) ?? call.toolName,
      argsBuffered: call.input,
    });
  });
  // Tool calls the middleware returned end the step for them; otherwise the
  // middleware's own finish is the step's (a content filter it applied must
  // reach the caller), the provider's the fallback. It arrives unified; the
  // step result holds the wire spelling every loop check reads, so an empty
  // tool turn still gets its bounded re-ask.
  const wireFinish =
    middlewareFinish === undefined
      ? undefined
      : (middlewareFinish.replace(
          /-/g,
          "_",
        ) as OpenAICompatSSEResult["finishReason"]);
  // A middleware that took the calls out of a reply that had them (a refusal
  // in their place) leaves the provider's "tool-calls" finish stale: nothing
  // is left to run, so the step ends as an answer. A provider reply that was
  // empty to begin with keeps its finish, for the loop's bounded re-ask.
  const removedCalls = toolCalls.size === 0 && result.toolCalls.size > 0;
  // A content filter ends the step, whoever reported it: the calls beside it
  // do not run, as when a middleware's own filter replaces the reply.
  if (
    wireFinish === "content_filter" ||
    result.finishReason === "content_filter"
  ) {
    return { ...result, toolCalls: new Map(), finishReason: "content_filter" };
  }
  const finishReason: OpenAICompatSSEResult["finishReason"] =
    toolCalls.size > 0
      ? wireFinish === "length"
        ? "length"
        : "tool_calls"
      : removedCalls && wireFinish === "tool_calls"
        ? "stop"
        : (wireFinish ??
          (result.finishReason === "tool_calls"
            ? "stop"
            : result.finishReason));
  return { ...result, toolCalls, finishReason };
}

/**
 * Runs each step of the Chat Completions loop through the caller's model
 * middleware (generate() through wrapGenerate, stream() through wrapStream).
 * The provider's result stays authoritative for the loop; what the middleware
 * changed is carried into the request and the answer. Also owns the turn
 * state that outlives a step: whether a middleware answered the last step,
 * its raw finish reason, and the prompt a post-stream recovery builds on.
 */
export function createChatCompletionsStepMiddleware(ctx: {
  options: StreamOptions;
  modelId: string;
  providerName: string;
  toolsRecord: Record<string, Tool>;
  v3Sampling: Omit<LanguageModelV3CallOptions, "prompt">;
  schemaJson: Record<string, unknown> | undefined;
  responseFormatSuppressed: boolean;
  schemaResponseFormat: OpenAICompatResponseFormat | undefined;
  abortSignal: AbortSignal | undefined;
  replayReasoning: boolean;
  shownTimeoutMs: number | undefined;
  pushStepFinish: (pushChunk: (chunk: OpenAICompatStreamChunk) => void) => void;
  /** Stops the turn when a step's stream is cancelled by its reader. */
  closeConsumer: () => void;
  adjustResponseFormat: (
    format: OpenAICompatResponseFormat | undefined,
    modelId: string,
  ) => OpenAICompatResponseFormat | undefined;
  suppressResponseFormatWithTools: () => boolean;
  getAISDKModel: () => Promise<LanguageModel>;
}) {
  const {
    options,
    modelId,
    toolsRecord,
    v3Sampling,
    schemaJson,
    responseFormatSuppressed,
    schemaResponseFormat,
    abortSignal,
    replayReasoning,
    shownTimeoutMs,
    pushStepFinish,
    closeConsumer,
    adjustResponseFormat,
    suppressResponseFormatWithTools,
    getAISDKModel,
  } = ctx;
  const providerNameForLoop = ctx.providerName;
  // Whether a middleware answered the turn's last step itself, without
  // calling `doStream` (guardrails' precall block): the post-drain
  // structured-output re-ask must not ask the provider in its place.
  let lastStepAnsweredByMiddleware = false;
  // Set once the provider rejected the schema format and the turn went on
  // with the schema in the prompt: no later request restores the format.
  let schemaFormatRejected = false;
  // Orders the settling of generate() requests a step's middleware started.
  let generateSettleOrder = 0;
  // Middleware steps started in this turn, to tell the first one apart.
  let middlewareStepsStarted = 0;
  // The verbatim finish reason a middleware gave for a step it answered
  // itself (`raw`, e.g. "blocked"), reported as the turn's raw reason.
  let middlewareRawFinish: string | undefined;
  // The conversation the last provider step was sent when a middleware
  // rewrote its prompt (a stream-only redaction): the post-drain re-ask builds
  // on it, not on the loop's own, so removed text is not sent again. The
  // messages the loop appended after that prompt (the step's tool call and
  // results) are added from where the step's conversation stood.
  let lastStepRewrite: OpenAICompatStepRewrite;
  // Rewrites made by editing the step's own prompt in place (not by handing
  // back a replacement): the native loop kept those in its conversation, so
  // the chosen one becomes the history of every later step.
  const inPlaceRewrites = new WeakSet<object>();
  const setStepRewrite = (rewrite: OpenAICompatStepRewrite): void => {
    lastStepRewrite = rewrite;
  };
  // Both of the above as they stood before the latest step, restored when
  // the loop discards that step (a tools-off re-ask that produced nothing):
  // the turn's answer is then the earlier step's, and so is its prompt.
  let answeredByMiddlewareBeforeStep = false;
  let rawFinishBeforeStep: string | undefined;
  let rewriteBeforeStep: OpenAICompatStepRewrite;
  // Puts back the loop conversation an in-place edit replaced in the latest
  // step, for the same discard.
  let restoreLoopBeforeStep: (() => void) | undefined;
  let activeStep:
    | {
        prompt: LanguageModelV3CallOptions["prompt"];
        // Stream calls of the chain still starting when this step began.
        startedBefore?: ReadonlySet<object>;
        // Original wire messages for this step's tool-result parts.
        toolOrigins: WeakMap<object, Record<string, unknown>>;
        // The prompt as handed to the middleware, serialized, so an edit
        // made in place is told apart from no edit.
        promptSnapshot: string;
        // The loop's conversation this step's prompt was built from, and
        // its length then: later appends are the step's own tool exchange.
        loop: Array<Record<string, unknown>>;
        loopLength: number;
        // Whether this is the turn's first middleware step.
        first: boolean;
        // Its number among the turn's middleware steps, which is what the
        // step's async context carries.
        ordinal: number;
        // This step's own copy of the sampling options, so a middleware
        // that edits an array in place (stopSequences) edits this step
        // only, never the caller's options or the next step.
        sampling: Omit<LanguageModelV3CallOptions, "prompt">;
        // Registry → wire names for this step, tools hydrated mid-turn
        // included, used to put a rewritten prompt back on the wire.
        toWire: Map<string, string>;
        // Wire → registry names: the turn's own map, which the loop dispatches
        // by and this step adds the names it sends to.
        fromWire: Map<string, string>;
        run: OpenAICompatStepRun;
        /**
         * The inner stream each finish part of THIS step came from, with the
         * prompt rewrite that request was sent with. A middleware that starts
         * more than one inner stream and passes one on hands back that
         * stream's own finish part, so the part says which provider result,
         * and which prompt, the step's answer goes with. Owned by the step: a
         * finish part a middleware kept from an earlier step names nothing
         * here.
         */
        finishRuns?: WeakMap<object, OpenAICompatStreamRun>;
        /**
         * The inner stream each part token names, for this step's streams
         * only: dropped with the step, so a part kept afterwards resolves to
         * nothing and keeps no run alive.
         */
        runOfToken?: Map<object, OpenAICompatStreamRun>;
        /** Every inner stream the middleware started this step, in order. */
        streamRuns?: OpenAICompatStreamRun[];
        // generate() only: the usage of every provider request this step's
        // middleware completed, so a wrapGenerate that called the model
        // more than once is billed for each call, not only the last.
        completedUsages?: OpenAICompatUsage[];
        // stream() only: the usage of each request a wrapStream made through
        // `doGenerate` (an inspection of the reply), billed beside the step.
        auxiliaryUsages?: OpenAICompatUsage[];
        // stream() only: the usage objects (and their token-count objects)
        // those inspections returned, so an answer that hands one back is
        // told from another request that reports the same counts.
        auxiliaryUsageObjects?: WeakSet<object>;
        // generate() only: every provider request this step's middleware
        // started, with its outcome once settled (in settle order) and the
        // reply object handed back for it. The step completes with the
        // middleware's fulfilled answer; a request still in flight then (a
        // wrapper that raced two calls) is cancelled, not awaited.
        generateRuns?: Array<{
          settled?:
            | { ok: true; value: OpenAICompatSSEResult; order: number }
            | { ok: false; error: unknown; order: number };
          returned?: object;
          // Its content as handed over, to tell an edit from the reply.
          returnedPrint?: string;
          // The prompt rewrite this request was sent with.
          rewrite: OpenAICompatStepRewrite;
        }>;
        // generate() only: cancels this step's requests still in flight.
        outstanding?: AbortController;
        // The tool choice shown to the middleware, serialized, so a changed
        // choice is told apart from none.
        toolChoiceSnapshot?: string;
        // stream() with an opted-in layer only: untouched copies of the tools
        // and tool choice shown, which the replay records are applied to.
        offered?: Pick<LanguageModelV3CallOptions, "tools" | "toolChoice">;
        /** The request declares no tools, whatever a middleware adds. */
        toolFree?: boolean;
        // Fits an auxiliary request to the window.
        fit?: Parameters<OpenAICompatMiddlewareStep>[0]["fit"];
        // generate() only: the response format shown to the middleware as
        // `responseFormat`, and the wire format it stands for.
        shownFormat?: {
          v3: NonNullable<LanguageModelV3CallOptions["responseFormat"]>;
          snapshot: string;
        };
        // The tools as handed to the middleware, serialized, so an edit
        // made in place counts as an edit.
        toolsSnapshot: string | undefined;
      }
    | undefined;
  // The step that started a middleware chain. A middleware may keep its inner
  // model call and invoke it later (a timer, a retry); it still carries that
  // step's async context, so a call from a step that already ended is refused.
  // It holds the step's number, never the step: a connection keeps the context
  // it was opened in for as long as the pool keeps it, and the step holds the
  // whole conversation.
  const stepScope = new ScopedStorage<number>();
  // The prompts of steps that ended: a call that carries one (a saved inner
  // call invoked from a later step's wrapper) belongs to that ended step
  // whatever async context it runs in.
  const endedStepPrompts = new WeakSet<object>();
  const refuseEndedStepCall = (params?: LanguageModelV3CallOptions): void => {
    const owner = stepScope.getStore();
    if (
      (owner !== undefined && owner !== activeStep?.ordinal) ||
      (params?.prompt !== undefined && endedStepPrompts.has(params.prompt))
    ) {
      throw new Error(
        `${providerNameForLoop}: a middleware called a step's model after that step ended`,
      );
    }
  };
  // Every wire name that already means a tool: those the turn has sent, the
  // registered names that need no mapping and so go out literally (a discovery
  // map lists only what it renamed), and the deferred catalog's, which a model
  // may call undeclared. A name among `claiming` is not held against itself.
  const takenWireNames = (
    step: NonNullable<typeof activeStep>,
    claiming: readonly string[],
  ): Set<string> =>
    new Set<string>([
      ...step.fromWire.keys(),
      ...Object.keys(toolsRecord).filter(
        (name) => !step.toWire.has(name) && !claiming.includes(name),
      ),
      ...[...deferredToolNames(toolsRecord)].filter(
        (name) => !claiming.includes(name),
      ),
    ]);
  // Registry → wire names, with each of `names` given one for the rest of the
  // turn: a tool keeps its first wire name, and a wire name means one tool.
  const claimWireNames = (
    step: NonNullable<typeof activeStep>,
    names: readonly string[],
  ): Map<string, string> => {
    const fresh = [...new Set(names)].filter((name) => !step.toWire.has(name));
    if (fresh.length > 0) {
      const extra = buildAddedToolNameMaps(fresh, takenWireNames(step, fresh));
      for (const name of fresh) {
        const wire = extra?.toWire.get(name) ?? name;
        step.toWire.set(name, wire);
        step.fromWire.set(wire, name);
      }
    }
    return step.toWire;
  };
  // Ends the turn when a step's middleware has cancelled every stream it
  // started and is not starting another: nothing is left to pass on, and it
  // may never settle. A retry it makes right after cancel() is registered
  // first, and so is a call of this step that has not reached the next layer.
  const endWhenNoStreamLeft = (step: NonNullable<typeof activeStep>): void => {
    const check = (): void => {
      const earlier = step.startedBefore ?? new Set<object>();
      if (awaitStartingStreams(stepBaseModel, earlier, later)) {
        return;
      }
      const runs = step.streamRuns ?? [];
      if (step === activeStep && runs.every((run) => run.cancelled)) {
        closeConsumer();
      }
    };
    const later = (): void => {
      setTimeout(check, 0);
    };
    later();
  };
  // What one step's model call sends, from the parameters the middleware
  // chain handed down: the step's own conversation unless the middleware
  // rewrote the prompt, and its own sampling unless it changed any.
  const prepareStepCall = (
    params: LanguageModelV3CallOptions | undefined,
    records: ReadonlyMap<string, MiddlewareReplayRecord> | undefined,
  ): {
    step: NonNullable<typeof activeStep>;
    conversation: ReturnType<typeof messageBuilderToOpenAI> | undefined;
    rewrite: OpenAICompatStepRewrite;
    sampled: StreamOptions | undefined;
    responseFormatOverride: OpenAICompatResponseFormat | null | undefined;
    toolsOverride: OpenAICompatChatTool[] | null | undefined;
    toolChoiceOverride: OpenAICompatToolChoiceWire | null | undefined;
    stepTimeoutMs: number | null | undefined;
  } => {
    refuseEndedStepCall(params);
    const step = activeStep;
    if (!step) {
      throw new Error(
        `${providerNameForLoop}: a stream step's model was called outside its step`,
      );
    }
    // generate() declares the tools its middleware returned, as its native
    // path built the request from them; tool calls still run against the
    // registered tools, as they did there. stream() keeps its list, plus what
    // the layers that opted in to replay changed about it.
    const honoured = step.offered
      ? applyReplayToolEdits(step.offered, records)
      : undefined;
    const declared = options.stepWire === "generate" ? params : honoured;
    let toolsOverride: OpenAICompatChatTool[] | null | undefined;
    const toWire = step.toWire;
    // By content: a copied but unchanged list is not an edit.
    const toolsEdited =
      (options.stepWire === "generate" || honoured !== undefined) &&
      JSON.stringify(declared?.tools) !== step.toolsSnapshot;
    if (toolsEdited) {
      // A declaration the middleware added gets a wire-safe name of its own;
      // tools already sent keep theirs, since the conversation may reference
      // them.
      claimWireNames(
        step,
        (declared?.tools ?? [])
          .filter((t) => t.type === "function")
          .map((t) => t.name),
      );
      toolsOverride = v3ToolsToOpenAI(declared?.tools, toWire) ?? null;
    } else if (
      !honoured &&
      params?.tools !== undefined &&
      params.tools !== step.sampling.tools
    ) {
      logger.warn(
        `${providerNameForLoop}: middleware rewrote 'tools' on the streaming path; tool rewrites are not applied to the wire request yet — the original tool list was sent.`,
      );
    }
    if (honoured) {
      const unsent = unsentToolEdits(params ?? {}, honoured);
      if (unsent.length > 0) {
        logger.warn(
          `${providerNameForLoop}: middleware edited ${unsent.join(" and ")} on the streaming path and that edit was not sent. stream() sends only edits it has a record of, from layers that opted in with schemaResend: "replay-transform"; there is none for a layer that did not opt in or returned duplicate tool names, or when the record was lost (the browser build, or work queued from another async context).`,
        );
      }
    }
    // Untouched prompt: the loop's own conversation goes out byte for byte.
    // An edit is a replaced array or one changed in place, so it is
    // judged against the snapshot taken before the middleware ran.
    const conversation =
      Array.isArray(params?.prompt) &&
      (params.prompt !== step.prompt ||
        promptPrint(params.prompt) !== step.promptSnapshot)
        ? carryToolOutputs(
            messageBuilderToOpenAI(
              params.prompt as OpenAICompatMessage[],
              toWire,
              replayReasoning,
              step.toolOrigins,
            ),
            step.loop,
            step.toolOrigins,
          )
        : undefined;
    // Stop sequences are compared by content against the caller's
    // untouched list: the step's copy may have been edited in place.
    const samplingChanged =
      params?.maxOutputTokens !== v3Sampling.maxOutputTokens ||
      params?.temperature !== v3Sampling.temperature ||
      params?.topP !== v3Sampling.topP ||
      params?.seed !== v3Sampling.seed ||
      params?.presencePenalty !== v3Sampling.presencePenalty ||
      params?.frequencyPenalty !== v3Sampling.frequencyPenalty ||
      JSON.stringify(params?.stopSequences) !==
        JSON.stringify(v3Sampling.stopSequences);
    // Every supported field is taken from the transformed parameters, so a
    // middleware that clears one (`temperature: undefined`) leaves it to the
    // provider's default. An empty stop-sequence list is kept, so a middleware
    // can clear the caller's stop sequences as well as replace them.
    const sampled: StreamOptions | undefined = samplingChanged
      ? ({
          ...options,
          seed: numberOrUndefined(params?.seed),
          presencePenalty:
            typeof params?.presencePenalty === "number"
              ? params.presencePenalty
              : undefined,
          frequencyPenalty:
            typeof params?.frequencyPenalty === "number"
              ? params.frequencyPenalty
              : undefined,
          maxTokens:
            typeof params?.maxOutputTokens === "number"
              ? params.maxOutputTokens
              : undefined,
          temperature:
            typeof params?.temperature === "number"
              ? params.temperature
              : undefined,
          topP: typeof params?.topP === "number" ? params.topP : undefined,
          stopSequences: Array.isArray(params?.stopSequences)
            ? [...params.stopSequences]
            : undefined,
        } as StreamOptions)
      : undefined;
    // stream(): a rewrite of the turn's first prompt is the loop's history from
    // here on (as release's stream path ran), so text a transformParams removed
    // is never sent again; later steps' edits stay per step, and there is no
    // separate copy to recover from. generate(): each request keeps its own
    // rewrite, and the step takes the one that goes with the returned reply.
    const rewrite: OpenAICompatStepRewrite = conversation
      ? {
          conversation: conversation as Array<Record<string, unknown>>,
          tail: { loop: step.loop, from: step.loopLength },
        }
      : undefined;
    if (rewrite && params?.prompt === step.prompt) {
      inPlaceRewrites.add(rewrite);
    }
    if (conversation && step.first && options.stepWire !== "generate") {
      step.loop.splice(0, step.loopLength, ...conversation);
      step.loopLength = conversation.length;
      setStepRewrite(undefined);
    } else if (options.stepWire !== "generate") {
      setStepRewrite(rewrite);
    }
    // generate()'s middleware sees the step's response format and may
    // clear or replace it, as on the native generate path, where the
    // request was built from the transformed parameters. Unchanged, the
    // step sends its own format.
    let responseFormatOverride: OpenAICompatResponseFormat | null | undefined;
    if (
      !step.shownFormat &&
      options.stepWire === "generate" &&
      !schemaFormatRejected &&
      params?.responseFormat !== undefined
    ) {
      // A format the middleware added where the caller set none, until the
      // provider rejects a format: after that the turn runs on the schema in
      // the prompt, and adding it back would send the rejected request on
      // every step. An explicit text format goes out too, as the native
      // generate path sent it (`response_format: { type: "text" }`).
      responseFormatOverride = adjustResponseFormat(
        v3ResponseFormatToOpenAI(params.responseFormat),
        modelId,
      );
    } else if (step.shownFormat) {
      const next = params?.responseFormat;
      // Only an absent format clears it; a replacement, text included,
      // is converted and sent.
      if (next === undefined) {
        responseFormatOverride = null;
      } else if (JSON.stringify(next) !== step.shownFormat.snapshot) {
        // Judged against the snapshot, so an in-place edit counts too.
        responseFormatOverride = adjustResponseFormat(
          v3ResponseFormatToOpenAI(next),
          modelId,
        );
      }
    }
    // The provider's format-with-tools policy applies to the request as
    // the middleware left it: a format it added, or the step's own, is
    // not sent alongside tools on a backend that rejects the combination.
    // With no tools left, a format the middleware set still goes out.
    const effectiveHasTools =
      !step.toolFree &&
      (toolsOverride !== undefined
        ? (toolsOverride?.length ?? 0) > 0
        : (step.sampling.tools?.length ?? 0) > 0);
    // stream() applies both rules to the tools an opted-in layer changed.
    const streamToolsChanged =
      honoured !== undefined && toolsOverride !== undefined;
    if (
      effectiveHasTools &&
      (streamToolsChanged ||
        (options.stepWire === "generate" &&
          (responseFormatOverride ?? step.shownFormat) !== undefined &&
          responseFormatOverride !== null)) &&
      suppressResponseFormatWithTools()
    ) {
      responseFormatOverride = null;
    }
    // The turn's schema format was held back only because the step declared
    // tools. A middleware that removed every tool (and left the format
    // alone) leaves a tool-free request, which carries the schema format,
    // as the native generate path decided it from the transformed tools.
    if (
      (options.stepWire === "generate" || streamToolsChanged) &&
      responseFormatSuppressed &&
      !schemaFormatRejected &&
      schemaResponseFormat !== undefined &&
      toolsOverride !== undefined &&
      !effectiveHasTools &&
      // As handed to the middleware, which may clear the list in place.
      (step.toolsSnapshot ?? "[]") !== "[]" &&
      !step.shownFormat &&
      responseFormatOverride === undefined
    ) {
      responseFormatOverride = schemaResponseFormat;
    }
    // generate()'s middleware may change the step's tool choice (on stream(),
    // an opted-in layer's), as the native path built it from the transformed
    // parameters. A choice added to a step
    // that had none counts too (the snapshot is absent); the tools-off re-ask
    // and the declared-name check still apply when the request is built.
    let toolChoiceOverride: OpenAICompatToolChoiceWire | null | undefined;
    const transformedToolChoice =
      declared?.toolChoice === undefined
        ? undefined
        : JSON.stringify(declared.toolChoice);
    if (
      (options.stepWire === "generate" || honoured !== undefined) &&
      transformedToolChoice !== step.toolChoiceSnapshot
    ) {
      toolChoiceOverride = declared?.toolChoice
        ? (v3ToolChoiceToOpenAI(declared.toolChoice, toWire) ?? null)
        : null;
    }
    // generate()'s per-request timeout, as its native path read it from the
    // transformed parameters: a middleware that changed it sets this
    // request's budget. The whole-turn deadline is not affected.
    const transformedTimeoutMs = (
      params?.providerOptions as
        | { neurolink?: { timeoutMs?: unknown } }
        | undefined
    )?.neurolink?.timeoutMs;
    // A middleware that removed the field asks for the provider's default.
    const stepTimeoutMs =
      options.stepWire !== "generate"
        ? undefined
        : // 0 turns the per-step timer off, as it does on the native path.
          typeof transformedTimeoutMs === "number" &&
            transformedTimeoutMs >= 0 &&
            transformedTimeoutMs !== shownTimeoutMs
          ? transformedTimeoutMs
          : shownTimeoutMs !== undefined && transformedTimeoutMs === undefined
            ? null
            : undefined;
    return {
      step,
      conversation,
      rewrite,
      sampled,
      responseFormatOverride,
      toolsOverride,
      toolChoiceOverride,
      stepTimeoutMs,
    };
  };
  // A request made around a step, fitted like the step's own. Its prompt is
  // edited where the reclaim acted and nowhere else: every message that stays
  // is the caller's own object, files and providerOptions included.
  const fitAuxiliary = (
    owner: NonNullable<typeof activeStep>,
    params: LanguageModelV3CallOptions,
  ): LanguageModelV3CallOptions => {
    if (!owner.fit || !Array.isArray(params?.prompt)) {
      return params;
    }
    const sources = params.prompt.map((message) =>
      messageBuilderToOpenAI(
        [message] as OpenAICompatMessage[],
        owner.toWire,
        replayReasoning,
      ),
    );
    const wire = sources.flat();
    const tools = v3ToolsToOpenAI(params.tools, owner.toWire);
    const fitted = owner.fit(
      wire,
      tools,
      // Counted only when it goes out beside these tools.
      params.responseFormat &&
        !(tools?.length && suppressResponseFormatWithTools())
        ? v3ResponseFormatToOpenAI(params.responseFormat)
        : undefined,
      params.maxOutputTokens,
    );
    if (fitted === wire) {
      return params;
    }
    const kept = new Set(fitted);
    // Results the reclaim shortened, by the wire message they replace, and
    // the messages it added, by the wire message they precede.
    const shortened = new Map<object, string>();
    const added = new Map<object | undefined, typeof fitted>();
    let pending: typeof fitted = [];
    let at = 0;
    for (const message of fitted) {
      let source = wire.indexOf(message, at);
      if (source < 0 && message.role === "tool") {
        source = wire.findIndex(
          (w, index) =>
            index >= at &&
            w.role === "tool" &&
            w.tool_call_id === message.tool_call_id,
        );
        if (source >= 0) {
          shortened.set(wire[source] as object, message.content);
        }
      }
      if (source < 0) {
        pending.push(message);
        continue;
      }
      if (pending.length > 0) {
        added.set(wire[source], pending);
        pending = [];
      }
      at = source + 1;
    }
    added.set(undefined, pending);
    const inserted = (before: object | undefined) =>
      openAIToMessageBuilder(
        added.get(before) ?? [],
      ) as LanguageModelV3CallOptions["prompt"];
    const prompt = params.prompt.flatMap((message, index) => {
      const own = sources[index] ?? [];
      const before = own.flatMap((w) => inserted(w));
      if (own.length > 0 && !own.some((w) => kept.has(w) || shortened.has(w))) {
        return before;
      }
      if (message.role !== "tool" || !own.some((w) => shortened.has(w))) {
        return [...before, message];
      }
      let result = 0;
      return [
        ...before,
        {
          ...message,
          content: message.content.map((part) => {
            if (part.type !== "tool-result") {
              return part;
            }
            const preview = shortened.get(own[result++] as object);
            return preview === undefined
              ? part
              : {
                  ...part,
                  output: { type: "text" as const, value: preview },
                };
          }),
        },
      ];
    });
    return { ...params, prompt: [...prompt, ...inserted(undefined)] };
  };
  const stepBaseModel: LanguageModelV3 = {
    specificationVersion: "v3" as const,
    provider: providerNameForLoop,
    modelId,
    supportedUrls: {},
    // generate() on this engine: the middleware chain runs through
    // wrapGenerate, as on the native generate path, and `doGenerate` runs
    // one step of the loop and hands its whole reply back at once.
    doGenerate: async (params) => {
      // A call from a step that already ended sends nothing.
      refuseEndedStepCall(params);
      // On stream(), doStream is the step: a wrapStream that calls doGenerate
      // to inspect a reply is an auxiliary request, so it goes straight to
      // the model and its tool calls never reach the loop.
      if (!activeStep || options.stepWire !== "generate") {
        // A middleware call that outlived its step (a delayed inner call
        // after the turn ended) sends nothing once the turn was cancelled:
        // the caller already has the abort.
        abortSignal?.throwIfAborted();
        // The step that asked, not whichever is active when the reply lands.
        const owner = activeStep;
        const model = await getAISDKModel();
        if (typeof model === "string") {
          throw new Error("Native model handle required");
        }
        // The turn may have been cancelled, or the step ended, while the
        // model was looked up.
        abortSignal?.throwIfAborted();
        refuseEndedStepCall(params);
        // stream() shows an opted-in chain the step's toolChoice. An
        // inspection is not the step, so it is not handed that choice (a
        // forced one would turn a judge's reply into a tool call); one a
        // middleware set goes out, as before.
        let inspected = params;
        if (
          owner?.offered &&
          params.toolChoice !== undefined &&
          promptPrint(params.toolChoice) === owner.toolChoiceSnapshot
        ) {
          inspected = { ...params };
          delete inspected.toolChoice;
        }
        // A middleware may have grown it past the window.
        const asked = owner ? fitAuxiliary(owner, inspected) : inspected;
        const auxiliary = await model.doGenerate(
          abortSignal
            ? {
                ...asked,
                abortSignal: AbortSignal.any(
                  [abortSignal, params?.abortSignal].filter(
                    (signal) => signal !== undefined,
                  ),
                ),
              }
            : asked,
        );
        // Its tokens were spent: they join the step they were made in, once.
        if (owner && options.stepWire !== "generate") {
          (owner.auxiliaryUsages ??= []).push(wireUsageOfV3(auxiliary.usage));
          const seen = (owner.auxiliaryUsageObjects ??= new WeakSet());
          for (const object of [
            auxiliary.usage,
            auxiliary.usage?.inputTokens,
            auxiliary.usage?.outputTokens,
          ]) {
            if (typeof object === "object" && object !== null) {
              seen.add(object);
            }
          }
        }
        return auxiliary;
      }
      // The records of the invocation sending this request, read before
      // anything is awaited, so its rejection carries its own.
      const replayRecords = getSentMiddlewareReplayRecords(stepBaseModel);
      const {
        step,
        conversation,
        rewrite,
        sampled,
        responseFormatOverride,
        toolsOverride,
        toolChoiceOverride,
        stepTimeoutMs,
      } = prepareStepCall(params, undefined);
      const outstanding = (step.outstanding ??= new AbortController());
      const runSignal = params?.abortSignal
        ? AbortSignal.any([params.abortSignal, outstanding.signal])
        : outstanding.signal;
      const ran = step.run({
        ...(conversation ? { conversation } : {}),
        ...(sampled ? { options: sampled } : {}),
        ...(responseFormatOverride !== undefined
          ? { responseFormat: responseFormatOverride }
          : {}),
        ...(toolsOverride !== undefined ? { tools: toolsOverride } : {}),
        ...(toolChoiceOverride !== undefined
          ? { toolChoice: toolChoiceOverride }
          : {}),
        ...(stepTimeoutMs !== undefined ? { stepTimeoutMs } : {}),
        ...(replayRecords ? { replayRecords } : {}),
        abortSignal: runSignal,
        // The reply reaches the caller through the middleware's result.
        pushChunk: () => undefined,
      });
      const entry: NonNullable<typeof step.generateRuns>[number] = {
        rewrite,
      };
      (step.generateRuns ??= []).push(entry);
      ran.then(
        (value) => {
          entry.settled = { ok: true, value, order: ++generateSettleOrder };
        },
        (error: unknown) => {
          entry.settled = { ok: false, error, order: ++generateSettleOrder };
        },
      );
      const result = await ran;
      if (result.usage) {
        (step.completedUsages ??= []).push(withBoundedCacheRead(result.usage));
      }
      const counts = readWireUsage(CHAT_USAGE, result.usage);
      const content: LanguageModelV3Content[] = [];
      if (result.reasoning) {
        content.push({ type: "reasoning", text: result.reasoning });
      }
      if (result.text) {
        content.push({ type: "text", text: result.text });
      }
      for (const call of result.toolCalls.values()) {
        content.push({
          type: "tool-call",
          toolCallId: call.id,
          toolName: step.fromWire.get(call.name) ?? call.name,
          input: call.argsBuffered,
        });
      }
      const reply: Awaited<ReturnType<LanguageModelV3["doGenerate"]>> = {
        content,
        finishReason: {
          unified: toUnifiedFinishReason(result.finishReason),
          ...(result.finishReason ? { raw: result.finishReason } : {}),
        },
        // The same per-response split as the delegating adapter: cached
        // and reasoning tokens are parts of their totals, clamped to them,
        // with the remainders as noCache and text.
        usage: (() => {
          const cachedSplit = splitIncludedPart(counts.input, counts.cacheRead);
          const reasoningSplit = splitIncludedPart(
            counts.output,
            counts.reasoning,
          );
          return {
            inputTokens: {
              total: counts.input,
              noCache: cachedSplit.rest,
              cacheRead: cachedSplit.part,
              cacheWrite: undefined,
            },
            outputTokens: {
              total: counts.output,
              text: reasoningSplit.rest,
              reasoning: reasoningSplit.part,
            },
          };
        })(),
        // The request body sent and, on the JSON wire, the response body, with the
        // provider's response id and served model, for a middleware that records
        // replies. A copy: a middleware's edit must not change the loop's own array.
        ...(result.requestBody !== undefined
          ? {
              request: {
                body: structuredClone(
                  result.wireRequestBody ?? result.requestBody,
                ),
              },
            }
          : {}),
        ...(result.id !== undefined ||
        result.model !== undefined ||
        result.responseBody !== undefined
          ? {
              response: {
                headers: {},
                ...(result.id !== undefined ? { id: result.id } : {}),
                ...(result.model !== undefined
                  ? { modelId: result.model }
                  : {}),
                ...(result.responseBody !== undefined
                  ? { body: structuredClone(result.responseBody) }
                  : {}),
              },
            }
          : {}),
        warnings: [],
      };
      entry.returned = reply;
      entry.returnedPrint = promptPrint([content, reply.finishReason]);
      return reply;
    },
    doStream: async (params) => {
      noteStreamCall(stepBaseModel);
      // As in doGenerate: the request carries its invocation's records.
      const replayRecords = getSentMiddlewareReplayRecords(stepBaseModel);
      const {
        step,
        conversation,
        sampled,
        responseFormatOverride,
        toolsOverride,
        toolChoiceOverride,
      } = prepareStepCall(params, replayRecords);
      // A doStream() inside generate() sends the loop's own tools, as before.
      const streamEdits =
        options.stepWire === "generate"
          ? {}
          : {
              ...(responseFormatOverride !== undefined
                ? { responseFormat: responseFormatOverride }
                : {}),
              ...(toolsOverride !== undefined ? { tools: toolsOverride } : {}),
              ...(toolChoiceOverride !== undefined
                ? { toolChoice: toolChoiceOverride }
                : {}),
            };
      const stepChannel = createStreamChannel<OpenAICompatStreamChunk>();
      // This request alone can be cancelled (a stream the middleware drops),
      // beside the caller's own signal.
      const cancel = new AbortController();
      const ran = step.run({
        ...(conversation ? { conversation } : {}),
        ...(sampled ? { options: sampled } : {}),
        ...(replayRecords ? { replayRecords } : {}),
        ...streamEdits,
        abortSignal: params?.abortSignal
          ? AbortSignal.any([params.abortSignal, cancel.signal])
          : cancel.signal,
        pushChunk: stepChannel.push,
      });
      const streamRun: OpenAICompatStreamRun = {
        ran,
        cancel,
        // The rewrite this request went out with, as prepareStepCall left it.
        rewrite: lastStepRewrite,
        // A first step sends the loop's own conversation, which each request
        // may have rewritten in place: what this one was sent is kept, so it
        // can be put back if this is the stream passed on.
        ...(step.first && options.stepWire !== "generate"
          ? { loopConversation: step.loop.slice(0, step.loopLength) }
          : {}),
      };
      const streamToken = Object.freeze({});
      (step.runOfToken ??= new Map()).set(streamToken, streamRun);
      ran.then(
        () => {
          streamRun.settled = true;
        },
        (error: unknown) => {
          streamRun.settled = true;
          streamRun.failed = { error };
        },
      );
      (step.streamRuns ??= []).push(streamRun);
      const completion: Promise<LanguageModelV3StreamPart> = ran.then(
        (result) => {
          stepChannel.close();
          const counts = readWireUsage(CHAT_USAGE, result.usage);
          const finish = {
            type: "finish" as const,
            [STREAM_RUN_OF_PART]: streamToken,
            finishReason: {
              unified: toUnifiedFinishReason(result.finishReason),
              ...(result.finishReason ? { raw: result.finishReason } : {}),
            },
            usage: {
              inputTokens: {
                total: counts.input,
                cacheRead: counts.cacheRead,
              },
              outputTokens: {
                total: counts.output,
                reasoning: counts.reasoning,
              },
            },
          };
          (step.finishRuns ??= new WeakMap()).set(finish, streamRun);
          return finish;
        },
        (error: unknown) => {
          stepChannel.close();
          throw error;
        },
      );
      // The step can reject before the middleware pulls its terminal event.
      void completion.catch(() => undefined);
      // Cancelling a stream whose parts reached the step ends the turn, as a
      // reader that stops does. One that fed nothing may be an extra stream:
      // only its request stops, and the step settles what was passed on.
      const cancelStream = (): (() => void) | undefined => {
        if (streamRun.fed || options.stepWire === "generate") {
          closeConsumer();
          return undefined;
        }
        streamRun.cancelled = true;
        cancel.abort(new Error("the step's middleware cancelled it"));
        return () => endWhenNoStreamLeft(step);
      };
      return {
        stream: chunksToV3Stream(
          stepChannel.iterable,
          completion,
          cancelStream,
          (part) => Object.assign(part, { [STREAM_RUN_OF_PART]: streamToken }),
        ),
      };
    },
  };
  // A wrapper that starts a request and never awaits it must not turn its
  // later failure (its abort at the end of the step included) into an
  // unhandled rejection; a wrapper that awaits it still receives it.
  const generateOnce = stepBaseModel.doGenerate;
  stepBaseModel.doGenerate = (params) => {
    const reply = generateOnce(params);
    void Promise.resolve(reply).catch(() => undefined);
    return reply;
  };

  const stepFor =
    (wrappedStepModel: LanguageModelV3): OpenAICompatMiddlewareStep =>
    async ({
      conversation,
      tools,
      toolNameFromWire,
      pushChunk,
      run,
      responseFormat: stepResponseFormat,
      toolChoice: stepToolChoiceWire,
      toolFree,
      onFailedUsage,
      replay,
      fit,
    }) => {
      const fromWire = toolNameFromWire;
      const prompt = openAIToMessageBuilder(
        conversation,
        fromWire,
        options.stepWire === "generate" ? TOOL_MESSAGE_OUTPUTS : undefined,
      ) as LanguageModelV3CallOptions["prompt"];
      const toolOrigins = new WeakMap<object, Record<string, unknown>>();
      // The inverse conversion emits one message per wire message and one
      // result part per tool message. Capture that pairing before any edits.
      if (
        options.stepWire === "generate" &&
        prompt.length === conversation.length
      ) {
        prompt.forEach((message, index) => {
          const source = conversation[index];
          if (message.role === "tool" && source?.role === "tool") {
            for (const part of message.content) {
              toolOrigins.set(part, source);
            }
          }
        });
      }
      // The tools this step declares, read now: search_tools can hydrate
      // more between steps. Registry names, as in the prompt.
      const stepTools = tools?.map((t) => ({
        type: "function" as const,
        name: fromWire?.get(t.function.name) ?? t.function.name,
        description: t.function.description,
        ...(t.function.strict !== undefined
          ? { strict: t.function.strict }
          : {}),
        // A copy per step, as above.
        inputSchema: structuredClone(t.function.parameters),
      }));
      // Only this step's declarations: a request that declares no tools
      // (the tool-free re-ask) shows the middleware none.
      const sampling: Omit<LanguageModelV3CallOptions, "prompt"> = {
        ...v3Sampling,
        ...(stepTools ? { tools: stepTools } : {}),
        ...(v3Sampling.stopSequences
          ? { stopSequences: [...v3Sampling.stopSequences] }
          : {}),
      };
      // generate() shows the middleware the format this step sends, as
      // its native path did; stream() never showed one.
      const shownFormat =
        options.stepWire === "generate" &&
        stepResponseFormat !== undefined &&
        schemaJson !== undefined
          ? (() => {
              const v3 = {
                type: "json" as const,
                schema: structuredClone(schemaJson),
              };
              return { v3, snapshot: JSON.stringify(v3) };
            })()
          : undefined;
      if (shownFormat) {
        sampling.responseFormat = shownFormat.v3;
      }
      // generate() shows the middleware its per-request timeout, as its
      // native path did, so a middleware can change it.
      if (shownTimeoutMs !== undefined) {
        sampling.providerOptions = {
          neurolink: { timeoutMs: shownTimeoutMs },
        };
      }
      // generate() shows the middleware the step's tool choice in V3
      // form, with registry names, as its native path did. stream() shows it
      // only to a chain with a layer that opted in to replay.
      const streamReplays =
        options.stepWire !== "generate" && wrapsReplayLayer(stepBaseModel);
      if (
        (options.stepWire === "generate" || streamReplays) &&
        stepTools &&
        stepToolChoiceWire !== undefined
      ) {
        sampling.toolChoice =
          typeof stepToolChoiceWire === "string"
            ? { type: stepToolChoiceWire }
            : {
                type: "tool",
                toolName:
                  fromWire?.get(stepToolChoiceWire.function.name) ??
                  stepToolChoiceWire.function.name,
              };
      }
      const ordinal = middlewareStepsStarted++;
      const step: NonNullable<typeof activeStep> = {
        prompt,
        toolOrigins,
        promptSnapshot: promptPrint(prompt),
        loop: conversation as Array<Record<string, unknown>>,
        loopLength: conversation.length,
        first: ordinal === 0,
        ordinal,
        sampling,
        toolsSnapshot: JSON.stringify(sampling.tools),
        ...(toolFree ? { toolFree } : {}),
        ...(fit ? { fit } : {}),
        ...(sampling.toolChoice
          ? { toolChoiceSnapshot: JSON.stringify(sampling.toolChoice) }
          : {}),
        ...(shownFormat ? { shownFormat } : {}),
        ...(streamReplays
          ? {
              offered: structuredClone({
                tools: sampling.tools,
                toolChoice: sampling.toolChoice,
              }),
            }
          : {}),
        toWire: new Map(
          [...fromWire].map(([wire, registry]) => [registry, wire]),
        ),
        fromWire,
        run,
        // A call left over from an earlier step is not waited for.
        startedBefore: startingStreamCalls(stepBaseModel),
      };
      answeredByMiddlewareBeforeStep = lastStepAnsweredByMiddleware;
      rewriteBeforeStep = lastStepRewrite;
      restoreLoopBeforeStep = undefined;
      rawFinishBeforeStep = middlewareRawFinish;
      activeStep = step;
      // The loop's conversation becomes a request's in-place rewrite; when
      // the loop discards the step, the earlier conversation goes back.
      const adoptRewrite = (rewrite: {
        conversation: Array<Record<string, unknown>>;
      }): void => {
        const { loop } = step;
        const before = loop.slice(0, step.loopLength);
        restoreLoopBeforeStep = () =>
          void loop.splice(0, rewrite.conversation.length, ...before);
        loop.splice(0, step.loopLength, ...rewrite.conversation);
        step.loopLength = rewrite.conversation.length;
      };
      let shortCircuitText = "";
      let shortCircuitFinish:
        | Extract<LanguageModelV3StreamPart, { type: "finish" }>
        | undefined;
      // generate()'s middleware result decides which tool calls run, as
      // on the native generate path: a wrapGenerate that replaces a reply
      // with a refusal runs no tool.
      let generatedToolCalls:
        | Array<{ toolCallId: string; toolName: string; input: string }>
        | undefined;
      // The reasoning the caller received (generate()'s middleware result,
      // or the stream that came through wrapStream), which the next request
      // replays (the native path appended the wrapped content).
      let generatedReasoning: string | undefined;
      // generate()'s middleware result, whole: the reply object it
      // returned tells which of the step's requests it answered with.
      let generated:
        | Awaited<ReturnType<LanguageModelV3["doGenerate"]>>
        | undefined;
      // The inner streams whose parts reached this step's own reader. Counted
      // here, not on the run record: a part another turn passes on reaches
      // only that turn's reader.
      const fedSources = new Set<OpenAICompatStreamRun>();
      // Cancels the inner streams still running other than `keep` (the one the
      // middleware passed on, if any), then waits for them to wind down so
      // none can send another request (a retry) afterwards. Only the
      // discarded requests are aborted, never the turn. The wait ends with
      // the turn's own signal.
      const cancelDiscarded = async (
        runs: OpenAICompatStreamRun[] | undefined,
        keep?: OpenAICompatStreamRun,
      ): Promise<void> => {
        const discarded = (runs ?? []).filter(
          (run) => run !== keep && !run.settled,
        );
        if (discarded.length === 0) {
          return;
        }
        for (const run of discarded) {
          run.cancel.abort(new Error("the step's middleware discarded it"));
        }
        await untilAborted(
          Promise.allSettled(discarded.map((run) => run.ran)),
          abortSignal,
        ).catch(() => undefined);
      };
      // Inspections (doGenerate) that completed before the step failed were
      // billed, however it failed: their sum goes to the loop through this
      // step's own callback, once, whatever the error is (a string abort
      // reason included). Returns the error untouched, for the caller.
      let inspectionsBilled = false;
      const billInspections = (error: unknown): unknown => {
        const spent = sumUsages(step.auxiliaryUsages);
        if (spent && !inspectionsBilled) {
          inspectionsBilled = true;
          onFailedUsage?.(spent);
        }
        return error;
      };
      const throwIfAbortedBilled = (): void => {
        if (abortSignal?.aborted) {
          try {
            abortSignal.throwIfAborted();
          } catch (error) {
            throw billInspections(error);
          }
        }
      };
      // Ends the turn over a cancelled stream, before anything more reaches
      // the caller or any provider result of the step is used.
      const endTurn = (): void => {
        closeConsumer();
        throwIfAbortedBilled();
      };
      // The stream the finish part came from (it names it even when copied).
      const finishRunOf = (): OpenAICompatStreamRun | undefined => {
        if (options.stepWire === "generate" || !shortCircuitFinish) {
          return undefined;
        }
        const token = streamTokenOfPart(shortCircuitFinish);
        return (
          step.finishRuns?.get(shortCircuitFinish) ??
          (token ? step.runOfToken?.get(token) : undefined)
        );
      };
      // Once the middleware cancelled a stream, another one is passed on only
      // if a part or the finish of it reached the step: the ones for which
      // that is so. Undefined when nothing was cancelled.
      const passedOnAfterCancel = (
        runs: OpenAICompatStreamRun[],
        named: OpenAICompatStreamRun | undefined,
      ): OpenAICompatStreamRun[] | undefined =>
        runs.some((run) => run.cancelled)
          ? runs.filter(
              (run) => !run.cancelled && (fedSources.has(run) || run === named),
            )
          : undefined;
      const endStep = (): void => {
        activeStep = undefined;
        endedStepPrompts.add(prompt);
      };
      try {
        // The turn's merged signal (deadline, caller cancel, consumer
        // close) bounds the middleware's own waits as well as the step. A turn
        // that already ended starts no middleware work.
        abortSignal?.throwIfAborted();
        if (options.stepWire === "generate") {
          // generate()'s chain: wrapGenerate, as on the native generate
          // path, so a middleware written for generate() runs here too.
          // Its result is the step's reply, whole.
          // On the schema resend, the chain over this turn's base model
          // replays what its opted-in layers changed on the rejected request.
          generated = await untilAborted(
            stepScope.run(ordinal, () =>
              runWithMiddlewareReplay(stepBaseModel, replay, () =>
                wrappedStepModel.doGenerate({
                  ...sampling,
                  prompt,
                  ...(abortSignal ? { abortSignal } : {}),
                }),
              ),
            ),
            abortSignal,
          );
          const reasoning = generated.content
            .filter((part) => part.type === "reasoning")
            .map((part) => part.text)
            .join("");
          generatedReasoning = reasoning;
          shortCircuitText = generated.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("");
          generatedToolCalls = generated.content.flatMap((part) =>
            part.type === "tool-call"
              ? [
                  {
                    toolCallId: part.toolCallId,
                    toolName: part.toolName,
                    input:
                      typeof part.input === "string"
                        ? part.input
                        : JSON.stringify(part.input ?? {}),
                  },
                ]
              : [],
          );
          if (reasoning || shortCircuitText) {
            pushChunk({
              content: shortCircuitText,
              ...(reasoning ? { reasoning } : {}),
            });
          }
          shortCircuitFinish = {
            type: "finish",
            finishReason: generated.finishReason,
            usage: generated.usage,
          } as Extract<LanguageModelV3StreamPart, { type: "finish" }>;
        } else {
          const { stream } = await untilAborted(
            stepScope.run(ordinal, () =>
              runWithMiddlewareReplay(stepBaseModel, replay, () =>
                wrappedStepModel.doStream({
                  ...sampling,
                  prompt,
                  ...(abortSignal ? { abortSignal } : {}),
                }),
              ),
            ),
            abortSignal,
          );
          generatedReasoning = "";
          for await (const chunk of v3StreamToChunks(
            stream,
            (part) => {
              shortCircuitFinish = part;
            },
            (token) => {
              const run = step.runOfToken?.get(token);
              if (run) {
                fedSources.add(run);
                run.fed = true;
                if (run.cancelled) {
                  endTurn();
                }
              }
            },
            abortSignal,
          )) {
            // Nothing is left to pass on: what arrives is the middleware's
            // own answer to a stream it cancelled.
            const runs = step.streamRuns ?? [];
            if (runs.length > 0 && runs.every((run) => run.cancelled)) {
              endTurn();
            }
            shortCircuitText += chunk.content;
            generatedReasoning += chunk.reasoning ?? "";
            pushChunk(chunk);
          }
        }
      } catch (error) {
        // The step ends before its discarded streams are waited for: a saved
        // inner call made during that wait is refused, not sent as a request
        // the cancellation below never sees.
        endStep();
        // An error after a cancel, with no other stream known to be passed
        // on: the turn ends as that cancel would have ended it. The rejection
        // of a stream the middleware did not cancel stands as it is, so the
        // schema re-ask and the caller get what the provider said.
        const runs = step.streamRuns ?? [];
        const lost =
          passedOnAfterCancel(runs, finishRunOf())?.length === 0 &&
          !runs.some((run) => !run.cancelled && run.failed?.error === error);
        await cancelDiscarded(step.streamRuns);
        step.runOfToken = undefined;
        billInspections(error);
        if (lost) {
          endTurn();
        }
        // A request the provider rejected (a format it refuses) after the
        // middleware edited its prompt in place: the loop's resend starts
        // from that edit, so text the edit removed is not sent by a middleware
        // that edits only once.
        const sent = step.generateRuns?.at(-1);
        if (
          options.stepWire === "generate" &&
          sent?.settled?.ok === false &&
          sent.rewrite &&
          inPlaceRewrites.has(sent.rewrite)
        ) {
          adoptRewrite(sent.rewrite);
        }
        throw error;
      } finally {
        endStep();
        // The step is over, answered or failed: a generate() request its
        // middleware left in flight is cancelled rather than left running.
        step.outstanding?.abort(
          new Error("the step's middleware already settled"),
        );
      }
      // A wrapGenerate that caught the provider's rejection and returned its own
      // answer: the step is that answer, as on the native generate path (a
      // stream()'s error stands). The request it returned, else the latest
      // that succeeded, is the provider result; one still in flight is
      // cancelled. An answer beside an unrelated successful request is not
      // a provider answer.
      let providerAnswered = true;
      // The inner stream the middleware passed on: the one its finish part
      // came from, else the only one whose parts reached the step, else the
      // one started last (a middleware that answered itself: the provider's
      // result, and a rejection of it, still stand, as before). After a
      // cancel only a stream known to be passed on counts.
      const startedRuns = step.streamRuns ?? [];
      const lastStarted = startedRuns.at(-1);
      const named = finishRunOf();
      const known = passedOnAfterCancel(startedRuns, named);
      step.streamRuns = undefined;
      // Every token is resolved: a part kept from here on names no run.
      step.runOfToken = undefined;
      if (known?.length === 0) {
        endTurn();
      }
      const fedRuns = startedRuns.filter((run) => fedSources.has(run));
      const candidates = known ?? startedRuns;
      const passedOn: OpenAICompatStreamRun | undefined =
        options.stepWire === "generate"
          ? undefined
          : named && candidates.includes(named)
            ? named
            : known
              ? known.at(-1)
              : fedRuns.length === 1
                ? fedRuns[0]
                : lastStarted;
      const passedOnRun = passedOn?.ran;
      const providerSettled =
        options.stepWire === "generate"
          ? (() => {
              const runs = step.generateRuns ?? [];
              const chosen = chooseGenerateRun(runs, generated);
              // The recovery prompt is the chosen request's; with none
              // chosen (the middleware answered itself), the latest one's.
              if (runs.length > 0) {
                const used = (chosen?.run ?? runs[runs.length - 1]).rewrite;
                if (chosen && used && inPlaceRewrites.has(used)) {
                  adoptRewrite(used);
                  setStepRewrite(undefined);
                } else {
                  setStepRewrite(used);
                }
              }
              providerAnswered = chosen?.ownReply ?? true;
              return chosen?.run.settled?.ok
                ? { ok: true as const, value: chosen.run.settled.value }
                : undefined;
            })()
          : passedOnRun
            ? await untilAborted(
                passedOnRun.then(
                  (value) => ({ ok: true as const, value }),
                  (error: unknown) => ({ ok: false as const, error }),
                ),
                abortSignal,
              ).catch((error: unknown) => {
                throw billInspections(error);
              })
            : undefined;
      if (options.stepWire !== "generate") {
        // The passed-on stream has settled: every other one is cancelled and
        // waited for (its failure is its own, not the step's), so none can
        // retry with a conversation changed under it.
        await cancelDiscarded(startedRuns, passedOn);
      }
      if (
        providerSettled &&
        !providerSettled.ok &&
        options.stepWire !== "generate"
      ) {
        throw billInspections(providerSettled.error);
      }
      if (options.stepWire !== "generate") {
        // The wait for the discarded streams ends quietly when the caller
        // cancels during it: the turn still ends with that abort, not with
        // the passed-on stream's answer as a normal finish.
        throwIfAbortedBilled();
      }
      if (passedOn && lastStarted && passedOn !== lastStarted) {
        // The stream passed on is not the one started last: only now is its
        // prompt put back, as the recovery rewrite (later steps) or in the
        // loop itself (a first step).
        setStepRewrite(passedOn.rewrite);
        if (passedOn.loopConversation) {
          step.loop.splice(0, step.loopLength, ...passedOn.loopConversation);
          step.loopLength = passedOn.loopConversation.length;
        }
      }
      if (providerSettled?.ok) {
        // The step reached the provider: its own result is authoritative for the
        // loop (tool calls, finish reason, usage). Every request the middleware
        // completed was billed, whichever answer it returned: the step reports
        // their sum.
        const summed =
          step.completedUsages && step.completedUsages.length > 1
            ? step.completedUsages.reduce<OpenAICompatUsage | undefined>(
                (sum, usage) => mergeUsage(sum, usage),
                undefined,
              )
            : undefined;
        const auxiliary = sumUsages(step.auxiliaryUsages);
        const billedUsage = auxiliary
          ? mergeUsage(summed ?? providerSettled.value.usage, auxiliary)
          : summed;
        const providerResult = billedUsage
          ? {
              ...providerSettled.value,
              usage: billedUsage,
              ...(auxiliary ? { auxiliaryUsage: auxiliary } : {}),
            }
          : providerSettled.value;
        // A content filter a wrapStream set is final: the loop reads it, not
        // the provider's empty `tool_calls`, so no re-ask follows it.
        const streamFinish = (
          shortCircuitFinish as
            | Extract<LanguageModelV3StreamPart, { type: "finish" }>
            | undefined
        )?.finishReason;
        // On generate(), the tool calls and finish are the middleware result's;
        // the usage stays the provider's, so a rewrite never hides billed tokens.
        const generatedFinish = generatedToolCalls
          ? (
              shortCircuitFinish as
                | Extract<LanguageModelV3StreamPart, { type: "finish" }>
                | undefined
            )?.finishReason
          : undefined;
        const ranResult = generatedToolCalls
          ? withMiddlewareToolCalls(
              providerResult,
              generatedToolCalls,
              claimWireNames(
                step,
                generatedToolCalls.map((call) => call.toolName),
              ),
              generatedFinish?.unified,
            )
          : providerResult;
        // A wrapStream that replaced the text answered for the provider, even
        // though the request succeeded: no re-ask may undo its decision.
        // A content filter the middleware set on the stream is its decision
        // too, whatever the text: no separate request may answer for it.
        const middlewareFiltered =
          streamFinish?.unified === "content-filter" &&
          toUnifiedFinishReason(providerResult.finishReason) !==
            "content-filter";
        lastStepAnsweredByMiddleware =
          !providerAnswered ||
          shortCircuitText !== ranResult.text ||
          middlewareFiltered;
        // A filter the stream middleware set keeps its own raw reason.
        middlewareRawFinish = middlewareFiltered
          ? (streamFinish?.raw ?? generatedFinish?.raw)
          : generatedFinish?.raw;
        pushStepFinish(pushChunk);
        // What the caller received is the step's answer: a wrapStream
        // that rewrote the text (a redaction) must not be bypassed by
        // the turn's final answer on generate() or run().
        // A content filter ends the step: the provider's tool calls do not run.
        const stepResult = middlewareFiltered
          ? {
              ...ranResult,
              finishReason: "content_filter" as const,
              toolCalls: new Map(),
            }
          : ranResult;
        const delivered =
          shortCircuitText === ranResult.text
            ? stepResult
            : { ...stepResult, deliveredText: shortCircuitText };
        return generatedReasoning !== undefined &&
          generatedReasoning !== (ranResult.reasoning ?? "")
          ? { ...delivered, deliveredReasoning: generatedReasoning }
          : delivered;
      }
      // The caller cancelled while a middleware answered the step: the
      // turn ends with the abort, as a provider request would.
      throwIfAbortedBilled();
      // A middleware answered the step itself (guardrails' precall block,
      // a synthetic stream): its stream is the step, with no tool calls,
      // so the turn ends here without a request.
      const finish = shortCircuitFinish as
        | Extract<LanguageModelV3StreamPart, { type: "finish" }>
        | undefined;
      const middlewareAnswer: OpenAICompatSSEResult = {
        text: shortCircuitText,
        // Reasoning the middleware supplied stays with its step, so a
        // provider that replays reasoning sends it with the tool exchange
        // (the native loop appended it with the call). None supplied:
        // empty.
        reasoning: generatedReasoning ?? "",
        toolCalls: new Map(),
        // The middleware's own spelling is kept; toUnifiedFinishReason
        // reads both.
        finishReason: (finish?.finishReason.unified ??
          "stop") as OpenAICompatSSEResult["finishReason"],
        // The chat wire's usage has no cache-write field, so a middleware
        // answer's cache writes are not carried (reads and reasoning are).
        // Requests that spent tokens were recorded in doGenerate: that sum is
        // the cost, however the answer spells its usage. The answer's own
        // report counts only when none was recorded, or when it is another
        // request's (different counts from the recorded ones).
        ...(() => {
          const recorded = sumUsages(step.auxiliaryUsages);
          const own = finish ? wireUsageOfV3(finish.usage) : undefined;
          // The answer's report is an inspection's own when it is that very
          // usage object (or both its token-count objects): equal totals
          // alone do not say so, a request of the middleware's own can
          // report the same counts.
          const seen = step.auxiliaryUsageObjects;
          const usageObject = finish?.usage;
          const inspectionOwn =
            seen !== undefined &&
            usageObject !== undefined &&
            (seen.has(usageObject) ||
              (seen.has(usageObject.inputTokens) &&
                seen.has(usageObject.outputTokens)));
          const separate =
            recorded !== undefined &&
            own !== undefined &&
            (own.prompt_tokens ?? 0) + (own.completion_tokens ?? 0) > 0 &&
            !inspectionOwn;
          const usage = separate
            ? mergeUsage(recorded, own)
            : (recorded ?? own);
          return usage
            ? { usage, ...(recorded ? { auxiliaryUsage: recorded } : {}) }
            : {};
        })(),
      };
      // A generate() middleware answer can carry tool calls (one that
      // replaced a failed request); they run as the native path ran them.
      // A content filter ends the step: its calls do not run.
      const answered =
        generatedToolCalls &&
        generatedToolCalls.length > 0 &&
        finish?.finishReason.unified !== "content-filter"
          ? withMiddlewareToolCalls(
              middlewareAnswer,
              generatedToolCalls,
              claimWireNames(
                step,
                generatedToolCalls.map((call) => call.toolName),
              ),
              finish?.finishReason.unified,
            )
          : middlewareAnswer;
      lastStepAnsweredByMiddleware = answered.toolCalls.size === 0;
      middlewareRawFinish = finish?.finishReason.raw;
      pushStepFinish(pushChunk);
      return answered;
    };
  return {
    /** The model the middleware wraps: each call runs one step. */
    stepBaseModel,
    /** The loop's step runner through the wrapped model. */
    stepFor,
    /** Turn state the post-stream work reads. */
    turn: {
      answeredByMiddleware: (): boolean => lastStepAnsweredByMiddleware,
      rawFinish: (): string | undefined => middlewareRawFinish,
      setRawFinish: (raw: string | undefined): void => {
        middlewareRawFinish = raw;
      },
      /**
       * What a post-stream recovery builds on: the last step's rewritten
       * prompt (so text a middleware removed is not sent again) plus the
       * tool exchange completed after it, else the loop's own conversation.
       */
      recoveryConversation: (
        loopConversation: Array<Record<string, unknown>>,
      ): Array<Record<string, unknown>> =>
        lastStepRewrite
          ? [
              ...lastStepRewrite.conversation,
              ...lastStepRewrite.tail.loop.slice(lastStepRewrite.tail.from),
            ]
          : loopConversation,
      /** The loop discarded the latest step: its state goes with it. */
      rollBackStep: (): void => {
        lastStepAnsweredByMiddleware = answeredByMiddlewareBeforeStep;
        lastStepRewrite = rewriteBeforeStep;
        middlewareRawFinish = rawFinishBeforeStep;
        restoreLoopBeforeStep?.();
        restoreLoopBeforeStep = undefined;
      },
      /** The provider rejected the schema format: never restore it. */
      rejectSchemaFormat: (): void => {
        schemaFormatRejected = true;
      },
    },
  };
}
