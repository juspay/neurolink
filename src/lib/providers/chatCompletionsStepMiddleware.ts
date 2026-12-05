/**
 * The Chat Completions engine's model-middleware adapter: each step of the
 * loop as one call of a V3 model the caller's middleware wraps (see
 * createChatCompletionsStepMiddleware).
 */

import { AsyncLocalStorage } from "async_hooks";
import type {
  LanguageModel,
  LanguageModelV3StreamPart,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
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
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import {
  buildWireToolNameMaps,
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

// Pull one native chunk at a time and forward cancellation to its iterator.
const chunksToV3Stream = (
  source: AsyncIterable<OpenAICompatStreamChunk>,
  completion: Promise<LanguageModelV3StreamPart>,
  cancel: () => void,
): ReadableStream<LanguageModelV3StreamPart> => {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<LanguageModelV3StreamPart>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) {
          controller.enqueue(await completion);
          controller.close();
        } else if (next.value.reasoning) {
          controller.enqueue({
            type: "reasoning-delta",
            delta: next.value.reasoning,
          });
        } else {
          controller.enqueue({ type: "text-delta", delta: next.value.content });
        }
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      cancel();
      await iterator.return?.();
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
        await reader.cancel();
      }
    } finally {
      reader.releaseLock();
    }
  }
}

/** A number, or undefined for anything else (a cleared or absent field). */
function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/**
 * The request a generate() step's middleware answered with: the one whose
 * reply it returned (by identity), else the latest one that succeeded.
 */
function chooseGenerateRun<
  T extends { settled?: { ok: boolean; order: number }; returned?: object },
>(runs: T[], returned: object | undefined): T | undefined {
  const succeeded = runs.filter((run) => run.settled?.ok === true);
  return (
    succeeded.find(
      (run) => returned !== undefined && run.returned === returned,
    ) ??
    succeeded.sort(
      (a, b) => (b.settled?.order ?? 0) - (a.settled?.order ?? 0),
    )[0]
  );
}

/**
 * A step's provider result with its tool calls replaced by those a
 * `wrapGenerate` middleware returned (registered names mapped back to wire
 * names). The finish reason follows: no calls left means the step did not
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
  // reach the caller), with the provider's as the fallback.
  // The middleware's finish arrives unified ("tool-calls", "content-filter");
  // the step result holds the wire spelling every check in the loop reads,
  // so an empty tool turn still gets its bounded re-ask.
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
  const finishReason: OpenAICompatSSEResult["finishReason"] =
    toolCalls.size > 0
      ? "tool_calls"
      : removedCalls && wireFinish === "tool_calls"
        ? "stop"
        : (wireFinish ??
          (result.finishReason === "tool_calls"
            ? "stop"
            : result.finishReason));
  return { ...result, toolCalls, finishReason };
}

/**
 * Runs each step of the Chat Completions engine's loop through the caller's
 * model middleware, once per step: generate() through wrapGenerate (its reply
 * whole), stream() through wrapStream (its deltas). The step's own provider
 * result stays authoritative for the loop; what the middleware changed (the
 * prompt, sampling, tools, format, tool choice, the delivered text) is
 * carried into the request and the turn's answer.
 *
 * Also owns the turn state that outlives a step: whether a middleware
 * answered the last step itself, its raw finish reason, and the prompt a
 * post-stream recovery builds on.
 */
export function createChatCompletionsStepMiddleware(ctx: {
  options: StreamOptions;
  modelId: string;
  providerName: string;
  toolsRecord: Record<string, Tool>;
  wireNameMaps: ReturnType<typeof buildWireToolNameMaps>;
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
    wireNameMaps,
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
  // The step a middleware's `doStream` runs, set for the length of that
  // step's middleware call. One wrapped model serves every step, as on the
  // generate path.
  // Whether a middleware answered the turn's last step itself, without
  // calling `doStream` (guardrails' precall block). That step's answer is
  // the turn's answer, and the middleware chose it without the provider: the
  // post-drain structured-output re-ask must not ask the provider in its
  // place, whatever earlier steps sent. Its text is still parsed locally.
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
  // rewrote its prompt (a stream-only redaction). The post-drain re-ask
  // builds on it, never on the loop's own conversation, so text the
  // middleware removed is not sent by the re-ask either.
  // With where that step's own conversation stood when its prompt was
  // taken: the messages the loop appends after it (the step's tool call and
  // results) are not in the rewritten prompt, so a recovery built on that
  // prompt appends them from there.
  let lastStepRewrite: OpenAICompatStepRewrite;
  const setStepRewrite = (rewrite: OpenAICompatStepRewrite): void => {
    lastStepRewrite = rewrite;
  };
  // Both of the above as they stood before the latest step, restored when
  // the loop discards that step (a tools-off re-ask that produced nothing):
  // the turn's answer is then the earlier step's, and so is its prompt.
  let answeredByMiddlewareBeforeStep = false;
  let rawFinishBeforeStep: string | undefined;
  let rewriteBeforeStep: OpenAICompatStepRewrite;
  let activeStep:
    | {
        prompt: LanguageModelV3CallOptions["prompt"];
        // The prompt as handed to the middleware, serialized, so an edit
        // made in place is told apart from no edit.
        promptSnapshot: string;
        // The loop's conversation this step's prompt was built from, and
        // its length then: later appends are the step's own tool exchange.
        loop: Array<Record<string, unknown>>;
        loopLength: number;
        // Whether this is the turn's first middleware step.
        first: boolean;
        // This step's own copy of the sampling options, so a middleware
        // that edits an array in place (stopSequences) edits this step
        // only, never the caller's options or the next step.
        sampling: Omit<LanguageModelV3CallOptions, "prompt">;
        // Registry → wire names for this step, tools hydrated mid-turn
        // included, used to put a rewritten prompt back on the wire.
        toWire: Map<string, string> | undefined;
        // Wire → registry names, for the tool calls a generate-wire step
        // hands the middleware.
        fromWire: Map<string, string> | undefined;
        run: OpenAICompatStepRun;
        ran?: Promise<OpenAICompatSSEResult>;
        // generate() only: the usage of every provider request this step's
        // middleware completed, so a wrapGenerate that called the model
        // more than once is billed for each call, not only the last.
        completedUsages?: OpenAICompatUsage[];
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
          // The prompt rewrite this request was sent with.
          rewrite: OpenAICompatStepRewrite;
        }>;
        // generate() only: cancels this step's requests still in flight.
        outstanding?: AbortController;
        // generate() only: the tool choice shown to the middleware,
        // serialized, so a changed choice is told apart from none.
        toolChoiceSnapshot?: string;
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
  // The step that started a middleware chain. A middleware may keep its
  // inner model call and invoke it later (a timer, a retry); that call
  // still carries the async context of the step that created it, so a call
  // from a step that already ended is recognised and refused instead of
  // sending a request with that step's parameters under the active step.
  const stepScope = new AsyncLocalStorage<object>();
  const refuseEndedStepCall = (): void => {
    const owner = stepScope.getStore();
    if (owner !== undefined && owner !== activeStep) {
      throw new Error(
        `${providerNameForLoop}: a middleware called a step's model after that step ended`,
      );
    }
  };
  // What one step's model call sends, from the parameters the middleware
  // chain handed down: the step's own conversation unless the middleware
  // rewrote the prompt, and its own sampling unless it changed any.
  const prepareStepCall = (
    params: LanguageModelV3CallOptions | undefined,
  ): {
    step: NonNullable<typeof activeStep>;
    conversation: ReturnType<typeof messageBuilderToOpenAI> | undefined;
    rewrite: OpenAICompatStepRewrite;
    sampled: StreamOptions | undefined;
    responseFormatOverride: OpenAICompatResponseFormat | null | undefined;
    toolsOverride: OpenAICompatChatTool[] | null | undefined;
    toolChoiceOverride: OpenAICompatToolChoiceWire | null | undefined;
    stepTimeoutMs: number | undefined;
  } => {
    refuseEndedStepCall();
    const step = activeStep;
    if (!step) {
      throw new Error(
        `${providerNameForLoop}: a stream step's model was called outside its step`,
      );
    }
    // generate() declares the tools its middleware returned, as its native
    // path built the request from them; tool calls still run against the
    // registered tools, as they did there. stream() keeps its list.
    let toolsOverride: OpenAICompatChatTool[] | null | undefined;
    // By content: a copied but unchanged list is not an edit.
    const toolsEdited = JSON.stringify(params?.tools) !== step.toolsSnapshot;
    if (toolsEdited && options.stepWire === "generate") {
      // A declaration the middleware added gets a wire-safe name of its
      // own; tools already declared keep theirs, since the conversation
      // may reference them. The step's maps carry it both ways, so a
      // call the model makes to it is translated back.
      const added = (params?.tools ?? [])
        .filter((t) => t.type === "function")
        .map((t) => t.name)
        .filter((name) => !(name in toolsRecord));
      if (added.length > 0) {
        // Every name the declarations already use on the wire: the
        // mapped ones, and the registered names that need no mapping and
        // so go out literally (a discovery map lists only what it renamed).
        const taken = new Set<string>([
          ...(step.toWire?.values() ?? []),
          ...Object.keys(toolsRecord).filter((name) => !step.toWire?.has(name)),
        ]);
        const extra = buildWireToolNameMaps(added, taken);
        if (extra) {
          step.toWire = new Map([...(step.toWire ?? []), ...extra.toWire]);
          step.fromWire = new Map([
            ...(step.fromWire ?? []),
            ...extra.fromWire,
          ]);
        }
      }
      toolsOverride = v3ToolsToOpenAI(params?.tools, step.toWire) ?? null;
    } else if (
      params?.tools !== undefined &&
      params.tools !== step.sampling.tools
    ) {
      logger.warn(
        `${providerNameForLoop}: middleware rewrote 'tools' on the streaming path; tool rewrites are not applied to the wire request yet — the original tool list was sent.`,
      );
    }
    // Untouched prompt: the loop's own conversation goes out byte for byte.
    // An edit is a replaced array or one changed in place, so it is
    // judged against the snapshot taken before the middleware ran.
    const conversation =
      Array.isArray(params?.prompt) &&
      (params.prompt !== step.prompt ||
        JSON.stringify(params.prompt) !== step.promptSnapshot)
        ? messageBuilderToOpenAI(
            params.prompt as OpenAICompatMessage[],
            step.toWire,
            replayReasoning,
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
    // Every supported field is taken from the transformed parameters, so
    // a middleware that clears one (`temperature: undefined`) leaves it to
    // the provider's default instead of the caller's value. An empty
    // stop-sequence list is kept, so a middleware can clear the caller's
    // stop sequences as well as replace them.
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
    // stream()'s middleware rewrote the turn's first prompt: that rewrite
    // is the loop's history from here on, as release's stream path ran its
    // tool loop on the transformed prompt, so text a transformParams
    // removed (private data) is never sent again with a later step's tool
    // exchange. Later steps' edits stay per step. The loop now is the
    // rewrite, so there is no separate rewritten copy to recover from.
    // generate(): each request keeps its own rewrite, and the step takes
    // the one that goes with the reply the middleware returned.
    const rewrite: OpenAICompatStepRewrite = conversation
      ? {
          conversation: conversation as Array<Record<string, unknown>>,
          tail: { loop: step.loop, from: step.loopLength },
        }
      : undefined;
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
      params?.responseFormat !== undefined
    ) {
      // A format the middleware added where the caller set none. An
      // explicit text format goes out too, as the native generate path
      // sent it (`response_format: { type: "text" }`).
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
      toolsOverride !== undefined
        ? (toolsOverride?.length ?? 0) > 0
        : (step.sampling.tools?.length ?? 0) > 0;
    if (
      options.stepWire === "generate" &&
      effectiveHasTools &&
      suppressResponseFormatWithTools() &&
      (responseFormatOverride ?? step.shownFormat) !== undefined &&
      responseFormatOverride !== null
    ) {
      responseFormatOverride = null;
    }
    // The turn's schema format was held back only because the step declared
    // tools. A middleware that removed every tool (and left the format
    // alone) leaves a tool-free request, which carries the schema format,
    // as the native generate path decided it from the transformed tools.
    if (
      options.stepWire === "generate" &&
      responseFormatSuppressed &&
      !schemaFormatRejected &&
      schemaResponseFormat !== undefined &&
      toolsOverride !== undefined &&
      !effectiveHasTools &&
      (step.sampling.tools?.length ?? 0) > 0 &&
      !step.shownFormat &&
      responseFormatOverride === undefined
    ) {
      responseFormatOverride = schemaResponseFormat;
    }
    // generate()'s middleware may change the step's tool choice, as the
    // native generate path built the wire choice from the transformed
    // parameters.
    // A choice the middleware adds to a step that had none (with tools it
    // declares) counts too: the snapshot is then absent. The tools-off
    // re-ask and the declared-name check still apply when the request is
    // built.
    let toolChoiceOverride: OpenAICompatToolChoiceWire | null | undefined;
    const transformedToolChoice =
      params?.toolChoice === undefined
        ? undefined
        : JSON.stringify(params.toolChoice);
    if (transformedToolChoice !== step.toolChoiceSnapshot) {
      toolChoiceOverride = params?.toolChoice
        ? (v3ToolChoiceToOpenAI(params.toolChoice, step.toWire) ?? null)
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
    const stepTimeoutMs =
      options.stepWire === "generate" &&
      typeof transformedTimeoutMs === "number" &&
      transformedTimeoutMs > 0 &&
      transformedTimeoutMs !== shownTimeoutMs
        ? transformedTimeoutMs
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
      refuseEndedStepCall();
      if (!activeStep) {
        // A middleware call that outlived its step (a delayed inner call
        // after the turn ended) sends nothing once the turn was cancelled:
        // the caller already has the abort.
        abortSignal?.throwIfAborted();
        const model = await getAISDKModel();
        if (typeof model === "string") {
          throw new Error("Native model handle required");
        }
        return model.doGenerate(params);
      }
      const {
        step,
        conversation,
        rewrite,
        sampled,
        responseFormatOverride,
        toolsOverride,
        toolChoiceOverride,
        stepTimeoutMs,
      } = prepareStepCall(params);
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
        abortSignal: runSignal,
        // The reply reaches the caller through the middleware's result.
        pushChunk: () => undefined,
      });
      step.ran = ran;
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
          toolName: step.fromWire?.get(call.name) ?? call.name,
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
        // The request body sent and, on the JSON wire, the response body,
        // as the delegating adapter exposed them; with the provider's
        // response id and served model, for a middleware that correlates
        // or records replies.
        // A copy: the body holds the loop's own message array, which an edit
        // a middleware makes to its record must not change.
        ...(result.requestBody !== undefined
          ? { request: { body: structuredClone(result.requestBody) } }
          : {}),
        ...(result.id !== undefined ||
        result.model !== undefined ||
        result.responseBody !== undefined
          ? {
              response: {
                ...(result.id !== undefined ? { id: result.id } : {}),
                ...(result.model !== undefined
                  ? { modelId: result.model }
                  : {}),
                ...(result.responseBody !== undefined
                  ? { body: result.responseBody }
                  : {}),
              },
            }
          : {}),
        warnings: [],
      };
      entry.returned = reply;
      return reply;
    },
    doStream: async (params) => {
      const { step, conversation, sampled } = prepareStepCall(params);
      const stepChannel = createStreamChannel<OpenAICompatStreamChunk>();
      const ran = step.run({
        ...(conversation ? { conversation } : {}),
        ...(sampled ? { options: sampled } : {}),
        pushChunk: stepChannel.push,
      });
      step.ran = ran;
      const completion: Promise<LanguageModelV3StreamPart> = ran.then(
        (result) => {
          stepChannel.close();
          const counts = readWireUsage(CHAT_USAGE, result.usage);
          return {
            type: "finish" as const,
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
        },
        (error: unknown) => {
          stepChannel.close();
          throw error;
        },
      );
      // The step can reject before the middleware pulls its terminal event.
      void completion.catch(() => undefined);
      return {
        stream: chunksToV3Stream(stepChannel.iterable, completion, () =>
          closeConsumer(),
        ),
      };
    },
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
    }) => {
      const fromWire = toolNameFromWire ?? wireNameMaps?.fromWire;
      const prompt = openAIToMessageBuilder(
        conversation,
        fromWire,
        options.stepWire === "generate" ? TOOL_MESSAGE_OUTPUTS : undefined,
      ) as LanguageModelV3CallOptions["prompt"];
      // The tools this step declares, read now: search_tools can hydrate
      // more between steps. Registry names, as in the prompt.
      const stepTools = tools?.map((t) => ({
        type: "function" as const,
        name: fromWire?.get(t.function.name) ?? t.function.name,
        description: t.function.description,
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
      // form, with registry names, as its native path did.
      if (
        options.stepWire === "generate" &&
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
      const step: NonNullable<typeof activeStep> = {
        prompt,
        promptSnapshot: JSON.stringify(prompt),
        loop: conversation as Array<Record<string, unknown>>,
        loopLength: conversation.length,
        first: middlewareStepsStarted++ === 0,
        sampling,
        toolsSnapshot: JSON.stringify(sampling.tools),
        ...(sampling.toolChoice
          ? { toolChoiceSnapshot: JSON.stringify(sampling.toolChoice) }
          : {}),
        ...(shownFormat ? { shownFormat } : {}),
        toWire: fromWire
          ? new Map([...fromWire].map(([wire, registry]) => [registry, wire]))
          : undefined,
        fromWire,
        run,
      };
      answeredByMiddlewareBeforeStep = lastStepAnsweredByMiddleware;
      rewriteBeforeStep = lastStepRewrite;
      rawFinishBeforeStep = middlewareRawFinish;
      activeStep = step;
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
      // generate()'s middleware result's reasoning, which the next
      // request replays (the native path appended the wrapped content).
      let generatedReasoning: string | undefined;
      // generate()'s middleware result, whole: the reply object it
      // returned tells which of the step's requests it answered with.
      let generated:
        | Awaited<ReturnType<LanguageModelV3["doGenerate"]>>
        | undefined;
      try {
        // The turn's merged signal (deadline, caller cancel, consumer
        // close) bounds the middleware's own waits as well as the step.
        if (options.stepWire === "generate") {
          // generate()'s chain: wrapGenerate, as on the native generate
          // path, so a middleware written for generate() runs here too.
          // Its result is the step's reply, whole.
          generated = await untilAborted(
            stepScope.run(step, () =>
              wrappedStepModel.doGenerate({
                ...sampling,
                prompt,
                ...(abortSignal ? { abortSignal } : {}),
              }),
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
            stepScope.run(step, () =>
              wrappedStepModel.doStream({
                ...sampling,
                prompt,
                ...(abortSignal ? { abortSignal } : {}),
              }),
            ),
            abortSignal,
          );
          for await (const chunk of v3StreamToChunks(
            stream,
            (part) => {
              shortCircuitFinish = part;
            },
            abortSignal,
          )) {
            shortCircuitText += chunk.content;
            pushChunk(chunk);
          }
        }
      } finally {
        activeStep = undefined;
        // The step is over, answered or failed: a generate() request its
        // middleware left in flight is cancelled rather than left running.
        step.outstanding?.abort(
          new Error("the step's middleware already settled"),
        );
      }
      // A wrapGenerate that caught the provider's rejection and returned
      // its own answer: the native generate path took that fulfilled
      // result, so the step is the middleware's answer, not the error.
      // stream()'s chain has no such result, so its error stands.
      // generate(): the step completes with the middleware's fulfilled
      // answer at once, as the native path took it. The request it
      // returned (by reply identity), else the latest one that succeeded,
      // is the step's provider result; a request still in flight (a
      // wrapper that raced two calls and returned the first) is cancelled
      // instead of awaited, and its rejection is already handled.
      const providerSettled =
        options.stepWire === "generate"
          ? (() => {
              const runs = step.generateRuns ?? [];
              const chosen = chooseGenerateRun(runs, generated);
              // The recovery prompt is the chosen request's; with none
              // chosen (the middleware answered itself), the latest one's.
              if (runs.length > 0) {
                setStepRewrite((chosen ?? runs[runs.length - 1]).rewrite);
              }
              return chosen?.settled?.ok
                ? { ok: true as const, value: chosen.settled.value }
                : undefined;
            })()
          : step.ran
            ? await step.ran.then(
                (value) => ({ ok: true as const, value }),
                (error: unknown) => ({ ok: false as const, error }),
              )
            : undefined;
      if (
        providerSettled &&
        !providerSettled.ok &&
        options.stepWire !== "generate"
      ) {
        throw providerSettled.error;
      }
      if (providerSettled?.ok) {
        // The step reached the provider: its own result is authoritative
        // for the loop (tool calls, finish reason, usage), whatever the
        // middleware forwarded to the caller.
        // Every request the middleware completed was billed, whichever
        // answer it returned: the step reports their sum.
        const billedUsage =
          step.completedUsages && step.completedUsages.length > 1
            ? step.completedUsages.reduce<OpenAICompatUsage | undefined>(
                (sum, usage) => mergeUsage(sum, usage),
                undefined,
              )
            : undefined;
        const providerResult = billedUsage
          ? { ...providerSettled.value, usage: billedUsage }
          : providerSettled.value;
        // On generate(), the tool calls are the middleware result's; the
        // usage stays the provider's, so a rewrite never hides billed
        // tokens.
        // generate()'s finish is the middleware result's too (usage
        // stays the provider's, for accounting).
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
              step.toWire,
              generatedFinish?.unified,
            )
          : providerResult;
        lastStepAnsweredByMiddleware = false;
        middlewareRawFinish =
          generatedToolCalls && generatedToolCalls.length === 0
            ? generatedFinish?.raw
            : undefined;
        pushStepFinish(pushChunk);
        // What the caller received is the step's answer: a wrapStream
        // that rewrote the text (a redaction) must not be bypassed by
        // the turn's final answer on generate() or run().
        const delivered =
          shortCircuitText === ranResult.text
            ? ranResult
            : { ...ranResult, deliveredText: shortCircuitText };
        return generatedReasoning !== undefined &&
          generatedReasoning !== (ranResult.reasoning ?? "")
          ? { ...delivered, deliveredReasoning: generatedReasoning }
          : delivered;
      }
      // The caller cancelled while a middleware answered the step: the
      // turn ends with the abort, as a provider request would.
      abortSignal?.throwIfAborted();
      // A middleware answered the step itself (guardrails' precall block,
      // a synthetic stream): its stream is the step, with no tool calls,
      // so the turn ends here without a request.
      const finish = shortCircuitFinish as
        | Extract<LanguageModelV3StreamPart, { type: "finish" }>
        | undefined;
      const input = finish?.usage.inputTokens.total ?? 0;
      const output = finish?.usage.outputTokens.total ?? 0;
      const cacheRead = finish?.usage.inputTokens.cacheRead ?? 0;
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
        ...(finish
          ? {
              usage: {
                prompt_tokens: input,
                completion_tokens: output,
                total_tokens: input + output,
                ...(cacheRead > 0
                  ? { prompt_tokens_details: { cached_tokens: cacheRead } }
                  : {}),
              },
            }
          : {}),
      };
      // A generate() middleware answer can carry tool calls (one that
      // replaced a failed request); they run as the native path ran them.
      const answered =
        generatedToolCalls && generatedToolCalls.length > 0
          ? withMiddlewareToolCalls(
              middlewareAnswer,
              generatedToolCalls,
              step.toWire,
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
       * The conversation a post-stream recovery builds on: the last step's
       * rewritten prompt when a middleware rewrote it (so text it removed is
       * not sent again), followed by the tool exchange the loop completed
       * after that request; otherwise the loop's own conversation.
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
      },
      /** The provider rejected the schema format: never restore it. */
      rejectSchemaFormat: (): void => {
        schemaFormatRejected = true;
      },
    },
  };
}
