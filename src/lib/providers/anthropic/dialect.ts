import type Anthropic from "@anthropic-ai/sdk";
import { messagesToAnthropic } from "./history.js";
import { readAnthropicMessage } from "./reader.js";
import { createAnthropicLoopAdapter } from "./loopAdapter.js";
import {
  appendFinalResultInstruction,
  appendFinalResultTool,
} from "./structuredOutput.js";
import type {
  AnthropicThinkingParam,
  VertexAnthropicMessage,
  StreamOptions,
} from "../../types/index.js";
import {
  nativeTransportMode,
  resolveNativeDialect,
} from "../rules/nativeDialect.js";
import { getThinkingLimits } from "../rules/thinkingLimits.js";
import { toWireParams } from "../rules/requestFields.js";
import { logger } from "../../utils/logger.js";
import { resolveClaudeMaxTokens } from "../../utils/tokenLimits.js";
import {
  claudeThinkingIsOn,
  fitClaudeThinkingToModel,
  modelSupportsForcedToolChoice,
  resolveSamplingParams,
} from "../../models/modelRegistry.js";
import { withLastToolCacheBreakpoint } from "./cacheControl.js";
import { getToolChoiceMap, translateToolChoice } from "../rules/toolRules.js";
import {
  ANTHROPIC_MAX_CACHE_BREAKPOINTS,
  applyAnthropicHistoryCacheBreakpoints,
  countAnthropicCacheMarkers,
} from "../../utils/anthropicCacheBreakpoints.js";

const ANTHROPIC_TOOL_CHOICE = getToolChoiceMap("anthropic", "messages");

/** Map a NeuroLink tool choice onto Anthropic's tool_choice shape (anthropic.json). */
const toolChoiceToAnthropic = (
  choice: unknown,
): Anthropic.Messages.MessageCreateParams["tool_choice"] =>
  translateToolChoice(ANTHROPIC_TOOL_CHOICE, choice) as
    | Anthropic.Messages.MessageCreateParams["tool_choice"]
    | undefined;

/**
 * Claude 5.5 / 5.1 models answer a forced choice with a 400, so for them it
 * becomes `auto`: the tool stays declared and the model still picks it.
 */
const relaxForcedToolChoice = (
  modelId: string,
  choice: Anthropic.Messages.MessageCreateParams["tool_choice"],
): Anthropic.Messages.MessageCreateParams["tool_choice"] => {
  if (
    (choice?.type !== "any" && choice?.type !== "tool") ||
    modelSupportsForcedToolChoice(modelId)
  ) {
    return choice;
  }
  logger.warn(
    `[anthropic] ${modelId} rejects tool_choice "${choice.type}"; sending "auto" instead`,
  );
  return {
    type: "auto",
    ...(choice.disable_parallel_tool_use !== undefined
      ? { disable_parallel_tool_use: choice.disable_parallel_tool_use }
      : {}),
  };
};

/**
 * Whether the request continues a tool turn whose tool call was made without
 * thinking: the final assistant message calls a tool (`tool_use`) and does not
 * open with a thinking block.
 *
 * Only user messages follow the final assistant message, and Anthropic merges
 * consecutive user messages into one turn, so that turn still answers the
 * tool call however it is split: one tool-result message per tool (as
 * `messagesToAnthropic` emits them), or tool results followed by a new user
 * prompt when a tool turn was interrupted. Anthropic requires the final
 * assistant message to open with a thinking block whenever thinking is on
 * and that message calls a tool.
 */
const continuesToolTurnWithoutThinking = (
  messages: readonly Anthropic.Messages.MessageParam[],
): boolean => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "assistant") {
      continue;
    }
    if (
      !Array.isArray(message.content) ||
      !message.content.some((block) => block.type === "tool_use")
    ) {
      return false;
    }
    const first = message.content[0];
    return first?.type !== "thinking" && first?.type !== "redacted_thinking";
  }
  return false;
};

/**
 * Make an extended-thinking block fit the request it rides on.
 *
 * - A `tool_choice` that forces tool use (`any`, or a named `tool`) cannot be
 *   sent with thinking on: Anthropic answers "Thinking may not be enabled when
 *   tool_choice forces tool use." with a 400. The forced choice wins and
 *   thinking is omitted, as on the Vertex schema path and in oauthFetch.ts.
 *   `none` and `auto` do not force tool use and leave thinking alone.
 * - `budget_tokens` must be at least `minBudgetTokens` and below
 *   `max_tokens` (anthropic.json `thinkingLimits`). As on the Vertex path, it
 *   is clamped to leave `answerReserveTokens` for the answer, and thinking is
 *   omitted when no budget of at least the minimum fits.
 *
 * - Thinking cannot be switched on partway through a tool-use turn: when the
 *   final assistant message calls a tool and does not start with a thinking
 *   block, Anthropic requires one and rejects the request. That is what
 *   follows a forced first step, where thinking was omitted, so it stays
 *   omitted until the turn ends with an assistant message that calls no tool.
 * - A `budget_tokens` that is not a finite number cannot be sent, so thinking
 *   is omitted. A fractional budget is rounded down.
 *
 * `{ type: "disabled" }` and an absent block pass through unchanged. Every
 * omission is logged, since the caller asked for thinking.
 */
const THINKING_LIMITS = getThinkingLimits("anthropic");
const fitThinkingToRequest = (
  thinking: AnthropicThinkingParam | undefined,
  toolChoice: Anthropic.Messages.MessageCreateParams["tool_choice"],
  maxTokens: number,
  messages: readonly Anthropic.Messages.MessageParam[],
): AnthropicThinkingParam | undefined => {
  if (thinking?.type !== "enabled") {
    return thinking;
  }
  if (toolChoice?.type === "any" || toolChoice?.type === "tool") {
    logger.warn(
      `[anthropic] Omitting extended thinking: tool_choice "${toolChoice.type}" forces tool use, which Anthropic rejects alongside thinking`,
    );
    return undefined;
  }
  if (continuesToolTurnWithoutThinking(messages)) {
    logger.warn(
      "[anthropic] Omitting extended thinking: this request continues a tool call made without thinking, and Anthropic does not allow thinking to start mid-turn",
    );
    return undefined;
  }
  // A budget that is not a finite number would survive the comparisons below
  // (NaN compares false against everything) and reach the API as invalid JSON
  // (NaN and Infinity serialize to null), so it is treated as unusable.
  if (
    typeof thinking.budget_tokens !== "number" ||
    !Number.isFinite(thinking.budget_tokens) ||
    !Number.isFinite(maxTokens)
  ) {
    logger.warn(
      `[anthropic] Omitting extended thinking: budget_tokens ${String(thinking.budget_tokens)} (max_tokens ${String(maxTokens)}) is not a finite number`,
    );
    return undefined;
  }
  const budget = Math.floor(
    Math.min(
      thinking.budget_tokens,
      maxTokens - THINKING_LIMITS.answerReserveTokens,
    ),
  );
  if (budget < THINKING_LIMITS.minBudgetTokens) {
    logger.warn(
      `[anthropic] Omitting extended thinking: max_tokens ${maxTokens} leaves no room for a thinking budget of at least ${THINKING_LIMITS.minBudgetTokens} tokens plus an answer`,
    );
    return undefined;
  }
  if (budget !== thinking.budget_tokens) {
    logger.debug(
      `[anthropic] Clamping thinking budget_tokens ${thinking.budget_tokens} to ${budget} so it stays below max_tokens ${maxTokens}`,
    );
    return { type: "enabled", budget_tokens: budget };
  }
  return thinking;
};

export function requestedAnthropicThinking(
  options: Pick<StreamOptions, "thinkingConfig">,
): AnthropicThinkingParam | undefined {
  return options.thinkingConfig?.enabled && options.thinkingConfig.budgetTokens
    ? {
        type: "enabled" as const,
        budget_tokens: options.thinkingConfig.budgetTokens,
      }
    : options.thinkingConfig?.type === "disabled"
      ? { type: "disabled" as const }
      : undefined;
}

export function prepareAnthropicOutput(
  system: string | Anthropic.Messages.TextBlockParam[] | undefined,
  tools: Anthropic.Messages.Tool[] | undefined,
  schema: Record<string, unknown> | undefined,
) {
  const result = schema
    ? appendFinalResultTool(tools, schema)
    : { tools, applied: false };
  return {
    ...result,
    system: result.applied ? appendFinalResultInstruction(system) : system,
  };
}

export function createAnthropicDialect(
  provider: string,
  modelId: string,
  operation: "generate" | "stream",
) {
  const route = resolveNativeDialect(provider, modelId);
  if (
    route?.wire !== "anthropic-messages" ||
    route.transportHook !== "anthropic.messages" ||
    route.historyHook !== "anthropic.messageHistory" ||
    route.system !== "system"
  ) {
    throw new Error("Invalid Anthropic Messages dialect configuration");
  }
  const mode = nativeTransportMode(route, operation);
  if (mode !== (operation === "generate" ? "json" : "stream")) {
    throw new Error("Unsupported Anthropic Messages transport");
  }
  const streaming = mode === "stream";
  return {
    modelId,
    history: messagesToAnthropic,
    readMessage: readAnthropicMessage,
    createStreamAdapter: createAnthropicLoopAdapter,
    toolChoiceToAnthropic,
    relaxToolChoice: (
      choice: Anthropic.Messages.MessageCreateParams["tool_choice"],
    ) => relaxForcedToolChoice(modelId, choice),
    buildParams(options: {
      messages: Anthropic.Messages.MessageParam[];
      system?: string | Anthropic.Messages.TextBlockParam[];
      tools?: Anthropic.Messages.Tool[];
      toolChoice?: Anthropic.Messages.MessageCreateParams["tool_choice"];
      maxTokens?: number;
      temperature?: number | null;
      topP?: number | null;
      stopSequences?: string[];
      thinking?: AnthropicThinkingParam;
    }) {
      const { messages, system, toolChoice } = options;
      const maxTokens = resolveClaudeMaxTokens(modelId, options.maxTokens);
      const thinking = fitClaudeThinkingToModel(
        modelId,
        fitThinkingToRequest(options.thinking, toolChoice, maxTokens, messages),
      );
      const thinkingOn = claudeThinkingIsOn(thinking);
      // Count the stable prefix after all tool mutations, then spend only the remaining markers on history.
      const tools = withLastToolCacheBreakpoint(options.tools);
      const cacheMarkersUsed = countAnthropicCacheMarkers({
        system,
        tools,
        messages: messages as VertexAnthropicMessage[],
      });
      const cachedMessages = applyAnthropicHistoryCacheBreakpoints(
        messages as VertexAnthropicMessage[],
        ANTHROPIC_MAX_CACHE_BREAKPOINTS - cacheMarkersUsed,
      ) as Anthropic.Messages.MessageParam[];

      // Registry-driven strip: Sonnet 5 / Opus 4.7+ / Fable 5 families
      // reject sampling params (also covers the retry paths — this params
      // object is what any rebuild spreads).
      const samplingParams = resolveSamplingParams(
        "anthropic",
        modelId,
        {
          ...(options.temperature !== undefined && options.temperature !== null
            ? { temperature: options.temperature }
            : {}),
          ...(options.topP !== undefined && options.topP !== null
            ? { topP: options.topP }
            : {}),
        },
        streaming ? "anthropic.executeStream" : "anthropic.doGenerate",
      );
      if (
        thinkingOn &&
        (samplingParams.temperature !== undefined ||
          (!streaming && samplingParams.topP !== undefined))
      ) {
        logger.debug(
          streaming
            ? "[anthropic] extended thinking is enabled, so temperature is omitted on the stream path — Anthropic rejects any temperature but 1 while thinking is set"
            : "[anthropic] extended thinking is enabled, so temperature/top_p are omitted — Anthropic rejects any temperature but 1 while thinking is set",
        );
      }
      // The adapter appends stream only at dispatch, after thread planning.
      const params = {
        model: modelId,
        messages: cachedMessages,
        ...(system ? { system } : {}),
        // Extended thinking fixes sampling: Anthropic rejects any
        // temperature but 1 while `thinking` is set, and does not honour
        // top_p there. The CLI always sends a default temperature, so
        // forwarding it alongside thinking turns a call that used to work
        // into a 400. Drop the sampling knobs for exactly those turns and
        // let Anthropic's thinking defaults stand.
        ...toWireParams(
          "anthropic",
          {
            maxTokens,
            temperature: samplingParams.temperature,
            topP: samplingParams.topP,
            stopSequences: options.stopSequences,
          },
          { thinkingOn },
        ),
        ...(tools && (!streaming || tools.length > 0) ? { tools } : {}),
        ...(toolChoice ? { tool_choice: toolChoice } : {}),
        ...(thinking ? { thinking } : {}),
      } as Anthropic.Messages.MessageCreateParamsNonStreaming;
      return { params, maxTokens };
    },
  };
}
