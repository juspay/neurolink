import {
  credentialEnv,
  isStrictCredentials,
} from "../../utils/credentialPolicy.js";
import { authClearHeaders, authHeaders } from "../rules/topicRules.js";
import Anthropic from "@anthropic-ai/sdk";
import { trace } from "@opentelemetry/api";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "fs";
import { homedir } from "os";
import { join } from "path";
import {
  ANTHROPIC_TOKEN_URL,
  CLAUDE_CLI_USER_AGENT,
  CLAUDE_CODE_CLIENT_ID,
  CLAUDE_CODE_OAUTH_BETAS,
} from "../../auth/anthropicOAuth.js";
import {
  type AIProviderName,
  TOKEN_EXPIRY_BUFFER_MS,
} from "../../constants/enums.js";
import { BaseProvider } from "../../core/baseProvider.js";
import { DEFAULT_MAX_STEPS } from "../../core/constants.js";
import { streamAnalyticsCollector } from "../../core/streamAnalytics.js";
import {
  getModelCapabilities,
  getRecommendedModelForTier,
  isModelAvailableForTier,
} from "../../models/anthropicModels.js";
import type { NeuroLink } from "../../neurolink.js";
import { createOAuthFetch } from "../../proxy/oauthFetch.js";
import { createProxyFetch, fetchProxyAware } from "../../proxy/proxyFetch.js";
import {
  getCapturedLimitSnapshot,
  getCapturedResponseHeaders,
  logClaudeLimitSnapshot,
  runInLimitCaptureScope,
  setLimitSpanAttributes,
  withLimitCapture,
  wrapFetchWithLimitCapture,
} from "./rateLimitCapture.js";
import type {
  ToolExecutionSummaryInternal,
  AnthropicProviderConfig,
  AnthropicThreadPlan,
  AnthropicThreadSession,
  StreamOptions,
  StreamResult,
  StreamToolResult,
  ValidationSchema,
  EnhancedGenerateResult,
  TextGenerationOptions,
  AnthropicAuthMethod,
  AnthropicRateLimitInfo,
  AnthropicResponseMetadata,
  ClaudeLimitSnapshot,
  ClaudeSubscriptionTier,
  ClaudeUsageInfo,
  ExecutionControlDecision,
  ExecutionControlStepContext,
  OAuthToken,
  ZodUnknownSchema,
} from "../../types/index.js";
import { AuthenticationError } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { drainDetachedPump } from "../../utils/drainDetachedPump.js";
import {
  ANTHROPIC_ELISION_NOTE,
  planAnthropicLoopReclaim,
  previewAnthropicToolResultText,
} from "../../context/anthropicLoopGuard.js";
import { getAvailableInputTokens } from "../../constants/contextWindows.js";
import {
  estimateTokens,
  serializeForEstimate,
} from "../../utils/tokenEstimation.js";
import { redactUrlCredentials } from "../../utils/logSanitize.js";
import {
  ANTHROPIC_MAX_CACHE_BREAKPOINTS,
  applyAnthropicHistoryCacheBreakpoints,
  countAnthropicCacheMarkers,
} from "../../utils/anthropicCacheBreakpoints.js";
import type {
  AnthropicThinkingParam,
  SageMakerAsLanguageModel,
  VertexAnthropicMessage,
} from "../../types/index.js";
import { stringifyAnthropicToolOutput } from "./toolOutput.js";
import { createAnthropicLoopAdapter } from "./loopAdapter.js";
import { getToolChoiceMap, translateToolChoice } from "../rules/toolRules.js";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  AnthropicThreadStore,
  createAnthropicThreadSession,
  settleThread,
  threadRecovery,
} from "./threads.js";
import { DEFAULT_BEFORE_STEP_TIMEOUT_MS } from "../../utils/parameterValidation.js";
import type {
  AgenticLoopReclaimResult,
  MemoryToolCallRecord,
  MemoryToolResultRecord,
  StepResult,
} from "../../types/index.js";
import { runAgenticLoop } from "../../core/loopEngine.js";
import {
  hasNativeDoGenerate,
  resolveStepToolChoice,
  toNativeToolDeclaration,
  toPrepareStepRecord,
} from "../../core/generateStepHelpers.js";
import { runGenerateOnEngine } from "../../core/generateOnEngine.js";
import { withProviderRetry } from "../../utils/providerRetry.js";
import { resolveRequestKind } from "../../core/resolveRequestKind.js";
import {
  resolveToolExecutionRecords,
  toolCallsFromSummaries,
} from "../../core/toolExecutionRecorder.js";
import { transformToolExecutions } from "../../utils/transformationUtils.js";
import {
  createAnthropicConfig,
  getProviderModel,
  validateApiKey,
} from "../../utils/providerConfig.js";
import {
  composeAbortSignals,
  composeAbortSignalsScoped,
  createTimeoutController,
  mergeAbortSignals,
  monitorStreamActivity,
  TimeoutError,
} from "../../utils/timeout.js";
import { pauseDeadlineOf, raceWithAbort } from "../../utils/async/index.js";
import {
  normalizeResolvedToolChoice,
  resolveToolChoice,
} from "../../utils/toolChoice.js";
import type { LanguageModel, Tool } from "../../types/index.js";
import { NoOutputGeneratedError } from "../../utils/generationErrors.js";
import {
  buildNoOutputSentinel,
  stampNoOutputSpan,
} from "../../utils/noOutputSentinel.js";
import { convertZodToJsonSchema } from "../../utils/schemaConversion.js";
import { resolveClaudeMaxTokens } from "../../utils/tokenLimits.js";
import {
  toAnthropicImageBlock,
  fileToAnthropicBlock,
} from "../anthropicImageBlocks.js";
import {
  claudeThinkingIsOn,
  fitClaudeThinkingToModel,
  modelSupportsForcedToolChoice,
  resolveSamplingParams,
} from "../../models/modelRegistry.js";
import {
  createDeferredAnalytics,
  stringifyToolInput,
} from "../openaiChatCompletionsClient.js";
import { createStreamChannel } from "../../core/streamChannel.js";
import { toNativeToolDeclarations } from "../../core/nativeToolFormat.js";

import { ANTHROPIC_API_VERSION, ANTHROPIC_BETA_HEADERS } from "./constants.js";
import { cacheControlOf, withLastToolCacheBreakpoint } from "./cacheControl.js";
import { createNativeGenerateGuard } from "../../context/nativeGenerateGuard.js";
import {
  appendFinalResultInstruction,
  appendFinalResultTool,
  appendToolAnswerInstruction,
} from "./structuredOutput.js";
import { FINAL_RESULT_TOOL_NAME } from "../rules/finalResultTool.js";
import { classifyWithProviderRules } from "../rules/errorRules.js";
import { getProviderErrorRules } from "../rules/registry.js";
import { getDefaultModel } from "../rules/fallbackModel.js";
import { getRequestDefault } from "../rules/requestDefaults.js";
import { toolDeclaration, toWireParams } from "../rules/requestFields.js";
import { asAnthropicTool } from "./wireTool.js";
import { getThinkingLimits } from "../rules/thinkingLimits.js";
import {
  getFinishReasonMap,
  translateFinishReason,
} from "../rules/finishReasons.js";

/** What the SDK itself defaults to when no base URL is given or found. */
const ANTHROPIC_DEFAULT_SDK_BASE_URL = "https://api.anthropic.com";

const ANTHROPIC_FINISH_REASONS = getFinishReasonMap("anthropic", "messages");

const ANTHROPIC_ERROR_RULES = getProviderErrorRules("anthropic");

// AnthropicProviderConfig is imported from types/providers.ts
// Re-export for backward compatibility

// Configuration helpers - now using consolidated utility
const getAnthropicApiKey = (): string => {
  return validateApiKey(createAnthropicConfig());
};

const getDefaultAnthropicModel = (): string => {
  return getProviderModel("ANTHROPIC_MODEL", getDefaultModel("anthropic"));
};

/**
 * The official Anthropic SDK builds `${baseURL}/v1/messages` itself, so a
 * version-suffixed base URL — the form the previous @ai-sdk/anthropic
 * implementation REQUIRED (`https://api.anthropic.com/v1`) — would double up
 * as `/v1/v1/messages`. Normalize the inverse way: strip trailing slashes and
 * a trailing `/vN` segment, so both historical forms keep working whether the
 * URL comes from the credentials, the config or `ANTHROPIC_BASE_URL`. Blank
 * means "the vendor's endpoint".
 */
function normalizeAnthropicBaseURL(
  raw: string | undefined,
): string | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }
  const trimmed = value.replace(/\/+$/, "");
  const stripped = trimmed.replace(/\/v\d+$/, "");
  if (stripped !== trimmed) {
    logger.debug(
      "[AnthropicProvider] Stripping the version suffix from the base URL — " +
        "the official Anthropic SDK appends /v1 to the base URL itself.",
      {
        baseURL: redactUrlCredentials(value),
        rewrittenTo: redactUrlCredentials(stripped),
      },
    );
  }
  return stripped;
}

/**
 * Get OAuth token from stored credentials file or environment.
 * Priority:
 * 1. Stored credentials file (~/.neurolink/anthropic-credentials.json)
 * 2. Environment variables (ANTHROPIC_OAUTH_TOKEN or CLAUDE_OAUTH_TOKEN)
 */
const getOAuthToken = (): OAuthToken | null => {
  // Strict credentials: neither the stored file nor the environment is the
  // caller's, so there is no token to find here.
  if (isStrictCredentials()) {
    return null;
  }
  // First, check stored credentials file (highest priority)
  try {
    const credentialsPath = join(
      homedir(),
      ".neurolink",
      "anthropic-credentials.json",
    );
    if (existsSync(credentialsPath)) {
      const credentialsContent = readFileSync(credentialsPath, "utf-8");
      const credentials = JSON.parse(credentialsContent);
      if (credentials.type === "oauth" && credentials.oauth?.accessToken) {
        logger.debug(
          "[AnthropicProvider] Using OAuth token from stored credentials file",
        );
        return credentials.oauth as OAuthToken;
      }
    }
  } catch (error) {
    logger.debug(
      "[AnthropicProvider] Failed to read stored credentials:",
      error,
    );
  }

  // Fallback to environment variables
  const tokenString =
    credentialEnv("ANTHROPIC_OAUTH_TOKEN") ||
    credentialEnv("CLAUDE_OAUTH_TOKEN");
  if (!tokenString) {
    return null;
  }

  // Try to parse as JSON (for full token object with refresh token and expiry)
  try {
    const parsed = JSON.parse(tokenString);
    if (typeof parsed === "object" && parsed.accessToken) {
      return parsed as OAuthToken;
    }
    // If it's a simple string in JSON, use it as access token
    if (typeof parsed === "string") {
      return { accessToken: parsed };
    }
  } catch {
    // Not JSON, treat as plain access token string
  }

  // Treat as plain access token string
  return { accessToken: tokenString };
};

/**
 * Detect subscription tier from environment or token.
 * Environment variable ANTHROPIC_SUBSCRIPTION_TIER takes precedence.
 */
const detectSubscriptionTier = (
  oauthToken: OAuthToken | null,
): ClaudeSubscriptionTier => {
  // Check explicit environment variable first
  const envTier = process.env.ANTHROPIC_SUBSCRIPTION_TIER?.toLowerCase();
  if (envTier) {
    const validTiers: ClaudeSubscriptionTier[] = [
      "free",
      "pro",
      "max",
      "max_5",
      "max_20",
      "api",
    ];
    if (validTiers.includes(envTier as ClaudeSubscriptionTier)) {
      logger.debug("[detectSubscriptionTier] Using environment override", {
        tier: envTier,
      });
      return envTier as ClaudeSubscriptionTier;
    }
    logger.warn(
      "[detectSubscriptionTier] Invalid ANTHROPIC_SUBSCRIPTION_TIER",
      {
        value: envTier,
        validTiers,
      },
    );
  }

  // If using OAuth, default to 'pro' (most common subscription tier)
  if (oauthToken) {
    // Check if token scopes indicate tier (future-proofing)
    const scopes = oauthToken.scopes ?? [];
    let detectedTier: ClaudeSubscriptionTier = "pro";
    if (scopes.includes("max_20")) {
      detectedTier = "max_20";
    } else if (scopes.includes("max_5")) {
      detectedTier = "max_5";
    } else if (scopes.includes("max")) {
      detectedTier = "max";
    }
    logger.debug("[detectSubscriptionTier] Detected from OAuth token", {
      tier: detectedTier,
      scopes,
    });
    return detectedTier;
  }

  // Default to 'api' for API key authentication
  logger.debug(
    "[detectSubscriptionTier] No OAuth token, defaulting to API tier",
  );
  return "api";
};

/**
 * Determine authentication method based on available credentials.
 * OAuth takes precedence over API key if both are available.
 */
const detectAuthMethod = (
  oauthToken: OAuthToken | null,
): AnthropicAuthMethod => {
  // Explicit env var takes highest precedence — allows forcing api_key mode
  // even when OAuth credentials exist (e.g., when using a proxy that handles auth)
  const explicit = process.env.ANTHROPIC_AUTH_METHOD?.toLowerCase();
  if (explicit === "api_key" || explicit === "apikey") {
    logger.debug(
      "[detectAuthMethod] Forced to api_key by ANTHROPIC_AUTH_METHOD env var",
    );
    return "api_key";
  }
  if (explicit === "oauth") {
    if (oauthToken) {
      logger.debug(
        "[detectAuthMethod] Forced to oauth by ANTHROPIC_AUTH_METHOD env var",
      );
      return "oauth";
    }
    logger.warn(
      "[detectAuthMethod] ANTHROPIC_AUTH_METHOD=oauth but no OAuth token found; falling through to auto-detection",
    );
  } else if (explicit) {
    logger.warn(
      "[detectAuthMethod] Unrecognized ANTHROPIC_AUTH_METHOD value; falling through to auto-detection",
      {
        value: explicit,
      },
    );
  }
  // Auto-detect: OAuth takes precedence if available
  const method: AnthropicAuthMethod = oauthToken ? "oauth" : "api_key";
  logger.debug("[detectAuthMethod] Auth method resolved", {
    method,
    hasOAuthToken: !!oauthToken,
  });
  return method;
};

// Rate-limit header parsing lives in `rateLimitCapture.ts`, which sees the raw
// fetch Response and understands both header families (unified subscription
// windows and the legacy per-tier counters). The module-private copy that used
// to sit here parsed only the legacy family and had no callers.

// ───────────────────────────────────────────────────────────────────────────
// Native Messages-API conversion helpers (NeuroLink/V3 shapes → Anthropic)
// ───────────────────────────────────────────────────────────────────────────

/**
 * Convert NeuroLink/V3-shaped messages (the shape produced by
 * buildMessagesForStream and by the AI-SDK prompt on the V3 doGenerate path)
 * into the Anthropic Messages payload: a top-level `system` string plus
 * alternating user/assistant messages with typed content blocks.
 */
const messagesToAnthropic = (
  msgs: ReadonlyArray<{
    role: string;
    content: unknown;
    toolCallId?: string;
  }>,
): {
  system?: string | Anthropic.Messages.TextBlockParam[];
  messages: Anthropic.Messages.MessageParam[];
} => {
  const systemBlocks: Anthropic.Messages.TextBlockParam[] = [];
  const messages: Anthropic.Messages.MessageParam[] = [];

  const partsOf = (content: unknown): unknown[] =>
    Array.isArray(content) ? content : [content];

  // Message-level cache breakpoints apply to the message's LAST content
  // block (the AI-SDK convention MessageBuilder relies on).
  const applyMessageCacheControl = (
    blocks: Anthropic.Messages.ContentBlockParam[],
    msg: unknown,
  ): void => {
    const cc = cacheControlOf(msg);
    if (cc && blocks.length > 0) {
      const last = blocks[blocks.length - 1] as { cache_control?: unknown };
      last.cache_control = cc;
    }
  };

  for (const msg of msgs) {
    switch (msg.role) {
      case "system": {
        const text =
          typeof msg.content === "string"
            ? msg.content
            : partsOf(msg.content)
                .map((p) =>
                  typeof p === "string"
                    ? p
                    : String((p as { text?: string })?.text ?? ""),
                )
                .join("\n");
        const cc = cacheControlOf(msg);
        systemBlocks.push({
          type: "text",
          text,
          ...(cc ? { cache_control: cc } : {}),
        });
        break;
      }
      case "user": {
        const blocks: Anthropic.Messages.ContentBlockParam[] = [];
        for (const part of partsOf(msg.content)) {
          if (typeof part === "string") {
            if (part.length > 0) {
              blocks.push({ type: "text", text: part });
            }
            continue;
          }
          const p = part as {
            type?: string;
            text?: string;
            image?: unknown;
            data?: unknown;
            url?: unknown;
          };
          if (p?.type === "text" && typeof p.text === "string") {
            const cc = cacheControlOf(p);
            blocks.push({
              type: "text",
              text: p.text,
              ...(cc ? { cache_control: cc } : {}),
            });
          } else if (p?.type === "image" || p?.type === "image_url") {
            const img = toAnthropicImageBlock(p.image ?? p.data ?? p.url);
            if (img) {
              const cc = cacheControlOf(p);
              blocks.push(cc ? { ...img, cache_control: cc } : img);
            }
          } else if (p?.type === "file") {
            // AI-SDK v6 encodes images AND PDFs as `type:"file"` parts in the
            // LanguageModel prompt that `doGenerate` receives. Without this
            // branch the image is dropped on the tool-using generate path and
            // the model never sees it ("no image detected").
            //
            // Runtime guard: p comes from message parsing and may not match the
            // expected shape. Verify p is an object and that mediaType, if
            // present, is a string (not an object/array from a malformed part).
            // Skip gracefully rather than passing a bad shape to fileToAnthropicBlock.
            const isValidFilePart =
              typeof p === "object" &&
              p !== null &&
              ("mediaType" in p
                ? typeof (p as Record<string, unknown>).mediaType === "string"
                : true);
            const block = isValidFilePart
              ? fileToAnthropicBlock(
                  p as { mediaType?: string; data?: unknown },
                )
              : undefined;
            if (block) {
              const cc = cacheControlOf(p);
              if (cc) {
                // block is a fresh object from fileToAnthropicBlock; mutate in
                // place to keep the discriminated-union type (a spread widens it
                // past ContentBlockParam).
                (
                  block as {
                    cache_control?: Anthropic.Messages.CacheControlEphemeral;
                  }
                ).cache_control = cc;
              }
              blocks.push(block);
            }
          }
        }
        if (blocks.length > 0) {
          applyMessageCacheControl(blocks, msg);
          messages.push({ role: "user", content: blocks });
        }
        break;
      }
      case "assistant": {
        const blocks: Anthropic.Messages.ContentBlockParam[] = [];
        // Extended thinking must come back byte-identical — signature
        // included — or Anthropic rejects the turn, and the loop replays this
        // message on every tool step. Blocks are emitted in content order
        // rather than hoisted: `interleaved-thinking-2025-05-14` (requested in
        // the beta header) lets thinking appear between tool calls, so
        // reordering would corrupt the chain it validates.
        for (const part of partsOf(msg.content)) {
          if (typeof part === "string") {
            if (part.length > 0) {
              blocks.push({ type: "text", text: part });
            }
            continue;
          }
          const p = part as {
            type?: string;
            text?: string;
            toolCallId?: string;
            toolName?: string;
            input?: unknown;
            providerOptions?: Record<string, Record<string, unknown>>;
          };
          if (p?.type === "reasoning") {
            const meta = p.providerOptions?.anthropic;
            const redacted = meta?.redactedData;
            if (typeof redacted === "string" && redacted.length > 0) {
              blocks.push({ type: "redacted_thinking", data: redacted });
              continue;
            }
            const signature = meta?.signature;
            // Both halves required, matching loopAdapter's check on the
            // streaming path: Anthropic rejects a thinking block that is
            // unsigned, and equally one whose text is empty. Reasoning from a
            // provider that never produced a signature (a reasoner model's
            // plain text) is not an Anthropic thinking block at all, and an
            // empty one carries nothing worth replaying — either way, dropping
            // it beats sending a block that will be refused.
            if (
              typeof signature === "string" &&
              signature.length > 0 &&
              typeof p.text === "string" &&
              p.text.length > 0
            ) {
              blocks.push({ type: "thinking", thinking: p.text, signature });
            }
            continue;
          }
          if (p?.type === "text" && typeof p.text === "string") {
            if (p.text.length > 0) {
              const cc = cacheControlOf(p);
              blocks.push({
                type: "text",
                text: p.text,
                ...(cc ? { cache_control: cc } : {}),
              });
            }
          } else if (p?.type === "tool-call") {
            let input: unknown = p.input;
            if (typeof input === "string") {
              try {
                input = JSON.parse(input);
              } catch {
                input = {};
              }
            }
            blocks.push({
              type: "tool_use",
              id: p.toolCallId ?? "",
              name: p.toolName ?? "",
              input: input ?? {},
            });
          }
        }
        if (blocks.length > 0) {
          applyMessageCacheControl(blocks, msg);
          messages.push({ role: "assistant", content: blocks });
        }
        break;
      }
      case "tool": {
        // Tool results are user-role messages with tool_result blocks.
        const blocks: Anthropic.Messages.ContentBlockParam[] = [];
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            const p = part as {
              type?: string;
              toolCallId?: string;
              output?: unknown;
            };
            if (p?.type === "tool-result") {
              blocks.push({
                type: "tool_result",
                tool_use_id: p.toolCallId ?? "",
                content: stringifyAnthropicToolOutput(p.output),
              });
            }
          }
        } else if (typeof msg.content === "string") {
          blocks.push({
            type: "tool_result",
            tool_use_id: msg.toolCallId ?? "",
            content: msg.content,
          });
        }
        if (blocks.length > 0) {
          messages.push({ role: "user", content: blocks });
        }
        break;
      }
    }
  }

  // Plain-string system when no cache breakpoints are present (matches the
  // previous wire shape); block form only when cache_control must ride along.
  const system =
    systemBlocks.length === 0
      ? undefined
      : systemBlocks.some((b) => b.cache_control)
        ? systemBlocks
        : systemBlocks.map((b) => b.text).join("\n\n");

  return {
    ...(system !== undefined ? { system } : {}),
    messages,
  };
};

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
const LARGE_OUTPUT_THRESHOLD_TOKENS = getRequestDefault(
  "anthropic",
  "largeOutputThresholdTokens",
);
const LARGE_OUTPUT_TIMEOUT_FLOOR_MS = getRequestDefault(
  "anthropic",
  "largeOutputTimeoutFloorMs",
);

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

/** Map Anthropic stop_reason onto the V3 unified finish reason. */
const mapAnthropicStopReason = (raw: string | null | undefined) =>
  translateFinishReason(ANTHROPIC_FINISH_REASONS, raw) as
    | "stop"
    | "length"
    | "tool-calls"
    | "content-filter";

// Anthropic's Messages API requires max_tokens on every request. When the
// caller omits it, default to the model's real output ceiling via
// resolveClaudeMaxTokens (e.g. 64K for Sonnet 4.x) instead of the legacy 4096,
// which silently truncated large structured responses mid-JSON.
//
// Client-level request timeout. The Anthropic SDK throws "Streaming is required
// for long requests" from a NON-streaming `messages.create` when `max_tokens`
// is large AND no client-level timeout is configured (it can't estimate a safe
// timeout). Setting an explicit client timeout — equal to the SDK's own default
// for the non-throwing path — suppresses that pre-flight throw so large
// max_tokens (our model-ceiling default) works. Per-request duration is still
// bounded by the abort signal NeuroLink composes for each call.
const ANTHROPIC_CLIENT_TIMEOUT_MS = getRequestDefault(
  "anthropic",
  "clientTimeoutMs",
);

/**
 * Send one non-streaming step of a thread. The SDK's request type does not know
 * the beta `thread` field, so this is the one place it is added to the body,
 * with the thread beta in the headers the plan carries.
 */
const createThreadedMessage = (
  client: Anthropic,
  plan: AnthropicThreadPlan,
  signal: AbortSignal | undefined,
): Promise<Anthropic.Messages.Message> =>
  client.messages.create(
    { ...plan.params, stream: false },
    { ...(signal ? { signal } : {}), headers: plan.headers },
  );

/** The thread session of the generate() call in progress, for its doGenerate. */
const generateThreadScope = new AsyncLocalStorage<
  AnthropicThreadSession | undefined
>();

/**
 * Anthropic Provider v2 - BaseProvider Implementation
 * Enhanced with OAuth support, subscription tiers, and beta headers for Claude Code integration.
 */
export class AnthropicProvider extends BaseProvider {
  private client: Anthropic;
  /** The API key this client was built with; only ever hashed, never logged or sent elsewhere. */
  private apiKeyForThreads: string | undefined;
  private readonly authMethod: AnthropicAuthMethod;
  private readonly subscriptionTier: ClaudeSubscriptionTier;
  private readonly enableBetaFeatures: boolean;
  /**
   * Where requests go when not to `api.anthropic.com`: the credentials'
   * `baseURL`, else the config's, else `ANTHROPIC_BASE_URL` — normalized once
   * (no trailing slash, no `/vN` suffix: the SDK appends `/v1` itself).
   * Undefined means the vendor's own endpoint; every "proxy in use" decision
   * reads this, never the environment directly, so a per-instance gateway is
   * honoured the same way the environment one always was.
   */
  private readonly baseURL: string | undefined;
  /** True when built by a `strictCredentials` instance; see the constructor. */
  private readonly strictCredentials: boolean;
  private oauthToken: OAuthToken | null;
  private lastResponseMetadata: AnthropicResponseMetadata | null = null;
  private usageInfo: ClaudeUsageInfo | null = null;
  private refreshPromise?: Promise<void>;

  /**
   * Create a new Anthropic provider instance.
   *
   * @param modelName - Optional model name to use (defaults to CLAUDE_3_5_SONNET)
   * @param sdk - Optional NeuroLink SDK instance
   * @param config - Optional configuration options for auth, subscription tier, and beta features
   */
  constructor(
    modelName?: string,
    sdk?: unknown,
    config?: AnthropicProviderConfig,
    credentials?: { apiKey?: string; oauthToken?: string; baseURL?: string },
  ) {
    // Pre-compute effective model with tier validation before calling super.
    //
    // When per-request credentials supply an apiKey (without oauthToken),
    // force api_key auth — skip OAuth detection entirely so the caller's
    // key is used rather than a stale OAuth token from ~/.neurolink/.
    const forceApiKey = !!(credentials?.apiKey && !credentials?.oauthToken);
    const oauthToken = forceApiKey
      ? null
      : ((credentials?.oauthToken
          ? { accessToken: credentials.oauthToken }
          : null) ??
        config?.oauthToken ??
        getOAuthToken());
    // Resolve auth method FIRST so that tier detection uses the chosen method.
    // If ANTHROPIC_AUTH_METHOD=api_key wins over an existing OAuth token, the
    // tier must reflect api_key mode (full model access) rather than the OAuth
    // token's subscription level.
    const authMethod = forceApiKey
      ? ("api_key" as AnthropicAuthMethod)
      : (config?.authMethod ?? detectAuthMethod(oauthToken));
    const subscriptionTier =
      config?.subscriptionTier ??
      (authMethod === "oauth" ? detectSubscriptionTier(oauthToken) : "api");
    const targetModel = modelName || getDefaultAnthropicModel();

    // Resolved before super(): the tier check below needs it, and the
    // credentials win over the config, which wins over the environment —
    // the same precedence `apiKey` has.
    const baseURL = normalizeAnthropicBaseURL(
      credentials?.baseURL ??
        config?.baseURL ??
        credentialEnv("ANTHROPIC_BASE_URL"),
    );

    // Determine effective model based on tier access.
    // Skip tier validation when a proxy is in use (a base URL is set) — the
    // proxy handles model access and auth, so the SDK should pass the
    // requested model through without downgrading.
    let effectiveModel = targetModel;
    const usingProxy = baseURL !== undefined;
    if (
      !usingProxy &&
      subscriptionTier !== "api" &&
      !isModelAvailableForTier(targetModel, subscriptionTier)
    ) {
      effectiveModel = getRecommendedModelForTier(subscriptionTier);
      logger.warn(
        "Model not available for subscription tier, using recommended model",
        {
          requestedModel: targetModel,
          subscriptionTier,
          recommendedModel: effectiveModel,
        },
      );
    }

    super(
      effectiveModel,
      "anthropic" as AIProviderName,
      sdk as NeuroLink | undefined,
    );

    // Apply configuration with defaults
    this.enableBetaFeatures = config?.enableBetaFeatures ?? true;

    // Store computed values
    this.oauthToken = oauthToken;
    this.subscriptionTier = subscriptionTier;
    this.baseURL = baseURL;
    // Captured here because a token refresh and `isAvailable()` can run
    // later, outside the scope the provider was built in.
    this.strictCredentials = isStrictCredentials();
    // The SDK itself reads ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN when
    // they are not given. Under strict credentials both are stated, so a
    // caller's key can only go to the vendor or to the caller's own gateway.
    const sdkEndpoint = this.baseURL
      ? { baseURL: this.baseURL }
      : this.strictCredentials
        ? { baseURL: ANTHROPIC_DEFAULT_SDK_BASE_URL, authToken: null }
        : {};

    // Use the auth method already resolved above (before tier computation)
    this.authMethod = authMethod;

    // Build headers based on auth method and subscription tier
    const headers: Record<string, string> = this.getAuthHeaders();

    // Create the official Anthropic SDK client based on auth method
    let client: Anthropic;

    logger.debug("[AnthropicProvider] Constructor - checking OAuth:", {
      authMethod: this.authMethod,
      hasOAuthToken: !!this.oauthToken,
      hasAccessToken: !!this.oauthToken?.accessToken,
    });

    if (this.authMethod === "oauth" && this.oauthToken) {
      // OAuth authentication - use custom fetch wrapper that handles:
      // - Bearer token authorization
      // - OAuth beta headers (oauth-2025-04-20, NOT claude-code-20250219)
      // - User-Agent spoofing
      // - ?beta=true query param
      // - Tool name prefixing/stripping
      logger.debug("[AnthropicProvider] Creating OAuth fetch wrapper...");
      // Pass a getter so the fetch wrapper always uses the current token,
      // even after an automatic token refresh.
      // oauthToken is guaranteed non-null here (checked by the enclosing if-guard).
      const tokenRef = this.oauthToken;
      // skipBodyTransform=true: For the SDK client path, body transforms ARE
      // intentionally skipped because the official Anthropic SDK builds its
      // own request format (system prompts, metadata, tool definitions). The
      // billing header, agent block, user_id injection, and mcp_ tool-name
      // prefixing are only needed for proxy passthrough of raw Claude API
      // requests where we must make the request look like it came from
      // Claude Code / CLIProxyAPI.
      const oauthFetch = createOAuthFetch(
        () => tokenRef.accessToken,
        this.enableBetaFeatures,
        false, // No mcp_ prefix — tool names pass through as-is (matches CLIProxyAPI)
        true, // skipBodyTransform — see comment above
      );

      // For OAuth, we use a dummy API key since our fetch wrapper handles auth
      // IMPORTANT: Do NOT pass beta headers here - our fetch wrapper handles them
      // The claude-code-20250219 beta header triggers "credential only for Claude Code" error
      client = new Anthropic({
        apiKey: "oauth-authenticated", // Placeholder, actual auth is in fetch wrapper
        // The fetch wrapper returns before it sets a version when it skips the
        // body transform, which this client always does, so the SDK's own
        // default (2026-10-21 in 1.x) would go out. Pin what this path sent.
        defaultHeaders: { "anthropic-version": ANTHROPIC_API_VERSION },
        // The same gateway the API-key branch honours: without it, OAuth
        // credentials that also name a base URL would still reach the vendor.
        ...sdkEndpoint,
        // Note: No headers passed - fetch wrapper sets oauth-2025-04-20 beta header
        // Limit capture wraps the OAuth fetch so subscription quota headers
        // (anthropic-ratelimit-unified-*) are recorded on every request —
        // streaming and non-streaming alike.
        fetch: wrapFetchWithLimitCapture(oauthFetch),
        timeout: ANTHROPIC_CLIENT_TIMEOUT_MS,
        // The SDK's built-in retry honors Retry-After hints without any
        // upper bound (a 429 with retry-after: 8549 sleeps 2.4h per retry,
        // invisible to fallback orchestration). Retries are the
        // orchestrator's job; transient network blips are still retried by
        // the fetch wrapper.
        maxRetries: 0,
      });
      logger.debug(
        "[AnthropicProvider] Anthropic SDK client created with OAuth fetch wrapper",
      );

      logger.debug("Anthropic Provider initialized with OAuth", {
        modelName: this.modelName,
        provider: this.providerName,
        authMethod: this.authMethod,
        subscriptionTier: this.subscriptionTier,
        enableBetaFeatures: this.enableBetaFeatures,
        hasRefreshToken: !!this.oauthToken.refreshToken,
        tokenExpiry: this.oauthToken.expiresAt
          ? new Date(this.oauthToken.expiresAt).toISOString()
          : "none",
      });
    } else {
      // Traditional API key authentication
      const apiKeyToUse =
        credentials?.apiKey ?? config?.apiKey ?? getAnthropicApiKey();
      this.apiKeyForThreads = apiKeyToUse;

      client = new Anthropic({
        apiKey: apiKeyToUse,
        // SDK 1.x moved two defaults with its API version: it sends an apiKey
        // as `Authorization: Bearer` and states 2026-10-21. This provider, the
        // gateways in front of it and the NeuroLink Claude proxy authenticate
        // with `x-api-key` on 2023-06-01, so both are stated here (a null
        // `authorization` drops the SDK's own). A caller's headers still win.
        defaultHeaders: {
          "anthropic-version": ANTHROPIC_API_VERSION,
          ...(apiKeyToUse
            ? {
                ...authHeaders("anthropic", apiKeyToUse),
                ...authClearHeaders("anthropic"),
              }
            : {}),
          ...headers,
        },
        ...sdkEndpoint,
        // Same capture as the OAuth branch: works for direct API-key traffic
        // (legacy requests/tokens counters) and for the NeuroLink Claude proxy
        // (verbatim unified quota plus x-neurolink-* account/pool state).
        fetch: wrapFetchWithLimitCapture(createProxyFetch()),
        timeout: ANTHROPIC_CLIENT_TIMEOUT_MS,
        // See the OAuth-path client above: unbounded Retry-After sleeps in
        // the SDK's retry loop must never stall fallback orchestration.
        maxRetries: 0,
      });

      logger.debug("Anthropic Provider initialized with API key", {
        modelName: this.modelName,
        provider: this.providerName,
        authMethod: this.authMethod,
        subscriptionTier: this.subscriptionTier,
        enableBetaFeatures: this.enableBetaFeatures,
      });
    }

    this.client = client;

    // Initialize usage tracking
    this.usageInfo = {
      messagesUsed: 0,
      messagesRemaining: -1, // Unknown until we get rate limit headers
      tokensUsed: 0,
      tokensRemaining: -1,
      inputTokensUsed: 0,
      outputTokensUsed: 0,
      lastRequestTimestamp: 0,
      isRateLimited: false,
      requestCount: 0,
      messageQuotaPercent: 0,
      tokenQuotaPercent: 0,
    };

    logger.debug("Anthropic Provider v2 initialized", {
      modelName: this.modelName,
      provider: this.providerName,
      authMethod: this.authMethod,
      subscriptionTier: this.subscriptionTier,
      enableBetaFeatures: this.enableBetaFeatures,
      betaFeatures: this.enableBetaFeatures
        ? ANTHROPIC_BETA_HEADERS["anthropic-beta"]
        : "disabled",
    });
  }

  /**
   * The thread state for this turn, or undefined when message threads (beta)
   * were not asked for. Opt-in per call (`StreamOptions.messageThreads`) and
   * limited to API-key auth, because the subscription (OAuth) path rewrites
   * beta headers in its own fetch wrapper, which has not been checked against
   * the thread beta.
   */
  private createMessageThreadSession(
    options: Pick<StreamOptions, "messageThreads" | "context">,
  ):
    | {
        session: AnthropicThreadSession;
        /** Leave the thread for the session's next call (`messageThreads: "session"`). */
        leave?: (assistantText: string) => void;
      }
    | undefined {
    if (
      options.messageThreads !== true &&
      options.messageThreads !== "session"
    ) {
      return undefined;
    }
    if (this.authMethod !== "api_key") {
      logger.debug(
        "[anthropic] messageThreads requested but not used: it needs API-key auth",
        { authMethod: this.authMethod },
      );
      return undefined;
    }
    const scope =
      options.messageThreads === "session"
        ? this.sessionThreadScope(options)
        : undefined;
    const session = createAnthropicThreadSession(
      this.getAuthHeaders()["anthropic-beta"],
      scope ? scope.store.take(scope.key) : undefined,
    );
    return {
      session,
      ...(scope
        ? {
            leave: (assistantText: string) => {
              const carry = session.carry(assistantText);
              if (carry) {
                scope.store.put(scope.key, scope.sessionId, carry, scope.epoch);
              }
            },
          }
        : {}),
    };
  }

  /**
   * Where this call's thread is kept for the session's next call, or undefined
   * when it cannot be (no NeuroLink instance, or no session id). The owner is
   * the user, the session, the credential and the endpoint: a thread belongs to
   * the key that made it, and is not shared across any of them.
   */
  private sessionThreadScope(
    options: Pick<StreamOptions, "messageThreads" | "context">,
  ):
    | {
        store: AnthropicThreadStore;
        key: string;
        sessionId: string;
        epoch: string;
      }
    | undefined {
    const store = this.neurolink?.anthropicThreadStore;
    const context = options.context as Record<string, unknown> | undefined;
    const rawSession = context?.sessionId;
    const sessionId =
      typeof rawSession === "string" && rawSession.length > 0
        ? rawSession
        : typeof rawSession === "number"
          ? String(rawSession)
          : undefined;
    if (store === undefined || sessionId === undefined) {
      return undefined;
    }
    // A thread is private to a user. An id of a kind that cannot be told apart
    // from another's (anything but a string or a number) means the call cannot
    // be attributed, so it does not share a thread rather than falling into the
    // anonymous scope.
    const rawUser = context?.userId;
    if (
      rawUser !== undefined &&
      rawUser !== null &&
      typeof rawUser !== "string" &&
      typeof rawUser !== "number"
    ) {
      return undefined;
    }
    const userId =
      rawUser === undefined || rawUser === null ? undefined : String(rawUser);
    const credential = this.apiKeyForThreads ?? getAnthropicApiKey() ?? "";
    return {
      store,
      sessionId,
      epoch: store.epochOf(sessionId),
      key: AnthropicThreadStore.keyOf({
        ...(userId !== undefined ? { userId } : {}),
        sessionId,
        credential,
        ...(this.baseURL !== undefined ? { baseURL: this.baseURL } : {}),
      }),
    };
  }

  /**
   * Get authentication headers based on current auth method and configuration.
   *
   * @returns Headers object containing auth and beta feature headers
   */
  public getAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};

    // When routing through a proxy (a base URL is set — per instance or
    // ANTHROPIC_BASE_URL), use the full OAuth beta set so the proxy forwards
    // them upstream. Without these, Anthropic treats the request with tighter
    // non-subscription rate limits.
    const usingProxy = this.baseURL !== undefined;

    if (this.enableBetaFeatures) {
      if (usingProxy) {
        // The 1M-context beta requires a plan upgrade on most accounts;
        // surfacing it by default forces a "The long context beta is not
        // yet available for this subscription." failure for everyone else.
        // Gate behind ANTHROPIC_ENABLE_LONG_CONTEXT_BETA=1 so default-tier
        // accounts (and CI) can use the proxy without the gated feature.
        const longContextOptIn =
          process.env.ANTHROPIC_ENABLE_LONG_CONTEXT_BETA === "1" ||
          process.env.ANTHROPIC_ENABLE_LONG_CONTEXT_BETA === "true";
        const betas = [
          ...CLAUDE_CODE_OAUTH_BETAS,
          "fine-grained-tool-streaming-2025-05-14",
          "interleaved-thinking-2025-05-14",
          "redact-thinking-2026-02-12",
        ];
        if (longContextOptIn) {
          betas.push("context-1m-2025-08-07");
        }
        headers["anthropic-beta"] = betas.join(",");
      } else {
        headers["anthropic-beta"] = ANTHROPIC_BETA_HEADERS["anthropic-beta"];
      }
    }

    if (usingProxy) {
      // WAFs in front of Anthropic proxies commonly block the bare SDK UA
      // ("Anthropic/JS x.y.z"); send the claude-cli UA the OAuth path already
      // uses. Direct-to-Anthropic traffic keeps the honest SDK UA.
      headers["User-Agent"] = CLAUDE_CLI_USER_AGENT;
    }

    // Add subscription-specific headers if applicable
    if (this.subscriptionTier !== "api") {
      headers["x-subscription-tier"] = this.subscriptionTier;
    }

    return headers;
  }

  /**
   * Validate if a model is accessible with the current subscription tier.
   *
   * @param model - The model ID to validate
   * @returns true if the model is accessible, false otherwise
   *
   * @example
   * ```typescript
   * const provider = new AnthropicProvider();
   * if (provider.validateModelAccess("claude-opus-4-5-20251101")) {
   *   // Use the model
   * } else {
   *   // Fall back to a different model or show upgrade prompt
   * }
   * ```
   */
  public validateModelAccess(model: string): boolean {
    // Proxy mode: bypass tier validation entirely — the proxy handles model
    // access. Log at debug level so users can tell why an unknown model name
    // "validated" when their proxy may not actually expose it.
    if (this.baseURL !== undefined) {
      logger.debug(
        "[validateModelAccess] Bypassing tier check (a base URL is set — the proxy enforces access)",
        { model },
      );
      return true;
    }

    // API tier has access to all models
    if (this.subscriptionTier === "api") {
      return true;
    }

    const hasAccess = isModelAvailableForTier(model, this.subscriptionTier);
    if (!hasAccess) {
      logger.debug("[validateModelAccess] Model not available for tier", {
        model,
        tier: this.subscriptionTier,
      });
    }
    return hasAccess;
  }

  /**
   * Get current usage information.
   *
   * Returns usage tracking data including messages sent, tokens consumed,
   * and remaining quotas. This information is updated after each API request.
   *
   * @returns Current usage info or null if no requests have been made
   *
   * @example
   * ```typescript
   * const usage = provider.getUsageInfo();
   * if (usage && usage.tokenQuotaPercent > 80) {
   *   console.warn("Approaching token quota limit");
   * }
   * ```
   */
  public getUsageInfo(): ClaudeUsageInfo | null {
    return this.usageInfo;
  }

  /**
   * Check if beta features are enabled for this provider instance.
   *
   * @returns true if beta features are enabled
   */
  public areBetaFeaturesEnabled(): boolean {
    return this.enableBetaFeatures;
  }

  /**
   * Get model capabilities for the current model.
   *
   * @returns The model capabilities or undefined if not found
   */
  public getModelCapabilities() {
    return getModelCapabilities(this.modelName || this.getDefaultModel());
  }

  /**
   * Get the current subscription tier.
   * @returns The detected or configured subscription tier
   */
  public getSubscriptionTier(): ClaudeSubscriptionTier {
    return this.subscriptionTier;
  }

  /**
   * Get the authentication method being used.
   * @returns The current authentication method
   */
  public getAuthMethod(): AnthropicAuthMethod {
    return this.authMethod;
  }

  /**
   * Refresh OAuth token if needed and possible.
   * This method checks if the token is expired or about to expire,
   * and attempts to refresh it using the refresh token if available.
   *
   * @returns Promise that resolves when refresh is complete (or not needed)
   * @throws Error if refresh is needed but fails
   */
  public async refreshAuthIfNeeded(): Promise<void> {
    // Only applicable for OAuth authentication
    if (this.authMethod !== "oauth" || !this.oauthToken) {
      logger.debug("Token refresh not applicable for API key authentication");
      return;
    }

    // Check if token has expiry information
    if (!this.oauthToken.expiresAt) {
      logger.debug("Token has no expiry information, assuming valid");
      return;
    }

    // expiresAt is stored as Unix milliseconds (matching how auth status/refresh stores it).
    // Compare against Date.now() so both sides are in milliseconds.
    const now = Date.now();
    const isExpired = this.oauthToken.expiresAt <= now;
    const isExpiringSoon =
      this.oauthToken.expiresAt <= now + TOKEN_EXPIRY_BUFFER_MS;

    if (!isExpired && !isExpiringSoon) {
      logger.debug("OAuth token is still valid", {
        expiresInMs: this.oauthToken.expiresAt - now,
      });
      return;
    }

    // Check if we have a refresh token
    if (!this.oauthToken.refreshToken) {
      if (isExpired) {
        throw new AuthenticationError(
          "OAuth token expired and no refresh token available. Please re-authenticate.",
          this.providerName,
        );
      }
      logger.warn("OAuth token expiring soon but no refresh token available", {
        expiresInMs: this.oauthToken.expiresAt - now,
      });
      return;
    }

    // Serialize concurrent refresh attempts — if a refresh is already in flight,
    // wait for it rather than issuing a duplicate request.
    if (this.refreshPromise) {
      await this.refreshPromise;
      return;
    }

    // Attempt to refresh the token using the correct Anthropic token endpoint.
    logger.info("Refreshing OAuth token", {
      isExpired,
      expiresInMs: this.oauthToken.expiresAt - now,
    });

    // Capture the token reference before entering the async IIFE;
    // the enclosing guards already verified both fields are non-null.
    const tokenRef = this.oauthToken;
    const refreshToken = tokenRef.refreshToken as string;

    this.refreshPromise = (async () => {
      const REFRESH_TIMEOUT_MS = 30_000;
      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        REFRESH_TIMEOUT_MS,
      );

      // User-Agent is set to CLAUDE_CLI_USER_AGENT so the refresh request
      // matches what the official Claude CLI / CLIProxyAPI sends. Anthropic
      // gates parts of the OAuth flow on this UA (the same `client_id` is
      // rejected by `ANTHROPIC_TOKEN_URL` if the UA looks like a generic
      // SDK), so this is required for OAuth refresh to succeed — not a
      // cosmetic choice. If Anthropic ever publishes a separate UA for
      // third-party OAuth clients, switch to that. See `auth/anthropicOAuth.ts`
      // for the source of `CLAUDE_CLI_USER_AGENT` / `CLAUDE_CODE_CLIENT_ID`.
      const response = await fetchProxyAware(ANTHROPIC_TOKEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": CLAUDE_CLI_USER_AGENT,
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: CLAUDE_CODE_CLIENT_ID,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        throw new AuthenticationError(
          `Failed to refresh OAuth token: ${response.status} ${errorText}`,
          this.providerName,
        );
      }

      const newToken = (await response.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
        token_type?: string;
        scope?: string;
      };

      // Mutate the existing oauthToken object in-place so that the fetch wrapper
      // closure (which captured the object reference, not a copy) picks up the
      // new accessToken automatically on the next request.
      // Store expiresAt as milliseconds to match the format used by auth status/refresh.
      tokenRef.accessToken = newToken.access_token;
      tokenRef.refreshToken = newToken.refresh_token || tokenRef.refreshToken;
      tokenRef.expiresAt = newToken.expires_in
        ? Date.now() + newToken.expires_in * 1000
        : undefined;
      tokenRef.tokenType = newToken.token_type || "Bearer";
      const updatedToken = tokenRef;

      // Persist the refreshed token to disk atomically (tmp + rename) so
      // subsequent provider instances and the CLI pick up the new credentials.
      // Never under strict credentials: the token is the caller's, and the
      // host's file must not come to hold it.
      if (!this.strictCredentials) {
        this.persistRefreshedToken(updatedToken);
      }

      logger.info("OAuth token refreshed successfully", {
        hasNewRefreshToken: !!newToken.refresh_token,
        expiresIn: newToken.expires_in,
      });
    })();

    try {
      await this.refreshPromise;
    } catch (error) {
      if (error instanceof AuthenticationError) {
        throw error;
      }
      throw new AuthenticationError(
        `Failed to refresh OAuth token: ${error instanceof Error ? error.message : String(error)}`,
        this.providerName,
      );
    } finally {
      this.refreshPromise = undefined;
    }
  }

  /**
   * Get the last response metadata including rate limit information.
   * @returns The last response metadata or null if no request has been made
   */
  public getLastResponseMetadata(): AnthropicResponseMetadata | null {
    return this.lastResponseMetadata;
  }

  /**
   * Update response metadata from a captured limit snapshot.
   *
   * Takes already-parsed rate-limit info rather than raw headers: parsing now
   * lives in `rateLimitCapture`, which is the only layer that sees the raw
   * response and understands both header families (unified subscription
   * windows and legacy per-tier counters).
   *
   * @param rateLimit - Parsed rate-limit figures
   * @param requestId - Optional Anthropic request ID
   * @param usageUpdate - Optional token counts to fold into usage tracking
   */
  protected updateResponseMetadata(
    rateLimit: AnthropicRateLimitInfo,
    requestId?: string,
    usageUpdate?: { inputTokens?: number; outputTokens?: number },
  ): void {
    this.lastResponseMetadata = {
      rateLimit,
      ...(requestId ? { requestId } : {}),
    };
    if (this.usageInfo) {
      this.usageInfo.requestCount++;
      this.usageInfo.messagesUsed++;
      this.usageInfo.lastRequestTimestamp = Date.now();

      // Update token usage if provided
      if (usageUpdate) {
        if (usageUpdate.inputTokens !== undefined) {
          this.usageInfo.inputTokensUsed += usageUpdate.inputTokens;
          this.usageInfo.tokensUsed += usageUpdate.inputTokens;
        }
        if (usageUpdate.outputTokens !== undefined) {
          this.usageInfo.outputTokensUsed += usageUpdate.outputTokens;
          this.usageInfo.tokensUsed += usageUpdate.outputTokens;
        }
      }

      // Update remaining quotas from rate limit headers
      if (rateLimit?.requestsRemaining !== undefined) {
        this.usageInfo.messagesRemaining = rateLimit.requestsRemaining;
      }
      if (rateLimit?.tokensRemaining !== undefined) {
        this.usageInfo.tokensRemaining = rateLimit.tokensRemaining;
      }

      // Calculate quota percentages
      if (rateLimit?.requestsLimit && rateLimit.requestsLimit > 0) {
        this.usageInfo.messageQuotaPercent = Math.round(
          ((rateLimit.requestsLimit - (rateLimit.requestsRemaining ?? 0)) /
            rateLimit.requestsLimit) *
            100,
        );
      }
      if (rateLimit?.tokensLimit && rateLimit.tokensLimit > 0) {
        this.usageInfo.tokenQuotaPercent = Math.round(
          ((rateLimit.tokensLimit - (rateLimit.tokensRemaining ?? 0)) /
            rateLimit.tokensLimit) *
            100,
        );
      }

      // Check for rate limiting
      if (rateLimit?.retryAfter !== undefined) {
        this.usageInfo.isRateLimited = true;
        this.usageInfo.rateLimitExpiresAt =
          Date.now() + rateLimit.retryAfter * 1000;
      } else {
        this.usageInfo.isRateLimited = false;
        this.usageInfo.rateLimitExpiresAt = undefined;
      }
    }

    // Log rate limit warnings if approaching limits
    if (rateLimit?.requestsRemaining !== undefined) {
      if (rateLimit.requestsRemaining <= 5) {
        logger.warn("Approaching Anthropic request rate limit", {
          remaining: rateLimit.requestsRemaining,
          limit: rateLimit.requestsLimit,
          reset: rateLimit.requestsReset,
        });
      }
    }
    if (rateLimit?.tokensRemaining !== undefined) {
      if (
        rateLimit.tokensLimit &&
        rateLimit.tokensRemaining < rateLimit.tokensLimit * 0.1
      ) {
        logger.warn("Approaching Anthropic token rate limit", {
          remaining: rateLimit.tokensRemaining,
          limit: rateLimit.tokensLimit,
          reset: rateLimit.tokensReset,
        });
      }
    }
  }

  public getProviderName(): AIProviderName {
    return "anthropic" as AIProviderName;
  }

  public getDefaultModel(): string {
    return getDefaultAnthropicModel();
  }

  /**
   * Returns a V3-shaped delegating model whose `doGenerate` drives the
   * official Anthropic Messages API directly. BaseProvider's `generate()`
   * path (and its middleware wrapping) keeps working unchanged; the
   * streaming path bypasses this entirely via `executeStream`.
   */
  public getAISDKModel(): LanguageModel {
    const client = this.client;
    const providerName = this.providerName;
    const modelId = this.modelName || getDefaultAnthropicModel();
    const getTimeoutForOptions = (
      opts: Record<string, unknown> | undefined,
    ): number => this.getTimeout((opts ?? {}) as never);
    const refreshAuth = () => this.refreshAuthIfNeeded();

    // Structural AI-SDK model shape (`SageMakerAsLanguageModel`, the
    // sanctioned intermediate from src/lib/types/providers.ts): assigning the
    // literal to it keeps the compiler's member checks, and the intermediate
    // is single-assertable to the ai-package `LanguageModel` handle.
    const delegatingModel: SageMakerAsLanguageModel = {
      specificationVersion: "v3",
      provider: providerName,
      modelId,
      supportedUrls: {},
      doGenerate: async (
        options: {
          prompt: unknown[];
          abortSignal?: AbortSignal;
          maxOutputTokens?: number;
          temperature?: number;
          topP?: number;
          stopSequences?: string[];
          tools?: Array<{
            type: string;
            name: string;
            description?: string;
            inputSchema?: unknown;
          }>;
          toolChoice?: { type: string; toolName?: string };
          responseFormat?: {
            type: "text" | "json";
            schema?: Record<string, unknown>;
            name?: string;
            description?: string;
          };
          providerOptions?: Record<string, Record<string, unknown>>;
        } & Record<string, unknown>,
      ) => {
        await refreshAuth();
        const built = messagesToAnthropic(
          options.prompt as Array<{ role: string; content: unknown }>,
        );
        const messages = built.messages;
        // `let`: the additive structured-output path below appends the
        // final_result instruction to the system prompt.
        let system = built.system;

        let tools: Anthropic.Messages.Tool[] | undefined = (options.tools ?? [])
          .filter((t) => t.type === "function")
          .map((t) => {
            // Honor a cache breakpoint the caller set on this tool. When no
            // tool carries one, the last tool is marked further below.
            const cc = cacheControlOf(t);
            return asAnthropicTool(
              toolDeclaration("anthropic", {
                name: t.name,
                ...(t.description ? { description: t.description } : {}),
                schema: (t.inputSchema ?? {
                  type: "object",
                  properties: {},
                }) as Record<string, unknown>,
                ...(cc ? { extra: { cache_control: cc } } : {}),
              }),
            );
          });
        if (tools && tools.length === 0) {
          tools = undefined;
        }
        // The value here has already been through `resolveToolChoice`
        // upstream in `executeNativeGenerate`, so this layer translates
        // rather than re-resolves — re-resolving would apply the auto/none
        // defaulting twice, and `toolsRecord`/`shouldUseTools` are not in
        // scope inside `getAISDKModel` in any case.
        //
        // Only the SHAPE varies, and reading `.type` off it was the bug:
        // a bare `"required"` has no `.type`, so the translator received
        // `undefined` and the field was dropped from the request entirely.
        // Normalisation now lives in the shared util rather than being
        // re-derived here, so this site cannot drift from its siblings again.
        const normalisedToolChoice = normalizeResolvedToolChoice(
          options.toolChoice,
        );
        let toolChoice = normalisedToolChoice
          ? toolChoiceToAnthropic(normalisedToolChoice)
          : undefined;

        // JSON/structured output: Anthropic has no response_format — emulate
        // with a forced synthetic tool whose input IS the JSON payload (the
        // same object-tool strategy @ai-sdk/anthropic used).
        let jsonTool: string | undefined;
        if (options.responseFormat?.type === "json") {
          jsonTool = options.responseFormat.name ?? "json";
          const schema = (options.responseFormat.schema ?? {
            type: "object",
          }) as Record<string, unknown>;
          tools = [
            asAnthropicTool(
              toolDeclaration("anthropic", {
                name: jsonTool,
                description:
                  options.responseFormat.description ??
                  "Respond by calling this tool with the answer as its input.",
                schema,
              }),
            ),
          ];
          if (modelSupportsForcedToolChoice(modelId)) {
            toolChoice = { type: "tool", name: jsonTool };
          } else {
            toolChoice = undefined;
            system = appendToolAnswerInstruction(system, jsonTool);
          }
        }
        toolChoice = relaxForcedToolChoice(modelId, toolChoice);

        // Additive structured output: when the caller wants a schema AND real
        // tools, the forced-json path above cannot be used (it replaces the
        // tools array), and structured output is excluded for this surface
        // by structuredOutputPolicy. The schema arrives instead on
        // `providerOptions.anthropic.finalResultSchema` and we APPEND a
        // `final_result` tool — tool_choice stays auto, so every real tool keeps working and
        // the model self-selects final_result when it is ready to answer.
        const finalResultSchema = options.providerOptions?.anthropic
          ?.finalResultSchema as Record<string, unknown> | undefined;
        let finalResultActive = false;
        if (!jsonTool && finalResultSchema) {
          const appended = appendFinalResultTool(tools, finalResultSchema);
          tools = appended.tools;
          finalResultActive = appended.applied;
          if (appended.applied) {
            system = appendFinalResultInstruction(system);
          }
        }

        // Extended thinking passthrough (providerOptions.anthropic.thinking),
        // fitted to the forced tool_choice and max_tokens above.
        const maxTokens = resolveClaudeMaxTokens(
          modelId,
          options.maxOutputTokens,
        );
        // Fitted to the request first (budget, forced tool_choice, tool
        // turns), then to the model: Claude 5 takes only adaptive thinking.
        const thinking = fitClaudeThinkingToModel(
          modelId,
          fitThinkingToRequest(
            options.providerOptions?.anthropic?.thinking as
              | AnthropicThinkingParam
              | undefined,
            toolChoice,
            maxTokens,
            messages,
          ),
        );
        // `disabled` is sent so a model that thinks by default (claude-sonnet-5
        // does, unasked) is told not to, but it fixes nothing about sampling: only a
        // block that turns thinking ON makes Anthropic reject temperature.
        const thinkingOn = claudeThinkingIsOn(thinking);

        // Close the stable prefix with a breakpoint on the last tool. The
        // stream path does the same, just before its own marker count.
        tools = withLastToolCacheBreakpoint(tools);

        // Prompt-cache parity with the native Vertex+Claude path: upstream
        // layers mark the stable prefix (system via MessageBuilder, and the
        // last tool just above) — the growing conversation
        // history has no breakpoint, so on every turn it falls after the
        // last marker and is re-billed as fresh input. Add rolling history
        // breakpoints in whatever budget remains under Anthropic's
        // four-marker ceiling; pre-existing markers are counted so the
        // request can never exceed the cap.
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
            ...(options.temperature !== undefined &&
            options.temperature !== null
              ? { temperature: options.temperature }
              : {}),
            ...(options.topP !== undefined && options.topP !== null
              ? { topP: options.topP }
              : {}),
          },
          "anthropic.doGenerate",
        );
        // Dropping a caller's explicit sampling parameters is exactly the
        // kind of silent discard this change fixes elsewhere, so say so.
        if (
          thinkingOn &&
          (samplingParams.temperature !== undefined ||
            samplingParams.topP !== undefined)
        ) {
          logger.debug(
            "[anthropic] extended thinking is enabled, so temperature/top_p are omitted — Anthropic rejects any temperature but 1 while thinking is set",
          );
        }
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
          ...(tools ? { tools } : {}),
          ...(toolChoice ? { tool_choice: toolChoice } : {}),
          ...(thinking ? { thinking } : {}),
        } as Anthropic.Messages.MessageCreateParamsNonStreaming;

        // The caller's resolved `timeout` reaches this layer only through
        // providerOptions.neurolink.timeoutMs (AI-SDK call options carry no
        // `timeout`; the old `options.timeout` read here never fired on V3).
        // An explicit value is a per-call contract: never floored, never
        // extended. Without one, the 60s anthropic default was tuned for the
        // old ~4096 max_tokens — now that the default ceiling is the model's
        // real max, raise the floor to 5 min when a large output budget is
        // in play. The abort signal stays the real bound.
        const neurolinkNs = options.providerOptions?.neurolink;
        const forwardedTimeoutMs =
          typeof neurolinkNs?.timeoutMs === "number" &&
          Number.isFinite(neurolinkNs.timeoutMs) &&
          neurolinkNs.timeoutMs > 0
            ? neurolinkNs.timeoutMs
            : undefined;
        const generateTimeoutMs =
          forwardedTimeoutMs !== undefined
            ? forwardedTimeoutMs
            : maxTokens > LARGE_OUTPUT_THRESHOLD_TOKENS
              ? Math.max(
                  getTimeoutForOptions(options),
                  LARGE_OUTPUT_TIMEOUT_FLOOR_MS,
                )
              : getTimeoutForOptions(options);
        const timeoutController = createTimeoutController(
          generateTimeoutMs,
          providerName,
          "generate",
        );
        const requestSignal = composeAbortSignals(
          options.abortSignal,
          timeoutController?.controller.signal,
        );
        let response: Anthropic.Messages.Message;
        try {
          const threads = generateThreadScope.getStore();
          if (threads?.enabled) {
            // A thread step goes out as a create or a continue. When the API
            // cannot continue it, or cannot thread the request at all, the
            // same step is sent once more in full; any other failure ends the
            // thread so the next step starts a new one (as in the stream loop).
            let plan = threads.plan(params);
            for (let attempt = 0; ; attempt++) {
              try {
                response = await createThreadedMessage(
                  client,
                  plan,
                  requestSignal,
                );
                settleThread(threads, {
                  sawTerminalEvent: true,
                  messageId: response.id,
                  stopReason: response.stop_reason ?? undefined,
                });
                break;
              } catch (threadError) {
                threads.reset();
                const recovery =
                  attempt === 0 ? threadRecovery(threadError) : undefined;
                if (recovery === "recreate") {
                  plan = threads.plan(params);
                  continue;
                }
                if (recovery === "unthreaded") {
                  threads.disable();
                  response = await client.messages.create(params, {
                    signal: requestSignal,
                  });
                  break;
                }
                throw threadError;
              }
            }
          } else {
            response = await client.messages.create(params, {
              signal: requestSignal,
            });
          }
        } catch (error) {
          // The Anthropic SDK collapses ANY fired signal into its generic
          // APIUserAbortError ("Request was aborted."), discarding the
          // signal's reason. When the abort came from one of NeuroLink's own
          // timers (this per-call timer, or the turn-level one upstream),
          // the TimeoutError reason is the honest identity — surface it.
          const reason = requestSignal?.aborted
            ? requestSignal.reason
            : undefined;
          if (reason instanceof TimeoutError) {
            throw reason;
          }
          throw error;
        } finally {
          timeoutController?.cleanup();
        }

        const content: Array<{ type: string } & Record<string, unknown>> = [];
        let finalResultText: string | undefined;
        // Text emitted in forced-json mode, kept only as a fallback (see below).
        const jsonModeText: string[] = [];
        let jsonToolAnswered = false;
        for (const block of response.content) {
          if (block.type === "thinking") {
            // The signature rides along in providerOptions because Anthropic
            // rejects a replayed thinking block without it, and the tool loop
            // pushes this part straight back into the conversation.
            content.push({
              type: "reasoning",
              text: block.thinking,
              providerOptions: {
                anthropic: { signature: block.signature },
              },
            });
          } else if (block.type === "redacted_thinking") {
            // Encrypted reasoning: no readable text, but it must still be
            // replayed verbatim or the turn is rejected.
            content.push({
              type: "reasoning",
              text: "",
              providerOptions: {
                anthropic: {
                  redactedData: (block as { data?: string }).data,
                },
              },
            });
          } else if (block.type === "text") {
            // In forced-json mode the payload arrives via the tool input, not
            // text — pass text through only in normal mode.
            if (jsonTool) {
              jsonModeText.push(block.text);
            } else {
              content.push({ type: "text", text: block.text });
            }
          } else if (block.type === "tool_use") {
            if (jsonTool && block.name === jsonTool) {
              // Unwrap the synthetic tool call back into text JSON.
              jsonToolAnswered = true;
              content.push({
                type: "text",
                text: stringifyToolInput(block.input),
              });
            } else if (
              finalResultActive &&
              block.name === FINAL_RESULT_TOOL_NAME
            ) {
              // Internal pattern: never surfaced as a tool call. Its arguments
              // ARE the structured answer.
              finalResultText = stringifyToolInput(block.input);
            } else {
              content.push({
                type: "tool-call",
                toolCallId: block.id,
                toolName: block.name,
                input: stringifyToolInput(block.input),
              });
            }
          }
        }
        // Forced-json mode normally drops text blocks because the payload rides
        // in the synthetic tool's input. But when the response is cut short
        // (stop_reason "max_tokens") the tool call can be missing entirely, and
        // dropping the text would leave an EMPTY completion with nothing for
        // coerceJsonToSchema to recover. Fall back to the text so a partial
        // object can still be salvaged and flagged truncated.
        if (jsonTool && !jsonToolAnswered && jsonModeText.length > 0) {
          content.push({ type: "text", text: jsonModeText.join("") });
        }

        // final_result is terminal — parity with the native Claude-on-Vertex
        // and Gemini loops, which break out of the tool loop the moment it
        // arrives. Reasoning blocks are kept; any prose preamble and any tool
        // calls issued alongside it are dropped so `text` is exactly the
        // structured payload and the AI-SDK loop stops here.
        if (finalResultText !== undefined) {
          const reasoning = content.filter((part) => part.type === "reasoning");
          content.length = 0;
          content.push(...reasoning, { type: "text", text: finalResultText });
          logger.debug(
            "[Anthropic] Extracted structured output from final_result tool (generate)",
            { chars: finalResultText.length },
          );
        }

        const cacheRead = response.usage.cache_read_input_tokens ?? 0;
        const cacheWrite = response.usage.cache_creation_input_tokens ?? 0;
        return {
          content,
          finishReason: {
            // A final_result call ends the turn: the provider reports
            // stop_reason "tool_use", but no tool call is surfaced, so
            // reporting "tool-calls" would misread as a step-capped turn.
            // `raw` still carries the provider's verbatim stop_reason.
            //
            // Only "tool-calls" is substituted, never every reason. The turn
            // can also end at stop_reason "max_tokens" — the model was still
            // writing the final_result arguments when the output ceiling hit,
            // so the structured payload is cut mid-JSON. Reporting that as
            // "stop" told the caller the response was complete: neurolink.ts's
            // `finishReason === "length"` check never fired, so `jsonTruncated`
            // stayed unset and no truncation warning was logged, leaving a
            // partial object indistinguishable from a whole one. This mirrors
            // the streaming path, which already narrows the same substitution
            // to a "tool-calls" reason.
            unified:
              finalResultText !== undefined &&
              mapAnthropicStopReason(response.stop_reason) === "tool-calls"
                ? ("stop" as const)
                : mapAnthropicStopReason(response.stop_reason),
            raw: response.stop_reason ?? "stop",
          },
          usage: {
            inputTokens: {
              total: response.usage.input_tokens + cacheRead + cacheWrite,
              noCache: response.usage.input_tokens,
              cacheRead,
              cacheWrite,
            },
            outputTokens: {
              total: response.usage.output_tokens,
              text: response.usage.output_tokens,
              reasoning: undefined,
            },
          },
          warnings: [],
          request: { body: params },
          response: {
            id: response.id,
            modelId: response.model,
            // Real response headers, captured by the fetch wrapper. This used
            // to be a hardcoded `{}`, which silently discarded every
            // rate-limit and quota header Anthropic returns.
            headers: getCapturedResponseHeaders() ?? {},
            body: response,
          },
        };
      },
      doStream: () => {
        throw new Error(
          `${providerName}: doStream is not implemented on the delegating model. ` +
            `NeuroLink streams through executeStream, reached via NeuroLink.stream() — ` +
            `use that (the browser bundle exports the NeuroLink class) rather than ` +
            `calling doStream on a model handle.`,
        );
      },
    };
    return delegatingModel as LanguageModel;
  }

  protected formatProviderError(error: unknown): Error {
    return classifyWithProviderRules(
      error,
      ANTHROPIC_ERROR_RULES,
      this.providerName,
      this.modelName,
    );
  }

  // executeGenerate removed - BaseProvider handles all generation with tools

  /**
   * Override generate to refresh the OAuth token before delegating to
   * BaseProvider so that expired tokens are renewed automatically.
   */
  override async generate(
    optionsOrPrompt: TextGenerationOptions | string,
    analysisSchema?: ValidationSchema,
  ): Promise<EnhancedGenerateResult | null> {
    await this.refreshAuthIfNeeded();
    // Open a per-request capture scope around the whole turn. Scoping here
    // rather than on the instance is what makes it concurrency-safe: several
    // generate() calls can be in flight on one provider instance, and an
    // instance field would attribute one call's limits to another.
    const { result, snapshot } = await withLimitCapture(() =>
      this.dispatchGenerate(optionsOrPrompt, analysisSchema),
    );
    if (result && snapshot) {
      this.recordLimitSnapshot(snapshot);
      result.limits = snapshot;
      if (result.analytics) {
        result.analytics.limits = snapshot;
      }
    }
    return result;
  }

  /**
   * Text turns run natively; every other request kind still goes to
   * BaseProvider.generate().
   *
   * The loop runs over this provider's own delegating-model `doGenerate`,
   * which issues a NON-streaming `messages.create`. That matters: the streaming
   * loop adapter hardcodes `stream: true`, and an earlier attempt that routed
   * generate through it silently changed the wire.
   */
  private async dispatchGenerate(
    optionsOrPrompt: TextGenerationOptions | string,
    analysisSchema?: ValidationSchema,
  ): Promise<EnhancedGenerateResult | null> {
    await this.ensureModelLimits();
    const options = this.normalizeTextOptions(optionsOrPrompt);
    if (resolveRequestKind(options, this.modelName) !== "text") {
      // Run outside any thread scope: a nested non-text call must not read, or
      // write into, the session of a text call that happens to be active.
      return generateThreadScope.run(undefined, () =>
        super.generate(options, analysisSchema),
      );
    }
    this.validateOptions(options);
    const mergedTools = await this.getToolsForStream(options);
    const callerOwnsFallback =
      "disableInternalFallback" in options &&
      options.disableInternalFallback === true;
    // The native loop bypasses BaseProvider.executeGeneration, so the turn
    // budget has to be composed here or it stops existing for this provider.
    return this.runGenerateWithModelFallback(
      () =>
        this.withTurnTimeout(
          { ...options, tools: mergedTools },
          this.getDescriptorGenerateMs(),
          (timedOptions) => this.executeNativeGenerate(timedOptions),
        ),
      callerOwnsFallback,
      options,
    );
  }

  private async executeNativeGenerate(
    options: TextGenerationOptions,
  ): Promise<EnhancedGenerateResult> {
    const startTime = Date.now();
    const modelId = this.modelName || getDefaultAnthropicModel();
    // Middleware must wrap the model here. The native loop bypasses
    // BaseProvider.executeGeneration, and with it the only place middleware was
    // ever applied — a probe showed a caller's wrapGenerate running zero times
    // on every native provider while their onFinish still fired, because
    // onFinish had been special-cased and nothing else had.
    const model = await this.getAISDKModelWithMiddleware(options);
    if (!hasNativeDoGenerate(model)) {
      throw this.handleProviderError(
        new Error("anthropic: model handle exposes no doGenerate()"),
      );
    }
    const doGenerate = model.doGenerate.bind(model);

    const shouldUseTools = !options.disableTools && this.supportsTools();
    const toolsRecord = shouldUseTools
      ? (options.tools as Record<string, Tool>) || {}
      : {};
    const v3Tools = Object.entries(toolsRecord).map(([name, t]) =>
      toNativeToolDeclaration(name, t),
    );
    const hasTools = v3Tools.length > 0;

    // Two structured-output routes, and doGenerate implements both. With no
    // tools it replaces the tool list with one forced json tool; with tools it
    // APPENDS final_result so the real tools stay callable. Picking the wrong
    // one is what dropped structuredData to null on the first attempt.
    const schemaJson = options.schema
      ? (convertZodToJsonSchema(options.schema as ZodUnknownSchema) as Record<
          string,
          unknown
        >)
      : undefined;
    const responseFormat =
      schemaJson && !hasTools
        ? { type: "json" as const, schema: schemaJson }
        : undefined;

    const anthropicNamespace: Record<string, unknown> = {};
    if (schemaJson && hasTools) {
      anthropicNamespace.finalResultSchema = schemaJson;
    }
    if (
      options.thinkingConfig?.enabled &&
      options.thinkingConfig.budgetTokens
    ) {
      anthropicNamespace.thinking = {
        type: "enabled" as const,
        budget_tokens: options.thinkingConfig.budgetTokens,
      };
    } else if (options.thinkingConfig?.type === "disabled") {
      // Without this the request carries no `thinking` field at all, which on
      // a model that thinks by default means "think" — the explicit
      // `type: "disabled"` the type already offered was silently dropped.
      anthropicNamespace.thinking = { type: "disabled" as const };
    }
    // The per-call `timeout` keeps its per-MODEL-CALL meaning once
    // `turnTimeoutMs` owns the whole-turn deadline, and it reaches the model
    // layer only through providerOptions.neurolink. Without it each step fell
    // back to the provider default.
    const mergedProviderOptions: Record<string, Record<string, unknown>> = {};
    if (Object.keys(anthropicNamespace).length > 0) {
      mergedProviderOptions.anthropic = anthropicNamespace;
    }
    if (typeof options.timeout === "number") {
      mergedProviderOptions.neurolink = { timeoutMs: options.timeout };
    }
    const providerOptions =
      Object.keys(mergedProviderOptions).length > 0
        ? mergedProviderOptions
        : undefined;

    const conversation = (await this.buildMessagesForStream(
      options as StreamOptions,
    )) as Array<Record<string, unknown>>;

    const toolExecutionSummaries: ToolExecutionSummaryInternal[] = [];
    // Message threads (opt-in): the session is per call, carried to the model
    // handle's doGenerate through an async scope because the handle itself is
    // shared. A structured turn leaves no thread for the next call: its reply
    // is a tool payload, not the text memory will hold.
    const threadState = this.createMessageThreadSession(options);
    const loop = await generateThreadScope.run(threadState?.session, () =>
      runGenerateOnEngine(
        {
          doGenerate,
          provider: this.providerName,
          ...createNativeGenerateGuard({
            provider: "anthropic",
            availableInputTokens: getAvailableInputTokens(
              "anthropic",
              modelId,
              options.maxTokens ?? undefined,
            ),
            // Runs on every step of the generate loop, so a cyclic or
            // oversized tool schema must not throw the turn away. Shares the
            // estimator's own serializer, matching the OpenAI-compatible
            // native guard's wiring: its fallback over-reports, which makes
            // the guard fire rather than silently size the overhead at
            // nothing.
            getFixedOverheadTokens: () =>
              estimateTokens(
                serializeForEstimate({
                  tools: v3Tools,
                  responseFormat,
                  providerOptions,
                }),
                "anthropic",
              ),
          }),
          conversation,
          ...(hasTools ? { tools: v3Tools } : {}),
          toolsRecord,
          // A caller's toolChoice was dropped here while the streaming path and
          // the OpenAI-compatible native path both forwarded it, so
          // `toolChoice: "required"` and named-tool choices silently degraded to
          // Anthropic's default `auto` on generate().
          ...(hasTools && options.toolChoice
            ? { toolChoice: resolveToolChoice(options, toolsRecord, true) }
            : {}),
          ...(options.toolChoiceSteps !== undefined
            ? { toolChoiceSteps: options.toolChoiceSteps }
            : {}),
          ...(options.prepareStep ? { prepareStep: options.prepareStep } : {}),
          modelId,
          ...(responseFormat ? { responseFormat } : {}),
          ...(providerOptions ? { providerOptions } : {}),
          maxSteps: options.maxSteps || DEFAULT_MAX_STEPS,
          ...(options.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
          ...(options.temperature !== undefined
            ? { temperature: options.temperature }
            : {}),
          ...(options.topP !== undefined && options.topP !== null
            ? { topP: options.topP }
            : {}),
          ...(options.stopSequences && options.stopSequences.length > 0
            ? { stopSequences: options.stopSequences }
            : {}),
          ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
          ...(options.toolTimeoutMs !== undefined
            ? { toolTimeoutMs: options.toolTimeoutMs }
            : {}),
          runStep: (call) =>
            withProviderRetry<Record<string, unknown>>(
              call,
              trace.getActiveSpan() ?? undefined,
              "anthropic generate",
              undefined,
              options.abortSignal,
            ).catch((err: unknown) => {
              throw this.handleProviderError(err);
            }),
          onRejectedToolCall: (name, error, id) =>
            this.emitRejectedToolCall(name, error, id),
        },
        toolExecutionSummaries,
      ),
    );
    if (!options.schema) {
      threadState?.leave?.(loop.text);
    }

    const enhanced: EnhancedGenerateResult = {
      content: loop.text,
      provider: this.providerName,
      model: modelId,
      finishReason: loop.finishReason,
      ...(loop.rawFinishReason
        ? { rawFinishReason: loop.rawFinishReason }
        : {}),
      ...(loop.reasoning ? { reasoning: loop.reasoning } : {}),
      usage: {
        input: loop.inputTokens,
        output: loop.outputTokens,
        // `inputTokens` is now the disjoint (uncached) figure, so cache
        // tokens must be added back in to keep `total` billing-complete —
        // they are additive on top of input under Anthropic's convention.
        total:
          loop.inputTokens +
          loop.outputTokens +
          loop.cacheReadTokens +
          loop.cacheWriteTokens,
        ...(loop.cacheReadTokens
          ? { cacheReadTokens: loop.cacheReadTokens }
          : {}),
        ...(loop.cacheWriteTokens
          ? { cacheCreationTokens: loop.cacheWriteTokens }
          : {}),
      },
      responseTime: Date.now() - startTime,
      toolsUsed: loop.toolsUsed,
      toolCalls: toolCallsFromSummaries(toolExecutionSummaries),
      toolExecutions: resolveToolExecutionRecords(
        options,
        transformToolExecutions(toolExecutionSummaries),
      ),
      enhancedWithTools: loop.toolsUsed.length > 0,
    };

    return this.finalizeNativeGenerate(
      enhanced,
      options,
      startTime,
      toolExecutionSummaries,
    );
  }

  /**
   * Fold a captured snapshot into the provider's usage bookkeeping and log it.
   *
   * `updateResponseMetadata` had no callers before this — the metadata it
   * maintains, and the public `getLastResponseMetadata()` / `getUsageInfo()`
   * that read it, were never populated by anything.
   */
  private recordLimitSnapshot(snapshot: ClaudeLimitSnapshot): void {
    this.updateResponseMetadata(snapshot.rateLimit, snapshot.requestId);
    setLimitSpanAttributes(snapshot);
    logClaudeLimitSnapshot(snapshot, this.modelName);
  }

  /**
   * The native stream loop below is the one implementation of the
   * `executionControl` contract: it arms the lifetime policy, hands the
   * per-request deadline and the terminal-event requirement to the loop
   * adapter, and runs the step-boundary callback through the engine. Every
   * other provider rejects the option rather than ignoring it.
   */
  override supportsExecutionControl(): boolean {
    return true;
  }

  protected async executeStream(
    options: StreamOptions,
    analysisSchema?: ValidationSchema,
  ): Promise<StreamResult> {
    // The capture scope must outlive this call: the SSE loop keeps running in
    // the background after executeStream returns, and its per-step HTTP
    // requests are what carry the limit headers. AsyncLocalStorage.run
    // propagates into every continuation started inside, so the whole stream
    // lifetime shares one slot.
    return runInLimitCaptureScope(() =>
      this.executeStreamInCaptureScope(options, analysisSchema),
    );
  }

  private async executeStreamInCaptureScope(
    options: StreamOptions,
    _analysisSchema?: ValidationSchema,
  ): Promise<StreamResult> {
    // Refresh OAuth token if needed before making any API request.
    await this.refreshAuthIfNeeded();
    this.validateStreamOptions(options);

    // Validated in BaseProvider.stream() before this point, so the shape here
    // is known good: requestTimeoutMs finite positive, lifetimeTimeoutMs null
    // or finite positive or absent.
    const control = options.executionControl;

    // An explicit turnTimeoutMs remains a whole-turn deadline. Without one,
    // rely on the resettable stream idle timer; there is no hard lifetime cap.
    // executionControl keeps its existing lifetime/per-request contract.
    const hasValidTurnTimeout =
      typeof options.turnTimeoutMs === "number" &&
      Number.isFinite(options.turnTimeoutMs) &&
      options.turnTimeoutMs > 0;
    // `lifetimeTimeoutMs: null` means NO lifetime timer, which is why this
    // resolves to undefined rather than to a large number:
    // createTimeoutController arms nothing for a falsy duration, so the turn
    // ends up bounded by its per-request deadline and its step cap alone.
    //
    // Tested with `!== undefined` rather than `"lifetimeTimeoutMs" in control`:
    // `in` is true for `{ lifetimeTimeoutMs: undefined }`, which is the shape
    // any programmatic construction produces — an optional field spread, a
    // JSON round trip, a config object assembled field by field. Under `in`
    // that shape removed the turn's ceiling entirely while the caller had said
    // nothing at all about it, and TypeScript could not warn because the field
    // is `?: number | null`. An absent value means "no opinion", and no
    // opinion inherits the handling below.
    const idleTimeoutMs = this.getTimeout(options, "stream");
    const lifetimeTimeoutMs =
      control && control.lifetimeTimeoutMs !== undefined
        ? (control.lifetimeTimeoutMs ?? undefined)
        : hasValidTurnTimeout
          ? options.turnTimeoutMs
          : control
            ? this.getTimeout(options)
            : undefined;
    const timeoutController = createTimeoutController(
      lifetimeTimeoutMs,
      this.providerName,
      "stream",
    );
    // Execution control has its own per-request and lifetime deadline contract.
    const idleController = control
      ? null
      : createTimeoutController(idleTimeoutMs, this.providerName, "stream");
    const cleanupTimeouts = () => {
      timeoutController?.cleanup();
      idleController?.cleanup();
    };
    // Consumer-driven abort: fires when the async iterator is closed early
    // (caller breaks out of `for await`) so the background loop stops
    // reading SSE and running tools.
    const consumerAbortController = new AbortController();
    const abortSignal = mergeAbortSignals([
      options.abortSignal,
      timeoutController?.controller.signal,
      idleController?.controller.signal,
      consumerAbortController.signal,
    ]).signal;

    let toolsRecord: Record<string, Tool>;
    let anthropicTools: Anthropic.Messages.Tool[] | undefined;
    let payload: {
      system?: string | Anthropic.Messages.TextBlockParam[];
      messages: Anthropic.Messages.MessageParam[];
    };
    let shouldUseTools: boolean;
    // True once the additive `final_result` tool is in the request — the
    // streaming twin of the doGenerate path above.
    let finalResultActive = false;
    try {
      // options.tools is pre-merged by BaseProvider.stream() with base tools
      // (MCP/built-in) + user-provided tools (RAG, etc.)
      shouldUseTools = !options.disableTools && this.supportsTools();
      // Used as is: BaseProvider.stream() already event-wrapped, recorder-
      // wrapped and discovery-partitioned this record, and search_tools
      // hydrates new tools into THIS object mid-turn. A copy would lose the
      // null prototype, the non-enumerable resolver and every later
      // hydration, so a discovered tool the model then called was "not found".
      toolsRecord = shouldUseTools
        ? (options.tools as Record<string, Tool>) || (await this.getAllTools())
        : {};
      anthropicTools = shouldUseTools
        ? (toNativeToolDeclarations(toolsRecord, "anthropic") as
            | Anthropic.Messages.Tool[]
            | undefined)
        : undefined;
      // Build message array from options with multimodal support, then
      // convert to the Anthropic Messages payload (system + content blocks).
      const built = await this.buildMessagesForStream(options);
      payload = messagesToAnthropic(
        built as Array<{ role: string; content: unknown }>,
      );
      // Schema + tools: append final_result rather than pinning tool_choice to
      // a json tool, so the real tools stay callable for the whole turn.
      // Unlike generate, no plumbing is needed — this is a native loop, so the
      // caller's Zod/JSON schema is right here on the options.
      if (options.schema && anthropicTools && anthropicTools.length > 0) {
        const appended = appendFinalResultTool(
          anthropicTools,
          convertZodToJsonSchema(options.schema as ZodUnknownSchema) as Record<
            string,
            unknown
          >,
        );
        anthropicTools = appended.tools;
        finalResultActive = appended.applied;
        if (appended.applied) {
          payload.system = appendFinalResultInstruction(payload.system);
        }
      }
    } catch (setupErr) {
      cleanupTimeouts();
      throw this.handleProviderError(setupErr);
    }

    const modelId = this.modelName || getDefaultAnthropicModel();
    // The turn's choice in NeuroLink shape. Translated to the wire PER STEP
    // inside buildParams, because a forced choice applies only to the first
    // `toolChoiceSteps` steps — baked in once, it compelled a tool call on
    // every step and the turn ran until maxSteps.
    const turnToolChoice =
      shouldUseTools && anthropicTools && anthropicTools.length > 0
        ? resolveToolChoice(options, toolsRecord, shouldUseTools)
        : undefined;
    // Completed-step records handed to a caller's prepareStep hook. Filled by
    // the buildToolResultMessages wrapper below, which is the only per-step
    // hook that sees a step's calls and results together.
    const stepRecords: StepResult<Record<string, Tool>>[] = [];

    // Extended thinking: enabled when the caller supplies an explicit token
    // budget (mirrors the previous experimental_thinking gating). Thinking
    // deltas stream out on the `reasoning` chunk channel. Fitted per step in
    // buildParams, since the step's tool_choice decides whether it may be sent.
    const requestedThinking: AnthropicThinkingParam | undefined =
      options.thinkingConfig?.enabled && options.thinkingConfig.budgetTokens
        ? {
            type: "enabled" as const,
            budget_tokens: options.thinkingConfig.budgetTokens,
          }
        : options.thinkingConfig?.type === "disabled"
          ? { type: "disabled" as const }
          : undefined;

    const maxSteps = options.maxSteps || DEFAULT_MAX_STEPS;
    const channel = createStreamChannel<{
      content: string;
      reasoning?: string;
    }>();
    const { push: pushChunk } = channel;
    const { usagePromise, finishPromise, resolveUsage, resolveFinish } =
      createDeferredAnalytics();

    let capturedProviderError: unknown;
    // The SDK consumes ping events before the adapter sees them. Monitor its
    // response body so every wire chunk, including heartbeats, resets idle time.
    const client = idleController
      ? this.client.withOptions({
          middleware: [
            ...this.client.middleware,
            async (request, next, context) => {
              const response = await next(request);
              return response.ok && context.options?.stream && response.body
                ? new Response(
                    monitorStreamActivity(response.body, idleController.reset),
                    {
                      status: response.status,
                      statusText: response.statusText,
                      headers: response.headers,
                    },
                  )
                : response;
            },
          ],
        })
      : this.client;
    // Every attempted call, for the no-output sentinel below; the result
    // reports only calls that returned a value, the rule the generate loop
    // and Bedrock already follow.
    const toolsUsed: string[] = [];
    const toolsSucceeded: string[] = [];
    // Every tool this turn ran, in the loop's own summary shape. Backs the
    // result's toolCalls / toolResults / toolExecutions getters, which read it
    // live so a consumer that drains the stream first sees the full turn.
    const streamToolSummaries: ToolExecutionSummaryInternal[] = [];
    const streamStartTime = Date.now();

    // Mutable-reference contract from StreamResult.metadata: created before
    // the loop and filled once the turn drains, because wrapper spreads
    // snapshot top-level result fields before the loop resolves. This is how
    // the Gemini/Vertex native paths already report their resolved outcome;
    // without it a consumer (e.g. the SDK's no-output fallback gate) cannot
    // tell a step-capped turn from a failed one.
    const turnMetadata: NonNullable<StreamResult["metadata"]> = {};

    // Hoisted out of runLoop so the error path can resolve the usage
    // accumulated by steps that completed BEFORE the failure — those steps
    // were billed and must not be reported as zero.
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let lastStop: string | null = null;
    const buildDeferredUsage = () => ({
      promptTokens: totalInput,
      completionTokens: totalOutput,
      totalTokens: totalInput + totalCacheRead + totalCacheWrite + totalOutput,
      ...(totalCacheRead > 0 ? { cacheReadTokens: totalCacheRead } : {}),
      ...(totalCacheWrite > 0 ? { cacheCreationTokens: totalCacheWrite } : {}),
    });

    // Structured-output turns are delivered as ONE chunk, not incrementally:
    // a caller that passed a schema needs parseable JSON, and text deltas
    // emitted before the model calls final_result would prefix the payload
    // with prose and break every JSON.parse on the consumer side. Same
    // contract as the native Vertex loops. Non-schema streams are untouched
    // and stay fully incremental.
    let bufferedText = "";
    let finalResultText: string | undefined;

    /** System prompt + tool definitions: they ride outside `messages`. */
    const estimateAnthropicFixedOverhead = (
      system: unknown,
      tools: unknown,
    ): number => {
      const text = (value: unknown): string => {
        if (typeof value === "string") {
          return value;
        }
        try {
          return JSON.stringify(value) ?? "";
        } catch {
          return "";
        }
      };
      return (
        estimateTokens(text(system), "anthropic") +
        estimateTokens(text(tools), "anthropic")
      );
    };

    const runLoop = async (): Promise<void> => {
      // The provider's REAL prompt-token count for the previous step,
      // calibrating the guard's char-based estimate for free, paired with the
      // guard's own estimate for that same request — a ratio between counts of
      // two different payloads would be meaningless.
      let lastObservedPromptTokens: number | undefined;
      let lastSentEstimate: number | undefined;

      /**
       * Reclaim, as a PURE function of the conversation.
       *
       * The hand-rolled loop this replaces rebuilt in place
       * (`conversation.length = 0; conversation.push(...rebuilt)`) because it
       * owned the array. The engine owns it now and assigns what this
       * returns, so mutating here would corrupt a retried or reclaimed step.
       */
      const planReclaim = (
        conversation: Anthropic.Messages.MessageParam[],
      ):
        | AgenticLoopReclaimResult<Anthropic.Messages.MessageParam[]>
        | undefined => {
        const reclaim = planAnthropicLoopReclaim({
          conversation,
          availableInputTokens: getAvailableInputTokens(
            "anthropic",
            modelId,
            options.maxTokens ?? undefined,
          ),
          fixedOverheadTokens: estimateAnthropicFixedOverhead(
            payload.system,
            anthropicTools,
          ),
          provider: "anthropic",
          observedPromptTokens: lastObservedPromptTokens,
          // Both halves of the calibration ratio must describe the same
          // request: the tokens the provider reported, and this guard's own
          // estimate for what was sent to earn them.
          previousSentEstimate: lastSentEstimate,
          onSentEstimate: (tokens) => {
            lastSentEstimate = tokens;
          },
        });
        if (!reclaim) {
          return undefined;
        }
        // Dropping an assistant tool_use message together with its user
        // tool_result message is what keeps blocks paired.
        const dropSet = new Set(reclaim.drop);
        const truncateSet = new Set(reclaim.truncate);
        const rebuilt: Anthropic.Messages.MessageParam[] = [];
        for (let i = 0; i < conversation.length; i++) {
          if (dropSet.has(i)) {
            continue;
          }
          const message = conversation[i];
          if (
            truncateSet.has(i) &&
            message.role !== "system" &&
            Array.isArray(message.content)
          ) {
            rebuilt.push({
              ...message,
              content: message.content.map((block) =>
                block.type === "tool_result"
                  ? {
                      ...block,
                      content: previewAnthropicToolResultText(
                        typeof block.content === "string"
                          ? block.content
                          : (JSON.stringify(block.content) ?? ""),
                      ),
                    }
                  : block,
              ),
            });
            continue;
          }
          rebuilt.push(message);
        }
        if (dropSet.size > 0) {
          // Anthropic requires user/assistant alternation around tool blocks;
          // the note is a user turn placed immediately before the first
          // surviving assistant tool_use turn, which preserves it.
          let noteIndex = rebuilt.findIndex(
            (m) =>
              Array.isArray(m.content) &&
              m.content.some(
                (b) => b.type === "tool_use" || b.type === "tool_result",
              ),
          );
          if (noteIndex < 0) {
            noteIndex = Math.min(1, rebuilt.length);
          }
          rebuilt.splice(noteIndex, 0, {
            role: "user",
            content: [{ type: "text", text: ANTHROPIC_ELISION_NOTE }],
          });
        }
        return { conversation: rebuilt };
      };

      const buildParams = async (
        conversation: Anthropic.Messages.MessageParam[],
        step: number,
      ): Promise<Anthropic.Messages.MessageCreateParamsNonStreaming> => {
        // Consulted whenever there is a base choice OR a hook: a hook with
        // no base choice still gets to force a tool on a given step.
        // No declared tools → no tool_choice and no hook call; Anthropic
        // rejects a tool_choice on a request without tools.
        const anthropicToolChoice =
          (turnToolChoice !== undefined || options.prepareStep) &&
          anthropicTools &&
          anthropicTools.length > 0
            ? // Per step, so a prepareStep-forced choice gets the same
              // Claude 5.5/5.1 relaxation as the turn's base choice.
              relaxForcedToolChoice(
                modelId,
                toolChoiceToAnthropic(
                  await resolveStepToolChoice({
                    base: turnToolChoice,
                    step,
                    toolChoiceSteps: options.toolChoiceSteps,
                    prepareStep: options.prepareStep,
                    steps: stepRecords,
                    maxSteps,
                    model: modelId,
                    declaredTools: toolsRecord,
                    ...(abortSignal ? { abortSignal } : {}),
                  }),
                ),
              )
            : undefined;
        // Mid-turn discovery sync: search_tools (tools.discovery) hydrates
        // new tools into toolsRecord between steps; Claude only calls tools
        // declared in the request, so advertise them now.
        if (anthropicTools) {
          const declared = new Set(anthropicTools.map((t) => t.name));
          const hydrated = Object.fromEntries(
            Object.entries(toolsRecord).filter(([name]) => !declared.has(name)),
          );
          if (Object.keys(hydrated).length > 0) {
            const extra = toNativeToolDeclarations(hydrated, "anthropic") as
              | Anthropic.Messages.Tool[]
              | undefined;
            if (extra && extra.length > 0) {
              anthropicTools = [...anthropicTools, ...extra];
            }
          }
        }

        // Close the stable prefix with a breakpoint on the last tool, exactly
        // as the generate path does. This was missing: the marker was applied
        // only in doGenerate, so a streaming turn re-billed the entire tools
        // block every step and could not reuse the prefix generate() cached.
        const cachedTools = withLastToolCacheBreakpoint(anthropicTools);

        // Prompt-cache parity with the native Vertex+Claude path — rolling
        // history breakpoints, re-applied per step so the stable prefix stays
        // byte-identical while the breakpoint follows the growing tail.
        const cacheMarkersUsed = countAnthropicCacheMarkers({
          system: payload.system,
          tools: cachedTools,
          messages: conversation as VertexAnthropicMessage[],
        });
        const cachedConversation = applyAnthropicHistoryCacheBreakpoints(
          conversation as VertexAnthropicMessage[],
          ANTHROPIC_MAX_CACHE_BREAKPOINTS - cacheMarkersUsed,
        ) as Anthropic.Messages.MessageParam[];
        const streamSamplingParams = resolveSamplingParams(
          "anthropic",
          modelId,
          {
            ...(options.temperature !== undefined &&
            options.temperature !== null
              ? { temperature: options.temperature }
              : {}),
            ...(options.topP !== undefined && options.topP !== null
              ? { topP: options.topP }
              : {}),
          },
          "anthropic.executeStream",
        );
        const maxTokens = resolveClaudeMaxTokens(modelId, options.maxTokens);
        const thinking = fitClaudeThinkingToModel(
          modelId,
          fitThinkingToRequest(
            requestedThinking,
            anthropicToolChoice,
            maxTokens,
            conversation,
          ),
        );
        // See the generate path: `disabled` is sent, but only ON constrains sampling.
        const thinkingOn = claudeThinkingIsOn(thinking);
        if (thinkingOn && streamSamplingParams.temperature !== undefined) {
          logger.debug(
            "[anthropic] extended thinking is enabled, so temperature is omitted on the stream path — Anthropic rejects any temperature but 1 while thinking is set",
          );
        }
        return {
          model: modelId,
          messages: cachedConversation,
          // No `stream: true` here: executeStep sets it when it calls
          // messages.create, so declaring it made the caller assert a literal
          // the adapter immediately overwrites — and forced this whole params
          // object into the streaming variant for a field it does not own.
          ...(payload.system ? { system: payload.system } : {}),
          // Same constraint on the streaming path: a temperature alongside
          // `thinking` is rejected outright.
          ...toWireParams(
            "anthropic",
            {
              maxTokens,
              temperature: streamSamplingParams.temperature,
              topP: streamSamplingParams.topP,
              stopSequences: options.stopSequences,
            },
            { thinkingOn },
          ),
          ...(cachedTools && cachedTools.length > 0
            ? { tools: cachedTools }
            : {}),
          ...(anthropicToolChoice ? { tool_choice: anthropicToolChoice } : {}),
          ...(thinking ? { thinking } : {}),
        } as Anthropic.Messages.MessageCreateParamsNonStreaming;
      };

      const threadState = this.createMessageThreadSession(options);
      const messageThreads = threadState?.session;
      // Text streamed to the consumer across the whole turn: what conversation
      // memory will keep as this turn's reply.
      let streamedText = "";

      const baseAdapter = createAnthropicLoopAdapter({
        client,
        provider: this.providerName,
        maxSteps,
        ...(messageThreads ? { threads: messageThreads } : {}),
        toolsRecord,
        buildParams,
        planReclaim,
        // Both are opt-in with the control and absent without it, so a caller
        // that never passed executionControl sees the turn it saw before.
        ...(control
          ? {
              requestTimeoutMs: control.requestTimeoutMs,
              requireTerminalEvent: true,
            }
          : {}),
        noteObservedPromptTokens: (tokens) => {
          lastObservedPromptTokens = tokens;
        },
        ...(finalResultActive
          ? {
              finalResultToolName: FINAL_RESULT_TOOL_NAME,
              onTerminalResult: (text: string) => {
                finalResultText = text;
                logger.debug(
                  "[Anthropic] Extracted structured output from final_result tool (stream)",
                  { chars: text.length },
                );
              },
            }
          : {}),
      });

      // Wrapped rather than folded into the adapter: analytics emission and
      // tool-execution storage fire ONCE PER STEP in the loop this replaces,
      // and buildToolResultMessages is the only per-step hook — it receives
      // exactly that step's results. Doing this from the turn's final result
      // instead would batch every step's tools into one late write.
      const adapter: typeof baseAdapter = {
        ...baseAdapter,
        buildToolResultMessages: (
          conversation,
          stepResult,
          toolResults,
          engineStep,
        ) => {
          const settledAt = new Date();
          for (const result of toolResults) {
            toolsUsed.push(result.name);
            if (!result.error) {
              toolsSucceeded.push(result.name);
            }
            streamToolSummaries.push({
              toolCallId: result.id,
              toolName: result.name,
              input: result.args,
              ...(result.error
                ? { error: result.error }
                : { output: result.output }),
              // The engine reports a step's results together, after the
              // batch has settled, so per-tool timing is not available here;
              // `toolExecutions` prefers the execution recorder's own records,
              // which do carry it.
              startTime: settledAt,
              endTime: settledAt,
              stepIndex: engineStep,
            });
          }
          const rawBlocks: ReadonlyArray<unknown> = stepResult.raw;
          stepRecords.push(
            toPrepareStepRecord({
              stepNumber: engineStep,
              content: rawBlocks.map(
                (block) => block as Record<string, unknown>,
              ),
              text: stepResult.text,
              toolCalls: stepResult.toolCalls.map((call) => ({
                toolName: call.name,
                toolCallId: call.id,
                input: call.args,
              })),
              toolResults: toolResults.map((result) => ({
                toolName: result.name,
                toolCallId: result.id,
                output: result.error ? { error: result.error } : result.output,
              })),
              finishReason: "tool-calls",
              inputTokens: stepResult.usage.inputTokens,
              outputTokens: stepResult.usage.outputTokens,
              ...(stepResult.usage.cacheReadTokens !== undefined ||
              stepResult.usage.cacheWriteTokens !== undefined
                ? {
                    cacheReadTokens: stepResult.usage.cacheReadTokens ?? 0,
                    cacheWriteTokens: stepResult.usage.cacheWriteTokens ?? 0,
                  }
                : {}),
            }),
          );
          // `tool:start` / `tool:end` are emitted by the executor itself
          // (ToolsManager, external MCP, neurolink.executeTool), so nothing is
          // emitted here: a second `tool:end` per result — with a zeroed
          // responseTime — used to be, and doubled every consumer's count.
          const toolCallsForStorage: MemoryToolCallRecord[] = toolResults.map(
            (result) => ({
              toolCallId: result.id,
              toolName: result.name,
              args: result.args,
              stepIndex: engineStep,
            }),
          );
          const toolResultsForStorage: MemoryToolResultRecord[] =
            toolResults.map((result) =>
              result.error
                ? {
                    toolCallId: result.id,
                    toolName: result.name,
                    error: result.error,
                    stepIndex: engineStep,
                  }
                : {
                    toolCallId: result.id,
                    toolName: result.name,
                    output: result.output,
                    stepIndex: engineStep,
                  },
            );
          this.handleToolExecutionStorage(
            toolCallsForStorage,
            toolResultsForStorage,
            options,
            new Date(),
          ).catch((storageErr: unknown) => {
            logger.warn("[AnthropicProvider] Failed to store tool executions", {
              provider: this.providerName,
              error:
                storageErr instanceof Error
                  ? storageErr.message
                  : String(storageErr),
            });
          });
          return baseAdapter.buildToolResultMessages(
            conversation,
            stepResult,
            toolResults,
            engineStep,
          );
        },
      };

      // Presented in the shape the engine dispatches through. The engine
      // supplies `{ toolCallId, abortSignal }`; the loop this replaces also
      // supplied `messages: []`, so it is kept — a tool that reads it would
      // otherwise see undefined where it used to see an empty array.
      const engineTools: Record<
        string,
        {
          execute: (
            args: Record<string, unknown>,
            opts: unknown,
          ) => Promise<unknown>;
        }
      > = {};
      for (const [name, tool] of Object.entries(toolsRecord)) {
        const execute = tool.execute;
        if (!execute) {
          continue;
        }
        engineTools[name] = {
          execute: async (args: Record<string, unknown>, opts: unknown) => {
            const ctx = opts as {
              toolCallId?: string;
              abortSignal?: AbortSignal;
            };
            // The engine's pause for its per-tool deadline goes down too, so
            // a confirmation the call waits on does not spend that bound.
            const pauseDeadline = pauseDeadlineOf(opts);
            // No model frames arrive while a tool runs, so the stream idle
            // timer must not count that time; the tool's own deadline and any
            // explicit turnTimeoutMs still bound it.
            const keepAlive = idleController
              ? setInterval(
                  idleController.reset,
                  Math.max(1, Math.min(250, Math.floor(idleTimeoutMs / 2))),
                )
              : undefined;
            // A tool that ignores abort and never settles must not keep the
            // process alive through this timer.
            keepAlive?.unref();
            try {
              return await execute(args, {
                toolCallId: ctx.toolCallId ?? "",
                ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
                ...(pauseDeadline ? { pauseDeadline } : {}),
                messages: [],
              } as Parameters<typeof execute>[1]);
            } finally {
              if (keepAlive) {
                clearInterval(keepAlive);
              }
              idleController?.reset();
            }
          },
        };
      }

      const activeSpan = trace.getActiveSpan();

      // The caller's step-boundary callback, made finite and cancellable
      // before the engine ever sees it. The engine's contract is "already
      // bounded", and this is the layer that knows the budget, because the
      // budget is a field on the public option this layer validated.
      //
      // A callback that throws or outlives its budget declines the renewal
      // rather than failing the turn: the cap it did not raise still stands,
      // so the turn ends at the step limit the caller originally set. Failing
      // instead would let a flaky budget service kill work already done.
      const callerBeforeStep = control?.beforeStep;
      const beforeStep = callerBeforeStep
        ? async (
            context: ExecutionControlStepContext,
          ): Promise<ExecutionControlDecision | undefined> => {
            const budgetMs =
              control?.beforeStepTimeoutMs ?? DEFAULT_BEFORE_STEP_TIMEOUT_MS;
            const callbackTimeout = createTimeoutController(
              budgetMs,
              this.providerName,
              "stream",
            );
            const composed = composeAbortSignalsScoped(
              context.signal,
              callbackTimeout?.controller.signal,
            );
            try {
              // One timer, not two. `callbackTimeout` already aborts the
              // composed signal at `budgetMs`, so the second `withTimeout`
              // that used to sit here armed a duplicate timer for the same
              // deadline. Racing the composed signal instead keeps the budget
              // COMPULSORY — a callback that ignores its signal must not be
              // able to park the turn at a step boundary, which is the one
              // place no other timer is watching — while arming nothing new.
              // It also ends the wait the moment the TURN is cancelled, which
              // the old duplicate timer did not do.
              return await raceWithAbort(
                Promise.resolve(
                  callerBeforeStep({
                    ...context,
                    signal: composed.signal ?? context.signal,
                  }),
                ),
                composed.signal ?? context.signal,
              );
            } catch (callbackError) {
              logger.warn(
                "[Anthropic] executionControl.beforeStep failed or timed out; the step cap stands",
                {
                  error:
                    callbackError instanceof Error
                      ? callbackError.message
                      : String(callbackError),
                  stepsCompleted: context.stepsCompleted,
                },
              );
              return undefined;
            } finally {
              composed.dispose();
              callbackTimeout?.cleanup();
            }
          }
        : undefined;

      const { stream, resultPromise } = runAgenticLoop(
        adapter,
        payload.messages.slice(),
        {
          operation: "stream",
          tools: engineTools,
          ...(abortSignal ? { abortSignal } : {}),
          ...(activeSpan ? { span: activeSpan } : {}),
          ...(beforeStep ? { beforeStep } : {}),
          // `engineTools` above only fixes the context object; it adds no
          // deadline. The engine's per-tool bound is therefore the only thing
          // watching a wedged tool on this path — which matters most when the
          // caller asked for no lifetime ceiling at all.
          ...(options.toolTimeoutMs !== undefined
            ? { toolTimeoutMs: options.toolTimeoutMs }
            : {}),
        },
      );

      // Structured turns buffer their text rather than streaming it: a caller
      // that passed a schema needs parseable JSON, and deltas emitted before
      // the model calls final_result would prefix the payload with prose.
      // Reasoning is forwarded either way — it is not part of the payload.
      const pump = (async () => {
        for await (const chunk of stream) {
          if (chunk.reasoning) {
            pushChunk({ content: "", reasoning: chunk.reasoning });
          }
          if (chunk.content) {
            if (finalResultActive) {
              bufferedText += chunk.content;
            } else {
              streamedText += chunk.content;
              pushChunk({ content: chunk.content });
            }
          }
        }
      })();

      // `pump` is detached: it starts draining the engine's channel the moment
      // it is created, and `await pump` below is the only thing that adopts its
      // rejection. When resultPromise rejects, that line is never reached, so
      // pump's rejection stays unhandled — and an unhandled rejection
      // TERMINATES the consumer's process. Measured: a caller that correctly
      // try/catches a streaming error still died with ERR_UNHANDLED_REJECTION,
      // exit code 1, with no way to defend against it from outside this
      // library. The rejection carried the raw SDK error, distinct from the
      // formatted one the caller received, which is why the existing
      // `loopPromise.catch` guard below does not cover it.
      //
      // Every detached-drain site in the codebase now goes through
      // drainDetachedPump(), which adopts the rejection and logs the reason at
      // debug instead of discarding it silently.
      let result;
      try {
        result = await resultPromise;
      } catch (error) {
        await drainDetachedPump(pump, "Anthropic");
        throw error;
      }
      await pump;

      totalInput += result.usage.inputTokens;
      totalOutput += result.usage.outputTokens;
      totalCacheRead += result.usage.cacheReadTokens ?? 0;
      totalCacheWrite += result.usage.cacheWriteTokens ?? 0;
      lastStop = result.rawStopReason ?? lastStop;

      // An interrupted turn is not a stop. The Anthropic SDK's stream
      // iterator exits WITHOUT throwing when its request is aborted, so a
      // turn killed by the caller's signal or by the turn deadline drains
      // through here carrying no terminal event — and the ordinary path below
      // would report it with the same `finishReason` and the same resolved
      // stop reason as a model that answered and stopped.
      //
      // The merged signal's reason is what separates the two causes: NeuroLink's
      // own timers abort with a TimeoutError, and nothing else does.
      // Everything the completed steps produced is still reported — the text
      // was already pushed to the consumer, and the tokens were billed.
      if (result.aborted) {
        const reason = abortSignal?.aborted ? abortSignal.reason : undefined;
        turnMetadata.stopReason =
          reason instanceof TimeoutError ? "time-limit" : "aborted";
        turnMetadata.finishReason = "other";
        if (result.rawStopReason) {
          turnMetadata.rawFinishReason = result.rawStopReason;
        }
        resolveUsage(buildDeferredUsage());
        // Returns before the step-cap branch below: a turn aborted while the
        // model still wanted tools carries stop_reason "tool_use", which that
        // branch would read as the caller's own maxSteps bound.
        resolveFinish("other");
        return;
      }

      turnMetadata.finishReason = result.finishReason;
      if (result.rawStopReason) {
        turnMetadata.rawFinishReason = result.rawStopReason;
      }
      // "tool-calls" after a drained turn means the model still wanted tools
      // when the step budget ran out — the engine breaks at maxSteps, and a
      // model turn that finished normally maps to "stop". The one other
      // producer of stop_reason "tool_use" at turn end is a final_result
      // call (structured output), which `finalResultText` identifies, so it
      // must not read as a capped turn.
      if (
        result.finishReason === "tool-calls" &&
        finalResultText === undefined
      ) {
        turnMetadata.stopReason = "step-cap";
      }

      // Leave the thread for the session's next call. Not for a structured
      // turn: its reply is the final_result payload, not the text above.
      if (!finalResultActive) {
        threadState?.leave?.(streamedText);
      }

      resolveUsage(buildDeferredUsage());
      resolveFinish(lastStop ?? "stop");
    };

    const loopPromise = runLoop()
      // Parameter named `error` so the compiled `capturedProviderError = error`
      // assignment matches the regression-grep in test:context 6.14.
      .catch((error: unknown) => {
        capturedProviderError = error;
        logger.error("Anthropic: Stream error", {
          error: error instanceof Error ? error.message : String(error),
        });
        // Report whatever the completed steps accumulated — they were billed
        // — and unblock any consumer awaiting the usage promise.
        resolveUsage(buildDeferredUsage());
        resolveFinish("error");
        throw this.formatProviderError(error);
      })
      .finally(() => {
        // Deliver the buffered structured-output turn: `finalResultText` when
        // the model called final_result, otherwise the prose it produced
        // instead — never nothing, so a model that ignores the instruction
        // degrades to today's plain-text behaviour rather than an empty
        // stream. In `finally` so a turn that dies mid-loop still surfaces
        // the text it had already buffered, exactly as the unbuffered path
        // surfaces its partial deltas.
        if (finalResultActive) {
          const output = finalResultText ?? bufferedText;
          if (output.length > 0) {
            pushChunk({ content: output });
          }
        }
        cleanupTimeouts();
        channel.close();
      });
    loopPromise.catch(() => {
      // Swallowed by design: the generator below surfaces loop errors after
      // draining the channel; this guard only prevents an unhandled-rejection
      // crash when the consumer abandons the stream early.
    });

    const providerName = this.providerName;
    const transformedStream = async function* () {
      let contentYielded = 0;
      try {
        for await (const chunk of channel.iterable) {
          if (
            "content" in chunk &&
            typeof chunk.content === "string" &&
            chunk.content.length > 0
          ) {
            contentYielded++;
          }
          yield chunk;
        }
        // Surface any error the loop threw after draining the channel.
        await loopPromise;
        // No-output path: stream completed normally but yielded zero text.
        if (contentYielded === 0 && toolsUsed.length === 0) {
          logger.warn(
            `${providerName}: Stream produced no output — emitting enriched sentinel`,
          );
          const fauxNoOutput = new NoOutputGeneratedError({
            message: "Stream produced no output",
          });
          const sentinel = await buildNoOutputSentinel(
            fauxNoOutput,
            undefined,
            capturedProviderError,
          );
          stampNoOutputSpan(sentinel);
          yield sentinel as { content: string };
        }
      } catch (streamError) {
        const sentinel = await buildNoOutputSentinel(
          streamError,
          undefined,
          capturedProviderError,
        );
        stampNoOutputSpan(sentinel);
        yield sentinel as { content: string };
        if (!NoOutputGeneratedError.isInstance(streamError)) {
          throw streamError;
        }
      } finally {
        if (!consumerAbortController.signal.aborted) {
          consumerAbortController.abort();
        }
      }
    };

    const result: StreamResult = {
      stream: transformedStream(),
      provider: this.providerName,
      // Cell-3 identity fix: `this.modelName` is the raw, possibly-unset
      // constructor arg (undefined whenever a caller relies on the default
      // model). `modelId` (resolved above as
      // `this.modelName || getDefaultAnthropicModel()`) is what was actually
      // put on the wire for this turn — the same value `buildParams` uses to
      // build the request. Reporting the raw field previously let a
      // default-model turn's StreamResult claim an undefined/empty model.
      model: modelId,
      // `toolCalls` / `toolResults` / `toolExecutions` are defined as live
      // getters below, over the per-turn summaries.
      // The live array: pushed as steps settle, so a consumer reading after
      // the drain sees every tool that ran and returned a value (a thrown or
      // not-found call is not "used"). This was never returned before, so
      // `toolsUsed` came back empty for every tool on this path and
      // `enhancedWithTools` was always false.
      toolsUsed: toolsSucceeded,
      metadata: turnMetadata,
      // Wire the deferred usage/finish promises into the analytics collector
      // (mirrors openaiChatCompletionsBase). Without this the loop computed a
      // fully correct aggregate that was consumed only by the OTel span —
      // stream consumers and session cost tracking saw no usage at all.
      // Chained off finishPromise so requestDuration reflects the DRAINED
      // stream, not the milliseconds it took to construct this result object.
      analytics: finishPromise.then(async () => {
        const analytics = await streamAnalyticsCollector.createAnalytics(
          this.providerName,
          modelId,
          {
            textStream: (async function* () {})(),
            usage: usagePromise,
            finishReason: finishPromise,
          } as never,
          Date.now() - streamStartTime,
          {
            requestId:
              (options as { requestId?: string }).requestId ??
              `${this.providerName}-stream-${Date.now()}`,
            streamingMode: true,
          },
        );
        // Still inside the capture scope opened by executeStream, so this sees
        // the limits reported by the last upstream step of the stream.
        const snapshot = getCapturedLimitSnapshot();
        if (snapshot && analytics) {
          this.recordLimitSnapshot(snapshot);
          analytics.limits = snapshot;
        }
        return analytics;
      }),
    };
    // Live getters, mirroring openaiChatCompletionsBase: the wrapper layers
    // (BaseProvider.stream, NeuroLink.stream) re-apply accessor descriptors
    // rather than spreading values, so these resolve when read, after the
    // background loop has run the tools — a plain value here would be the
    // empty snapshot taken before the first chunk.
    Object.defineProperty(result, "toolCalls", {
      enumerable: true,
      configurable: true,
      get: () => toolCallsFromSummaries(streamToolSummaries),
    });
    Object.defineProperty(result, "toolResults", {
      enumerable: true,
      configurable: true,
      get: () =>
        streamToolSummaries.map((s) => ({
          toolName: s.toolName,
          id: s.toolCallId,
          status: s.error ? ("failure" as const) : ("success" as const),
          ...(s.error ? { error: s.error } : {}),
          ...(s.output !== undefined
            ? { output: s.output as StreamToolResult["output"] }
            : {}),
        })),
    });
    Object.defineProperty(result, "toolExecutions", {
      enumerable: true,
      configurable: true,
      get: () =>
        resolveToolExecutionRecords(
          options,
          transformToolExecutions(
            streamToolSummaries.map((s) => ({
              toolName: s.toolName,
              input: s.input,
              output: s.error ? { error: s.error } : s.output,
              duration: s.endTime.getTime() - s.startTime.getTime(),
            })),
          ),
        ),
    });
    return result;
  }

  /** Write a refreshed OAuth token to ~/.neurolink (never in strict mode). */
  private persistRefreshedToken(updatedToken: OAuthToken): void {
    try {
      const credentialsDir = join(homedir(), ".neurolink");
      if (!existsSync(credentialsDir)) {
        mkdirSync(credentialsDir, { recursive: true });
      }
      const credentialsPath = join(
        credentialsDir,
        "anthropic-credentials.json",
      );
      const tmpPath = `${credentialsPath}.tmp`;
      const existingRaw = existsSync(credentialsPath)
        ? JSON.parse(readFileSync(credentialsPath, "utf-8"))
        : {};
      const updated = {
        ...existingRaw,
        type: "oauth",
        oauth: updatedToken,
        updatedAt: Date.now(),
      };
      writeFileSync(tmpPath, JSON.stringify(updated, null, 2), {
        mode: 0o600,
      });
      renameSync(tmpPath, credentialsPath);
      logger.debug("Refreshed OAuth credentials persisted to disk");
    } catch (persistError) {
      // Non-fatal: in-memory token is already updated; next CLI start will
      // need a manual refresh but the current session will work.
      logger.warn("Failed to persist refreshed OAuth token to disk", {
        error:
          persistError instanceof Error
            ? persistError.message
            : String(persistError),
      });
    }
  }

  async isAvailable(): Promise<boolean> {
    if (this.strictCredentials) {
      // Only what the caller supplied counts.
      return !!(this.oauthToken?.accessToken || this.apiKeyForThreads);
    }
    try {
      // Check OAuth token first
      const oauthToken = getOAuthToken();
      if (oauthToken) {
        return true;
      }
      // Fall back to API key check
      getAnthropicApiKey();
      return true;
    } catch {
      return false;
    }
  }

  getModel(): LanguageModel {
    return this.getAISDKModel();
  }
}

// Re-export types and utilities for convenience
export {
  getModelCapabilities,
  getRecommendedModelForTier,
  isModelAvailableForTier,
  ModelAccessError,
} from "../../models/anthropicModels.js";
