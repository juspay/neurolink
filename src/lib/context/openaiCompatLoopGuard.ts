/**
 * In-turn context guard for the OpenAI-compatible chat-completions loop.
 *
 * `openaiChatCompletionsBase` runs its own hand-written tool loop
 * (`for step < maxSteps` → `streamOneStep` → `executeToolBatch`) and appends an
 * assistant tool-call message plus one `role: "tool"` message per result on
 * every step. Nothing bounded that growth: the loop had no context guard of any
 * kind, so a long agentic run walked into a provider "context length exceeded"
 * after dozens of tool calls and lost every completed step.
 *
 * This is the widest-reach gap in the codebase — the chat-completions base
 * backs LiteLLM, DeepSeek, OpenRouter, NVIDIA NIM, LM Studio, llama.cpp and
 * every `openai-compatible` provider.
 *
 * The reclaim POLICY lives in `loopGuardCore` and is shared with the other
 * provider loops. This module owns only the shape mapping: OpenAI-compatible
 * messages in, neutral entries out, plan applied back.
 */

import type {
  LoopGuardEntry,
  OpenAICompatChatMessage,
  ToolOutputPreviewOptions,
} from "../types/index.js";
import {
  estimateTokens,
  IMAGE_TOKEN_ESTIMATE,
  TOKENS_PER_MESSAGE,
} from "../utils/tokenEstimation.js";
import {
  exceedsToolOutputPreviewBudget,
  generateToolOutputPreview,
} from "./toolOutputLimits.js";
import { planLoopGuardReclaim } from "./loopGuardCore.js";
import { carriedReasoningText } from "../providers/openaiChatCompletionsClient.js";
import { logger } from "../utils/logger.js";

/** Preview budget for an old tool output. Matches the AI-SDK guard. */
const OLD_TOOL_OUTPUT_PREVIEW_BYTES = 2_048;
const OLD_TOOL_OUTPUT_PREVIEW_LINES = 60;

/** Marker left where dropped history used to be. */
const ELISION_NOTE =
  "[Earlier tool exchanges were removed to fit the context window.]";

/** Serialize message content to text for estimation. Never throws. */
function contentToText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (content === null || content === undefined) {
    return "";
  }
  try {
    return JSON.stringify(content) ?? "";
  } catch {
    // A payload past V8's string cap is enormous by definition; charge it a
    // large fixed size rather than aborting the estimate and the turn.
    return "x".repeat(200_000);
  }
}

/** Cost of one message, including per-message framing. */
function messageTokens(
  message: OpenAICompatChatMessage,
  provider?: string,
  flatImageParts?: boolean,
  replaysReasoning = false,
): number {
  let content: unknown = message.content;
  let images = 0;
  if (flatImageParts && Array.isArray(message.content)) {
    const rest = message.content.filter((part) => part.type !== "image_url");
    images = message.content.length - rest.length;
    content = rest;
  }
  let text = contentToText(content);
  if (message.role === "assistant" && message.tool_calls) {
    // Tool-call arguments are a first-class cost here: the model's arguments
    // for a Write/Edit-style tool dwarf the message body.
    text += contentToText(message.tool_calls);
  }
  if (replaysReasoning) {
    text += carriedReasoningText(message);
  }
  return (
    estimateTokens(text, provider) +
    TOKENS_PER_MESSAGE +
    images * IMAGE_TOKEN_ESTIMATE
  );
}

/** Preview cost of a `role: "tool"` message, or undefined when it cannot shrink. */
function previewTokensFor(
  message: OpenAICompatChatMessage,
  provider?: string,
  notice?: ToolOutputPreviewOptions["notice"],
): number | undefined {
  if (message.role !== "tool") {
    return undefined;
  }
  const text = contentToText(message.content);
  const previewOptions = {
    maxBytes: OLD_TOOL_OUTPUT_PREVIEW_BYTES,
    maxLines: OLD_TOOL_OUTPUT_PREVIEW_LINES,
    ...(notice !== undefined ? { notice } : {}),
  };
  if (!exceedsToolOutputPreviewBudget(text, previewOptions)) {
    return undefined;
  }
  const { preview } = generateToolOutputPreview(text, previewOptions);
  return estimateTokens(preview, provider) + TOKENS_PER_MESSAGE;
}

/** Map the loop's history onto the neutral view the policy operates on. */
function toEntries(
  conversation: readonly OpenAICompatChatMessage[],
  provider?: string,
  notice?: ToolOutputPreviewOptions["notice"],
  flatImageParts?: boolean,
  replaysReasoning?: boolean,
): LoopGuardEntry[] {
  return conversation.map((message) => {
    const tokens = messageTokens(
      message,
      provider,
      flatImageParts,
      replaysReasoning,
    );
    if (message.role === "tool") {
      const previewTokens = previewTokensFor(message, provider, notice);
      return {
        kind: "toolResult" as const,
        tokens,
        ...(previewTokens !== undefined ? { previewTokens } : {}),
      };
    }
    if (message.role === "assistant" && message.tool_calls?.length) {
      return { kind: "toolCall" as const, tokens };
    }
    return { kind: "other" as const, tokens };
  });
}

/**
 * Reclaim context budget from a chat-completions loop's conversation.
 *
 * Returns a NEW array when it acted, or `undefined` when the loop fits and the
 * history must be left byte-identical — any rewrite invalidates the provider's
 * cached prompt prefix, so "no change" has to mean no change.
 *
 * @param observedPromptTokens the provider's reported prompt token count for
 * the previous step, used to calibrate the char-based estimate for free.
 * @param previousSentEstimate this guard's own estimate for the request that
 * produced `observedPromptTokens`. The two must describe the SAME request.
 * @param onSentEstimate receives the estimate for the request about to be sent,
 * so the caller can feed it back as the next step's `previousSentEstimate`.
 * @param notice the omission notice spliced into a previewed tool output. The
 * built-in default names `retrieve_context`, so a caller whose request does not
 * declare that tool must pass a notice that does not name it.
 * @param thresholdRatio the share of the available input above which the guard
 * acts; the loop's own default when omitted.
 * @param flatImageParts count each image part at the flat image estimate
 * instead of by the length of its data.
 * @param replaysReasoning true when the request goes to /responses, which
 * sends the reasoning items the history carries; Chat Completions does not.
 */
export function guardOpenAICompatConversation(args: {
  conversation: OpenAICompatChatMessage[];
  availableInputTokens: number;
  fixedOverheadTokens: number;
  provider?: string;
  observedPromptTokens?: number;
  previousSentEstimate?: number;
  onSentEstimate?: (tokens: number) => void;
  notice?: ToolOutputPreviewOptions["notice"];
  thresholdRatio?: number;
  flatImageParts?: boolean;
  replaysReasoning?: boolean;
}): OpenAICompatChatMessage[] | undefined {
  const {
    conversation,
    availableInputTokens,
    fixedOverheadTokens,
    provider,
    observedPromptTokens,
    previousSentEstimate,
    onSentEstimate,
    notice,
    thresholdRatio,
    flatImageParts,
    replaysReasoning,
  } = args;

  const entries = toEntries(
    conversation,
    provider,
    notice,
    flatImageParts,
    replaysReasoning,
  );
  const rawEstimate =
    fixedOverheadTokens + entries.reduce((sum, e) => sum + e.tokens, 0);

  // Calibration compares a real prompt-token count against THIS guard's
  // estimate for the very request that produced it. Dividing by the estimate
  // for the CURRENT conversation would be a category error: the loop has since
  // appended an assistant tool-call message plus its results, so the
  // denominator is always larger than the numerator's request. The ratio then
  // reads below 1 and the `Math.max(1, …)` floor pins calibration at 1 — the
  // correction silently never applies, which is exactly when a dense-code run
  // overflows the window.
  let calibration = 1;
  if (
    observedPromptTokens &&
    observedPromptTokens > 0 &&
    previousSentEstimate &&
    previousSentEstimate > 0
  ) {
    // Clamped: real tokenizers run up to ~1.3x the char estimate on dense
    // code, and an unbounded ratio would compact the loop into uselessness.
    calibration = Math.min(
      3,
      Math.max(1, observedPromptTokens / previousSentEstimate),
    );
  }

  const plan = planLoopGuardReclaim(entries, {
    availableInputTokens,
    fixedOverheadTokens,
    calibration,
    thresholdRatio,
    // The note inserted below where history was dropped is sent too.
    elisionNoteTokens: messageTokens(
      { role: "user", content: ELISION_NOTE },
      provider,
    ),
  });

  if (!plan.fire) {
    onSentEstimate?.(rawEstimate);
    return undefined;
  }

  const truncateSet = new Set(plan.truncate);
  const dropSet = new Set(plan.drop);

  const result: OpenAICompatChatMessage[] = [];
  for (let i = 0; i < conversation.length; i++) {
    if (dropSet.has(i)) {
      continue;
    }
    const message = conversation[i];
    if (truncateSet.has(i) && message.role === "tool") {
      const { preview } = generateToolOutputPreview(
        contentToText(message.content),
        {
          maxBytes: OLD_TOOL_OUTPUT_PREVIEW_BYTES,
          maxLines: OLD_TOOL_OUTPUT_PREVIEW_LINES,
          ...(notice !== undefined ? { notice } : {}),
        },
      );
      result.push({ ...message, content: preview });
      continue;
    }
    result.push(message);
  }

  if (dropSet.size > 0) {
    // Place the note where the removed history was, i.e. before the first
    // surviving tool message — never at the end, where a "history was removed"
    // cue would land after the content it refers to.
    let noteIndex = result.findIndex(
      (m) => m.role === "tool" || (m.role === "assistant" && m.tool_calls),
    );
    if (noteIndex < 0) {
      noteIndex = Math.min(1, result.length);
    }
    result.splice(noteIndex, 0, { role: "user", content: ELISION_NOTE });
  }

  logger.info("[OpenAICompatLoopGuard] Reclaimed agent-loop context", {
    provider,
    messagesBefore: conversation.length,
    messagesAfter: result.length,
    toolOutputsTruncated: plan.truncate.length,
    messagesDropped: plan.drop.length,
    projectedTokens: plan.projectedTokens,
    calibration,
  });

  onSentEstimate?.(plan.projectedTokens);
  return result;
}
