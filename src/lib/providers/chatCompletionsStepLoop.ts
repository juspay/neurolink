/**
 * The Chat Completions engine's step loop: one turn of requests and tool
 * executions, shared by stream() and generate() (see
 * OpenAIChatCompletionsProvider.executeStream).
 */

import { recoverAction } from "./rules/topicRules.js";
import { getAvailableInputTokens } from "../constants/contextWindows.js";
import { guardOpenAICompatConversation } from "../context/openaiCompatLoopGuard.js";
import { RETRIEVE_CONTEXT_TOOL_NAME } from "../context/toolOutputLimits.js";
import { StepSpans } from "../telemetry/withSpan.js";
import type {
  DeferredUsage,
  OpenAICompatChatChoice,
  OpenAICompatChatMessage,
  OpenAICompatChatResponse,
  OpenAICompatResponseFormat,
  OpenAICompatSSEResult,
  OpenAICompatUsage,
  OpenAICompatStepRun,
  OpenAICompatToolChoiceWire,
  StreamLoopArgs,
  StepResult,
  Tool,
  ToolExecutionSummaryInternal,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { composeAbortSignalsScoped } from "../utils/timeout.js";
import {
  appendJsonSchemaInstruction,
  toPrepareStepRecord,
} from "../core/nativeGenerateLoop.js";
import {
  buildToolsForOpenAI,
  buildWireToolNameMaps,
  estimateWireTokens,
  mergeUsage,
} from "./openaiChatCompletionsClient.js";
import {
  markTurnCommitted,
  clearTurnCommitted,
} from "../utils/lifecycleCallbacks.js";
import { currentAttemptRanTool } from "../utils/turnAttempt.js";
import {
  getFinishReasonMap,
  translateFinishReason,
} from "./rules/finishReasons.js";
import {
  getWireUsage,
  readWireUsage,
  splitIncludedCount,
  splitIncludedPart,
} from "./rules/wireUsage.js";
import type { OpenAIChatCompletionsProvider } from "./openaiChatCompletionsBase.js";

/**
 * Step failures that are not the provider rejecting the request: a
 * middleware that threw before sending it, or after the provider had
 * already answered. A recovery must not resend for one of these.
 */
export const STEP_FAILED_OUTSIDE_PROVIDER = new WeakSet<object>();

/**
 * Each tool message the loop appends, mapped to the tool's own return value,
 * which generate()'s middleware saw on the native path. Keyed by the message
 * object, not the call id: a reused call id keeps each message's own output,
 * and a message the context guard replaced with a preview (a new object) is
 * shown as that preview, never the full output it reclaimed.
 */
export const TOOL_MESSAGE_OUTPUTS = new WeakMap<object, unknown>();

export const CHAT_USAGE = getWireUsage("openai-chat");

const CHAT_FINISH_REASONS = getFinishReasonMap(
  "openai-chat",
  "chatCompletions",
);

/**
 * The one place a finish reason becomes the unified spelling. Accepts the wire's
 * `finish_reason` (`tool_calls`, `content_filter`) and the unified spelling a
 * middleware's own finish part already carries (`tool-calls`, `content-filter`),
 * since both reach the stream path. Anything else, including `stop` and an
 * absent value, reads as `stop`. A wire `error` finish never gets here: the SSE
 * parser throws on it, and on a stream that ended with no terminal marker.
 */
export const toUnifiedFinishReason = (reason: string | null | undefined) =>
  translateFinishReason(CHAT_FINISH_REASONS, reason) as
    | "stop"
    | "length"
    | "tool-calls"
    | "content-filter";

/**
 * A completed tool-calls step as a caller's prepareStep hook sees it, in the
 * figures generate()'s loop reports for the same step.
 */
export function toStreamStepRecord(
  step: number,
  stepResult: OpenAICompatSSEResult,
  executed: ToolExecutionSummaryInternal[],
): ReturnType<typeof toPrepareStepRecord> {
  // prompt_tokens includes cached_tokens; report the disjoint figures so
  // a prepareStep hook sees the same numbers from stream() and generate().
  const stepCounts = readWireUsage(CHAT_USAGE, stepResult.usage);
  const stepCachedSplit = splitIncludedCount(
    stepCounts.input ?? 0,
    stepCounts.cacheRead ?? 0,
  );
  // The text the step delivered (a middleware rewrite included), as the
  // history and the next request carry it, and as the native loop built the
  // record from the step result it returned.
  const text = stepResult.deliveredText ?? stepResult.text;
  const reasoning = stepResult.deliveredReasoning ?? stepResult.reasoning;
  return toPrepareStepRecord({
    stepNumber: step,
    content: [
      ...(reasoning ? [{ type: "reasoning", text: reasoning }] : []),
      ...(text ? [{ type: "text", text }] : []),
      ...executed.map((s) => ({
        type: "tool-call",
        toolCallId: s.toolCallId,
        toolName: s.toolName,
        input: s.input,
      })),
    ],
    text,
    toolCalls: executed.map((s) => ({
      toolName: s.toolName,
      toolCallId: s.toolCallId,
      input: s.input,
    })),
    toolResults: executed.map((s) => ({
      toolName: s.toolName,
      toolCallId: s.toolCallId,
      output: s.output,
    })),
    finishReason: "tool-calls",
    // prompt_tokens already includes cached_tokens; subtract it so
    // this agrees with the generate loop's toDeferredUsage, which
    // reports the disjoint noCache figure for the same field —
    // otherwise a cached step reports cached tokens twice (once
    // here, once in cacheReadTokens) and a prepareStep hook that
    // budgets on steps[].usage sees different numbers from
    // stream() and generate() for the same step.
    inputTokens: stepCachedSplit.rest,
    outputTokens: stepCounts.output ?? 0,
    ...(stepCounts.cacheRead !== undefined
      ? { cacheReadTokens: stepCachedSplit.part }
      : {}),
  });
}

// The default omission notice in a previewed tool output, which tells the
// model to read the rest back with retrieve_context.
const RETRIEVE_CONTEXT_NOTICE = new RegExp(
  `\\[\\.\\.\\. (\\d+) bytes omitted\\. Use ${RETRIEVE_CONTEXT_TOOL_NAME} tool to access full output \\.\\.\\.\\]`,
  "g",
);

/**
 * The conversation a request sends when it does not declare
 * retrieve_context: previews keep their omission notice but no longer point
 * at that tool. Returns the conversation itself when nothing changes.
 */
function withoutRetrieveContextNotice<
  T extends { role?: unknown; content?: unknown },
>(conversation: T[]): T[] {
  let changed = false;
  const next = conversation.map((message) => {
    if (message.role !== "tool" || typeof message.content !== "string") {
      return message;
    }
    const content = message.content.replace(
      RETRIEVE_CONTEXT_NOTICE,
      "[... $1 bytes omitted ...]",
    );
    if (content === message.content) {
      return message;
    }
    changed = true;
    return { ...message, content };
  });
  return changed ? next : conversation;
}

/**
 * One response's usage with its cached-token count bounded by its own prompt
 * count, as the delegating generate adapter bounded each response. Merging
 * first would let one step's excess cache count swallow another step's
 * uncached tokens. A valid count passes through unchanged.
 */
export function withBoundedCacheRead(
  usage: OpenAICompatUsage,
): OpenAICompatUsage {
  const counts = readWireUsage(CHAT_USAGE, usage);
  // A response with no prompt total cannot say how much of it was cached, so
  // its cache count is dropped: merged in, it would reduce the uncached input
  // of another response.
  const bounded =
    counts.input === undefined
      ? undefined
      : splitIncludedPart(counts.input, counts.cacheRead).part;
  if (counts.cacheRead === undefined || bounded === counts.cacheRead) {
    return usage;
  }
  if (bounded === undefined) {
    const { prompt_tokens_details: details, ...rest } = usage;
    if (details === undefined) {
      return usage;
    }
    const { cached_tokens: _dropped, ...otherDetails } = details;
    return { ...rest, prompt_tokens_details: otherDetails };
  }
  return {
    ...usage,
    prompt_tokens_details: {
      ...usage.prompt_tokens_details,
      cached_tokens: bounded,
    },
  };
}

export async function runChatCompletionsStepLoop(
  host: {
    providerName: string;
    replayReasoningContent: () => boolean;
    streamObservedStep: OpenAIChatCompletionsProvider["streamObservedStep"];
    executeToolBatch: OpenAIChatCompletionsProvider["executeToolBatch"];
  },
  args: StreamLoopArgs,
): Promise<{
  finishReason: string;
  usage: OpenAICompatChatResponse["usage"];
  /** Model calls the loop made, the figure generate() reports as stepsUsed. */
  steps: number;
  /** The last step's text: generate()'s answer, which replaces per step. */
  finalStepText: string;
  /**
   * Whether the vendor rejected `response_format` and the turn went on with
   * the schema spelled into the system prompt instead.
   */
  responseFormatDropped: boolean;
  /** Whether the last request sent carried a `response_format`. */
  schemaFormatSent: boolean;
}> {
  const {
    maxSteps,
    modelId,
    url,
    fetchImpl,
    abortSignal,
    options,
    conversation,
    openAITools,
    stepToolChoice,
    toolsRecord,
    toolNameFromWire,
    toolsUsed,
    toolExecutionSummaries,
    pushChunk,
    closeChannel,
    resolveUsage,
    resolveFinish,
    responseFormat,
    responseFormatSchema,
    schemaResponseFormat,
    onModelObserved,
    onStreamActivity,
    stepWire,
    middlewareStep,
    dispatchTools = true,
    onReaskRolledBack,
    onResponseFormatDropped,
  } = args;
  // Dropped when the vendor rejects `response_format` (see the step catch).
  let activeResponseFormat = responseFormat;
  let formatDropped = false;
  // The format the most recent request carried (see schemaFormatSent).
  let lastRequestFormat: OpenAICompatResponseFormat | undefined;
  // The empty-tool_calls recovery generate() runs (io.net's Llama endpoint
  // ends a tool loop on `finish_reason: tool_calls` with neither a tool call
  // nor text): one bounded re-ask with `tool_choice: "none"` per turn. If the
  // re-ask fails, the turn as it stood before it is the answer.
  let reasked = false;
  let reaskPending = false;
  let preReask:
    | {
        finish: OpenAICompatChatChoice["finish_reason"];
        text: string;
      }
    | undefined;
  const hasDeclaredTools = !!openAITools && openAITools.length > 0;

  // Hoisted above the try so the catch can resolve the usage accumulated
  // by steps that completed BEFORE the failure — those steps were billed.
  let stepFinish: OpenAICompatChatChoice["finish_reason"] = null;
  let stepUsage: OpenAICompatChatResponse["usage"] | undefined;
  // Aggregated DeferredUsage from whatever accumulated in stepUsage.
  // prompt_tokens is OVERLAPPING with cached_tokens (a subset), so the
  // uncached remainder goes in promptTokens and the cached part in
  // cacheReadTokens — the non-overlapping convention extractTokenUsage
  // and calculateCost expect. reasoning_tokens stays a subset of
  // completionTokens (informational).
  const toDeferredUsage = (): DeferredUsage => {
    const counts = readWireUsage(CHAT_USAGE, stepUsage);
    const promptTokens = counts.input ?? 0;
    const completionTokens = counts.output ?? 0;
    const { rest: uncachedPromptTokens, part: cachedTokens } =
      splitIncludedCount(promptTokens, counts.cacheRead ?? 0);
    // Reasoning is a subset of completion_tokens; a negative count reads as 0.
    const reasoningTokens = splitIncludedCount(
      completionTokens,
      Math.max(0, counts.reasoning ?? 0),
    ).part;
    return {
      promptTokens: uncachedPromptTokens,
      completionTokens,
      // Gateways that omit total_tokens must not collapse to 0.
      totalTokens: counts.total || promptTokens + completionTokens,
      ...(cachedTokens > 0 ? { cacheReadTokens: cachedTokens } : {}),
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    };
  };
  // A direct generate() keeps its "generate" root, as on the native loop.
  const stepSpans = new StepSpans(
    options.stepWire === "generate" ? "generate" : "stream",
  );
  try {
    // May grow mid-turn: hydrated tools with wire-unsafe names need
    // reverse-mapping even when the initial name set required none.
    let effectiveToolNameFromWire = toolNameFromWire;
    // The provider's REAL prompt-token count for the previous step, used to
    // calibrate the guard's char-based estimate for free, paired with the
    // guard's own estimate for that same request — a ratio between counts of
    // two different payloads would be meaningless.
    let lastObservedPromptTokens: number | undefined;
    let lastSentEstimate: number | undefined;
    // Completed-step records handed to a caller's prepareStep hook.
    const stepRecords: StepResult<Record<string, Tool>>[] = [];
    let stepsRun = 0;
    let lastStepText = "";
    // Set when a rejected response_format is recovered after an earlier
    // step: the schema-in-prompt continuation declares no tools and runs no
    // tool call, so a tool that already ran is never run again.
    let toolFreeContinuation = false;
    // One rule for every way the tools-off re-ask is discarded (it failed,
    // came back empty, or called a tool anyway): the turn stands as it was
    // before the re-ask, and so does the state kept outside the loop.
    const rollBackReask = (): void => {
      if (!preReask) {
        return;
      }
      stepFinish = preReask.finish;
      lastStepText = preReask.text;
      onReaskRolledBack?.();
    };
    // Empty means the caller got nothing: an answer a middleware delivered
    // in place of the provider's is an answer.
    const answeredNothing = (result: OpenAICompatSSEResult): boolean =>
      (result.deliveredText ?? result.text).trim() === "";

    for (let step = 0; step < maxSteps; step++) {
      stepsRun = step + 1;
      stepSpans.begin(step + 1);
      // prepareStep runs before every step, the re-ask included (as in
      // release's generate loop); the re-ask then wins over its choice and
      // the caller's, since its whole point is a request with tools off.
      const resolvedToolChoice = await stepToolChoice(step, stepRecords);
      let openAIToolChoice = reaskPending
        ? ("none" as OpenAICompatToolChoiceWire)
        : resolvedToolChoice;
      // Mid-turn discovery sync: search_tools (tools.discovery) hydrates
      // new tools into toolsRecord between steps. Dispatch already re-reads
      // the record — this block makes the request DECLARE them so the model
      // can call them, keeping the wire-name round-trip intact.
      if (openAITools) {
        const declared = new Set(
          openAITools.map(
            (t) =>
              effectiveToolNameFromWire?.get(t.function.name) ??
              t.function.name,
          ),
        );
        const hydrated = Object.fromEntries(
          Object.entries(toolsRecord).filter(([name]) => !declared.has(name)),
        );
        if (Object.keys(hydrated).length > 0) {
          // Seed with the wire names already declared this turn — mapping
          // only the hydrated subset could otherwise re-issue a wire name
          // an earlier tool claimed (sanitized or literal), making the
          // reverse mapping ambiguous.
          const extraMaps = buildWireToolNameMaps(
            Object.keys(hydrated),
            new Set(openAITools.map((t) => t.function.name)),
          );
          if (extraMaps) {
            effectiveToolNameFromWire ??= new Map<string, string>();
            for (const [wireName, registryName] of extraMaps.fromWire) {
              effectiveToolNameFromWire.set(wireName, registryName);
            }
          }
          openAITools.push(
            ...(buildToolsForOpenAI(hydrated, extraMaps?.toWire) ?? []),
          );
          logger.info(
            `${host.providerName}: ${Object.keys(hydrated).length} tool(s) hydrated mid-turn via discovery: ${Object.keys(hydrated).join(", ")}`,
          );
        }
      }
      // The step's choice was translated with the turn's starting name map,
      // which never holds a tool discovery hydrated later. A forced choice
      // on such a tool still carries its registry name: send it under the
      // wire name the request declares it by.
      if (
        typeof openAIToolChoice === "object" &&
        effectiveToolNameFromWire &&
        !openAITools?.some(
          (t) =>
            typeof openAIToolChoice === "object" &&
            t.function.name === openAIToolChoice.function.name,
        )
      ) {
        const registryName = openAIToolChoice.function.name;
        for (const [wireName, name] of effectiveToolNameFromWire) {
          if (name === registryName) {
            openAIToolChoice = {
              ...openAIToolChoice,
              function: { name: wireName },
            };
            break;
          }
        }
      }
      // In-turn context guard. This loop appends an assistant tool-call
      // message plus one tool message per result on every step — growth the
      // pre-dispatch budget check never sees. Without this, a long agentic
      // run walks into a provider "context length exceeded" and loses every
      // completed step. Shares its reclaim policy with the other provider
      // loops via loopGuardCore; returns undefined (leaving `conversation`
      // byte-identical) whenever the request still fits, so a loop that fits
      // never pays a prompt-cache invalidation.
      const fitToContext = (): void => {
        const guarded = guardOpenAICompatConversation({
          conversation,
          availableInputTokens: getAvailableInputTokens(
            host.providerName,
            modelId,
            options.maxTokens ?? undefined,
          ),
          // Tool definitions ride outside the message array. Passing an empty
          // message list yields the tools-only overhead, and reuses the same
          // estimator the wire path already trusts.
          // A tool-free continuation declares none.
          fixedOverheadTokens: estimateWireTokens(
            [],
            toolFreeContinuation ? undefined : openAITools,
            host.providerName,
          ),
          provider: host.providerName,
          observedPromptTokens: lastObservedPromptTokens,
          // Both halves of the calibration ratio must describe the same
          // request: the tokens the provider reported, and this guard's own
          // estimate for what was sent to earn them.
          previousSentEstimate: lastSentEstimate,
          onSentEstimate: (tokens) => {
            lastSentEstimate = tokens;
          },
          // The default omission notice tells the model to read the rest
          // back with retrieve_context. Name it only when this request
          // declares it, as ToolsManager's own previews do.
          ...(RETRIEVE_CONTEXT_TOOL_NAME in toolsRecord
            ? {}
            : {
                notice: (omittedBytes: number) =>
                  `\n\n[... ${omittedBytes} bytes omitted ...]\n\n`,
              }),
        });
        if (guarded) {
          conversation.length = 0;
          conversation.push(...guarded);
        }
      };
      fitToContext();

      // Set once any delta of this step reaches the consumer: a retry would
      // then repeat text the caller already has.
      let emitted = false;
      const forwardChunk: typeof pushChunk = (chunk) => {
        emitted = true;
        pushChunk(chunk);
      };
      // The provider's own result for this step, held until the step's
      // outcome is known: a middleware that throws after the provider
      // finished still leaves a billed request, counted once in the catch.
      let providerResult: OpenAICompatSSEResult | undefined;
      // Each provider request that failed, with the format it sent. Only such
      // a failure is a rejection the response_format fallback below may
      // answer, and it is the provider's only when the error that reaches the
      // catch is this very value (a middleware that catches it and throws
      // another error owns that one). A wrapper that starts several requests
      // keeps one record per request.
      const providerFailures: Array<{
        error: unknown;
        format: OpenAICompatResponseFormat | undefined;
      }> = [];
      // Set when a middleware rewrote this step's prompt: the guard's
      // estimate describes the loop's conversation, not what was sent.
      let sentRewrittenPrompt = false;
      // Requests this step sent: a wrapper may send several, and the usage
      // the step reports is then their sum, which no single estimate matches.
      let stepRequests = 0;
      const sendStep: OpenAICompatStepRun = (overrides) => {
        stepRequests += 1;
        // A rewritten prompt or tool list is not what the guard estimated.
        if (overrides.conversation || overrides.tools !== undefined) {
          sentRewrittenPrompt = true;
        }
        // A tool-free rerun declares no tools whatever a middleware adds:
        // the request it sends has to match the loop's no-dispatch policy,
        // or the model would see tools it cannot use and a backend that
        // suppresses response_format with tools would drop the format.
        const declaresTools = dispatchTools && !toolFreeContinuation;
        const sentTools = !declaresTools
          ? undefined
          : overrides.tools === null
            ? undefined
            : (overrides.tools ?? openAITools);
        // The tools-off re-ask keeps its "none"; otherwise a middleware's
        // choice wins. A forced tool that is no longer declared is dropped
        // (the backend would reject the request), and the model chooses.
        let sentToolChoice: OpenAICompatToolChoiceWire | undefined =
          !declaresTools
            ? undefined
            : openAIToolChoice === "none" || overrides.toolChoice === undefined
              ? openAIToolChoice
              : (overrides.toolChoice ?? undefined);
        const forcedName =
          typeof sentToolChoice === "object"
            ? sentToolChoice.function.name
            : undefined;
        if (
          forcedName !== undefined &&
          !sentTools?.some((t) => t.function.name === forcedName)
        ) {
          logger.warn(
            `${host.providerName}: the forced tool '${forcedName}' is not declared on this step's request; tool_choice was dropped.`,
          );
          sentToolChoice = undefined;
        }
        // A generate() middleware may hand the step its own signal: it can
        // cancel this request, but never lift the turn's deadline or the
        // caller's cancel.
        const stepSignal = overrides.abortSignal
          ? composeAbortSignalsScoped(abortSignal, overrides.abortSignal)
          : undefined;
        // A generate() middleware may clear (null) or replace the format.
        const sentFormat =
          overrides.responseFormat === null
            ? undefined
            : (overrides.responseFormat ?? activeResponseFormat);
        lastRequestFormat = sentFormat;
        return host
          .streamObservedStep({
            modelId,
            url,
            fetchImpl,
            abortSignal: stepSignal ? stepSignal.signal : abortSignal,
            options: overrides.options ?? options,
            // A middleware's prompt rewrite applies to this step's request
            // only; the loop keeps its own conversation, as generate() does.
            // The guard named retrieve_context in its previews because the
            // turn declares it; a request that does not (a middleware removed
            // it) must not point the model at it.
            conversation:
              RETRIEVE_CONTEXT_TOOL_NAME in toolsRecord &&
              !sentTools?.some(
                (t) =>
                  (effectiveToolNameFromWire?.get(t.function.name) ??
                    t.function.name) === RETRIEVE_CONTEXT_TOOL_NAME,
              )
                ? withoutRetrieveContextNotice(
                    overrides.conversation ?? conversation,
                  )
                : (overrides.conversation ?? conversation),
            // So does a generate() middleware's tool list.
            openAITools: sentTools,
            openAIToolChoice: sentToolChoice,
            pushChunk: overrides.pushChunk,
            responseFormat: sentFormat,
            onStreamActivity,
            ...(stepWire
              ? {
                  stepWire:
                    overrides.stepTimeoutMs !== undefined
                      ? { ...stepWire, stepTimeoutMs: overrides.stepTimeoutMs }
                      : stepWire,
                }
              : {}),
          })
          .then(
            (result) => {
              stepSignal?.dispose();
              providerResult = result;
              return result;
            },
            (error: unknown) => {
              stepSignal?.dispose();
              providerFailures.push({ error, format: sentFormat });
              throw error;
            },
          );
      };
      // With model middleware configured, the step runs through it: its
      // transformParams sees this step's prompt and its wrapStream this
      // step's stream, once per step on both paths.
      const runStep = () =>
        stepSpans.run(() =>
          middlewareStep
            ? middlewareStep({
                conversation,
                tools: toolFreeContinuation ? undefined : openAITools,
                toolNameFromWire: effectiveToolNameFromWire,
                pushChunk: forwardChunk,
                run: sendStep,
                responseFormat: activeResponseFormat,
                ...(openAIToolChoice !== undefined && !toolFreeContinuation
                  ? { toolChoice: openAIToolChoice }
                  : {}),
              })
            : sendStep({ pushChunk: forwardChunk }).then((result) => {
                // Without middleware the step commits here; a tool-only
                // step forwards no text, and nothing else would mark it.
                args.pushStepFinish?.(pushChunk);
                return result;
              }),
        );
      let stepResult: OpenAICompatSSEResult;
      try {
        stepResult = await runStep();
      } catch (stepError) {
        // The provider answered this step and the failure came after it
        // (a middleware that buffered the reply, then threw). That is not a
        // rejected request, so nothing below may resend it.
        const providerCompleted = providerResult !== undefined;
        if (providerResult?.usage) {
          stepUsage = mergeUsage(
            stepUsage,
            withBoundedCacheRead(providerResult.usage),
          );
        }
        providerResult = undefined;
        // A failed re-ask hands back the turn that already succeeded rather
        // than turning a degraded turn into a thrown one (as generate()).
        // A caller's abort is not a failed re-ask: it ends the turn.
        // Once the re-ask streamed text, its failure is the turn's error:
        // the caller already holds that text.
        if (reaskPending && preReask && !emitted && !abortSignal?.aborted) {
          logger.warn(
            "toolChoice: none re-ask failed; returning the original result",
            {
              error:
                stepError instanceof Error
                  ? stepError.message
                  : String(stepError),
            },
          );
          rollBackReask();
          break;
        }
        // The vendor rejected `response_format` outright (a tools/JSON-mode
        // conflict, or a schema its decoder refuses): ask for the same
        // object in words instead — drop `response_format` and spell the
        // JSON Schema into the system prompt, as generate() does. Once per
        // turn (the format is gone after it), from any step whose request
        // was rejected before it streamed anything. After an earlier step
        // the continuation is tool-free: that step's tools already ran.
        const providerFailure = providerFailures.find(
          (failure) => failure.error === stepError,
        );
        const providerRejected = providerFailure !== undefined;
        // The turn's format, or the caller's schema format a middleware
        // restored on a request it left without tools.
        const schemaFormatSent =
          activeResponseFormat !== undefined ||
          (schemaResponseFormat !== undefined &&
            providerFailure?.format === schemaResponseFormat);
        const recoverable =
          !emitted &&
          !providerCompleted &&
          providerRejected &&
          schemaFormatSent &&
          responseFormatSchema !== undefined &&
          recoverAction("openai-compatible", stepError) ===
            "schemaInSystemPrompt";
        if (!recoverable) {
          if (
            (!providerRejected || providerCompleted) &&
            typeof stepError === "object" &&
            stepError !== null
          ) {
            STEP_FAILED_OUTSIDE_PROVIDER.add(stepError);
          }
          throw stepError;
        }
        logger.warn(
          `[${host.providerName}] provider rejected response_format — retrying with the schema in the system prompt`,
          { provider: host.providerName, model: modelId },
        );
        activeResponseFormat = undefined;
        formatDropped = true;
        onResponseFormatDropped?.();
        // The guard calibrates from a pair describing ONE request; the
        // estimate it holds is for the request before the schema was added.
        lastSentEstimate = undefined;
        const withInstruction = appendJsonSchemaInstruction(
          conversation as Array<Record<string, unknown>>,
          responseFormatSchema,
        ) as OpenAICompatChatMessage[];
        conversation.length = 0;
        conversation.push(...withInstruction);
        if (step > 0) {
          toolFreeContinuation = true;
        }
        // The instruction made the request longer than the one checked above.
        fitToContext();
        stepResult = await runStep();
      }
      const wasReask = reaskPending;
      reaskPending = false;
      lastObservedPromptTokens =
        stepRequests > 1 ? undefined : stepResult.usage?.prompt_tokens;
      if (sentRewrittenPrompt || stepRequests > 1) {
        // The reported tokens are for a prompt the guard did not estimate;
        // pairing them with its estimate would skew the calibration, so
        // this step does not calibrate.
        lastSentEstimate = undefined;
      }
      stepFinish = stepResult.finishReason;
      // The answer is what the caller was handed: a middleware's rewrite
      // (a redaction in wrapStream) wins over the provider's own text.
      lastStepText = stepResult.deliveredText ?? stepResult.text;
      if (stepResult.usage) {
        stepUsage = mergeUsage(
          stepUsage,
          withBoundedCacheRead(stepResult.usage),
        );
      }
      // Cell-3 identity fix: `stepResult.model` is what the SERVER echoed
      // on the wire (parseSSEStream captures `chunk.model`), which can
      // differ from the pre-call resolved `modelId` a gateway/router was
      // asked for. Surfaced via callback rather than the method's return
      // value so `executeStream` can update the already-returned
      // `StreamResult` in place (see `onModelObserved` wiring there).
      if (stepResult.model) {
        onModelObserved?.(stepResult.model);
      }

      if (stepResult.toolCalls.size === 0) {
        // Empty means the caller got nothing either: an answer a
        // middleware delivered in place of the provider's is an answer.
        const emptyToolCallsFinish =
          stepResult.finishReason === "tool_calls" &&
          stepResult.text.trim() === "" &&
          (stepResult.deliveredText ?? "").trim() === "" &&
          hasDeclaredTools &&
          !toolFreeContinuation &&
          !reasked &&
          step + 1 < maxSteps;
        if (emptyToolCallsFinish) {
          reasked = true;
          reaskPending = true;
          preReask = { finish: stepFinish, text: lastStepText };
          // The empty step completed and was billed: the next prepareStep
          // sees it, as generate()'s loop records every step.
          stepRecords.push(toStreamStepRecord(step, stepResult, []));
          conversation.push({
            role: "assistant",
            content: null,
            // The replay contract executeToolBatch keeps for tool turns:
            // reasoning a middleware removed (an empty delivered string)
            // is not replayed.
            ...(host.replayReasoningContent() &&
            (stepResult.deliveredReasoning ?? stepResult.reasoning)
              ? {
                  reasoning_content:
                    stepResult.deliveredReasoning ?? stepResult.reasoning,
                }
              : {}),
          });
          continue;
        }
        // A tools-off re-ask that came back with no answer leaves the turn
        // as it stood before the re-ask, as a failed re-ask does.
        if (wasReask && answeredNothing(stepResult)) {
          rollBackReask();
        }
        break;
      }
      // The re-ask went out with tool_choice "none": a backend that ignored
      // it and called a tool anyway does not get the call run. Its text, if
      // any, is the answer; otherwise the turn stands as it was before the
      // re-ask, as when the re-ask fails.
      if (wasReask) {
        logger.warn(
          "toolChoice: none re-ask returned tool calls; not executing them",
          { provider: host.providerName, model: modelId },
        );
        if (answeredNothing(stepResult)) {
          rollBackReask();
        }
        break;
      }
      // A run that declared no tools (generate()'s tool-free schema
      // re-ask): a backend that calls one anyway does not get it run. The
      // step's text is the answer, as on the tool_choice "none" re-ask.
      if (!dispatchTools || toolFreeContinuation) {
        logger.warn(
          "tool-free request returned tool calls; not executing them",
          { provider: host.providerName, model: modelId },
        );
        break;
      }

      await stepSpans.run(() =>
        host.executeToolBatch({
          stepResult,
          conversation,
          toolsRecord,
          toolNameFromWire: effectiveToolNameFromWire,
          toolsUsed,
          toolExecutionSummaries,
          options,
          stepIndex: step,
          abortSignal,
        }),
      );
      const executed = toolExecutionSummaries.slice(-stepResult.toolCalls.size);
      stepRecords.push(toStreamStepRecord(step, stepResult, executed));
    }

    resolveUsage(toDeferredUsage());
    resolveFinish(stepFinish ?? "stop");
    closeChannel();
    return {
      finishReason: stepFinish ?? "stop",
      usage: stepUsage,
      steps: stepsRun,
      finalStepText: lastStepText,
      responseFormatDropped: formatDropped,
      schemaFormatSent: lastRequestFormat !== undefined,
    };
  } catch (err) {
    // stream() logs its failure here, as it always has. generate()'s error
    // goes back to its caller, which may still answer it (a model pool, a
    // modelChain or providerFallback), and its native path never logged it.
    const errorDetails = {
      error: err instanceof Error ? err.message : String(err),
    };
    if (options.stepWire === "generate") {
      logger.debug(`${host.providerName}: generate step error`, errorDetails);
    } else {
      logger.error(`${host.providerName}: Stream error`, errorDetails);
    }
    // Steps that completed before the failure were billed — report them
    // instead of zeroing the whole turn.
    resolveUsage(toDeferredUsage());
    // The mark belongs to this attempt: set it once a tool started in it
    // (wrapping a thrown primitive so it can carry it), clear it otherwise.
    const ranTool = currentAttemptRanTool();
    const failure = ranTool ? markTurnCommitted(err) : err;
    if (!ranTool) {
      clearTurnCommitted(err);
    }
    resolveFinish("error");
    closeChannel();
    throw failure;
  } finally {
    stepSpans.end();
  }
}
