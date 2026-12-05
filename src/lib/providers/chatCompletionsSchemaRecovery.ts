/**
 * Structured output for the Chat Completions engine: the post-stream
 * recovery that turns a turn's answer into the requested object, for
 * stream({ schema }) and for generate() answered by the engine.
 */

import type {
  GenerateWireRerun,
  OpenAICompatResponseFormat,
  ValidationSchema,
  StreamOptions,
  StreamResult,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { TimeoutError } from "../utils/timeout.js";
import {
  appendJsonSchemaInstruction,
  hasNativeDoGenerate,
  runSingleGenerateRequest,
} from "../core/nativeGenerateLoop.js";
import {
  coerceJsonToSchema,
  recoverScalarRoot,
  schemaAccepts,
} from "../utils/json/coerce.js";
import { STEP_FAILED_OUTSIDE_PROVIDER } from "./chatCompletionsStepLoop.js";
import { recoverAction } from "./rules/topicRules.js";

/**
 * Errors from a generate-wire rerun whose loop had already resent the step
 * with the schema in the system prompt: the recovery that catches one must
 * not send that fallback a second time.
 */
export const SCHEMA_FALLBACK_SENT = new WeakSet<object>();

/**
 * Tokens a generate-wire rerun spent before it failed (a middleware that
 * threw after the provider answered), keyed by its error, so the recovery
 * that catches it still reports them. Read once.
 */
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
 * ValidationSchema actually allows.
 *
 * `coerceJsonToSchema` scans for a balanced object or array span, so it
 * recovers object and array roots but never a scalar one: a schema of
 * `z.string()` answered with `"sunny"` finds no span and yields null. That is
 * why `recoverScalarRoot` exists — it was already the second half of this
 * decision on the neurolink.ts generate path (`recoverStructuredData`), and
 * was simply never wired into the provider path. Without it a scalar-root
 * schema silently produces no structured output no matter how correctly the
 * model answers.
 *
 * Returns `undefined` when neither route accepts, which callers treat as "the
 * model did not produce the value".
 */
export const resolveAgainstSchema = (
  text: string,
  schema: ValidationSchema,
): unknown | undefined => {
  const coerced = coerceJsonToSchema(text, schema);
  if (coerced !== null && schemaAccepts(schema, coerced.structuredData)) {
    return coerced.structuredData;
  }
  const scalar = recoverScalarRoot(text, schema);
  if (scalar.kind === "accepted") {
    return scalar.value;
  }
  // The JSON literal `null` is an answer when the schema accepts it
  // (`z.null()`); `undefined` stays the "no value" signal.
  return scalar.kind === "nullish" && schemaAccepts(schema, null)
    ? null
    : undefined;
};

/**
 * Did the model's text yield a value the caller's schema accepts?
 *
 * This is the trigger for the prompt-side structured-output fallback. It asks
 * the question the ai-package's structured-output parser used to ask by
 * throwing: did the native `response_format` attempt actually produce the
 * value. Object, array and scalar roots alike (resolveAgainstSchema): `42`
 * under `z.number()` is an answer, not a reason to ask again. A schema we
 * cannot validate with accepts everything, so an unknown schema never forces
 * a pointless second request.
 */
const yieldsSchemaValidObject = (
  text: string,
  schema: ValidationSchema,
): boolean => resolveAgainstSchema(text, schema) !== undefined;

/**
 * Resolve the parsed object for a `stream({ schema })` turn, after the
 * stream has been drained.
 *
 * Before this, streaming never sent `response_format` under any condition —
 * unlike the generate path, where the gap is only tools-dependent (see
 * suppressResponseFormatWithTools), so `structuredData` was never available
 * to a streaming caller at all. `executeStream` now sends `response_format`
 * on the wire whenever a schema is present and tools aren't suppressing it;
 * this method covers what's left: the common case where the streamed text
 * already parses against the schema, and the tools-suppressed case, which is
 * re-asked once without tools — the recovery generate() runs too
 * (resolveGenerateWireStructuredOutput), with the same acceptance rule
 * (`yieldsSchemaValidObject`) and its two-strategy fallback (native
 * `response_format` first, the schema spelled into the prompt if a vendor
 * rejects that).
 *
 * Returns `undefined` on every failure path rather than throwing: a turn
 * whose text the caller has already consumed and streamed to their UI must
 * not be turned into an error by a follow-up they never asked for.
 */
export async function resolveStreamStructuredData(
  host: {
    providerName: string;
    /** The provider's model with the caller's middleware applied. */
    modelWithMiddleware: (options: StreamOptions) => Promise<unknown>;
  },
  args: {
    schema: ValidationSchema;
    schemaJson: Record<string, unknown>;
    text: string;
    conversation: Array<Record<string, unknown>> | undefined;
    modelId: string;
    abortSignal?: AbortSignal;
    options: StreamOptions;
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
  // Nothing streamed — a middleware short-circuit, or a turn that only
  // called tools. Nothing to parse and nothing to restate.
  if (text.trim().length === 0) {
    return undefined;
  }
  // The happy path: the streamed answer already satisfies the schema (this
  // is what sending `response_format` on the wire was for), so no second
  // request.
  const streamedValue = resolveAgainstSchema(text, schema);
  if (streamedValue !== undefined) {
    return {
      data: streamedValue,
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
  // No conversation means `doStream` never ran (a middleware short
  // -circuited and returned its own stream), so there is no turn for a
  // re-ask to build on.
  if (!conversation || isCancelled()) {
    return undefined;
  }
  try {
    const model = await host.modelWithMiddleware(options);
    if (!hasNativeDoGenerate(model)) {
      return undefined;
    }
    logger.warn(
      `[${host.providerName}] streamed answer is not schema-valid — re-asking once without tools`,
      { provider: host.providerName, model: modelId },
    );
    const doGenerate = model.doGenerate.bind(model);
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
    // `conversation` here is the STREAMING loop's own array (see
    // executeToolBatch), which is already wire-shaped: an assistant turn
    // that called a tool carries a real `tool_calls` field and the matching
    // reply is a `{role: "tool", tool_call_id, content}` message — not the
    // ai-sdk-parts shape `messageBuilderToOpenAI` expects from `doGenerate`'s
    // `options.prompt`. Sending those turns through `doGenerate`
    // unchanged would send them through `messageBuilderToOpenAI` a second
    // time, which only ever reads the ai-sdk-parts fields — it silently
    // drops `tool_calls` (it inspects `content` for `{type:"tool-call",
    // toolCallId}` parts, never a wire `tool_calls` property) and blanks
    // `tool_call_id` to `""` (it reads `toolCallId`, the pre-wire field,
    // never the wire `tool_call_id`). The result is a `tool` message with no
    // matching preceding tool call, which a real vendor rejects outright.
    // None of that history is actually needed for this re-ask: the
    // assistant turn appended below already restates whatever the tool call
    // produced, in the model's own words, so the tool exchange itself is
    // dropped rather than repaired.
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
    const reaskConversation: Array<Record<string, unknown>> = [
      ...conversationWithoutToolExchange,
      { role: "assistant", content: text },
      {
        role: "user",
        content:
          // "value", not "object": ValidationSchema also accepts array and
          // scalar roots (z.array(...), z.string()).
          "Return that same answer as a single JSON value conforming to " +
          "the required schema. No prose before or after it, and no " +
          "markdown code fence.",
      },
    ];
    let reformatted: Awaited<ReturnType<typeof runLoop>>;
    try {
      reformatted = await runLoop(reaskConversation, {
        type: "json",
        schema: schemaJson,
      });
    } catch (nativeFormatError) {
      // Only a provider's refusal of `response_format` earns the second
      // request. Any other failure (a middleware that threw after the
      // provider replied) leaves the streamed answer in place.
      if (
        isCancelled() ||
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
      reformatted = await runLoop(
        appendJsonSchemaInstruction(reaskConversation, schemaJson),
        undefined,
      );
    }
    // A reply that lands after the caller cancelled is not theirs to receive;
    // our own deadline still keeps the streamed answer (the catch below).
    if (isCancelled()) {
      throw abortSignal?.reason ?? new Error("The operation was aborted");
    }
    // Sending response_format is not the same as being obeyed: accept the
    // reformat only if it actually produced the object.
    const reaskedValue = resolveAgainstSchema(reformatted.text, schema);
    if (reaskedValue === undefined) {
      logger.warn(
        `[${host.providerName}] the tool-free stream re-ask did not yield a schema-valid value either; leaving structuredData unset`,
        { provider: host.providerName, model: modelId },
      );
      return { data: undefined, usage: billed };
    }
    return { data: reaskedValue, usage: billed };
  } catch (error) {
    // A caller who cancelled deserves their cancellation. Swallowing here
    // resolved a cancelled turn as though the abort never happened — the
    // inner handler already rethrows for exactly that case, and this outer
    // one was catching its rethrow and turning it back into `undefined`.
    //
    // Our OWN turn deadline is the one thing that must NOT propagate: the
    // caller has already consumed the streamed text, and a deadline reached
    // during a follow-up they never asked for must not retroactively turn
    // their answer into an error. The two arrive on the same composed
    // signal but are distinguishable by reason, since the turn timer aborts
    // with a TimeoutError. Same rule as the generate path's reformat guard.
    if (isCancelled() && !(abortSignal?.reason instanceof TimeoutError)) {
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
    return undefined;
  }
}

/**
 * generate()'s structured-output recovery, for a generate() turn answered
 * through the stream engine (`stepWire: "generate"`), run once the turn's
 * stream has drained. The two recoveries generate()'s native loop applied
 * after its turn, with the same requests, so a caller gets the answer
 * generate() has always given:
 *
 * - `response_format` went out and the answer is not schema-valid: the turn
 *   runs again with the schema spelled into the system prompt instead, and
 *   that run's answer is the turn's (as generate() replaces its loop).
 * - Tools suppressed `response_format`: a tool-free re-ask, accepted only
 *   when it yields the object, keeping
 *   the tool phase's steps and any finish reason other than "stop".
 *
 * Unlike stream()'s recovery, the answer is replaced: generate() returns
 * one value, and that value is the recovered one. Returns what changed;
 * the parse into `structuredData` is generate()'s own, over the answer.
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
    reasoningTokens: 0,
  };
  const bill = (spent: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    reasoningTokens?: number;
  }): void => {
    billed.inputTokens += spent.inputTokens;
    billed.outputTokens += spent.outputTokens;
    billed.cacheReadTokens += spent.cacheReadTokens ?? 0;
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

  // response_format went out and was not obeyed (a vendor that ignores it
  // answers in prose without erroring): run the turn again with the schema
  // in the system prompt, as the native generate loop did.
  // Judged by the format the turn's last request actually sent: a middleware
  // that removed it leaves prose that proves nothing about the vendor.
  const formatSent = turn.schemaFormatSent ?? responseFormat !== undefined;
  if (
    !turn.responseFormatDropped &&
    formatSent &&
    !yieldsSchemaValidObject(turn.finalStepText, schema)
  ) {
    logger.warn(
      `[${host.providerName}] response_format did not yield a schema-valid object — retrying with the schema in the system prompt`,
      { provider: host.providerName, model: modelId },
    );
    // Once a tool ran, the rerun declares no tools: a turn is never
    // restarted with tools after a tool step, or the model could call the
    // tool again (a write or a send would happen twice). The conversation
    // already carries the tool results the answer needs. Before any tool
    // ran, the whole turn reruns with its tools, as the native loop did.
    const retried = await rerun(
      appendJsonSchemaInstruction(conversation, schemaJson),
      undefined,
      !args.toolRan,
    );
    bill(retried);
    turn = retried;
    replaced = true;
  }

  // Tools rode along and suppressed response_format: the tool-free re-ask.
  const isCancelled = (): boolean => abortSignal?.aborted === true;
  if (
    responseFormatSuppressed &&
    turn.finalStepText.trim().length > 0 &&
    !isCancelled() &&
    !yieldsSchemaValidObject(turn.finalStepText, schema)
  ) {
    logger.warn(
      `[${host.providerName}] tools suppressed response_format and the answer is not schema-valid — re-asking once without tools`,
      { provider: host.providerName, model: modelId },
    );
    // The loop's conversation carries the whole tool exchange and not the
    // answer, which the assistant turn below supplies.
    const reaskConversation = [
      ...conversation,
      { role: "assistant", content: turn.finalStepText },
      {
        role: "user",
        content:
          "Return that same answer as a single JSON value conforming to " +
          "the required schema. No prose before or after it, and no " +
          "markdown code fence.",
      },
    ];
    try {
      // Native format first; a vendor that rejects it gets the schema in the
      // prompt (the loop's own fallback for a rejected response_format, and
      // this catch for any other failure).
      let reformatted: GenerateWireRerun;
      let schemaSpelledOut = false;
      try {
        reformatted = await rerun(
          reaskConversation,
          schemaResponseFormat,
          false,
        );
        schemaSpelledOut = reformatted.responseFormatDropped;
      } catch (nativeFormatError) {
        billFailed(nativeFormatError);
        // The loop already tried the schema in the prompt for this request,
        // or the failure was not the provider's (a middleware that threw,
        // possibly after a completed reply): keep the original answer (the
        // catch below) rather than send another request.
        if (
          isCancelled() ||
          (typeof nativeFormatError === "object" &&
            nativeFormatError !== null &&
            (SCHEMA_FALLBACK_SENT.has(nativeFormatError) ||
              STEP_FAILED_OUTSIDE_PROVIDER.has(nativeFormatError)))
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
        reformatted = await rerun(
          appendJsonSchemaInstruction(reaskConversation, schemaJson),
          undefined,
          false,
        );
        schemaSpelledOut = true;
      }
      bill(reformatted);
      if (
        !schemaSpelledOut &&
        !isCancelled() &&
        !yieldsSchemaValidObject(reformatted.finalStepText, schema)
      ) {
        logger.warn(
          `[${host.providerName}] the re-ask's response_format carried no schema — retrying with the schema in the prompt`,
          { provider: host.providerName, model: modelId },
        );
        reformatted = await rerun(
          appendJsonSchemaInstruction(reaskConversation, schemaJson),
          undefined,
          false,
        );
        bill(reformatted);
      }
      if (yieldsSchemaValidObject(reformatted.finalStepText, schema)) {
        turn = {
          ...reformatted,
          // The re-ask is not a tool step, and only the tool phase can end
          // for an alarming reason.
          steps: turn.steps,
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
      // A caller's cancel propagates; our own deadline keeps the answer.
      if (isCancelled() && !(abortSignal?.reason instanceof TimeoutError)) {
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
      ...(billed.reasoningTokens > 0
        ? { reasoningTokens: billed.reasoningTokens }
        : {}),
    },
  };
}
