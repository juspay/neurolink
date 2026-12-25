/**
 * The Chat Completions engine's step loop: one turn of requests and tool
 * executions, shared by stream() and generate() (see
 * OpenAIChatCompletionsProvider.executeStream).
 */

import {
  getContextOverflowRefitMargin,
  recoverAction,
} from "./rules/topicRules.js";
import {
  getAvailableInputTokens,
  getContextWindowSize,
  getOutputReserve,
  getRuntimeOutputCeiling,
} from "../constants/contextWindows.js";
import { guardOpenAICompatConversation } from "../context/openaiCompatLoopGuard.js";
import { RETRIEVE_CONTEXT_TOOL_NAME } from "../context/toolOutputLimits.js";
import { StepSpans } from "../telemetry/withSpan.js";
import { deferredToolNames } from "../tools/toolDiscovery.js";
import type {
  DeferredUsage,
  OpenAICompatChatChoice,
  OpenAICompatChatMessage,
  OpenAICompatChatResponse,
  OpenAICompatChatTool,
  OpenAICompatResponseFormat,
  OpenAICompatSentOverrides,
  OpenAICompatSSEResult,
  OpenAICompatUsage,
  OpenAICompatStepFailure,
  OpenAICompatStepRun,
  OpenAICompatToolChoiceWire,
  StreamLoopArgs,
  StepResult,
  Tool,
  ToolExecutionSummaryInternal,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { withProviderRetry } from "../utils/providerRetry.js";
import { composeAbortSignalsScoped } from "../utils/timeout.js";
import {
  estimateTokens,
  serializeForEstimate,
} from "../utils/tokenEstimation.js";
import {
  appendJsonSchemaInstruction,
  toPrepareStepRecord,
} from "../core/generateStepHelpers.js";
import {
  buildToolsForOpenAI,
  buildAddedToolNameMaps,
  estimateWireTokens,
  KEPT_REASONING,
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
import { getOutputBudgetFields } from "./rules/requestFields.js";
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
 * object, not the call id (a reused id keeps each message's own output), so a
 * message the context guard replaced with a preview shows that preview.
 */
export const TOOL_MESSAGE_OUTPUTS = new WeakMap<object, unknown>();

export const CHAT_USAGE = getWireUsage("openai-chat");

const CHAT_FINISH_REASONS = getFinishReasonMap(
  "openai-chat",
  "chatCompletions",
);

/**
 * The one place a finish reason becomes the unified spelling: the wire's
 * `finish_reason` (`tool_calls`) and a middleware's own (`tool-calls`) both
 * reach the stream path. Anything else, `stop` and an absent value included,
 * reads as `stop`; the SSE parser throws on a wire `error` finish.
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
  // What the model asked for: its own arguments, as parsed. The execution
  // summary holds what the tool's schema made of them (a trimmed string, a
  // default), which is what ran, not what was requested.
  // Calls are matched in order within an id: a reply may repeat one.
  const requested = new Map<string, Array<{ input: unknown } | undefined>>();
  for (const call of stepResult.toolCalls.values()) {
    let parsed: { input: unknown } | undefined;
    try {
      // Blank arguments are an empty input, as the executor reads them.
      parsed = { input: JSON.parse(call.argsBuffered.trim() || "{}") };
    } catch {
      // Unparseable arguments: the summary's input stands.
    }
    requested.set(call.id, [...(requested.get(call.id) ?? []), parsed]);
  }
  const requestedInputs = executed.map((s) => {
    const next = requested.get(s.toolCallId)?.shift();
    return next ? next.input : s.input;
  });
  return toPrepareStepRecord({
    stepNumber: step,
    content: [
      ...(reasoning ? [{ type: "reasoning", text: reasoning }] : []),
      ...(text ? [{ type: "text", text }] : []),
      ...executed.map((s, at) => ({
        type: "tool-call",
        toolCallId: s.toolCallId,
        toolName: s.toolName,
        input: requestedInputs[at],
      })),
    ],
    text,
    toolCalls: executed.map((s, at) => ({
      toolName: s.toolName,
      toolCallId: s.toolCallId,
      input: requestedInputs[at],
    })),
    toolResults: executed.map((s) => ({
      toolName: s.toolName,
      toolCallId: s.toolCallId,
      output: s.output,
    })),
    // A `length` finish that still carried a complete call stays `length`.
    finishReason:
      toUnifiedFinishReason(stepResult.finishReason) === "length"
        ? "length"
        : "tool-calls",
    // prompt_tokens includes cached_tokens; subtract it to agree with the
    // generate loop's toDeferredUsage, so a cached step does not report cached
    // tokens twice and prepareStep sees the same numbers on stream() and
    // generate().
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
 * count: merging first would let one step's excess cache count swallow
 * another step's uncached tokens. A valid count passes unchanged.
 */
export function withBoundedCacheRead(
  reported: OpenAICompatUsage,
): OpenAICompatUsage {
  // A negative prompt total is a gateway's "unknown". Left in, it would be
  // subtracted from another response's prompt count when the steps are added.
  const { prompt_tokens: promptTotal, ...withoutPromptTotal } = reported;
  const usage: OpenAICompatUsage =
    typeof promptTotal === "number" && promptTotal < 0
      ? withoutPromptTotal
      : reported;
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

/** The output budget a request body carried, in either wire spelling. */
function sentOutputBudget(body: object | undefined): unknown {
  const fields = getOutputBudgetFields("openai-chat");
  const sent = body as Record<string, unknown> | undefined;
  return sent?.[fields.maxTokens] ?? sent?.[fields.maxCompletionTokens];
}

export async function runChatCompletionsStepLoop(
  host: {
    providerName: string;
    replayReasoningContent: () => boolean;
    streamObservedStep: OpenAIChatCompletionsProvider["streamObservedStep"];
    replaysCarriedReasoning: (
      modelId: string,
      tools: OpenAICompatChatTool[] | undefined,
    ) => boolean;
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
  /** Whether the last request explicitly asked for a plain-text format. */
  textFormatSent: boolean;
  /** Whether any tool executor was called: no restart may call one again. */
  executorRan: boolean;
  /** Whether the step cap ended the turn: the last allowed step ran its tools. */
  stepCapped: boolean;
  /**
   * The reasoning the caller's answer carries when a discarded re-ask's own
   * reasoning must not join it. Absent when no re-ask was discarded.
   */
  answerReasoning?: string;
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
    onModelObserved,
    onStreamActivity,
    stepWire,
    middlewareStep,
    dispatchTools = true,
    onReaskRolledBack,
    onResponseFormatDropped,
    schemaResendReplay = false,
  } = args;
  // Dropped when the vendor rejects `response_format` (see the step catch).
  let activeResponseFormat = responseFormat;
  let formatDropped = false;
  // The format of the request behind the turn's current answer (see
  // schemaFormatSent): it follows the reply a step settles on, not the last
  // request a middleware happened to send.
  let answerFormat: OpenAICompatResponseFormat | undefined;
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
        format: OpenAICompatResponseFormat | undefined;
        reasoning: string;
      }
    | undefined;
  // Every reasoning delta that reached the consumer, in order.
  let reasoningForwarded = "";
  // Set when a discarded re-ask's reasoning must leave the turn's answer.
  let answerReasoning: string | undefined;
  const hasDeclaredTools = !!openAITools && openAITools.length > 0;
  // Whether a tool executor ran in this loop, read by the catch as well.
  let executorRan = false;

  // Hoisted above the try so the catch can resolve the usage accumulated
  // by steps that completed BEFORE the failure — those steps were billed.
  let stepFinish: OpenAICompatChatChoice["finish_reason"] = null;
  let stepUsage: OpenAICompatChatResponse["usage"] | undefined;
  // Aggregated DeferredUsage. prompt_tokens includes cached_tokens, so the
  // uncached remainder goes in promptTokens and the cached part in
  // cacheReadTokens (the convention extractTokenUsage and calculateCost
  // expect); reasoning_tokens stays a subset of completionTokens.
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
    const effectiveToolNameFromWire =
      toolNameFromWire ?? new Map<string, string>();
    // The provider's REAL prompt-token count for the previous step, used to
    // calibrate the guard's char-based estimate for free, paired with the
    // guard's own estimate for that same request — a ratio between counts of
    // two different payloads would be meaningless.
    let lastObservedPromptTokens: number | undefined;
    let lastSentEstimate: number | undefined;
    // With model middleware: what the previous step's request sent instead of
    // the loop's own tools, format and output budget.
    let previousSent: OpenAICompatSentOverrides | undefined;
    // Completed-step records handed to a caller's prepareStep hook.
    const stepRecords: StepResult<Record<string, Tool>>[] = [];
    let stepsRun = 0;
    let stepCapped = false;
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
      answerFormat = preReask.format;
      answerReasoning = preReask.reasoning;
      onReaskRolledBack?.();
    };
    // Empty means the caller got nothing: an answer a middleware delivered
    // in place of the provider's is an answer, and so is a content filter.
    const answeredNothing = (result: OpenAICompatSSEResult): boolean =>
      (result.deliveredText ?? result.text).trim() === "" &&
      toUnifiedFinishReason(result.finishReason) !== "content-filter";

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
              effectiveToolNameFromWire.get(t.function.name) ?? t.function.name,
          ),
        );
        const hydrated = Object.fromEntries(
          Object.entries(toolsRecord).filter(([name]) => !declared.has(name)),
        );
        if (Object.keys(hydrated).length > 0) {
          // A tool the turn already sent keeps its wire name. The others
          // take none of the names sent or declared so far, nor the deferred
          // catalog's: a name means one tool for the whole turn.
          const sent = new Set(effectiveToolNameFromWire.values());
          const fresh = Object.keys(hydrated).filter((name) => !sent.has(name));
          const extraMaps = buildAddedToolNameMaps(
            fresh,
            new Set([
              ...openAITools.map((t) => t.function.name),
              ...effectiveToolNameFromWire.keys(),
              ...[...deferredToolNames(toolsRecord)].filter(
                (name) => !fresh.includes(name),
              ),
            ]),
          );
          for (const name of fresh) {
            effectiveToolNameFromWire.set(
              extraMaps?.toWire.get(name) ?? name,
              name,
            );
          }
          const toWire = new Map(
            [...effectiveToolNameFromWire].map(([wire, name]) => [name, wire]),
          );
          openAITools.push(...(buildToolsForOpenAI(hydrated, toWire) ?? []));
          logger.info(
            `${host.providerName}: ${Object.keys(hydrated).length} tool(s) hydrated mid-turn via discovery: ${Object.keys(hydrated).join(", ")}`,
          );
        }
      }
      // The step's choice names its tool by registry name. Send it under the
      // wire name the request declares that tool by, read from the final map
      // so a tool discovery hydrated mid-turn is covered, and a tool whose
      // registry name equals another tool's wire name is not confused with it.
      if (typeof openAIToolChoice === "object" && effectiveToolNameFromWire) {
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
      // In-turn context guard: each step appends a tool-call message and one tool
      // message per result, growth the pre-dispatch budget check never sees.
      // Shares its reclaim policy with the other loops (loopGuardCore); leaves
      // `conversation` byte-identical while the request fits.
      // Tool definitions ride outside the message array. Passing an empty
      // message list yields the tools-only overhead, and reuses the same
      // estimator the wire path already trusts. The format counts too.
      const fixedTokens = (
        tools: typeof openAITools,
        format: OpenAICompatResponseFormat | undefined,
      ): number =>
        estimateWireTokens([], tools, host.providerName) +
        (format
          ? estimateTokens(serializeForEstimate(format), host.providerName)
          : 0);
      // The default omission notice tells the model to read the rest back
      // with retrieve_context. Name it only when the request declares it, as
      // ToolsManager's own previews do.
      const noticeFor = (namesRetrieveContext: boolean) =>
        namesRetrieveContext
          ? {}
          : {
              notice: (omittedBytes: number) =>
                `\n\n[... ${omittedBytes} bytes omitted ...]\n\n`,
            };
      // Both halves of the calibration ratio must describe the same request:
      // the tokens the provider reported, and this guard's own estimate for
      // what was sent to earn them.
      let calibration = {
        observedPromptTokens: lastObservedPromptTokens,
        previousSentEstimate: lastSentEstimate,
      };
      // The output budget to count against the history. One larger than the
      // turn's own never costs history: the wire lowers max_tokens to what the
      // window has left. A smaller one leaves more room.
      const reserveFor = (asked: number | undefined): number | undefined => {
        const own = options.maxTokens ?? undefined;
        if (asked === own) {
          return own;
        }
        const window = getContextWindowSize(host.providerName, modelId);
        const capped =
          asked === undefined
            ? undefined
            : Math.min(
                asked,
                getRuntimeOutputCeiling(host.providerName, modelId) ?? asked,
              );
        return getOutputReserve(window, capped) < getOutputReserve(window, own)
          ? capped
          : own;
      };
      // What the guard below budgeted with, to tell whether a request sends
      // more than that.
      let assumed = { availableInputTokens: 0, fixedOverheadTokens: 0 };
      const fitToContext = (): void => {
        // With model middleware, budget by what the previous step's request
        // really sent: the chain may replace the loop's tools, format or
        // output budget. A tool-free step says nothing about the others.
        const special = reaskPending || toolFreeContinuation;
        const sent =
          !special && previousSent && !previousSent.special
            ? previousSent
            : undefined;
        const tools =
          sent?.tools === undefined ? openAITools : (sent.tools ?? undefined);
        const format =
          sent?.responseFormat === undefined || formatDropped
            ? activeResponseFormat
            : (sent.responseFormat ?? undefined);
        const maxTokens =
          sent?.maxTokens === undefined
            ? (options.maxTokens ?? undefined)
            : reserveFor(sent.maxTokens ?? undefined);
        assumed = {
          availableInputTokens: getAvailableInputTokens(
            host.providerName,
            modelId,
            maxTokens,
          ),
          // A tool-free continuation declares none.
          fixedOverheadTokens: fixedTokens(
            toolFreeContinuation ? undefined : tools,
            format,
          ),
        };
        calibration = {
          observedPromptTokens: lastObservedPromptTokens,
          previousSentEstimate: lastSentEstimate,
        };
        const guarded = guardOpenAICompatConversation({
          conversation,
          ...assumed,
          // By the tools this request is expected to declare: they decide
          // its route.
          replaysReasoning: host.replaysCarriedReasoning(
            modelId,
            dispatchTools && !toolFreeContinuation ? tools : undefined,
          ),
          provider: host.providerName,
          ...calibration,
          onSentEstimate: (tokens) => {
            lastSentEstimate = tokens;
          },
          ...noticeFor(
            RETRIEVE_CONTEXT_TOOL_NAME in toolsRecord && !toolFreeContinuation,
          ),
        });
        if (guarded) {
          conversation.length = 0;
          conversation.push(...guarded);
        }
      };
      fitToContext();
      const declaresRetrieveContext = (tools: typeof openAITools): boolean =>
        RETRIEVE_CONTEXT_TOOL_NAME in toolsRecord &&
        !!tools?.some(
          (t) =>
            (effectiveToolNameFromWire.get(t.function.name) ??
              t.function.name) === RETRIEVE_CONTEXT_TOOL_NAME,
        );
      // After the middleware chain: a request's own copy of the messages,
      // trimmed only when what it sends is over the available input.
      const fitRequest = (
        list: OpenAICompatChatMessage[],
        tools: typeof openAITools,
        format: OpenAICompatResponseFormat | undefined,
        maxTokens: number | undefined,
      ): OpenAICompatChatMessage[] =>
        guardOpenAICompatConversation({
          conversation: list,
          availableInputTokens: Math.min(
            getAvailableInputTokens(
              host.providerName,
              modelId,
              reserveFor(maxTokens),
            ),
            getContextWindowSize(host.providerName, modelId) -
              getContextOverflowRefitMargin(),
          ),
          fixedOverheadTokens: fixedTokens(tools, format),
          provider: host.providerName,
          replaysReasoning: host.replaysCarriedReasoning(modelId, tools),
          ...calibration,
          thresholdRatio: 1,
          flatImageParts: true,
          ...noticeFor(declaresRetrieveContext(tools)),
        }) ?? list;
      // Set once any delta of this step reaches the consumer: a retry would
      // then repeat text the caller already has.
      let emitted = false;
      // Set when a collected generate() request produced output that was held
      // back and never forwarded: nothing reached the caller, but the request
      // did answer before it failed.
      let heldBack = false;
      const forwardChunk: typeof pushChunk = (chunk) => {
        emitted = true;
        if (typeof chunk.reasoning === "string") {
          reasoningForwarded += chunk.reasoning;
        }
        pushChunk(chunk);
      };
      // Every request this step completed, each billed once: a middleware that
      // awaited two replies and then threw still spent both.
      let completedUsage: typeof stepUsage;
      // What requests of this step reported before they failed: spent, though
      // no result came back to carry it. Billed once when the step settles.
      let failedUsage: typeof stepUsage;
      // Each provider request that failed, with the format it sent: only such a
      // failure is a rejection the response_format fallback below may answer, and
      // only when the error reaching the catch is this very value (a middleware
      // that throws another error owns it). One record per request.
      const providerFailures: OpenAICompatStepFailure[] = [];
      // The schema resend only: the records of the request whose
      // rejection escaped, replayed by the opted-in layers of this step's
      // chain. Set for the resend and its transport retries; never outlives
      // this step.
      let stepReplay: OpenAICompatStepFailure["replayRecords"];
      // Set when a middleware rewrote this step's prompt: the guard's
      // estimate describes the loop's conversation, not what was sent.
      let sentRewrittenPrompt = false;
      // Requests this step sent: a wrapper may send several, and the usage
      // the step reports is then their sum, which no single estimate matches.
      let stepRequests = 0;
      const sendStep: OpenAICompatStepRun = (overrides) => {
        stepRequests += 1;
        // A rewritten prompt or tool list is not what the guard estimated.
        if (
          overrides.conversation ||
          overrides.tools !== undefined ||
          overrides.responseFormat !== undefined
        ) {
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
        // Another request in this step can replace the loop's messages, so
        // this request keeps its own copy of the list.
        const carriedPrompt = (overrides.conversation ?? conversation).slice();
        let sentPrompt = carriedPrompt;
        // A generate() middleware may clear (null) or replace the format.
        const sentFormat =
          overrides.responseFormat === null
            ? undefined
            : (overrides.responseFormat ?? activeResponseFormat);
        // Fit this request when the chain replaced something, or when it
        // sends more than the guard above assumed (an edit made on earlier
        // steps only). The loop's history is left as it is.
        let requestRecord: OpenAICompatSentOverrides | undefined;
        const maxTokens = (overrides.options ?? options).maxTokens ?? undefined;
        const budgetChanged = maxTokens !== (options.maxTokens ?? undefined);
        if (middlewareStep) {
          const fixedSent = fixedTokens(
            dispatchTools || toolFreeContinuation ? sentTools : openAITools,
            sentFormat,
          );
          const availableSent = getAvailableInputTokens(
            host.providerName,
            modelId,
            reserveFor(maxTokens),
          );
          if (
            overrides.conversation ||
            overrides.tools !== undefined ||
            overrides.responseFormat !== undefined ||
            budgetChanged ||
            availableSent - fixedSent <
              assumed.availableInputTokens - assumed.fixedOverheadTokens
          ) {
            sentPrompt = fitRequest(
              carriedPrompt,
              sentTools,
              sentFormat,
              maxTokens,
            );
          }
          // The estimate on hand is for another request: no calibration.
          if (
            sentPrompt !== carriedPrompt ||
            fixedSent !== assumed.fixedOverheadTokens
          ) {
            sentRewrittenPrompt = true;
          }
          requestRecord = {
            special: reaskPending || toolFreeContinuation,
            ...(overrides.tools !== undefined
              ? { tools: sentTools ?? null }
              : {}),
            ...(overrides.responseFormat !== undefined
              ? { responseFormat: sentFormat ?? null }
              : {}),
          };
        }
        // The guard named retrieve_context in its previews because the turn
        // declares it; a request that does not (a middleware removed it)
        // must not point the model at it.
        if (
          RETRIEVE_CONTEXT_TOOL_NAME in toolsRecord &&
          !sentTools?.some(
            (t) =>
              (effectiveToolNameFromWire.get(t.function.name) ??
                t.function.name) === RETRIEVE_CONTEXT_TOOL_NAME,
          )
        ) {
          sentPrompt = withoutRetrieveContextNotice(sentPrompt);
        }
        // The tools-off re-ask keeps its "none"; on every other step a
        // middleware's choice wins. A forced tool that is no longer declared
        // is dropped (the backend would reject the request), and the model
        // chooses.
        let sentToolChoice: OpenAICompatToolChoiceWire | undefined =
          !declaresTools
            ? undefined
            : reaskPending || overrides.toolChoice === undefined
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
        return host
          .streamObservedStep({
            modelId,
            url,
            fetchImpl,
            abortSignal: stepSignal ? stepSignal.signal : abortSignal,
            options: overrides.options ?? options,
            // A middleware's prompt rewrite applies to this step's request
            // only; the loop keeps its own conversation, as generate() does.
            conversation: sentPrompt,
            // So does a generate() middleware's tool list.
            openAITools: sentTools,
            openAIToolChoice: sentToolChoice,
            pushChunk: overrides.pushChunk,
            onFailedUsage: (usage) => {
              failedUsage = mergeUsage(
                failedUsage,
                withBoundedCacheRead(usage),
              );
            },
            responseFormat: sentFormat,
            onStreamActivity,
            ...(stepWire
              ? {
                  stepWire:
                    overrides.stepTimeoutMs === undefined
                      ? stepWire
                      : {
                          ...stepWire,
                          // 0 switches the step timer off.
                          stepTimeoutMs:
                            overrides.stepTimeoutMs === 0
                              ? undefined
                              : (overrides.stepTimeoutMs ??
                                stepWire.defaultStepTimeoutMs),
                        },
                }
              : {}),
          })
          .then(
            (result) => {
              stepSignal?.dispose();
              // The next step counts a changed output budget only when the
              // wire sent it as asked, not lowered to a ceiling or window.
              if (
                requestRecord &&
                budgetChanged &&
                sentOutputBudget(result.requestBody) === maxTokens
              ) {
                requestRecord.maxTokens = maxTokens ?? null;
              }
              if (result.usage) {
                completedUsage = mergeUsage(
                  completedUsage,
                  withBoundedCacheRead(result.usage),
                );
              }
              return {
                ...result,
                requestFormat: sentFormat,
                requestHadTools: !!sentTools?.length,
                ...(requestRecord ? { sentOverrides: requestRecord } : {}),
              };
            },
            (error: unknown) => {
              stepSignal?.dispose();
              providerFailures.push({
                error,
                format: sentFormat,
                // Before the retrieve_context notice was dropped: the
                // resend decides that again from the tools it declares.
                prompt: carriedPrompt,
                // What the invocation that sent this request recorded: a
                // later invocation may rethrow the same error object.
                ...(overrides.replayRecords
                  ? { replayRecords: overrides.replayRecords }
                  : {}),
              });
              throw error;
            },
          );
      };
      // With model middleware configured, the step runs through it: its
      // transformParams sees this step's prompt and its wrapStream this
      // step's stream, once per step on both paths.
      // generate() over the streaming wire collects its reply. Each request's
      // chunks are held and passed on, as they came, only when the request
      // succeeds: a rejected request leaves nothing in the collector.
      const bufferedGenerate =
        options.stepWire === "generate" && stepWire?.mode === "sse";
      const runStep = () => {
        const held: Array<Parameters<typeof pushChunk>[0]> = [];
        return stepSpans.run(() =>
          middlewareStep
            ? middlewareStep({
                conversation,
                tools: toolFreeContinuation ? undefined : openAITools,
                toolNameFromWire: effectiveToolNameFromWire,
                pushChunk: forwardChunk,
                run: sendStep,
                responseFormat: activeResponseFormat,
                toolFree: !dispatchTools || toolFreeContinuation,
                // A failed step's inspections were billed: kept with this
                // step, not its error, so any error (a string abort reason
                // too) still bills them.
                onFailedUsage: (usage) => {
                  failedUsage = mergeUsage(
                    failedUsage,
                    withBoundedCacheRead(usage),
                  );
                },
                ...(openAIToolChoice !== undefined && !toolFreeContinuation
                  ? { toolChoice: openAIToolChoice }
                  : {}),
                ...(stepReplay ? { replay: stepReplay } : {}),
                fit: fitRequest,
              })
            : sendStep({
                pushChunk: bufferedGenerate
                  ? (chunk) => {
                      heldBack = true;
                      held.push(chunk);
                    }
                  : forwardChunk,
              }).then((result) => {
                for (const chunk of held) {
                  forwardChunk(chunk);
                }
                // Without middleware the step commits here; a tool-only
                // step forwards no text, and nothing else would mark it.
                args.pushStepFinish?.(pushChunk);
                return result;
              }),
        );
      };
      // A retryable failure is retried around the wrapGenerate, so the
      // middleware sees the first rejection and may answer it: one raised
      // before any request, or the provider's own rejection let through. An
      // error the middleware raised after a request went out is its own.
      const runStepRetried = () => {
        const failed: unknown[] = [];
        return withProviderRetry(
          () => {
            const before = stepRequests;
            return runStep().catch((error: unknown) => {
              if (
                stepRequests === before ||
                providerFailures.some((f) => f.error === error)
              ) {
                throw error;
              }
              failed.push(error);
              return undefined;
            });
          },
          undefined,
          "chat completions generate step",
          undefined,
          abortSignal,
        ).then((result) => {
          if (failed.length > 0) {
            throw failed[0];
          }
          return result as OpenAICompatSSEResult;
        });
      };
      // Every request of a step, the schema resend included, retries the same way.
      const requestStep =
        middlewareStep && options.stepWire === "generate"
          ? runStepRetried
          : runStep;
      let stepResult: OpenAICompatSSEResult;
      // A request that failed after the provider answered was still billed,
      // and so was an inspection its middleware completed (each read once).
      const billFailedUsage = (): void => {
        if (failedUsage) {
          stepUsage = mergeUsage(stepUsage, failedUsage);
        }
        failedUsage = undefined;
      };
      const billFailedRequest = (): void => {
        billFailedUsage();
        if (completedUsage) {
          stepUsage = mergeUsage(stepUsage, completedUsage);
        }
        completedUsage = undefined;
      };
      try {
        stepResult = await requestStep();
      } catch (stepError) {
        billFailedRequest();
        // A failed re-ask hands back the turn that already succeeded (as
        // generate()). A caller's abort ends the turn, and so does a failure
        // after the re-ask streamed text the caller already holds.
        if (
          reaskPending &&
          preReask &&
          !emitted &&
          !heldBack &&
          !abortSignal?.aborted
        ) {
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
        // The vendor rejected `response_format` outright: ask for the same object
        // in words instead — drop it and spell the JSON Schema into the system
        // prompt, as generate() does. Once per turn, from any step whose request
        // was rejected before it streamed anything; after an earlier step the
        // continuation is tool-free, since that step's tools already ran.
        const providerFailure = providerFailures.find(
          (failure) => failure.error === stepError,
        );
        const providerRejected = providerFailure !== undefined;
        // The turn's format, or the caller's schema format a middleware
        // restored on a request it left without tools.
        const schemaFormatSent =
          providerFailure?.format !== undefined &&
          providerFailure.format.type !== "text";
        const recoverable =
          !emitted &&
          providerRejected &&
          schemaFormatSent &&
          responseFormatSchema !== undefined &&
          recoverAction("openai-compatible", stepError) ===
            "schemaInSystemPrompt";
        if (!recoverable) {
          if (
            (!providerRejected || !schemaFormatSent) &&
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
        // The resend starts from the prompt the rejected request carried: a
        // middleware that redacted it once must not see the original again.
        const withInstruction = appendJsonSchemaInstruction(
          providerFailure.prompt,
          // The schema the rejected request carried: a middleware may have
          // swapped it for one request.
          providerFailure.format?.type === "json_schema"
            ? providerFailure.format.json_schema.schema
            : responseFormatSchema,
        ) as OpenAICompatChatMessage[];
        conversation.length = 0;
        conversation.push(...withInstruction);
        // A self-counting executor starts in the attempt scope, not in
        // `executorRan`.
        if (executorRan || currentAttemptRanTool()) {
          toolFreeContinuation = true;
        }
        // The instruction made the request longer than the one checked above.
        fitToContext();
        // What the opted-in layers changed on the request that was rejected,
        // as that request carried it: the resend replays it. The turn's own
        // loop only; the structured-output recovery's reruns run every layer.
        stepReplay = schemaResendReplay
          ? providerFailure.replayRecords
          : undefined;
        try {
          stepResult = await requestStep();
        } catch (resendError) {
          billFailedRequest();
          throw resendError;
        } finally {
          stepReplay = undefined;
        }
      }
      // Of the request whose reply the step took: a side call's own tools or
      // budget say nothing about the next step.
      previousSent = stepResult.sentOverrides ?? previousSent;
      const wasReask = reaskPending;
      reaskPending = false;
      // An auxiliary request's tokens skew the estimate: no calibration.
      const calibrates = stepRequests === 1 && !stepResult.auxiliaryUsage;
      lastObservedPromptTokens = calibrates
        ? stepResult.usage?.prompt_tokens
        : undefined;
      if (sentRewrittenPrompt || !calibrates) {
        // The reported tokens are for a prompt the guard did not estimate;
        // pairing them with its estimate would skew the calibration, so
        // this step does not calibrate.
        lastSentEstimate = undefined;
      }
      stepFinish = stepResult.finishReason;
      answerFormat = stepResult.requestFormat;
      // The answer is what the caller was handed: a middleware's rewrite
      // (a redaction in wrapStream) wins over the provider's own text.
      lastStepText = stepResult.deliveredText ?? stepResult.text;
      // Every request the step completed is billed, even one a wrapStream
      // drained privately; a reply that reached no provider keeps its own.
      const spent = completedUsage
        ? mergeUsage(completedUsage, stepResult.auxiliaryUsage)
        : stepResult.usage && withBoundedCacheRead(stepResult.usage);
      completedUsage = undefined;
      if (spent) {
        stepUsage = mergeUsage(stepUsage, spent);
      }
      // A request a middleware or a retry answered for may have failed after
      // reporting usage: no error reached this loop to bill it by.
      billFailedUsage();
      // The server's echoed model (`chunk.model`) can differ from the pre-call
      // `modelId`; surfaced by callback so `executeStream` can update the
      // returned `StreamResult` in place (see `onModelObserved`).
      if (stepResult.model) {
        onModelObserved?.(stepResult.model);
      }

      if (stepResult.toolCalls.size === 0) {
        // Empty means the caller got nothing either: an answer a
        // middleware delivered in place of the provider's is an answer.
        const wantsEmptyReask =
          toUnifiedFinishReason(stepResult.finishReason) === "tool-calls" &&
          // generate()'s wrapGenerate may empty the answer the provider gave
          // (the native loop re-asked on the wrapped text); on stream() the
          // provider's own text is what the loop decides on.
          (options.stepWire === "generate"
            ? (stepResult.deliveredText ?? stepResult.text)
            : stepResult.text
          ).trim() === "" &&
          (stepResult.deliveredText ?? "").trim() === "" &&
          // The request that produced the reply is what declared the tools.
          (stepResult.requestHadTools ?? hasDeclaredTools) &&
          !toolFreeContinuation &&
          !reasked;
        const emptyToolCallsFinish = wantsEmptyReask && step + 1 < maxSteps;
        // The step budget is the only thing that stops the re-ask.
        if (wantsEmptyReask && !emptyToolCallsFinish) {
          stepCapped = true;
        }
        if (emptyToolCallsFinish) {
          reasked = true;
          reaskPending = true;
          preReask = {
            finish: stepFinish,
            text: lastStepText,
            // The empty step is the turn so far: its format is the one that
            // stands if the re-ask is discarded.
            format: answerFormat,
            reasoning: reasoningForwarded,
          };
          // The empty step completed and was billed: the next prepareStep
          // sees it, as generate()'s loop records every step.
          stepRecords.push(toStreamStepRecord(step, stepResult, []));
          // The replay contract executeToolBatch keeps for tool turns:
          // reasoning a middleware removed (an empty delivered string) is not
          // replayed, and reasoning not replayed stays for middleware only.
          const emptyReasoning =
            stepResult.deliveredReasoning ?? stepResult.reasoning;
          const emptyTurn: OpenAICompatChatMessage = {
            role: "assistant",
            content: null,
            ...(host.replayReasoningContent() && emptyReasoning
              ? { reasoning_content: emptyReasoning }
              : {}),
          };
          if (emptyReasoning && !("reasoning_content" in emptyTurn)) {
            Object.defineProperty(emptyTurn, KEPT_REASONING, {
              value: emptyReasoning,
              enumerable: true,
            });
          }
          conversation.push(emptyTurn);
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
      // A run that declared no tools (generate()'s tool-free schema re-ask):
      // a backend that calls one anyway does not get it run; the text is the
      // answer. A filtered reply is final, whatever calls it carries.
      const filtered =
        toUnifiedFinishReason(stepResult.finishReason) === "content-filter";
      if (!dispatchTools || toolFreeContinuation || filtered) {
        logger.warn(
          filtered
            ? "filtered reply returned tool calls; not executing them"
            : "tool-free request returned tool calls; not executing them",
          { provider: host.providerName, model: modelId },
        );
        break;
      }

      const batchRanExecutor = await stepSpans.run(() =>
        host.executeToolBatch({
          stepResult,
          conversation,
          toolsRecord,
          toolNameFromWire: effectiveToolNameFromWire,
          toolsUsed,
          toolExecutionSummaries,
          options,
          stepIndex: (args.stepIndexBase ?? 0) + step,
          abortSignal,
        }),
      );
      executorRan ||= batchRanExecutor;
      // An abort during the batch's last tool: the turn ends with it even when
      // no step follows to make a request that would throw it. Checked here,
      // after the batch reported that an executor ran, so the failure carries it.
      abortSignal?.throwIfAborted();
      stepCapped = step + 1 >= maxSteps;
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
      // An explicit text format a middleware sent asks for no schema, so its
      // prose proves nothing about whether the vendor obeyed one.
      schemaFormatSent:
        answerFormat !== undefined && answerFormat.type !== "text",
      textFormatSent: answerFormat?.type === "text",
      executorRan,
      stepCapped,
      ...(answerReasoning !== undefined ? { answerReasoning } : {}),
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
    // A direct provider call has no attempt scope: the loop's own flag counts.
    const ranTool = currentAttemptRanTool() || executorRan;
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
