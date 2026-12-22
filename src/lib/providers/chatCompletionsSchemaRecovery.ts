/**
 * Structured output for the Chat Completions engine: the post-stream
 * recovery that turns a turn's answer into the requested object, for
 * stream({ schema }) and for generate() answered by the engine.
 */

import type {
  GenerateWireRerun,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  MiddlewareReplayRecord,
  OpenAICompatResponseFormat,
  ValidationSchema,
  StreamOptions,
  StreamResult,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import {
  appendJsonSchemaInstruction,
  hasNativeDoGenerate,
} from "../core/generateStepHelpers.js";
import {
  detachPrompt,
  getSentMiddlewareReplayRecords,
  runWithMiddlewareReplay,
} from "../middleware/wrapLanguageModel.js";
import { runSingleGenerateRequest } from "../core/singleGenerateRequest.js";
import {
  coerceJsonToSchema,
  recoverScalarRoot,
  schemaAccepts,
  schemaConfirms,
  settledSchemaVerdict,
} from "../utils/json/coerce.js";
import { runWithToolStartsRefused } from "../utils/turnAttempt.js";
import { STEP_FAILED_OUTSIDE_PROVIDER } from "./chatCompletionsStepLoop.js";
import { recoverAction } from "./rules/topicRules.js";

/** Errors of a generate-wire rerun whose loop already resent with the schema in the prompt: not sent again. */
export const SCHEMA_FALLBACK_SENT = new WeakSet<object>();

/** Errors the provider itself raised for a request that carried a JSON response_format. */
export const PROVIDER_FORMAT_REJECTED = new WeakSet<object>();

/** Tokens a generate-wire rerun spent before it failed (a middleware threw after the provider answered), by its error; read once. */
export const RERUN_FAILED_USAGE = new WeakMap<
  object,
  Array<{
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    reasoningTokens?: number;
  }>
>();

/**
 * Resolve a model answer against the requested schema, accepting the roots a
 * ValidationSchema allows. `coerceJsonToSchema` recovers object and array
 * roots only, so `recoverScalarRoot` covers a scalar one (`z.string()`
 * answered with `"sunny"`). Returns `undefined` when neither route accepts:
 * the model did not produce the value.
 */
export const resolveAgainstSchema = (
  text: string,
  schema: ValidationSchema,
): unknown | undefined => {
  // A complete JSON scalar is the answer; embedded-JSON recovery would read a
  // bracket pair inside its string.
  const scalar = recoverScalarRoot(text, schema);
  if (scalar.kind === "accepted") {
    return scalar.value;
  }
  const coerced = coerceJsonToSchema(text, schema);
  if (coerced !== null && schemaAccepts(schema, coerced.structuredData)) {
    return coerced.structuredData;
  }
  // The JSON literal `null` is an answer only when a schema confirms it
  // (`z.null()`) or a validator-less JSON Schema declares it; a promise
  // publishes no unchecked `null`. `undefined` stays the "no value" signal.
  return scalar.kind === "nullish" &&
    (schemaConfirms(schema, null) || declaresNull(schema))
    ? null
    : undefined;
};

/** A JSON Schema with no validator whose declared `type` allows `null`. */
const declaresNull = (schema: ValidationSchema): boolean => {
  const s = schema as Record<string, unknown> & {
    jsonSchema?: { type?: unknown; enum?: unknown; const?: unknown };
  };
  const json = s.jsonSchema;
  return (
    typeof s.safeParse !== "function" &&
    typeof s.validate !== "function" &&
    [json?.type].flat().includes("null") &&
    // An enum or const that leaves null out still excludes it.
    (!Array.isArray(json?.enum) || json.enum.includes(null)) &&
    (json !== undefined && "const" in json ? json.const === null : true)
  );
};

/**
 * Did the model's text yield a value the caller's schema accepts? The trigger
 * for the prompt-side fallback: object, array and scalar roots alike, and a
 * schema we cannot validate accepts everything, so it never forces a second
 * request.
 */
const yieldsSchemaValidObject = async (
  text: string,
  schema: ValidationSchema,
  signal?: AbortSignal,
  maxWaitMs?: number,
): Promise<boolean> =>
  (await resolveAgainstSchemaSettled(text, schema, signal, maxWaitMs)) !==
  undefined;

/**
 * `resolveAgainstSchema`, then the verdict of an async `validate()`. A value
 * it rejects is no answer, and neither is one whose check was interrupted (by
 * the turn's deadline, a cancel, or the wait cap): it was never checked.
 * `interrupted` tells the two apart, since only a rejection earns a re-ask.
 * `maxWaitMs` bounds the wait for the validator; left out, the default cap
 * applies.
 */
const settleAgainstSchema = async (
  text: string,
  schema: ValidationSchema,
  signal?: AbortSignal,
  maxWaitMs?: number,
): Promise<{ value: unknown | undefined; interrupted: boolean }> => {
  const value = resolveAgainstSchema(text, schema);
  if (value === undefined) {
    return { value: undefined, interrupted: false };
  }
  const verdict = await settledSchemaVerdict(schema, value, signal, maxWaitMs);
  return verdict === "rejects" || verdict === "interrupted"
    ? { value: undefined, interrupted: verdict === "interrupted" }
    : { value, interrupted: false };
};

/** The value of `settleAgainstSchema`: where the caller can wait, this is the check. */
export const resolveAgainstSchemaSettled = async (
  text: string,
  schema: ValidationSchema,
  signal?: AbortSignal,
  maxWaitMs?: number,
): Promise<unknown | undefined> =>
  (await settleAgainstSchema(text, schema, signal, maxWaitMs)).value;

/**
 * The conversation of a tool-free re-ask: the turn so far, the answer to
 * restate, and the request to return it as JSON. "Value", not "object":
 * ValidationSchema also accepts array and scalar roots.
 */
function withReaskTurn(
  conversation: Array<Record<string, unknown>>,
  answer: string,
): Array<Record<string, unknown>> {
  return [
    ...conversation,
    { role: "assistant", content: answer },
    {
      role: "user",
      content:
        "Return that same answer as a single JSON value conforming to " +
        "the required schema. No prose before or after it, and no " +
        "markdown code fence.",
    },
  ];
}

/**
 * `records` without their tool additions, for a re-ask's resend: NeuroLink
 * declares no tools on a re-ask, so a replay adds none. Removals and
 * replacements stay, so a tool a layer withheld or redacted is not sent.
 */
const withoutToolAdditions = (
  records: ReadonlyMap<string, MiddlewareReplayRecord>,
): ReadonlyMap<string, MiddlewareReplayRecord> =>
  new Map(
    [...records].map(([id, record]) => [
      id,
      { ...record, tools: { ...record.tools, added: [] } },
    ]),
  );

/**
 * `params` without a forced tool choice naming a tool they do not declare, as
 * the step loop drops one: the backend would reject the request.
 */
const withDeclaredToolChoice = (
  params: LanguageModelV3CallOptions,
  providerName: string,
): LanguageModelV3CallOptions => {
  const { toolChoice, ...rest } = params;
  if (
    toolChoice?.type !== "tool" ||
    params.tools?.some((tool) => tool.name === toolChoice.toolName)
  ) {
    return params;
  }
  logger.warn(
    `${providerName}: the forced tool '${toolChoice.toolName}' is not declared on the re-ask's resend; tool_choice was dropped.`,
  );
  return rest;
};

/**
 * Resolve the parsed object for a `stream({ schema })` turn, after the stream
 * has drained: streamed text that already parses, or (tools suppressed
 * `response_format`) one tool-free re-ask with generate()'s acceptance rule
 * and fallback. Returns `undefined` on every failure path rather than
 * throwing: text the caller already consumed must not become an error.
 */
export async function resolveStreamStructuredData(
  host: {
    providerName: string;
    /**
     * The provider's model with the caller's middleware applied; `around`
     * wraps the bare model first, so it sees each request the chain sends.
     */
    modelWithMiddleware: (
      options: StreamOptions,
      around?: (base: LanguageModelV3) => LanguageModelV3,
    ) => Promise<unknown>;
  },
  args: {
    schema: ValidationSchema;
    schemaJson: Record<string, unknown>;
    text: string;
    conversation: Array<Record<string, unknown>> | undefined;
    modelId: string;
    abortSignal?: AbortSignal;
    options: StreamOptions;
    /** The step loop already sent the schema in the prompt, the format having been rejected. */
    responseFormatDropped?: boolean;
    /**
     * The longest to wait for an async `validate()`. The stream's own timer
     * ended with its wire stream, so without this nothing bounds the wait.
     */
    validationWaitMs?: number;
  },
): Promise<
  | {
      data: unknown;
      usage: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        cacheCreationTokens?: number;
      };
    }
  | undefined
> {
  const {
    schema,
    schemaJson,
    text,
    conversation,
    modelId,
    abortSignal,
    options,
  } = args;
  // A function, not a captured boolean: the signal is read once before the
  // re-ask and again after it, and it can legitimately flip in between — a
  // const read of `abortSignal.aborted` would let the compiler narrow the
  // second read away (it cannot know the underlying signal mutates between
  // the two checks).
  const isCancelled = (): boolean => abortSignal?.aborted === true;
  // A caller's cancel propagates; our own deadline keeps the answer.
  const callerCancelled = (): boolean => options.abortSignal?.aborted === true;
  // Nothing streamed — a middleware short-circuit, or a turn that only
  // called tools. Nothing to parse and nothing to restate.
  if (text.trim().length === 0) {
    return undefined;
  }
  // The happy path: the streamed answer already satisfies the schema (this
  // is what sending `response_format` on the wire was for), so no second
  // request.
  const streamed = await settleAgainstSchema(
    text,
    schema,
    abortSignal,
    args.validationWaitMs,
  );
  const streamedValue = streamed.value;
  if (streamedValue !== undefined) {
    // A validator that cancelled the caller while it ran is a cancel.
    if (callerCancelled()) {
      throw abortSignal?.reason ?? new Error("The operation was aborted");
    }
    return {
      data: streamedValue,
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
  // No conversation means `doStream` never ran (a middleware short
  // -circuited and returned its own stream), so there is no turn for a
  // re-ask to build on.
  // A check that was interrupted says nothing about the answer, so it earns
  // no re-ask: the text stands and no object is published.
  if (
    !conversation ||
    isCancelled() ||
    args.responseFormatDropped ||
    streamed.interrupted
  ) {
    // A caller who cancelled after the stream ended still gets their abort.
    if (callerCancelled()) {
      throw abortSignal?.reason ?? new Error("The operation was aborted");
    }
    return undefined;
  }
  // Every request here is billed, including one whose ANSWER is
  // discarded (a native-format attempt the vendor rejected, or a re-ask
  // that came back off-schema). Accumulate as each response lands rather
  // than reading the survivor, for the same reason the generate path
  // does: otherwise a two-request recovery reports as one.
  const billed: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    reasoningTokens?: number;
  } = { inputTokens: 0, outputTokens: 0 };
  // Each rejected request an opted-in layer took part in: its records, and the
  // prompt it carried when one of those layers changed it.
  const rejected: Array<{
    error: unknown;
    records: ReadonlyMap<string, MiddlewareReplayRecord>;
    prompt: LanguageModelV3CallOptions["prompt"] | undefined;
  }> = [];
  let recordingBase: LanguageModelV3 | undefined;
  let replaying = false;
  const recordRejections = (base: LanguageModelV3): LanguageModelV3 => {
    const recording: LanguageModelV3 = {
      ...base,
      doGenerate: async (params) => {
        const records = getSentMiddlewareReplayRecords(recording);
        // Copied before the request: a wrapper may clear or edit the array
        // once it is rejected. Only an opted-in prompt edit needs it.
        const carried = [...(records?.values() ?? [])].some(
          (record) => record.promptChanged,
        )
          ? (detachPrompt(params.prompt)?.copy ?? params.prompt)
          : undefined;
        try {
          return await base.doGenerate(
            replaying
              ? withDeclaredToolChoice(params, host.providerName)
              : params,
          );
        } catch (error) {
          if (records) {
            rejected.push({ error, records, prompt: carried });
          }
          throw error;
        }
      },
    };
    recordingBase = recording;
    return recording;
  };
  try {
    const model = await host.modelWithMiddleware(options, recordRejections);
    if (!hasNativeDoGenerate(model)) {
      return undefined;
    }
    logger.warn(
      `[${host.providerName}] streamed answer is not schema-valid — re-asking once without tools`,
      { provider: host.providerName, model: modelId },
    );
    const doGenerate = model.doGenerate.bind(model);
    const runLoop = (
      conv: Array<Record<string, unknown>>,
      format: { type: "json"; schema: Record<string, unknown> } | undefined,
    ) =>
      runSingleGenerateRequest({
        doGenerate,
        provider: host.providerName,
        modelId,
        conversation: conv,
        ...(format ? { responseFormat: format } : {}),
        ...(options.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
        ...(abortSignal ? { abortSignal } : {}),
      }).then((loopResult) => {
        billed.inputTokens += loopResult.inputTokens;
        billed.outputTokens += loopResult.outputTokens;
        if (loopResult.cacheReadTokens > 0) {
          billed.cacheReadTokens =
            (billed.cacheReadTokens ?? 0) + loopResult.cacheReadTokens;
        }
        if (loopResult.cacheCreationTokens > 0) {
          billed.cacheCreationTokens =
            (billed.cacheCreationTokens ?? 0) + loopResult.cacheCreationTokens;
        }
        if (loopResult.reasoningTokens > 0) {
          billed.reasoningTokens =
            (billed.reasoningTokens ?? 0) + loopResult.reasoningTokens;
        }
        return loopResult;
      });
    // `conversation` is the loop's own wire-shaped array: through `doGenerate`
    // it would pass `messageBuilderToOpenAI` twice, leaving a `tool` message
    // with no call, which a vendor rejects. The assistant turn appended below
    // restates what the tools produced, so the tool exchange is dropped.
    const conversationWithoutToolExchange = conversation.filter((message) => {
      if (message.role === "tool") {
        return false;
      }
      const toolCalls = (message as { tool_calls?: unknown[] }).tool_calls;
      return !(
        message.role === "assistant" &&
        Array.isArray(toolCalls) &&
        toolCalls.length > 0
      );
    });
    const reaskConversation = withReaskTurn(
      conversationWithoutToolExchange,
      text,
    );
    let reformatted: Awaited<ReturnType<typeof runLoop>>;
    try {
      reformatted = await runLoop(reaskConversation, {
        type: "json",
        schema: schemaJson,
      });
    } catch (nativeFormatError) {
      // Only the provider's own refusal of `response_format` earns the second
      // request; a middleware's error (even one worded like it) leaves the
      // streamed answer in place.
      if (
        isCancelled() ||
        typeof nativeFormatError !== "object" ||
        nativeFormatError === null ||
        !PROVIDER_FORMAT_REJECTED.has(nativeFormatError) ||
        recoverAction("openai-compatible", nativeFormatError) !==
          "schemaInSystemPrompt"
      ) {
        throw nativeFormatError;
      }
      logger.warn(
        `[${host.providerName}] the stream re-ask's response_format was rejected — retrying with the schema in the prompt`,
        {
          provider: host.providerName,
          model: modelId,
          error:
            nativeFormatError instanceof Error
              ? nativeFormatError.message
              : String(nativeFormatError),
        },
      );
      // With no opted-in layer there is no record and every layer runs.
      const sent = rejected.find((entry) => entry.error === nativeFormatError);
      // The rejected prompt is kept only for an opted-in layer's prompt edit.
      // Otherwise the re-ask's own is sent, so text another layer adds on
      // every call is not added twice.
      const carried = sent?.prompt as
        | Array<Record<string, unknown>>
        | undefined;
      const resend = () =>
        runLoop(
          appendJsonSchemaInstruction(carried ?? reaskConversation, schemaJson),
          undefined,
        );
      if (sent && recordingBase) {
        replaying = true;
        reformatted = await runWithMiddlewareReplay(
          recordingBase,
          withoutToolAdditions(sent.records),
          resend,
        );
      } else {
        reformatted = await resend();
      }
    }
    // A reply that lands after the caller cancelled is not theirs to receive;
    // our own deadline still keeps the streamed answer (the catch below).
    if (isCancelled()) {
      throw abortSignal?.reason ?? new Error("The operation was aborted");
    }
    // Sending response_format is not the same as being obeyed: accept the
    // reformat only if it actually produced the object.
    const reaskedValue = await resolveAgainstSchemaSettled(
      reformatted.text,
      schema,
      abortSignal,
      args.validationWaitMs,
    );
    // A validate() callback can cancel the caller's signal and still accept.
    if (isCancelled()) {
      throw abortSignal?.reason ?? new Error("The operation was aborted");
    }
    if (reaskedValue === undefined) {
      logger.warn(
        `[${host.providerName}] the tool-free stream re-ask did not yield a schema-valid value either; leaving structuredData unset`,
        { provider: host.providerName, model: modelId },
      );
      return { data: undefined, usage: billed };
    }
    return { data: reaskedValue, usage: billed };
  } catch (error) {
    // A caller's cancellation propagates. Our own turn deadline does not: the
    // caller already has the streamed text, and a deadline in a follow-up they
    // never asked for must not turn it into an error (the TimeoutError reason
    // tells the two apart). Same rule as the generate path's reformat guard.
    if (callerCancelled()) {
      throw error;
    }
    logger.warn(
      `[${host.providerName}] the tool-free structured-output re-ask failed for a stream; leaving structuredData unset`,
      {
        provider: host.providerName,
        model: modelId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    // A request answered and billed before the deadline still counts.
    return billed.inputTokens + billed.outputTokens > 0
      ? { data: undefined, usage: billed }
      : undefined;
  }
}

/**
 * generate()'s structured-output recovery for a turn answered through the
 * stream engine, run once the stream has drained: a schema-invalid answer
 * reruns the turn with the schema in the system prompt; tools that suppressed
 * `response_format` get a tool-free re-ask, accepted only when it yields the
 * object. Returns what changed.
 */
export async function resolveGenerateWireStructuredOutput(
  host: {
    providerName: string;
    /** The provider's model with the caller's middleware applied. */
    modelWithMiddleware: (options: StreamOptions) => Promise<unknown>;
  },
  args: {
    schema: ValidationSchema;
    schemaJson: Record<string, unknown>;
    responseFormat: OpenAICompatResponseFormat | undefined;
    schemaResponseFormat: OpenAICompatResponseFormat;
    responseFormatSuppressed: boolean;
    turn: GenerateWireRerun;
    conversation: Array<Record<string, unknown>>;
    rerun: (
      conv: Array<Record<string, unknown>>,
      format: OpenAICompatResponseFormat | undefined,
      withTools: boolean,
    ) => Promise<GenerateWireRerun>;
    /** Whether the turn already ran (or attempted) a tool call. */
    toolRan: boolean;
    modelId: string;
    abortSignal?: AbortSignal;
    /** The caller's own signal, apart from the turn deadline. */
    callerAbortSignal?: AbortSignal;
  },
): Promise<{
  turn: GenerateWireRerun;
  replaced: boolean;
  usage: NonNullable<
    NonNullable<StreamResult["metadata"]>["structuredDataUsage"]
  >;
}> {
  const {
    schema,
    schemaJson,
    responseFormat,
    schemaResponseFormat,
    responseFormatSuppressed,
    conversation,
    rerun,
    modelId,
    abortSignal,
  } = args;
  const billed = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
  };
  const bill = (spent: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    reasoningTokens?: number;
  }): void => {
    billed.inputTokens += spent.inputTokens;
    billed.outputTokens += spent.outputTokens;
    billed.cacheReadTokens += spent.cacheReadTokens ?? 0;
    billed.cacheCreationTokens += spent.cacheCreationTokens ?? 0;
    billed.reasoningTokens += spent.reasoningTokens ?? 0;
  };
  // A rerun that failed after the provider answered was still billed:
  // counted once, by whichever catch sees its error first.
  const billFailed = (error: unknown): void => {
    if (typeof error !== "object" || error === null) {
      return;
    }
    // Overlapping reruns that fail with one error object each add an entry;
    // each catch takes one, so none is billed twice or dropped.
    const entries = RERUN_FAILED_USAGE.get(error);
    const spent = entries?.shift();
    if (entries?.length === 0) {
      RERUN_FAILED_USAGE.delete(error);
    }
    if (spent) {
      bill(spent);
    }
  };
  let turn = args.turn;
  let replaced = false;
  const isCancelled = (): boolean => abortSignal?.aborted === true;
  // A caller's cancel propagates; our own deadline keeps the answer.
  const callerCancelled = (): boolean =>
    args.callerAbortSignal?.aborted === true;
  const rejectIfCallerCancelled = (): void => {
    if (callerCancelled()) {
      throw abortSignal?.reason ?? new Error("The operation was aborted");
    }
  };

  // response_format went out and was not obeyed (a vendor that ignores it
  // answers in prose without erroring): run the turn again with the schema
  // in the system prompt, as the native generate loop did.
  // Judged by the format the turn's last request actually sent: a middleware
  // that removed it leaves prose that proves nothing about the vendor.
  const formatSent = turn.schemaFormatSent ?? responseFormat !== undefined;
  // A provider's content filter is its decision about this answer: no re-ask
  // replaces it with another answer under the same finish.
  const filtered =
    turn.finishReason === "content_filter" ||
    turn.finishReason === "content-filter";
  if (
    !filtered &&
    !turn.responseFormatDropped &&
    formatSent &&
    !(await yieldsSchemaValidObject(turn.finalStepText, schema, abortSignal))
  ) {
    // A turn that ended before the rerun starts cannot start middleware work
    // for it: the caller's cancel propagates, our own deadline keeps the answer.
    rejectIfCallerCancelled();
    logger.warn(
      `[${host.providerName}] response_format did not yield a schema-valid object — retrying with the schema in the system prompt`,
      { provider: host.providerName, model: modelId },
    );
    // Once a tool ran, the rerun declares no tools: a turn is never
    // restarted with tools after a tool step, or the model could call the
    // tool again (a write or a send would happen twice). The conversation
    // already carries the tool results the answer needs. Before any tool
    // ran, the whole turn reruns with its tools, as the native loop did.
    // A tool-free rerun after a tool step also refuses a tool start from the
    // middleware it runs (an `executeTool()` call), for the same reason.
    const runRerun = (): ReturnType<typeof rerun> =>
      rerun(
        appendJsonSchemaInstruction(conversation, schemaJson),
        undefined,
        !args.toolRan,
      );
    const retried = isCancelled()
      ? undefined
      : await (
          args.toolRan ? runWithToolStartsRefused(runRerun) : runRerun()
        ).catch((error: unknown) => {
          // The failure ends the recovery: its usage entry is taken here, so a
          // later failure with the same error object cannot pick it up.
          billFailed(error);
          // The caller's cancel propagates; our own deadline keeps the answer.
          if (callerCancelled() || !isCancelled()) {
            throw error;
          }
          return undefined;
        });
    // A reply that lands after the caller cancelled is not adopted.
    rejectIfCallerCancelled();
    if (retried) {
      bill(retried);
    }
    // A reply that lands after our own deadline is billed but not adopted.
    if (retried && !isCancelled()) {
      // A non-"stop" finish stands, with the step count it was reached at.
      turn =
        turn.finishReason !== "stop"
          ? {
              ...retried,
              finishReason: turn.finishReason,
              steps: turn.steps,
              stepCapped: turn.stepCapped,
            }
          : retried;
      replaced = true;
    }
  }

  // Tools rode along and suppressed response_format: the tool-free re-ask.
  if (
    responseFormatSuppressed &&
    !filtered &&
    // The prompt-schema rerun above already had its say. A middleware that
    // sent an explicit text format asked for prose, and one that answered
    // the turn itself (a refusal) has the final word.
    !replaced &&
    !turn.textFormatSent &&
    !turn.answeredByMiddleware &&
    turn.finalStepText.trim().length > 0 &&
    !isCancelled() &&
    !(await yieldsSchemaValidObject(turn.finalStepText, schema, abortSignal))
  ) {
    logger.warn(
      `[${host.providerName}] tools suppressed response_format and the answer is not schema-valid — re-asking once without tools`,
      { provider: host.providerName, model: modelId },
    );
    // The loop's conversation carries the whole tool exchange and not the
    // answer, which the assistant turn below supplies.
    const reaskConversation = withReaskTurn(conversation, turn.finalStepText);
    // These re-asks declare no tools: once a tool has run, a tool its
    // middleware starts (an `executeTool()` call) is refused, as in the
    // rerun above, so no tool runs a second time.
    const rerunToolFree = (
      conversationToSend: typeof reaskConversation,
      format: Parameters<typeof rerun>[1],
    ): ReturnType<typeof rerun> =>
      args.toolRan
        ? runWithToolStartsRefused(() =>
            rerun(conversationToSend, format, false),
          )
        : rerun(conversationToSend, format, false);
    try {
      // Native format first; a vendor that rejects it gets the schema in the
      // prompt (the loop's own fallback for a rejected response_format, and
      // this catch for any other failure).
      let reformatted: GenerateWireRerun;
      let schemaSpelledOut = false;
      if (turn.responseFormatDropped) {
        // A format this turn already had rejected is not sent again: the
        // schema goes in the prompt straight away.
        reformatted = await rerunToolFree(
          appendJsonSchemaInstruction(reaskConversation, schemaJson),
          undefined,
        );
        schemaSpelledOut = true;
      } else {
        try {
          reformatted = await rerunToolFree(
            reaskConversation,
            schemaResponseFormat,
          );
          schemaSpelledOut = reformatted.responseFormatDropped;
        } catch (nativeFormatError) {
          billFailed(nativeFormatError);
          // The loop already tried the schema in the prompt for this request,
          // or the failure was not the provider's (a middleware that threw,
          // possibly after a completed reply): keep the original answer (the
          // catch below) rather than send another request.
          // Only a classified response_format rejection earns the retry.
          if (
            isCancelled() ||
            (typeof nativeFormatError === "object" &&
              nativeFormatError !== null &&
              (SCHEMA_FALLBACK_SENT.has(nativeFormatError) ||
                STEP_FAILED_OUTSIDE_PROVIDER.has(nativeFormatError))) ||
            recoverAction("openai-compatible", nativeFormatError) !==
              "schemaInSystemPrompt"
          ) {
            throw nativeFormatError;
          }
          logger.warn(
            `[${host.providerName}] the re-ask's response_format was rejected — retrying with the schema in the prompt`,
            {
              provider: host.providerName,
              model: modelId,
              error:
                nativeFormatError instanceof Error
                  ? nativeFormatError.message
                  : String(nativeFormatError),
            },
          );
          reformatted = await rerunToolFree(
            appendJsonSchemaInstruction(reaskConversation, schemaJson),
            undefined,
          );
          schemaSpelledOut = true;
        }
      }
      bill(reformatted);
      // A refusal the middleware answered itself is final: asking the
      // provider again would bypass the wrapper that refused.
      if (
        !schemaSpelledOut &&
        reformatted.schemaFormatSent &&
        !reformatted.answeredByMiddleware &&
        // A filtered reply is the provider's answer, not a format it ignored.
        reformatted.finishReason !== "content_filter" &&
        !isCancelled() &&
        !(await yieldsSchemaValidObject(
          reformatted.finalStepText,
          schema,
          abortSignal,
        ))
      ) {
        logger.warn(
          `[${host.providerName}] the re-ask's response_format carried no schema — retrying with the schema in the prompt`,
          { provider: host.providerName, model: modelId },
        );
        reformatted = await rerunToolFree(
          appendJsonSchemaInstruction(reaskConversation, schemaJson),
          undefined,
        );
        bill(reformatted);
      }
      // Validated first: a validator that cancels the caller as it runs is a
      // cancel, whatever it says about the reply.
      const reformattedValid = await yieldsSchemaValidObject(
        reformatted.finalStepText,
        schema,
        abortSignal,
      );
      if (callerCancelled()) {
        throw abortSignal?.reason;
      }
      // A reply that lands after our own deadline is not used either.
      if (!isCancelled() && reformattedValid) {
        turn = {
          ...reformatted,
          // The re-ask is not a tool step, and only the tool phase can end
          // for an alarming reason.
          steps: turn.steps,
          stepCapped: turn.stepCapped,
          finishReason:
            turn.finishReason !== "stop"
              ? turn.finishReason
              : reformatted.finishReason,
        };
        replaced = true;
      } else {
        logger.warn(
          `[${host.providerName}] the tool-free re-ask did not yield a schema-valid object either; keeping the original answer`,
          { provider: host.providerName, model: modelId },
        );
      }
    } catch (reformatError) {
      billFailed(reformatError);
      if (callerCancelled()) {
        throw reformatError;
      }
      logger.warn(
        `[${host.providerName}] the tool-free structured-output re-ask failed; keeping the original answer`,
        {
          provider: host.providerName,
          model: modelId,
          error:
            reformatError instanceof Error
              ? reformatError.message
              : String(reformatError),
        },
      );
    }
  }
  return {
    turn,
    replaced,
    usage: {
      inputTokens: billed.inputTokens,
      outputTokens: billed.outputTokens,
      ...(billed.cacheReadTokens > 0
        ? { cacheReadTokens: billed.cacheReadTokens }
        : {}),
      ...(billed.cacheCreationTokens > 0
        ? { cacheCreationTokens: billed.cacheCreationTokens }
        : {}),
      ...(billed.reasoningTokens > 0
        ? { reasoningTokens: billed.reasoningTokens }
        : {}),
    },
  };
}
