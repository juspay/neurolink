import type { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
import type {
  VertexAnthropicTool,
  AnthropicThinkingParam,
  VertexAnthropicContentBlock,
  VertexToolStep,
  VertexSegment,
  ChatMessage,
  MinimalChatMessage,
  GenAIClient,
  GeminiStepRequest,
  GeminiLoopAdapterCoreConfig,
  NativeGeminiEncoder,
  VertexAnthropicMessage,
  VertexGenaiFunctionDeclaration,
  TextGenerationOptions,
  StreamOptions,
  VertexAnthropicCacheOutput,
} from "../../types/index.js";
import {
  claudeThinkingIsOn,
  fitClaudeThinkingToModel,
  modelSupportsForcedToolChoice,
  resolveSamplingParams,
} from "../../models/modelRegistry.js";
import { resolveClaudeMaxTokens } from "../../utils/tokenLimits.js";
import { getThinkingLimits } from "../rules/thinkingLimits.js";
import { toWireParams } from "../rules/requestFields.js";
import { stringifyContentSafe } from "../../utils/logSanitize.js";
import {
  nativeTransportMode,
  resolveNativeDialect,
} from "../rules/nativeDialect.js";
import { getRequestDefault } from "../rules/requestDefaults.js";
import { createGeminiLoopAdapter } from "../../core/geminiLoopAdapter.js";
import { createAnthropicLoopAdapter } from "../anthropic/loopAdapter.js";
import { prependConversationMessages } from "../googleNativeGemini3/index.js";
import {
  hasRestrictedOutputLimit,
  RESTRICTED_OUTPUT_TOKEN_LIMIT,
} from "../../utils/modelDetection.js";
import {
  createNativeThinkingConfig,
  resolveGeminiMaxOutputTokens,
} from "../../utils/thinkingConfig.js";
import {
  FINAL_RESULT_TOOL_NAME,
  finalResultToolInstruction,
} from "../rules/finalResultTool.js";
import { logger } from "../../utils/logger.js";

function buildGeminiConfig(
  provider: string,
  modelName: string,
  options: StreamOptions | TextGenerationOptions,
  tools:
    | Array<{ functionDeclarations: VertexGenaiFunctionDeclaration[] }>
    | undefined,
  useFinalResultTool: boolean,
) {
  // Build config. Registry-driven sampling strip applied for uniformity
  // with every other provider path (inert for current Gemini models).
  const geminiSampling = resolveSamplingParams(
    provider,
    modelName,
    {
      temperature:
        options.temperature ?? getRequestDefault("vertex", "temperature"),
      ...(options.topP !== undefined && { topP: options.topP }),
    },
    "vertex.gemini",
  );
  const config: Record<string, unknown> = {
    ...(geminiSampling.temperature !== undefined && {
      temperature: geminiSampling.temperature,
    }),
    // Room for thoughts on models that think unasked, so a small maxTokens
    // still leaves room for the answer (see resolveGeminiMaxOutputTokens).
    maxOutputTokens: resolveGeminiMaxOutputTokens(
      options.maxTokens,
      options.thinkingConfig,
      modelName,
    ),
  };

  // Cap maxOutputTokens for models with restricted output token limits (32768)
  // This applies to Gemini 3 models and image generation models (gemini-2.5-flash-image, gemini-3-pro-image)
  if (hasRestrictedOutputLimit(modelName)) {
    if (
      config.maxOutputTokens &&
      (config.maxOutputTokens as number) > RESTRICTED_OUTPUT_TOKEN_LIMIT
    ) {
      logger.warn(
        `[GoogleVertex] Capping maxOutputTokens from ${config.maxOutputTokens} to ${RESTRICTED_OUTPUT_TOKEN_LIMIT} for ${modelName}`,
      );
      config.maxOutputTokens = RESTRICTED_OUTPUT_TOKEN_LIMIT;
    }
    // If maxOutputTokens is undefined, set a safe default
    if (!config.maxOutputTokens) {
      config.maxOutputTokens = RESTRICTED_OUTPUT_TOKEN_LIMIT;
    }
  }

  // Add topP, topK, stopSequences if provided
  if (geminiSampling.topP !== undefined) {
    config.topP = geminiSampling.topP;
  }
  if (options.topK !== undefined) {
    config.topK = options.topK;
  }
  if (options.stopSequences && options.stopSequences.length > 0) {
    config.stopSequences = options.stopSequences;
  }

  if (tools) {
    config.tools = tools;
  }

  // Build system prompt, adding final_result instruction if needed
  let effectiveSystemPrompt = options.systemPrompt || "";
  if (useFinalResultTool) {
    const finalResultInstruction = finalResultToolInstruction("callWhenReady");
    effectiveSystemPrompt = effectiveSystemPrompt + finalResultInstruction;
  }

  if (effectiveSystemPrompt) {
    config.systemInstruction = effectiveSystemPrompt;
  }

  // Add thinking config. Gemini 3 takes `thinkingLevel` directly; Gemini
  // 2.5 rejects that field and needs a translated `thinkingBudget` instead
  // — createNativeThinkingConfig picks the wire shape from modelName.
  const nativeThinkingConfig = createNativeThinkingConfig(
    options.thinkingConfig,
    modelName,
  );
  if (nativeThinkingConfig) {
    config.thinkingConfig = nativeThinkingConfig;
  }

  return config;
}

function geminiSteps(
  client: GenAIClient,
  modelName: string,
  config: Record<string, unknown>,
  tools:
    | Array<{ functionDeclarations: VertexGenaiFunctionDeclaration[] }>
    | undefined,
  progress: () => void,
) {
  const buildRequest: NativeGeminiEncoder = (conversation) => ({
    model: modelName,
    contents: conversation,
    config: { ...config, ...(tools ? { tools } : {}) },
  });
  const sendStep: GeminiLoopAdapterCoreConfig["sendStep"] = async (
    request,
    signal,
  ) => {
    progress();
    const built = request as GeminiStepRequest;
    return client.models.generateContentStream({
      model: built.model,
      contents: built.contents,
      config: { ...(built.config ?? {}), abortSignal: signal },
    }) as ReturnType<GeminiLoopAdapterCoreConfig["sendStep"]>;
  };
  return { buildRequest, sendStep };
}

// Overlay in wire order. Existing keys retain their original insertion positions.
function cachedMessages(cached: VertexAnthropicCacheOutput) {
  return {
    ...(cached.system !== undefined && {
      system: cached.system as Parameters<
        AnthropicVertex["messages"]["create"]
      >[0]["system"],
    }),
    ...(cached.tools &&
      cached.tools.length > 0 && {
        tools: cached.tools as Parameters<
          AnthropicVertex["messages"]["create"]
        >[0]["tools"],
      }),
    messages: cached.messages as Parameters<
      AnthropicVertex["messages"]["create"]
    >[0]["messages"],
  };
}

// Parse stored rows into ordered segments, grouping tool_call/tool_result by (turn, step).
function collectHistorySegments(
  conversationMessages: Array<ChatMessage | MinimalChatMessage>,
): VertexSegment[] {
  const segments: VertexSegment[] = [];
  const stepMap = new Map<string, VertexToolStep>();
  let turnCounter = 0;

  const getStep = (stepIndex: number | undefined): VertexToolStep => {
    const key = `${turnCounter}:${stepIndex ?? "x"}`;
    let step = stepMap.get(key);
    if (!step) {
      step = { type: "tool_step", callParts: [], resultParts: [] };
      stepMap.set(key, step);
      segments.push(step);
    }
    return step;
  };

  for (const msg of conversationMessages) {
    if (msg.role === "tool_call") {
      getStep(msg.metadata?.stepIndex).callParts.push({
        name: msg.tool || "unknown",
        input: msg.args || {},
      });
      continue;
    }
    if (msg.role === "tool_result") {
      getStep(msg.metadata?.stepIndex).resultParts.push(
        // An empty result off the wire is what the caller sent.
        msg.content || (msg.metadata?.fromWire ? "" : "(no output)"),
      );
      continue;
    }
    const role =
      msg.role === "assistant"
        ? "assistant"
        : msg.role === "user"
          ? "user"
          : null;
    if (!role || !msg.content || msg.content.trim().length === 0) {
      continue;
    }
    // New turn → fresh step namespace for any following tool rows.
    turnCounter++;
    segments.push({ type: "regular", role, parts: [msg.content] });
  }
  return segments;
}

// Append blocks to the trailing turn if it shares the role, else start a new turn.
function pushTurn(
  messages: VertexAnthropicMessage[],
  role: "user" | "assistant",
  blocks: VertexAnthropicContentBlock[],
): void {
  const last = messages[messages.length - 1];
  if (last && last.role === role && Array.isArray(last.content)) {
    last.content.push(...blocks);
  } else {
    messages.push({ role, content: [...blocks] });
  }
}

// Pair a tool step's calls/results by position; unbalanced extras are dropped
// because Anthropic 400s on an orphaned tool_use/tool_result reference.
function pairToolStep(
  step: VertexToolStep,
  ordinal: number,
): {
  uses: VertexAnthropicContentBlock[];
  results: VertexAnthropicContentBlock[];
} {
  const calls = step.callParts as Array<{
    name: string;
    input: Record<string, unknown>;
  }>;
  const resultStrings = step.resultParts as string[];
  const paired = Math.min(calls.length, resultStrings.length);
  if (paired !== calls.length || paired !== resultStrings.length) {
    logger.debug(
      "[GoogleVertex] Unbalanced tool step in Claude history replay",
      {
        calls: calls.length,
        results: resultStrings.length,
        paired,
      },
    );
  }
  const uses: VertexAnthropicContentBlock[] = [];
  const results: VertexAnthropicContentBlock[] = [];
  for (let i = 0; i < paired; i++) {
    const id = `hist_${ordinal}_${i}`;
    uses.push({
      type: "tool_use",
      id,
      name: calls[i].name,
      input: calls[i].input,
    });
    results.push({
      type: "tool_result",
      tool_use_id: id,
      content: resultStrings[i],
    });
  }
  return { uses, results };
}

// Drop leading turns until the first is a real user turn — Anthropic requires it
// (covers a leading assistant/tool step and an orphaned tool_result-only turn).
function trimLeadingNonUser(messages: VertexAnthropicMessage[]): void {
  const isToolResultOnly = (m: VertexAnthropicMessage): boolean =>
    Array.isArray(m.content) &&
    m.content.length > 0 &&
    m.content.every((block) => block.type === "tool_result");
  while (
    messages.length > 0 &&
    (messages[0].role !== "user" || isToolResultOnly(messages[0]))
  ) {
    messages.shift();
  }
}

// Rebuild Anthropic history with paired tool_use/tool_result turns from stored rows.
export function buildAnthropicHistoryMessages(
  conversationMessages: Array<ChatMessage | MinimalChatMessage>,
): VertexAnthropicMessage[] {
  const messages: VertexAnthropicMessage[] = [];
  let stepOrdinal = 0;
  for (const seg of collectHistorySegments(conversationMessages)) {
    if (seg.type === "regular") {
      pushTurn(messages, seg.role === "assistant" ? "assistant" : "user", [
        { type: "text", text: String(seg.parts[0] ?? "") },
      ]);
      continue;
    }
    const { uses, results } = pairToolStep(seg, stepOrdinal);
    if (uses.length === 0) {
      continue;
    }
    stepOrdinal++;
    pushTurn(messages, "assistant", uses);
    pushTurn(messages, "user", results);
  }
  trimLeadingNonUser(messages);

  if (logger.shouldLog("debug")) {
    const blocks = messages.flatMap((m) =>
      Array.isArray(m.content) ? m.content : [],
    );
    logger.debug("[GoogleVertex] Replayed Claude history with tool turns", {
      historyMessages: messages.length,
      toolUseBlocks: blocks.filter((b) => b.type === "tool_use").length,
      toolResultBlocks: blocks.filter((b) => b.type === "tool_result").length,
    });
  }
  return messages;
}

// Append the live user turn, merging into a trailing user turn to avoid back-to-back user messages.
export function appendUserMessage(
  messages: VertexAnthropicMessage[],
  content: VertexAnthropicMessage["content"],
): void {
  const last = messages[messages.length - 1];
  if (last && last.role === "user") {
    const head = Array.isArray(last.content)
      ? last.content
      : [{ type: "text" as const, text: last.content }];
    const tail = Array.isArray(content)
      ? content
      : [{ type: "text" as const, text: content }];
    // Anthropic refuses an empty text block.
    const added = tail.filter(
      (block) => block.type !== "text" || block.text?.trim(),
    );
    // A request that continues from a tool result has no new text; its media
    // belongs to the question before the calls.
    const question =
      head.some((block) => block.type === "tool_result") &&
      !added.some((block) => block.type === "text")
        ? messages.findLast(
            (turn) =>
              turn.role === "user" &&
              (!Array.isArray(turn.content) ||
                turn.content.some((block) => block.type === "text")),
          )
        : undefined;
    if (question) {
      question.content = [
        ...(Array.isArray(question.content)
          ? question.content
          : [{ type: "text" as const, text: question.content }]),
        ...added,
      ];
      return;
    }
    last.content = [...head, ...added];
    return;
  }
  messages.push({ role: "user", content });
}

function claudeHistory(options: StreamOptions | TextGenerationOptions) {
  const messages: VertexAnthropicMessage[] = [];
  // Replay conversationMessages (with tool turns), else the legacy text-only conversationHistory.
  if (options.conversationMessages && options.conversationMessages.length > 0) {
    messages.push(
      ...buildAnthropicHistoryMessages(options.conversationMessages),
    );
  } else if (
    options.conversationHistory &&
    options.conversationHistory.length > 0
  ) {
    for (const msg of options.conversationHistory) {
      if (msg.role === "user" || msg.role === "assistant") {
        messages.push({
          role: msg.role,
          content: stringifyContentSafe(msg.content),
        });
      }
    }
  }

  return messages;
}

/**
 * max_tokens, sampling and thinking for a forced finalization call, sized to
 * its own token limit. Thinking is rebuilt for that limit, so the sampling
 * the first request left out while thinking was on is sent again when
 * thinking no longer fits.
 */
function buildClaudeFinalizationParams(
  model: string,
  options: {
    thinkingConfig?: {
      enabled?: boolean;
      type?: "enabled" | "disabled";
      budgetTokens?: number;
    };
  },
  maxTokens: number,
  forcesToolChoice: boolean,
  sampling: { temperature?: number; topP?: number },
): Record<string, unknown> {
  const thinking = buildClaudeThinkingParam(
    model,
    options,
    maxTokens,
    forcesToolChoice,
  );
  return {
    ...toWireParams(
      "anthropic",
      {
        maxTokens,
        temperature: sampling.temperature,
        topP: sampling.topP,
      },
      { thinkingOn: claudeThinkingIsOn(thinking) },
    ),
    thinking,
  };
}

// Claude rejects forced tool choice with thinking. Recheck the budget
// for terminal calls because context pressure can reduce max_tokens.
function buildClaudeThinkingParam(
  model: string,
  // Structural, not TextGenerationOptions: the streaming caller passes
  // StreamOptions, and only these two fields are read.
  options: {
    thinkingConfig?: {
      enabled?: boolean;
      type?: "enabled" | "disabled";
      budgetTokens?: number;
    };
  },
  maxTokens: number,
  forcesToolChoice: boolean,
): AnthropicThinkingParam | undefined {
  if (forcesToolChoice) {
    if (options.thinkingConfig?.enabled) {
      logger.debug(
        "[GoogleVertex] Omitting thinking: schema mode forces tool_choice:any, which Anthropic rejects alongside thinking",
      );
    }
    return undefined;
  }
  // An explicit "off": older Claude takes {type: "disabled"}; Claude 5.5
  // refuses it and gets between_tools or nothing (fitClaudeThinkingToModel).
  if (
    options.thinkingConfig?.type === "disabled" &&
    !options.thinkingConfig.enabled
  ) {
    return fitClaudeThinkingToModel(model, { type: "disabled" });
  }
  const budget = options.thinkingConfig?.budgetTokens;
  if (!options.thinkingConfig?.enabled || !budget) {
    return undefined;
  }
  // Two independent floors (anthropic.json `thinkingLimits`), checked
  // explicitly rather than folded into one Math.max/min expression:
  // Anthropic's own minimum on budget_tokens, and the reservation for the
  // answer that follows thinking. When maxTokens leaves no room for both
  // (1025..2047 with today's values) there is no valid budget, so thinking
  // is omitted rather than silently coerced to the minimum regardless of
  // what the caller asked for.
  const { minBudgetTokens, answerReserveTokens } =
    getThinkingLimits("anthropic");
  if (maxTokens <= answerReserveTokens) {
    return undefined;
  }
  const clamped = Math.min(budget, maxTokens - answerReserveTokens);
  if (clamped < minBudgetTokens) {
    return undefined;
  }
  // Claude 5 models take only adaptive thinking (model-families.json
  // adaptiveThinkingOnly); the same rule the direct Anthropic path uses.
  return fitClaudeThinkingToModel(model, {
    type: "enabled",
    budget_tokens: clamped,
  });
}

function claudeRequests(
  provider: string,
  modelName: string,
  streaming: boolean,
  options: StreamOptions | TextGenerationOptions,
  {
    messages,
    tools,
    systemPromptWithSchema,
    useFinalResultTool,
  }: {
    messages: VertexAnthropicMessage[];
    tools: VertexAnthropicTool[] | undefined;
    systemPromptWithSchema: string | undefined;
    useFinalResultTool: boolean;
  },
) {
  // Registry-driven strip: Sonnet 5 / Opus 4.7+ / Fable 5 on Vertex reject
  // sampling params. Applied at the requestParams build so the forced
  // finalization and tools-off backstop rebuilds (`...requestParams`)
  // inherit the strip automatically.
  const sampling = resolveSamplingParams(
    provider,
    modelName,
    {
      ...(options.temperature !== undefined && {
        temperature: options.temperature,
      }),
      ...(options.topP !== undefined && { topP: options.topP }),
    },
    streaming ? "vertex.anthropic.stream" : "vertex.anthropic.generate",
  );

  const maxTokens = resolveClaudeMaxTokens(modelName, options.maxTokens);
  // Claude 5.5 / 5.1 400 on a forced tool_choice; schema mode leaves them on
  // auto, steered by the final_result instruction already in the prompt.
  const forceFinalResult =
    useFinalResultTool && modelSupportsForcedToolChoice(modelName);
  const thinking = buildClaudeThinkingParam(
    modelName,
    options,
    maxTokens,
    forceFinalResult,
  );

  const requestParams = {
    model: modelName,
    ...(thinking && { thinking }),
    messages,
    ...(tools && tools.length > 0 && { tools }),
    ...(forceFinalResult && { tool_choice: { type: "any" as const } }),
    ...(systemPromptWithSchema && { system: systemPromptWithSchema }),
    // Default to the model’s output ceiling.
    ...toWireParams(
      "anthropic",
      {
        maxTokens,
        temperature: sampling.temperature,
        topP: sampling.topP,
        stopSequences: options.stopSequences,
      },
      { thinkingOn: claudeThinkingIsOn(thinking) },
    ),
  } as Parameters<AnthropicVertex["messages"]["create"]>[0] & {
    stream?: false;
  };

  function stepParams(cached: VertexAnthropicCacheOutput) {
    return { ...requestParams, ...cachedMessages(cached) };
  }
  function terminalParams(
    cached: VertexAnthropicCacheOutput,
    terminalMaxTokens: number,
    backstop: boolean,
  ) {
    // Recompute thinking at the smaller terminal budget. An explicit
    // undefined clears an inherited budget that no longer fits.
    return {
      ...requestParams,
      ...buildClaudeFinalizationParams(
        modelName,
        options,
        terminalMaxTokens,
        !backstop && forceFinalResult,
        sampling,
      ),
      ...(backstop
        ? { tool_choice: { type: "none" as const } }
        : forceFinalResult
          ? {
              tool_choice: {
                type: "tool" as const,
                name: FINAL_RESULT_TOOL_NAME,
              },
            }
          : {}),
      ...cachedMessages(cached),
    };
  }
  return { maxTokens, sampling, forceFinalResult, stepParams, terminalParams };
}

export function createVertexDialect(
  model: string,
  operation: "stream" | "generate",
) {
  const route = resolveNativeDialect("vertex", model);
  if (
    route?.wire === "gemini" &&
    route.transportHook === "vertex.generateContent" &&
    route.historyHook === "vertex.geminiHistory" &&
    route.system === "systemInstruction" &&
    nativeTransportMode(route, operation) === "stream"
  ) {
    return {
      wire: route.wire,
      operation,
      history: prependConversationMessages,
      buildGeminiConfig,
      geminiSteps,
      createAdapter: createGeminiLoopAdapter,
    } as const;
  }
  if (
    route?.wire === "anthropic-messages" &&
    route.transportHook === "vertex.messages" &&
    route.historyHook === "vertex.claudeHistory" &&
    route.system === "system"
  ) {
    // The shared Messages reader always streams loop steps. Only terminal
    // requests use messages.create without stream:true for generate.
    const streaming = nativeTransportMode(route, operation) === "stream";
    return {
      wire: route.wire,
      operation,
      streaming,
      clientTimeoutMs: getRequestDefault("vertex", "clientTimeoutMs"),
      history: claudeHistory,
      appendUserMessage,
      claudeRequests,
      createAdapter: createAnthropicLoopAdapter<VertexAnthropicMessage>,
    } as const;
  }
  throw new Error("Invalid Vertex native dialect configuration");
}
