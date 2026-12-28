/**
 * Abstract base class for providers that talk to an OpenAI chat-completions
 * shaped HTTP endpoint. Owns the entire request/stream/tool-loop pipeline
 * so concrete providers only declare configuration + provider-specific
 * quirks (env var names, default model, error mapping).
 *
 * Currently extended by:
 *   - OpenAICompatibleProvider   (generic /v1/chat/completions backend)
 *   - LiteLLMProvider            (LiteLLM proxy server)
 *   - ConfiguredOpenAICompatProvider (JSON-catalog providers, incl. deepseek)
 *
 * Subclasses provide:
 *   - getProviderName() / getDefaultModel() / formatProviderError() (abstract)
 *   - optional overrides: getFallbackModelName, getFallbackModels,
 *     adjustBuildBodyOptions, onStreamStart, getAvailableModels
 *
 * Nothing here imports from "ai" or "@ai-sdk/*". The base class is a
 * direct HTTP client + multi-step tool-execution loop driven by SSE.
 */

import {
  authHeaders,
  getContextOverflowRefitMargin,
} from "./rules/topicRules.js";
import { trace } from "@opentelemetry/api";
import type { AIProviderName } from "../constants/enums.js";
import {
  getRuntimeContextWindow,
  getRuntimeOutputCeiling,
  registerRuntimeContextWindow,
} from "../constants/contextWindows.js";
import {
  isContextOverflowError,
  parseProviderOverflowDetails,
} from "../context/errorDetection.js";
import { ContextBudgetExceededError } from "../context/errors.js";
import { BaseProvider } from "../core/baseProvider.js";
import { DEFAULT_MAX_STEPS, resolveToolTimeoutMs } from "../core/constants.js";
import { streamAnalyticsCollector } from "../core/streamAnalytics.js";
import type { NeuroLink } from "../neurolink.js";
import { createProxyFetch } from "../proxy/proxyFetch.js";
import { observeGeneration } from "../telemetry/observation.js";
import { withGeneration } from "../telemetry/withSpan.js";
import type {
  LanguageModel,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  ModelsResponse,
  OpenAICompatBuildBodyArgs,
  OpenAICompatChatMessage,
  GenerateWireRerun,
  OpenAICompatChatRequest,
  OpenAICompatChatResponseBody,
  OpenAICompatChatTool,
  OpenAICompatMessage,
  OpenAICompatMiddlewareStep,
  OpenAICompatResponseFormat,
  OpenAICompatSSEResult,
  OpenAICompatStreamChunk,
  OpenAICompatStreamLifecycleListeners,
  OpenAICompatToolCallWire,
  OpenAICompatToolChoiceWire,
  OpenAICompatUsage,
  OpenAIResponsesReply,
  OpenAIResponsesRequest,
  OpenAICompatV3CallToolChoice,
  OpenAICompatV3CallTools,
  Schema,
  StepWire,
  StreamLoopArgs,
  EnhancedGenerateResult,
  TextGenerationOptions,
  ValidationSchema,
  StreamOptions,
  StreamResult,
  Tool,
  ToolExecutionSummaryInternal,
  ZodUnknownSchema,
  RunCoreStreamDetails,
  TokenUsage,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { redactUrlCredentials } from "../utils/logSanitize.js";
import { NoOutputGeneratedError } from "../utils/generationErrors.js";
import {
  buildNoOutputSentinel,
  stampNoOutputSpan,
} from "../utils/noOutputSentinel.js";
import {
  composeAbortSignalsScoped,
  createTimeoutController,
  getStepHardCapTimeout,
  getStreamLifetimeTimeout,
  mergeAbortSignals,
  monitorStreamActivity,
  parseTimeout,
} from "../utils/timeout.js";
import { resolveRequestKind } from "../core/resolveRequestKind.js";
import {
  parseToolInput,
  resolveStepToolChoice,
  validateToolInput,
} from "../core/generateStepHelpers.js";
import {
  resolveToolExecutionRecords,
  toolCallsFromSummaries,
} from "../core/toolExecutionRecorder.js";
import {
  RUN_CORE_STREAM_DETAILS,
  collectRunEvents,
  streamResultToRunEvents,
} from "../core/runCore.js";
import { convertZodToJsonSchema } from "../utils/schemaConversion.js";
import { resolveToolChoice } from "../utils/toolChoice.js";
import { transformToolExecutions } from "../utils/transformationUtils.js";
import { withProviderRetry } from "../utils/providerRetry.js";
import { guardToolExecutor } from "../core/toolExecutionGuards.js";
import {
  deferredToolNames,
  resolveDeferredTool,
} from "../tools/toolDiscovery.js";
import {
  buildAPIError,
  buildBody,
  buildToolsForOpenAI,
  buildWireToolNameMaps,
  createDeferredAnalytics,
  ensureJsonWordInBody,
  estimateWireTokens,
  KEPT_REASONING,
  mapNeuroLinkToolChoice,
  messageBuilderToOpenAI,
  parseSSEStream,
  streamFailure,
  upstreamFailure,
  stringifyToolOutput,
  stripTrailingSlash,
  v3ResponseFormatToOpenAI,
  v3ToolChoiceToOpenAI,
  v3ToolsToOpenAI,
} from "./openaiChatCompletionsClient.js";
import {
  parseResponsesStream,
  readResponsesReply,
  toResponsesRequest,
  withResponsesTurn,
} from "./openaiResponsesTranslator.js";
import { createStreamChannel } from "../core/streamChannel.js";
import {
  createStreamStepFinishChunk,
  markTurnCommitted,
  carryTurnCommitted,
} from "../utils/lifecycleCallbacks.js";
import {
  currentAttemptRanTool,
  executorCountsOwnStart,
  noteToolExecutionStarted,
  TOOL_START_HOOK,
} from "../utils/turnAttempt.js";
import { getOutputBudgetFields } from "./rules/requestFields.js";
import { readWireUsage, splitIncludedPart } from "./rules/wireUsage.js";
import {
  CHAT_USAGE,
  TOOL_MESSAGE_OUTPUTS,
  runChatCompletionsStepLoop,
  toUnifiedFinishReason,
} from "./chatCompletionsStepLoop.js";
import {
  RERUN_FAILED_USAGE,
  PROVIDER_FORMAT_REJECTED,
  SCHEMA_FALLBACK_SENT,
  resolveAgainstSchemaSettled,
  resolveGenerateWireStructuredOutput,
  resolveStreamStructuredData,
} from "./chatCompletionsSchemaRecovery.js";
import { createChatCompletionsStepMiddleware } from "./chatCompletionsStepMiddleware.js";

/** Fields added to a classified error for `wrapGenerate` only, by error. */
const MIDDLEWARE_ONLY_FIELDS = new WeakMap<object, string[]>();

/**
 * Safety margin (tokens) when fitting `max_tokens` to a runtime-discovered
 * context window: the char-based input estimate and the backend's own prompt
 * framing differ by a few hundred tokens, so an exact fit would still 400.
 */
const WINDOW_FIT_MARGIN_TOKENS = getContextOverflowRefitMargin();

/** Logged when generate() is answered by the stream engine. */
const GENERATE_VIA_STREAM_ENGINE =
  "generate() answered by the stream engine (runCore)";

/**
 * Hidden key on a generate-wire stream's metadata holding the turn's tool
 * execution records, the ones generate()'s result is built from.
 * Read only by executeGenerateViaStreamEngine; spreads and JSON skip it.
 */
const GENERATE_TOOL_SUMMARIES: unique symbol = Symbol(
  "neurolink.generateWire.toolSummaries",
);

/**
 * An SSE step's aggregate in the JSON wire's response shape, so the code that
 * reads a completion (and a generate() middleware that reads its `body`) sees
 * one shape for both wires.
 */
function sseAsChatResponse(
  sse: OpenAICompatSSEResult,
): OpenAICompatChatResponseBody {
  return {
    ...(sse.id ? { id: sse.id } : {}),
    ...(sse.model ? { model: sse.model } : {}),
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: sse.text.length > 0 ? sse.text : null,
          ...(sse.reasoning ? { reasoning: sse.reasoning } : {}),
          ...(sse.toolCalls.size > 0
            ? {
                tool_calls: [...sse.toolCalls.values()].map((tc) => ({
                  id: tc.id,
                  type: "function" as const,
                  function: { name: tc.name, arguments: tc.argsBuffered },
                })),
              }
            : {}),
        },
        finish_reason: sse.finishReason ?? "stop",
      },
    ],
    ...(sse.usage ? { usage: sse.usage } : {}),
  };
}

/** Translation warnings already given: a tool loop sends the same body. */
const warnedResponsesWire = new Set<string>();

function warnResponsesWireOnce(warning: string): void {
  // Remembered only when it is shown: a later switch to debug still gets it.
  if (logger.shouldLog("warn") && !warnedResponsesWire.has(warning)) {
    warnedResponsesWire.add(warning);
    logger.warn(warning);
  }
}

/**
 * A final Chat Completions body in the form /responses takes, with a warning
 * naming the fields that have no equivalent there, once per combination, and
 * one when the output budget was raised to the smallest the API accepts.
 */
function toResponsesWire(
  body: OpenAICompatChatRequest,
  providerName: string,
): OpenAIResponsesRequest {
  const { body: wire, droppedFields } = toResponsesRequest(body);
  const target = `${providerName}/${body.model}`;
  if (droppedFields.length > 0) {
    warnResponsesWireOnce(
      `${target}: the Responses API has no equivalent for ${droppedFields.join(", ")}; not sent`,
    );
  }
  const budget = body.max_completion_tokens ?? body.max_tokens;
  const sentBudget = wire.max_output_tokens;
  if (budget !== undefined && sentBudget !== undefined && sentBudget > budget) {
    warnResponsesWireOnce(
      `${target}: the Responses API takes no output budget below ${sentBudget} tokens; a lower one was raised to it`,
    );
  }
  return wire;
}

/**
 * The messages of a request as they went on the wire, read back from the
 * text that was sent. The body's own array is the live conversation, which
 * may have been edited since.
 */
function messagesAsSent(
  sent: string,
  body: OpenAICompatChatRequest,
): OpenAICompatChatRequest["messages"] {
  const parsed: { messages?: unknown } = JSON.parse(sent);
  return Array.isArray(parsed.messages) ? parsed.messages : body.messages;
}

/**
 * The wire sampling fields buildBody sends that StreamOptions does not
 * declare (`seed`, `presencePenalty`, `frequencyPenalty`), read from options
 * a caller passed them through, in V3 form.
 */
function wireExtrasOf(
  options: StreamOptions,
): Pick<
  LanguageModelV3CallOptions,
  "seed" | "presencePenalty" | "frequencyPenalty"
> {
  const extras = options as {
    seed?: unknown;
    presencePenalty?: unknown;
    frequencyPenalty?: unknown;
  };
  return {
    ...(typeof extras["seed"] === "number" ? { seed: extras["seed"] } : {}),
    ...(typeof extras.presencePenalty === "number"
      ? { presencePenalty: extras.presencePenalty }
      : {}),
    ...(typeof extras.frequencyPenalty === "number"
      ? { frequencyPenalty: extras.frequencyPenalty }
      : {}),
  };
}

export abstract class OpenAIChatCompletionsProvider extends BaseProvider {
  protected config: { baseURL: string; apiKey: string };
  protected resolvedModel?: string;

  constructor(
    providerName: AIProviderName,
    modelName: string | undefined,
    sdk: unknown,
    config: { baseURL: string; apiKey: string },
  ) {
    super(modelName, providerName, sdk as NeuroLink | undefined);
    this.config = config;
  }

  // ===========================================================================
  // Abstract hooks (subclass MUST implement)
  // ===========================================================================

  protected abstract getProviderName(): AIProviderName;
  protected abstract getDefaultModel(): string;
  protected abstract formatProviderError(error: unknown): Error;

  // ===========================================================================
  // Optional overridable hooks
  // ===========================================================================

  /**
   * Model name to return when `getDefaultModel()` is empty AND
   * auto-discovery via `/models` finds nothing. Default "gpt-3.5-turbo".
   */
  protected getFallbackModelName(): string {
    return "gpt-3.5-turbo";
  }

  /**
   * Hardcoded model names returned from `getAvailableModels()` when the
   * remote `/models` endpoint can't be reached. Default empty.
   */
  /**
   * Feed the catalog's `fallbacks` to BaseProvider's invalid-model retry, so
   * a default the vendor has retired degrades to the next live model in the
   * entry instead of failing the call outright.
   */
  protected getModelFallbacks(): string[] {
    return this.getFallbackModels();
  }

  /**
   * `resolvedModel` memoizes the first id this provider resolved, and
   * getAISDKModel() builds its wire model from that memo rather than from
   * `modelName`. Leaving it stale here silently defeats the invalid-model
   * fallback: modelName advances to the next candidate while every request
   * still carries the retired id, so each retry fails for the same reason
   * the first attempt did.
   */
  protected refreshHandlersForModel(model: string): void {
    this.resolvedModel = model;
    super.refreshHandlersForModel(model);
  }

  protected getFallbackModels(): string[] {
    return [];
  }

  /**
   * Hook to mutate the `buildBody` options before the wire body is
   * constructed. Default identity. Override for model-specific quirks
   * (e.g. LiteLLM's Gemini 2.5 maxTokens skip).
   */
  protected adjustBuildBodyOptions(
    _modelId: string,
    opts: OpenAICompatBuildBodyArgs["options"],
  ): OpenAICompatBuildBodyArgs["options"] {
    return opts;
  }

  /**
   * Hook to adjust the OpenAI `response_format` after it's converted from the
   * V3 responseFormat (non-streaming `doGenerate` path). Default identity.
   * Override for providers that don't support a given format type — e.g.
   * DeepSeek rejects `response_format: { type: "json_schema" }` ("This
   * response_format type is unavailable now"); the `@ai-sdk/openai-compatible`
   * path this replaced declared `supportsStructuredOutputs: false`, which
   * downgraded `json_schema` to `json_object`. Subclasses replicate that here.
   */
  protected adjustResponseFormat(
    rf: OpenAICompatResponseFormat | undefined,
    _modelId: string,
  ): OpenAICompatResponseFormat | undefined {
    return rf;
  }

  /**
   * When true (default), `response_format` is NOT sent on requests that carry
   * tools. The generate loop sets responseFormat on EVERY step of a tool
   * loop, and generic/proxy backends (LiteLLM→vllm/GLM, openai-compatible, local
   * servers) may silently honor it over tool calling — answering with
   * final-shape JSON on step 1 instead of running the agentic loop. No error
   * is raised, so the runtime tools↔schema conflict detector cannot catch it.
   * The schema is still enforced post-hoc (`coerceJsonToSchema` runs against
   * the final text) — the same contract as the Gemini tools↔schema exclusion.
   * Mirrors the streaming path, which never sends response_format.
   *
   * Backends with first-party support for tools + json_schema in one request
   * (OpenAI, Azure OpenAI) override this to false.
   */
  protected suppressResponseFormatWithTools(): boolean {
    return true;
  }

  /**
   * When true, `doGenerate` puts `stream: true` on the wire and aggregates
   * the SSE stream into the SAME complete result the JSON wire returns —
   * callers still get one awaited result with structuredData coercion, tool
   * calls, finish reason and usage intact. Bytes then flow continuously, so
   * proxy/tunnel idle limits (e.g. Cloudflare's ~100s 524 on tunneled
   * gateways) cannot kill a slow completion, and the request timeout is
   * re-armed on every chunk (idle semantics) instead of capping total
   * duration. Default false: some OpenAI-compatible backends mishandle
   * `stream_options` or omit usage on streams, so each provider opts in
   * deliberately. LiteLLM overrides this to true.
   */
  protected useStreamingWireForGenerate(): boolean {
    return false;
  }

  /**
   * When true, an assistant turn's reasoning goes back to the vendor as
   * `reasoning_content` on every later request of the conversation. DeepSeek
   * documents this as required once tools are in play and answers 400
   * without it. Default false: strict OpenAI-compatible backends reject a
   * field they don't know. Read per request, never during construction.
   */
  protected replayReasoningContent(): boolean {
    return false;
  }

  /**
   * Hook to adjust the fully-built wire request body before it is sent, on
   * both the streaming and non-streaming paths. Default identity. Override for
   * provider/model quirks that can't be expressed through buildBody options —
   * e.g. Azure's newer reasoning deployments (o-series, gpt-5+) reject
   * `max_tokens` and require `max_completion_tokens`.
   */
  protected adjustRequestBody(
    body: OpenAICompatChatRequest,
    _modelId: string,
  ): OpenAICompatChatRequest {
    return body;
  }

  /**
   * Hook called when a request fails with HTTP 400. Return a modified body to
   * retry ONCE with it; return undefined (default) to propagate the error
   * unchanged. Applies on both the non-streaming doGenerate path and the
   * streaming path. NVIDIA NIM uses this to strip `chat_template` /
   * `chat_template_kwargs.reasoning_budget` when a model server rejects them,
   * restoring the pre-migration fetch-level retry behavior.
   */
  protected adjustBodyAfter400(
    _body: OpenAICompatChatRequest,
    _error: Error & { statusCode?: number; responseBody?: string },
  ): OpenAICompatChatRequest | undefined {
    return undefined;
  }

  /**
   * Fit the outgoing `max_tokens` to what the target deployment can actually
   * accept, using ONLY runtime-discovered limits — static table values are
   * guesses, and hard-enforcing a guess would falsely reject requests the
   * real deployment accepts:
   *
   *   effective = min(requested, discovered output ceiling,
   *                   discovered window − estimated input − margin)
   *
   * Returns the caller's value untouched when nothing was discovered, and
   * `undefined` when the caller sent nothing and no ceiling is known (the
   * wire then omits max_tokens and the backend applies its own default — no
   * invented numbers). Throws ContextBudgetExceededError when the estimated
   * input ALONE exceeds a discovered window: that request cannot succeed,
   * and failing fast with honest numbers beats a guaranteed provider 400
   * (plus any proxy-side fallback cascade) after a full round-trip.
   */
  protected resolveWireMaxTokens(
    modelId: string,
    requested: number | undefined,
    messages: ReadonlyArray<OpenAICompatChatMessage>,
    tools: OpenAICompatChatTool[] | undefined,
    replaysReasoning = false,
  ): number | undefined {
    const ceiling = getRuntimeOutputCeiling(this.providerName, modelId);
    let effective = requested;
    if (
      ceiling !== undefined &&
      (effective === undefined || effective > ceiling)
    ) {
      if (effective !== undefined) {
        logger.debug(
          `${this.providerName}: clamping max_tokens ${effective} to the advertised ${modelId} output ceiling ${ceiling}`,
        );
      }
      effective = ceiling;
    }
    const window = getRuntimeContextWindow(this.providerName, modelId);
    if (window !== undefined) {
      const estimatedInput = estimateWireTokens(
        messages,
        tools,
        this.providerName,
        replaysReasoning,
      );
      const fit = window - estimatedInput - WINDOW_FIT_MARGIN_TOKENS;
      if (fit <= 0) {
        throw new ContextBudgetExceededError(
          `Estimated input (${estimatedInput} tokens) alone exceeds the ` +
            `${this.providerName}/${modelId} context window advertised by ` +
            `the serving infrastructure (${window} tokens). Reduce the ` +
            `prompt/conversation size — no max_tokens value can make this ` +
            `request fit.`,
          {
            estimatedTokens: estimatedInput,
            availableTokens: Math.max(0, window - WINDOW_FIT_MARGIN_TOKENS),
            stagesUsed: [],
            breakdown: {},
          },
        );
      }
      if (effective !== undefined && effective > fit) {
        logger.warn(
          `${this.providerName}: max_tokens ${effective} cannot fit the ` +
            `${modelId} window (${window}) with ~${estimatedInput} input ` +
            `tokens — re-fitting to ${fit}`,
        );
        effective = fit;
      }
    }
    return effective;
  }

  /**
   * Learn from a provider context-overflow 400 and, when possible, produce a
   * corrected body for the one-shot retry slot. Two dynamic effects, zero
   * static data:
   *
   *  - the window stated in the error is registered with the runtime
   *    resolver, so every later budget check / compaction / max_tokens fit
   *    uses the backend's own number — self-healing even when a discovery
   *    endpoint (`/model/info`) is absent or unauthorized;
   *  - when the error also states the real input size (vllm/LiteLLM
   *    phrasing), its output budget is re-fit to `window − input − margin`
   *    and the request retried once. An explicit `max_completion_tokens`
   *    takes precedence over legacy `max_tokens`; a server-reported output
   *    budget is used only when the request carried neither field.
   *
   * Returns undefined when the error is not an overflow, or when no smaller
   * output budget can make the request fit (input alone too large) — the
   * original error then propagates unchanged. The retry never increases an
   * explicit caller budget and is normalized through the provider's wire
   * adjustment hook, including when the initial budget was server-defaulted.
   */
  private correctBodyAfterContextOverflow(
    body: OpenAICompatChatRequest,
    error: Error & { statusCode?: number; responseBody?: string },
  ): OpenAICompatChatRequest | undefined {
    if (!isContextOverflowError(error)) {
      return undefined;
    }
    const details =
      parseProviderOverflowDetails(error) ??
      parseProviderOverflowDetails(error.responseBody);
    if (!details || details.budgetTokens <= 0) {
      return undefined;
    }
    registerRuntimeContextWindow(
      this.providerName,
      body.model,
      details.budgetTokens,
    );
    const budgetFields = getOutputBudgetFields("openai-chat");
    const fields: Record<string, unknown> = body;
    const budgetField =
      typeof fields[budgetFields.maxCompletionTokens] === "number"
        ? budgetFields.maxCompletionTokens
        : budgetFields.maxTokens;
    // A parsed output count is only a fallback for server-defaulted output;
    // it must not override an explicit cap in either supported dialect.
    const currentBudget = fields[budgetField];
    const previousMaxTokens =
      typeof currentBudget === "number"
        ? currentBudget
        : details.requestedOutputTokens;
    if (previousMaxTokens === undefined || details.actualTokens <= 0) {
      return undefined;
    }
    const refit =
      details.budgetTokens - details.actualTokens - WINDOW_FIT_MARGIN_TOKENS;
    if (refit <= 0 || refit >= previousMaxTokens) {
      return undefined;
    }
    logger.warn(
      `${this.providerName}: ${body.model} rejected the request as over-window — retrying once with ${budgetField} re-fit from the provider's own numbers`,
      {
        window: details.budgetTokens,
        inputTokens: details.actualTokens,
        previousMaxTokens,
        refitMaxTokens: refit,
      },
    );
    const {
      [budgetFields.maxTokens]: _legacyBudget,
      [budgetFields.maxCompletionTokens]: _completionBudget,
      ...withoutOutputBudget
    } = fields;
    return this.adjustRequestBody(
      {
        ...withoutOutputBudget,
        [budgetField]: refit,
      } as OpenAICompatChatRequest,
      body.model,
    );
  }

  /**
   * Hook called once at the start of every `executeStream` invocation.
   * Return lifecycle listeners (onUsage / onFinish) to receive deferred
   * analytics events as the stream progresses. Default returns undefined
   * (no extra wiring). LiteLLM uses this for the OTel span wrap with cost.
   */
  protected onStreamStart(
    _modelId: string,
  ): OpenAICompatStreamLifecycleListeners | undefined {
    return undefined;
  }

  /**
   * Returns true if `resolveModelName` should fall back to fetching
   * `getAvailableModels()` and picking the first one when no explicit
   * model is configured. Default true. Subclasses with a non-empty
   * `getDefaultModel()` will never hit this branch anyway.
   */
  protected shouldAutoDiscoverModel(): boolean {
    return true;
  }

  /**
   * Builds the chat-completions request URL for a model. Default is
   * `${baseURL}/chat/completions`. Override for providers with a different
   * routing scheme (e.g. Azure's deployment-based path + api-version query).
   */
  protected getChatCompletionsURL(_modelId: string): string {
    return `${stripTrailingSlash(this.config.baseURL)}/chat/completions`;
  }

  /**
   * Auth headers merged into every request. Default is a Bearer token.
   * Override for providers that authenticate differently (e.g. Azure, which
   * uses an `api-key` header instead of `Authorization: Bearer`).
   */
  protected getAuthHeaders(): Record<string, string> {
    return authHeaders("openai-compatible", this.config.apiKey);
  }

  // ===========================================================================
  // Public/protected concrete methods (shared by all subclasses)
  // ===========================================================================

  /**
   * Health-check hook — part of the documented public provider contract
   * (`docs/provider-integration/00-architecture.md`). Default returns true
   * when an apiKey is configured; local providers (LM Studio, llama.cpp)
   * override this to probe the server's `/models` endpoint.
   */
  async validateConfiguration(): Promise<boolean> {
    return (
      typeof this.config.apiKey === "string" &&
      this.config.apiKey.trim().length > 0
    );
  }

  /**
   * Shared local-runtime reachability probe: GET `${baseURL}/models` with a
   * short timeout, requiring at least one model entry with a non-empty id.
   * Local providers (Ollama, LM Studio, llama.cpp) call this from their own
   * validateConfiguration() override instead of relying on the base class's
   * "apiKey is a non-empty string" default, which can't detect an
   * unreachable local server.
   */
  protected async probeModelsEndpoint(
    headers: Record<string, string> = {},
  ): Promise<boolean> {
    try {
      const url = `${stripTrailingSlash(this.config.baseURL)}/models`;
      const proxyFetch = createProxyFetch();
      const response = await proxyFetch(url, {
        headers: { ...headers, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        return false;
      }
      const data = (await response
        .json()
        .catch(() => null)) as ModelsResponse | null;
      return Boolean(
        data?.data?.some(
          (m) => typeof m?.id === "string" && m.id.trim().length > 0,
        ),
      );
    } catch (error) {
      logger.debug(`[${this.constructor.name}] probeModelsEndpoint failed`, {
        baseURL: redactUrlCredentials(this.config.baseURL),
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Snapshot of the provider's resolved configuration — part of the documented
   * public provider contract (`docs/provider-integration/00-architecture.md`).
   * Subclasses inherit this; override only to expose extra fields.
   */
  getConfiguration() {
    return {
      provider: this.providerName,
      model: this.modelName,
      defaultModel: this.getDefaultModel(),
      baseURL: this.config.baseURL,
    };
  }

  /**
   * The /responses address for a request that must use that API instead of
   * Chat Completions; undefined keeps it on Chat Completions.
   */
  protected responsesURL(
    _body: OpenAICompatChatRequest,
    _modelId: string,
  ): string | undefined {
    return undefined;
  }

  /**
   * Whether a request with these tools sends the reasoning items the history
   * carries, which only /responses does. The context estimates ask this.
   */
  protected replaysCarriedReasoning(
    modelId: string,
    tools: OpenAICompatChatTool[] | undefined,
  ): boolean {
    const probe = { model: modelId, messages: [], tools };
    return this.responsesURL(probe, modelId) !== undefined;
  }

  /**
   * Returns a minimal V3-shaped model used by BaseProvider's `generate()`
   * non-streaming path. Driven by the parent's `generateText`. The
   * streaming path bypasses this entirely.
   */
  protected async getAISDKModel(): Promise<LanguageModel> {
    const modelId = await this.resolveModelName();
    // buildDelegatingModel returns `unknown`, so this is a single
    // unknown-to-target assertion.
    return this.buildDelegatingModel(modelId) as LanguageModel;
  }

  protected async resolveModelName(): Promise<string> {
    if (this.resolvedModel) {
      return this.resolvedModel;
    }
    const explicit = this.modelName || this.getDefaultModel();
    if (explicit && explicit.trim() !== "") {
      this.resolvedModel = explicit;
      if (this.modelName !== explicit) {
        this.refreshHandlersForModel(explicit);
      }
      return explicit;
    }
    if (this.shouldAutoDiscoverModel()) {
      try {
        const available = await this.getAvailableModels();
        if (available.length > 0) {
          this.resolvedModel = available[0];
          this.refreshHandlersForModel(available[0]);
          logger.info(
            `🔍 Auto-discovered model: ${available[0]} from ${available.length} available models`,
          );
          return available[0];
        }
      } catch (err) {
        logger.warn("Model auto-discovery failed, using fallback:", err);
      }
      // Auto-discovery was attempted but yielded no model (local server/model
      // not up yet, transient probe failure, …). Use the fallback for THIS
      // call but persist NOTHING — not `resolvedModel`, and not `this.modelName`
      // either. `refreshHandlersForModel()` sets `this.modelName = model`, which
      // the explicit branch above would then memoize on the next call, pinning
      // the instance to the fallback and defeating the retry. Returning the
      // bare fallback (it is still used as the wire `modelId`) lets a later
      // call re-probe once the server/model becomes available — matching the
      // pre-migration local providers.
      return this.getFallbackModelName();
    }
    // No auto-discovery for this provider — the fallback is stable, so memoize
    // it (and refresh handlers so telemetry/pricing reflect the resolved name).
    const fallback = this.getFallbackModelName();
    this.resolvedModel = fallback;
    this.refreshHandlersForModel(fallback);
    return fallback;
  }

  private buildDelegatingModel(modelId: string): unknown {
    const url = this.getChatCompletionsURL(modelId);
    const fetchImpl = createProxyFetch();
    const getAuthHeaders = this.getAuthHeaders.bind(this);
    const providerName = this.providerName;
    const adjustBuildBodyOptions = this.adjustBuildBodyOptions.bind(this);
    const adjustResponseFormat = this.adjustResponseFormat.bind(this);
    const adjustRequestBody = this.adjustRequestBody.bind(this);
    const adjustBodyAfter400 = this.adjustBodyAfter400.bind(this);
    const correctBodyAfterContextOverflow =
      this.correctBodyAfterContextOverflow.bind(this);
    const resolveWireMaxTokens = this.resolveWireMaxTokens.bind(this);
    const suppressResponseFormatWithTools =
      this.suppressResponseFormatWithTools.bind(this);
    const useStreamingWireForGenerate =
      this.useStreamingWireForGenerate.bind(this);
    const replayReasoningContent = this.replayReasoningContent.bind(this);
    const responsesURL = this.responsesURL.bind(this);
    const replaysCarriedReasoning = this.replaysCarriedReasoning.bind(this);
    const getTimeoutForOptions = (
      opts: Record<string, unknown> | undefined,
    ): number => this.getTimeout((opts ?? {}) as never);

    const model = {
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
          presencePenalty?: number;
          frequencyPenalty?: number;
          seed?: number;
          stopSequences?: string[];
          tools?: OpenAICompatV3CallTools;
          toolChoice?: OpenAICompatV3CallToolChoice;
          responseFormat?: {
            type: "text" | "json";
            schema?: Record<string, unknown>;
            name?: string;
            description?: string;
          };
        } & Record<string, unknown>,
      ) => {
        // Wire-name mapping: only materializes when at least one tool name
        // is outside the OpenAI-compatible alphabet (see
        // buildWireToolNameMaps) — the common all-valid case is a no-op.
        const wireNameMaps = buildWireToolNameMaps(
          (options.tools ?? [])
            .filter((t) => t.type === "function")
            .map((t) => t.name),
        );
        const baseMessages = messageBuilderToOpenAI(
          options.prompt as OpenAICompatMessage[],
          wireNameMaps?.toWire,
          replayReasoningContent(),
        );
        const hasTools =
          Array.isArray(options.tools) && options.tools.length > 0;
        const responseFormat =
          options.responseFormat &&
          !(hasTools && suppressResponseFormatWithTools())
            ? adjustResponseFormat(
                v3ResponseFormatToOpenAI(options.responseFormat),
                modelId,
              )
            : undefined;
        // ensureJsonWordInBody runs LAST — on the body after adjustRequestBody —
        // so the json_object word guard reflects whatever a subclass left on
        // the wire (it may rewrite response_format/messages), not an
        // intermediate state.
        const wireTools = v3ToolsToOpenAI(options.tools, wireNameMaps?.toWire);
        // Fit max_tokens to the runtime-discovered output ceiling and
        // context window (no-op when nothing was discovered).
        const wireMaxTokens = resolveWireMaxTokens(
          modelId,
          options.maxOutputTokens,
          baseMessages,
          wireTools,
          replaysCarriedReasoning(modelId, wireTools),
        );
        // SSE wire for generate (opt-in per provider): stream on the wire,
        // aggregate below into the same complete response the JSON wire
        // yields. See useStreamingWireForGenerate.
        const sseWire = useStreamingWireForGenerate();
        const body = ensureJsonWordInBody(
          adjustRequestBody(
            buildBody({
              modelId,
              messages: baseMessages,
              options: adjustBuildBodyOptions(modelId, {
                maxTokens: wireMaxTokens,
                temperature: options.temperature,
                topP: options.topP,
                presencePenalty: options.presencePenalty,
                frequencyPenalty: options.frequencyPenalty,
                seed: options.seed,
                stopSequences: options.stopSequences,
              }),
              tools: wireTools,
              ...(options.toolChoice
                ? {
                    toolChoice: v3ToolChoiceToOpenAI(
                      options.toolChoice,
                      wireNameMaps?.toWire,
                    ),
                  }
                : {}),
              streaming: sseWire,
              ...(responseFormat ? { responseFormat } : {}),
            }),
            modelId,
          ),
        );
        // Per-step timeout: the AI-SDK V3 call options never carry `timeout`,
        // so resolving from them always returned the provider default — a
        // caller's explicit `timeout: "15m"` bounded the outer loop but each
        // step request stayed capped at the default (litellm: 5m). The
        // orchestrator forwards the caller's resolved timeout via
        // providerOptions.neurolink.timeoutMs; prefer it when present.
        const nlStepTimeoutMs = (
          options.providerOptions as
            | { neurolink?: { timeoutMs?: number } }
            | undefined
        )?.neurolink?.timeoutMs;
        const stepTimeout =
          typeof nlStepTimeoutMs === "number"
            ? nlStepTimeoutMs
            : getTimeoutForOptions(options);
        const timeoutController = createTimeoutController(
          stepTimeout,
          providerName,
          "generate",
        );
        // On the SSE wire the controller above is an IDLE timer (every chunk
        // re-arms it), so it cannot bound a stream that keeps sending bytes.
        // This second, never-reset controller is the step's absolute
        // wall-clock ceiling.
        const stepCapController = sseWire
          ? createTimeoutController(
              getStepHardCapTimeout(stepTimeout),
              providerName,
              "generate",
            )
          : null;
        // Scoped composition: a plain AbortSignal.any per step accumulates
        // registrations on the long-lived generate-call signal for the whole
        // turn (MaxListenersExceededWarning at 10+ steps); dispose() detaches
        // this step's listeners the moment the request settles.
        const { signal: composedSignal, dispose: disposeComposedSignal } =
          composeAbortSignalsScoped(
            options.abortSignal,
            stepCapController
              ? mergeAbortSignals([
                  timeoutController?.controller.signal,
                  stepCapController.controller.signal,
                ]).signal
              : timeoutController?.controller.signal,
          );
        let json: OpenAICompatChatResponseBody;
        // Whether the response we end up consuming is SSE. Starts as the
        // provider's wire preference; the 400 fallback below can flip it
        // when a backend rejects `stream`/`stream_options` outright.
        let wireIsStreaming = sseWire;
        // A 400 retry replaces the body; `request.body` reports the one sent.
        let sentBody = body;
        const responses = responsesURL(body, modelId);
        const target = responses ?? url;
        const serialize = (chat: OpenAICompatChatRequest): string =>
          JSON.stringify(
            responses ? toResponsesWire(chat, providerName) : chat,
          );
        try {
          let res = await fetchImpl(target, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...getAuthHeaders(),
            },
            body: serialize(body),
            ...(composedSignal ? { signal: composedSignal } : {}),
          });
          if (!res.ok) {
            const apiErr = await buildAPIError(target, body, res);
            // One-shot 400 retry. The overflow corrector runs first (it re-fits
            // max_tokens from the provider's own numbers); its output then feeds a
            // subclass hook that may strip a rejected field (NIM's chat_template), so a
            // body that needs both fixes gets both. The retry runs under the SAME
            // timeout controller, so the configured timeout caps the overall call.
            const typedErr = apiErr as Error & {
              statusCode?: number;
              responseBody?: string;
            };
            let retryBody =
              res.status === 400
                ? (() => {
                    const overflowCorrected = correctBodyAfterContextOverflow(
                      body,
                      typedErr,
                    );
                    return (
                      adjustBodyAfter400(overflowCorrected ?? body, typedErr) ??
                      overflowCorrected
                    );
                  })()
                : undefined;
            // SSE-wire net: a backend that rejects streaming itself (the 400
            // names `stream`/`stream_options`) gets ONE retry on the plain
            // JSON wire. Gated on the error text so a genuine bad request
            // isn't replayed just to fail identically a second time.
            if (
              !retryBody &&
              sseWire &&
              res.status === 400 &&
              /stream/i.test(typedErr.responseBody ?? "")
            ) {
              const {
                stream: _stream,
                stream_options: _streamOptions,
                ...jsonWireBody
              } = body;
              retryBody = jsonWireBody;
              wireIsStreaming = false;
            }
            if (!retryBody) {
              throw apiErr;
            }
            sentBody = retryBody;
            res = await fetchImpl(target, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...getAuthHeaders(),
              },
              body: serialize(retryBody),
              ...(composedSignal ? { signal: composedSignal } : {}),
            });
            if (!res.ok) {
              throw await buildAPIError(target, retryBody, res);
            }
          }
          // Body read stays INSIDE the timeout window: it previously ran
          // after cleanup(), so a response whose headers arrived but whose
          // body stalled mid-transfer was bounded by nothing but the caller's
          // outer wall-clock.
          if (wireIsStreaming) {
            if (!res.body) {
              throw new Error(
                `${providerName}: streaming generate response had no body`,
              );
            }
            // Idle-timeout semantics: every raw chunk re-arms the timeout,
            // so the configured window bounds silence, not total duration —
            // the whole point of the SSE wire is that a slow-but-alive
            // completion keeps the connection (and the timer) fed. Total
            // duration is bounded separately by `stepCapController`.
            const monitored = timeoutController
              ? monitorStreamActivity(res.body, timeoutController.reset)
              : res.body;
            const sse = await (
              responses ? parseResponsesStream : parseSSEStream
            )(monitored, () => {});
            // Re-shape the aggregate into the JSON-wire response so every
            // line below this point (content parts, finish-reason mapping,
            // usage clamping, response metadata) is shared verbatim between
            // the two wires and cannot drift.
            json = sseAsChatResponse(sse);
          } else if (responses) {
            json = sseAsChatResponse(
              readResponsesReply((await res.json()) as OpenAIResponsesReply),
            );
          } else {
            json = (await res.json()) as OpenAICompatChatResponseBody;
          }
        } finally {
          timeoutController?.cleanup();
          stepCapController?.cleanup();
          disposeComposedSignal();
        }
        const choice = json.choices?.[0];
        const text =
          (typeof choice?.message?.content === "string"
            ? choice.message.content
            : "") ?? "";
        const content: Array<{ type: string } & Record<string, unknown>> = [];
        // Reasoner-model output (DeepSeek `reasoning_content`, gateway
        // `reasoning`) becomes a V3 reasoning part ahead of the text part —
        // the native generate loop joins those parts into `result.reasoning`.
        // `||` so an empty-string reasoning_content falls through to a
        // non-empty `reasoning` field instead of shadowing it.
        const reasoningText =
          choice?.message?.reasoning_content || choice?.message?.reasoning;
        if (typeof reasoningText === "string" && reasoningText.length > 0) {
          content.push({ type: "reasoning", text: reasoningText });
        }
        if (text.length > 0) {
          content.push({ type: "text", text });
        }
        for (const tc of choice?.message?.tool_calls ?? []) {
          content.push({
            type: "tool-call",
            toolCallId: tc.id,
            // Reverse-map wire names so tool lookup/execution and results
            // reported to the caller use the registered names.
            toolName:
              wireNameMaps?.fromWire.get(tc.function.name) ?? tc.function.name,
            input: tc.function.arguments ?? "",
          });
        }
        const rawFinish = choice?.finish_reason;
        const unified = toUnifiedFinishReason(rawFinish);
        const counts = readWireUsage(CHAT_USAGE, json.usage);
        const cachedSplit = splitIncludedPart(counts.input, counts.cacheRead);
        const reasoningSplit = splitIncludedPart(
          counts.output,
          counts.reasoning,
        );
        return {
          content,
          finishReason: { unified, raw: rawFinish ?? "stop" },
          usage: {
            inputTokens: {
              total: counts.input,
              // cached_tokens is a subset of prompt_tokens: noCache is the
              // remainder, and cacheRead is clamped to the prompt total.
              noCache: cachedSplit.rest,
              cacheRead: cachedSplit.part,
              // OpenAI-style APIs do not report cache writes.
              cacheWrite: undefined,
            },
            outputTokens: {
              total: counts.output,
              text: reasoningSplit.rest,
              // Clamped to completion_tokens, as the stream path reports it:
              // a gateway can send a reasoning count above the output total.
              reasoning: reasoningSplit.part,
            },
          },
          warnings: [],
          request: {
            body: responses
              ? toResponsesWire(sentBody, providerName)
              : sentBody,
          },
          response: {
            ...(json.id ? { id: json.id } : {}),
            ...(json.model ? { modelId: json.model } : {}),
            headers: {},
            body: json,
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
    // A failure of a request that asked for a JSON format is the provider's.
    return {
      ...model,
      doGenerate: (...args: Parameters<typeof model.doGenerate>) =>
        model.doGenerate(...args).catch((error: unknown) => {
          if (
            typeof error === "object" &&
            error !== null &&
            args[0].responseFormat?.type === "json"
          ) {
            PROVIDER_FORMAT_REJECTED.add(error);
          }
          throw error;
        }),
    };
  }

  /**
   * Streaming path — drives the chat-completions endpoint directly. No
   * streamText, no AI SDK orchestrator. Tool calls, multi-step loops,
   * telemetry, abort handling all inline.
   */
  /**
   * generate(): this base's stream engine, collected.
   *
   * The engine runs on generate()'s own wire (`stepWire: "generate"`):
   * non-streaming requests unless a provider opts into SSE
   * (`useStreamingWireForGenerate()`), generate()'s per-step budget, its
   * middleware through `wrapGenerate`, and its schema recovery. Everything
   * around the engine (the NeuroLink pipeline, the invalid-model fallback,
   * the turn budget) is composed here, as the native generate loop this
   * replaced had it, so a caller gets the same result.
   */
  override async generate(
    optionsOrPrompt: TextGenerationOptions | string,
    analysisSchema?: ValidationSchema,
  ): Promise<EnhancedGenerateResult | null> {
    await this.ensureModelLimits();
    const options = this.normalizeTextOptions(optionsOrPrompt);
    if (resolveRequestKind(options, this.modelName) !== "text") {
      return super.generate(options, analysisSchema);
    }
    this.validateOptions(options);
    const mergedTools = await this.getToolsForStream(options);
    // Reuse BaseProvider's invalid-model fallback. Overriding generate() skips
    // it otherwise, and a retired default stops degrading to the next live
    // model in the catalog entry.
    const callerOwnsFallback =
      "disableInternalFallback" in options &&
      options.disableInternalFallback === true;
    // This override bypasses BaseProvider.executeGeneration, so the turn
    // budget has to be composed here or it stops existing for this provider.
    return this.runGenerateWithModelFallback(
      () =>
        this.withTurnTimeout(
          { ...options, tools: mergedTools },
          this.getDescriptorGenerateMs(),
          (timedOptions) =>
            this.executeGenerateViaStreamEngine(
              timedOptions,
              options.abortSignal,
            ),
        ),
      callerOwnsFallback,
      options,
    );
  }

  /**
   * generate() answered by collecting this base's stream engine. Its events
   * are collected into the result the native generate loop built, from the
   * same tool records, and closed out through finalizeNativeGenerate.
   */
  private async executeGenerateViaStreamEngine(
    options: TextGenerationOptions,
    callerAbortSignal?: AbortSignal,
  ): Promise<EnhancedGenerateResult> {
    const startTime = Date.now();
    logger.debug(`[${this.providerName}] ${GENERATE_VIA_STREAM_ENGINE}`, {
      provider: this.providerName,
    });
    // The resolved model id generate() has always reported, not the dated
    // one a server may echo.
    const modelId = await this.resolveModelName();
    let streamed: StreamResult;
    let collected: Awaited<ReturnType<typeof collectRunEvents>>;
    try {
      // A caller of the provider's own generate() may pass only `prompt`, or
      // `prompt` with an `input` that carries attachments but no text. The
      // stream options carry the text in `input`; the text is the one the
      // generate path's message builder used (`prompt`, else `input.text`),
      // and the attachments stay.
      const given = (options as { input?: StreamOptions["input"] }).input;
      const input: StreamOptions["input"] = {
        ...(given ?? {}),
        text: options.prompt || given?.text || "",
      };
      streamed = await this.executeStream({
        ...(options as StreamOptions),
        input,
        stepWire: "generate",
        ...(callerAbortSignal ? { callerAbortSignal } : {}),
      });
      collected = await collectRunEvents(
        streamResultToRunEvents(
          streamed,
          (options as { requestId?: string }).requestId ?? "",
        ),
      );
    } catch (error) {
      // Classified through handleProviderError, as generate() always has
      // (it marks what it has classified, so an error the engine already
      // classified passes through unchanged). A committed turn stays
      // committed through the classification.
      const classified = this.handleProviderError(error);
      // The vendor's body and the raw error were for `wrapGenerate` only.
      for (const key of MIDDLEWARE_ONLY_FIELDS.get(classified as object) ??
        []) {
        Reflect.deleteProperty(classified as object, key);
      }
      throw carryTurnCommitted(error, classified);
    }
    const summaries: ToolExecutionSummaryInternal[] =
      (streamed.metadata
        ? (Reflect.get(streamed.metadata, GENERATE_TOOL_SUMMARIES) as
            | ToolExecutionSummaryInternal[]
            | undefined)
        : undefined) ?? [];
    // The usage fields generate() has always reported, and no others: the
    // stream's analytics carry extras (cache savings) generate() never
    // returned.
    const settled = collected.usage;
    const usage: TokenUsage | undefined = settled
      ? {
          input: settled.input,
          output: settled.output,
          // Built from the components, as the native generate path always
          // did: `input` is the uncached figure, so cache tokens are added
          // back, and a gateway's own total_tokens (which can omit them) is
          // not trusted. Reasoning is part of `output`, never added twice.
          total:
            settled.input +
            settled.output +
            (settled.cacheReadTokens ?? 0) +
            (settled.cacheCreationTokens ?? 0),
          ...(settled.cacheReadTokens
            ? { cacheReadTokens: settled.cacheReadTokens }
            : {}),
          ...(settled.cacheCreationTokens
            ? { cacheCreationTokens: settled.cacheCreationTokens }
            : {}),
          ...(settled.reasoning ? { reasoning: settled.reasoning } : {}),
        }
      : undefined;
    const enhanced: EnhancedGenerateResult = {
      content: collected.content,
      provider: this.providerName,
      model: modelId,
      finishReason: collected.finishReason,
      ...(collected.rawFinishReason
        ? { rawFinishReason: collected.rawFinishReason }
        : {}),
      ...(collected.stopReason ? { stopReason: collected.stopReason } : {}),
      ...(collected.stepsUsed !== undefined
        ? { stepsUsed: collected.stepsUsed }
        : {}),
      usage: usage ?? { input: 0, output: 0, total: 0 },
      responseTime: Date.now() - startTime,
      ...(collected.reasoning ? { reasoning: collected.reasoning } : {}),
      ...(usage?.reasoning ? { reasoningTokens: usage.reasoning } : {}),
      // The accepted object, kept as its own property even when it is `null`.
      ...(collected.hasObject
        ? { structuredData: collected.structuredData }
        : {}),
      // generate() lists the tools that ran to completion, as its native loop
      // did: a rejected or failed call is in toolCalls, not here.
      toolsUsed: summaries
        .filter((s) => s.error === undefined)
        .map((s) => s.toolName),
      toolCalls: toolCallsFromSummaries(summaries),
      toolExecutions: resolveToolExecutionRecords(
        options,
        transformToolExecutions(summaries),
      ),
      // toolsUsed counts every attempted call; this flag says a tool RAN.
      enhancedWithTools: summaries.some((s) => s.error === undefined),
    };
    return this.finalizeNativeGenerate(enhanced, options, startTime, summaries);
  }

  private resolveStreamStructuredData(
    args: Parameters<typeof resolveStreamStructuredData>[1],
  ) {
    return resolveStreamStructuredData(this.schemaRecoveryHost(), args);
  }

  private resolveGenerateWireStructuredOutput(
    args: Parameters<typeof resolveGenerateWireStructuredOutput>[1],
  ) {
    return resolveGenerateWireStructuredOutput(this.schemaRecoveryHost(), args);
  }

  /** What the structured-output recovery needs from this provider. */
  private schemaRecoveryHost(): Parameters<
    typeof resolveStreamStructuredData
  >[0] {
    return {
      providerName: this.providerName,
      modelWithMiddleware: async (options, around) => {
        const base = await this.getAISDKModel();
        return this.applyMiddlewareToModel(
          around && typeof base !== "string"
            ? around(base as LanguageModelV3)
            : base,
          options,
        );
      },
    };
  }

  protected async executeStream(
    options: StreamOptions,
    _analysisSchema?: ZodUnknownSchema | Schema<unknown>,
  ): Promise<StreamResult> {
    // generate() validated its own options (audio with no text is valid
    // there); only a stream() call needs the stream's text check.
    if (options.stepWire !== "generate") {
      this.validateStreamOptions(options);
    }

    const startTime = Date.now();
    // generate() answered through this engine keeps generate()'s whole-turn
    // budget, a fixed deadline: its JSON steps send no chunks, so the stream's
    // idle timer would otherwise bound the whole turn. The per-step timers
    // still apply inside it. stream() keeps its resettable idle timer.
    const generateTurnMs =
      options.stepWire === "generate"
        ? this.resolveGenerateTurnTimeoutMs(options)
        : undefined;
    const timeoutController = createTimeoutController(
      generateTurnMs ?? this.getTimeout(options, "stream"),
      this.providerName,
      generateTurnMs !== undefined ? "generate" : "stream",
    );
    const lifetimeController = createTimeoutController(
      getStreamLifetimeTimeout(options.turnTimeoutMs),
      this.providerName,
      "stream",
    );
    const cleanupTimeouts = () => {
      timeoutController?.cleanup();
      lifetimeController?.cleanup();
    };
    // Consumer-driven abort: fires when the async iterator is closed early
    // (caller breaks out of `for await`). Without this the background
    // `loopPromise` keeps reading SSE and running tools indefinitely.
    const consumerAbortController = new AbortController();
    const abortSignal = mergeAbortSignals([
      options.abortSignal,
      timeoutController?.controller.signal,
      lifetimeController?.controller.signal,
      consumerAbortController.signal,
    ]).signal;

    let modelId: string;
    let toolsRecord: Record<string, Tool>;
    let wireNameMaps: ReturnType<typeof buildWireToolNameMaps>;
    let openAITools: OpenAICompatChatTool[] | undefined;
    // The turn's tool choice in NeuroLink shape; translated to the wire per
    // step (see stepToolChoice below) so a forced choice can lapse after
    // `toolChoiceSteps` instead of compelling a tool call on every step.
    let turnToolChoice: unknown;
    // The prompt is kept in its pre-wire shape. Model middleware transforms
    // `params.prompt`, and the conversion to the chat-completions wire format
    // has to happen AFTER that or the transform would be discarded.
    let promptMessages: OpenAICompatMessage[];
    try {
      modelId = await this.resolveModelName();
      const shouldUseTools = !options.disableTools && this.supportsTools();
      // The merged record is the discovery hot record and is never copied
      // here.
      toolsRecord = shouldUseTools
        ? (options.tools as Record<string, Tool>) || (await this.getAllTools())
        : {};
      // Wire-name mapping: only materializes when a registered tool name is
      // outside the OpenAI-compatible alphabet (see buildWireToolNameMaps).
      wireNameMaps = shouldUseTools
        ? buildWireToolNameMaps(
            Object.keys(toolsRecord),
            // Not the ones search_tools has already put in the record.
            new Set(
              [...deferredToolNames(toolsRecord)].filter(
                (name) => !(name in toolsRecord),
              ),
            ),
          )
        : undefined;
      openAITools = shouldUseTools
        ? buildToolsForOpenAI(toolsRecord, wireNameMaps?.toWire)
        : undefined;
      turnToolChoice = resolveToolChoice(options, toolsRecord, shouldUseTools);

      promptMessages = (await this.buildMessagesForStream(
        options,
      )) as OpenAICompatMessage[];
    } catch (setupErr) {
      cleanupTimeouts();
      throw setupErr;
    }

    // Structured output rides `response_format`, mirroring the generate
    // path's policy (see suppressResponseFormatWithTools) — the streaming
    // path previously never sent it AT ALL, regardless of tools, so
    // `structuredData` was never available to a streaming caller in any
    // case. Computed once, up front, exactly like the generate path: mid-turn
    // tool hydration (tools.discovery) does not retroactively change whether
    // this turn asked for JSON.
    const schemaJson = options.schema
      ? (convertZodToJsonSchema(options.schema as ZodUnknownSchema) as Record<
          string,
          unknown
        >)
      : undefined;
    const hasToolsForStream = !!openAITools && openAITools.length > 0;
    const responseFormatSuppressed =
      schemaJson !== undefined &&
      hasToolsForStream &&
      this.suppressResponseFormatWithTools();
    // The wire format for the schema, whether or not this turn sends it: a
    // tool-free re-ask sends it even when tools suppressed it on the turn.
    const schemaResponseFormat: OpenAICompatResponseFormat | undefined =
      schemaJson
        ? this.adjustResponseFormat(
            v3ResponseFormatToOpenAI({ type: "json", schema: schemaJson }),
            modelId,
          )
        : undefined;
    const responseFormat: OpenAICompatResponseFormat | undefined =
      responseFormatSuppressed ? undefined : schemaResponseFormat;

    const url = this.getChatCompletionsURL(modelId);
    const fetchImpl = createProxyFetch();

    const maxSteps = options.maxSteps || DEFAULT_MAX_STEPS;

    const toolsUsed: string[] = [];
    const toolExecutionSummaries: ToolExecutionSummaryInternal[] = [];

    const { usagePromise, finishPromise, resolveUsage, resolveFinish } =
      createDeferredAnalytics();
    const channel = createStreamChannel<OpenAICompatStreamChunk>();

    // Per-provider lifecycle hook (e.g. OTel span wrap for LiteLLM).
    const lifecycle = this.onStreamStart(modelId);

    // Model middleware, once per step on both paths: the middleware wraps a
    // model whose `doStream` runs ONE step of the loop below, so
    // `transformParams` sees each step's prompt in the pre-wire shape and
    // `wrapStream` each step's stream. generate()'s `onFinish` fires per step;
    // stream()'s fires once, for the turn, from BaseProvider.
    //
    // Honoured on the way back in, for that step only: `prompt`,
    // `maxOutputTokens`, `temperature`, `topP` and `stopSequences`; on
    // generate()'s wire also `tools` and `responseFormat`. stream() sends the
    // `tools` and `toolChoice` edits of layers that opted in to schemaResend
    // replay, and warns on any other. The tools are added per step,
    // below, as a copy for the middleware.
    const v3Sampling: Omit<LanguageModelV3CallOptions, "prompt"> = {
      ...(options.maxTokens !== undefined
        ? { maxOutputTokens: options.maxTokens }
        : {}),
      ...(options.temperature !== undefined
        ? { temperature: options.temperature }
        : {}),
      ...(options.topP !== undefined ? { topP: options.topP } : {}),
      ...(options.stopSequences && options.stopSequences.length > 0
        ? { stopSequences: options.stopSequences }
        : {}),
      // Not StreamOptions fields, but buildBody sends them when present, so
      // a caller's value (passed through) is shown and a middleware's edit
      // is forwarded, as the native generate path did.
      ...wireExtrasOf(options),
    };

    // Cell-3 identity fix: the last model id the SERVER actually echoed on
    // the wire (via `onModelObserved`, see `runStreamLoop`), distinct from
    // the pre-call resolved/requested `modelId` below. Stays undefined for
    // backends that never echo `model` on a chunk, in which case the
    // `result.model` getter falls back to `modelId` — unchanged behavior.
    let observedServerModel: string | undefined;
    const providerNameForLoop = this.providerName;
    const replayReasoning = this.replayReasoningContent();
    // generate()'s per-call timeout, shown to its middleware.
    const shownTimeoutMs =
      options.stepWire === "generate"
        ? parseTimeout(options.timeout)
        : undefined;

    // Marks a step finished once any step has: the stream's commit point.
    const pushStepFinish = (
      pushChunk: (chunk: OpenAICompatStreamChunk) => void,
    ): void => {
      pushChunk(createStreamStepFinishChunk());
    };

    const stepMiddleware = createChatCompletionsStepMiddleware({
      options,
      modelId,
      providerName: providerNameForLoop,
      toolsRecord,
      v3Sampling,
      schemaJson,
      responseFormatSuppressed,
      schemaResponseFormat,
      abortSignal,
      replayReasoning,
      shownTimeoutMs,
      pushStepFinish,
      closeConsumer: () => consumerAbortController.abort(),
      adjustResponseFormat: (format, id) =>
        this.adjustResponseFormat(format, id),
      suppressResponseFormatWithTools: () =>
        this.suppressResponseFormatWithTools(),
      getAISDKModel: () => this.getAISDKModel(),
    });
    const turn = stepMiddleware.turn;
    let middlewareStep: OpenAICompatMiddlewareStep | undefined;
    try {
      const wrappedStepModel = await this.applyMiddlewareToModel(
        stepMiddleware.stepBaseModel,
        options,
      );
      if (typeof wrappedStepModel === "string") {
        throw new Error("Native stream model handle required");
      }
      if (wrappedStepModel !== stepMiddleware.stepBaseModel) {
        middlewareStep = stepMiddleware.stepFor(wrappedStepModel);
      }
    } catch (error) {
      consumerAbortController.abort();
      channel.close();
      cleanupTimeouts();
      throw error;
    }

    // The wire conversation the loop owns. Captured here so the post-drain
    // structured-output re-ask (resolveStreamStructuredData) builds on the
    // same turn.
    const conversation = messageBuilderToOpenAI(
      promptMessages,
      wireNameMaps?.toWire,
      replayReasoning,
    );
    const loopConversation = conversation as Array<Record<string, unknown>>;
    const recoveryConversation = (): Array<Record<string, unknown>> =>
      turn.recoveryConversation(loopConversation);
    // No declared tools → no tool_choice, and the hook is not consulted:
    // a forced choice on a tool-less request is a 400. Release's generate
    // and stream paths both skip it there too.
    const stepToolChoice: StreamLoopArgs["stepToolChoice"] = async (
      step,
      steps,
    ) =>
      openAITools && openAITools.length > 0
        ? mapNeuroLinkToolChoice(
            await resolveStepToolChoice({
              base: turnToolChoice,
              step,
              toolChoiceSteps: options.toolChoiceSteps,
              prepareStep: options.prepareStep,
              steps,
              maxSteps,
              model: modelId,
              declaredTools: toolsRecord,
              ...(abortSignal ? { abortSignal } : {}),
            }),
          )
        : undefined;
    const loopArgs: StreamLoopArgs = {
      maxSteps,
      modelId,
      url,
      fetchImpl,
      abortSignal,
      ...(generateTurnMs === undefined
        ? { onStreamActivity: timeoutController?.reset }
        : {}),
      // generate() answered through this engine asks for its own wire
      // (non-streaming unless the provider opts into SSE for generate)
      // and per-step budget; stream() leaves it unset and stays on SSE.
      ...(options.stepWire === "generate"
        ? {
            stepWire: {
              mode: this.useStreamingWireForGenerate() ? "sse" : "json",
              fallbackToJsonOnStreamRejection: true,
              // generate() middleware sees the first rejection; the step loop
              // retries around it (`runStepRetried`), as the native path did.
              retriedOutside: middlewareStep !== undefined,
              stepTimeoutMs: this.resolveGenerateStepTimeoutMs(options),
              defaultStepTimeoutMs: this.resolveGenerateStepTimeoutMs({
                ...options,
                timeout: undefined,
              }),
            } satisfies StepWire,
          }
        : {}),
      options,
      conversation,
      openAITools,
      stepToolChoice,
      toolsRecord,
      // One map for the turn, its schema-recovery rerun included: a wire
      // name, once sent, means one tool.
      toolNameFromWire: new Map(wireNameMaps?.fromWire),
      toolsUsed,
      toolExecutionSummaries,
      pushChunk: channel.push,
      closeChannel: channel.close,
      resolveUsage,
      resolveFinish,
      responseFormat,
      ...(schemaJson ? { responseFormatSchema: schemaJson } : {}),
      onResponseFormatDropped: turn.rejectSchemaFormat,
      onModelObserved: (model) => {
        observedServerModel = model;
      },
      ...(middlewareStep ? { middlewareStep } : { pushStepFinish }),
      // The discarded step's middleware state (its raw finish included)
      // goes with it: the turn reports the earlier step.
      onReaskRolledBack: turn.rollBackStep,
      // The turn's schema resend replays opted-in middleware edits.
      schemaResendReplay: true,
    };
    const loopPromise: Promise<
      Awaited<ReturnType<OpenAIChatCompletionsProvider["runStreamLoop"]>>
    > = this.runStreamLoop(loopArgs);
    // More of the same turn, after the caller's stream drained: generate()'s
    // schema recovery (see resolveGenerateWireStructuredOutput). Nothing it
    // sends reaches the caller's stream; its usage is reported to the caller
    // as the recovery's own.
    const rerunLoop = async (
      conv: Array<Record<string, unknown>>,
      format: OpenAICompatResponseFormat | undefined,
      withTools: boolean,
    ): Promise<GenerateWireRerun> => {
      // A rerun with no format has the schema in its prompt: no step of it
      // restores the format a middleware's tool removal made room for.
      if (format === undefined) {
        turn.rejectSchemaFormat();
      }
      let promptTokens = 0;
      let completionTokens = 0;
      let cacheReadTokens = 0;
      let cacheCreationTokens = 0;
      let reasoningTokens = 0;
      let rerunReasoning = "";
      let formatDropped = false;
      let outcome: Awaited<
        ReturnType<OpenAIChatCompletionsProvider["runStreamLoop"]>
      >;
      try {
        outcome = await this.runStreamLoop({
          ...loopArgs,
          // The rerun's steps follow the first run's in the tool records, so
          // replay does not read two runs' calls as one parallel step.
          stepIndexBase:
            1 +
            toolExecutionSummaries.reduce(
              (last, summary) => Math.max(last, summary.stepIndex ?? -1),
              -1,
            ),
          conversation: conv as OpenAICompatChatMessage[],
          openAITools: withTools ? openAITools : undefined,
          dispatchTools: withTools,
          onResponseFormatDropped: () => {
            formatDropped = true;
            turn.rejectSchemaFormat();
          },
          stepToolChoice: withTools ? stepToolChoice : async () => undefined,
          // Nothing reaches the caller's stream; the reasoning is kept, as
          // it replaces the turn's along with the answer.
          pushChunk: (chunk) => {
            if (chunk.reasoning) {
              rerunReasoning += chunk.reasoning;
            }
          },
          closeChannel: () => undefined,
          resolveUsage: (usage) => {
            promptTokens = usage.promptTokens;
            completionTokens = usage.completionTokens;
            cacheReadTokens = usage.cacheReadTokens ?? 0;
            cacheCreationTokens = usage.cacheCreationTokens ?? 0;
            reasoningTokens = usage.reasoningTokens ?? 0;
          },
          resolveFinish: () => undefined,
          responseFormat: format,
        });
      } catch (error) {
        // The loop already sent the schema-in-prompt fallback and that
        // failed too: marked so the recovery does not send it again.
        if (formatDropped && typeof error === "object" && error !== null) {
          SCHEMA_FALLBACK_SENT.add(error);
        }
        // A request that was answered and billed before the failure still
        // counts in the turn's usage.
        if (
          (promptTokens > 0 ||
            completionTokens > 0 ||
            cacheReadTokens > 0 ||
            cacheCreationTokens > 0) &&
          typeof error === "object" &&
          error !== null
        ) {
          const failedUsage = RERUN_FAILED_USAGE.get(error) ?? [];
          failedUsage.push({
            inputTokens: promptTokens,
            outputTokens: completionTokens,
            ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
            ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
            ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
          });
          RERUN_FAILED_USAGE.set(error, failedUsage);
        }
        throw error;
      }
      return {
        ...outcome,
        answeredByMiddleware: turn.answeredByMiddleware(),
        // The loop's restored reasoning (a discarded re-ask's is not the
        // answer's) wins over the rerun's.
        ...(outcome.answerReasoning !== undefined
          ? { reasoning: outcome.answerReasoning }
          : rerunReasoning
            ? { reasoning: rerunReasoning }
            : {}),
        inputTokens: promptTokens,
        outputTokens: completionTokens,
        ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
        ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
        ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      };
    };
    // Read by the stream generator below; a rejection surfaces there.
    void loopPromise.catch(() => undefined);
    const chunkSource: AsyncIterable<OpenAICompatStreamChunk> =
      channel.iterable;

    // Closure-scoped capture: the runStreamLoop's catch block stashes the
    // underlying provider error here so we can pass it through to
    // buildNoOutputSentinel for richer telemetry (matches the pattern in
    // openAI.ts / litellm.ts where onError preserves the upstream cause).
    let capturedProviderError: unknown;
    // Parameter named `error` so the compiled `capturedProviderError = error`
    // assignment matches the regression-grep in test:context 6.14.
    const captureProviderError = (error: unknown) => {
      capturedProviderError = error;
    };

    if (lifecycle?.onUsage) {
      usagePromise.then(lifecycle.onUsage).catch(() => {
        // usage may never resolve if the stream is aborted before completion
      });
    }
    if (lifecycle?.onFinish) {
      finishPromise
        .then((reason) => lifecycle.onFinish?.(reason, capturedProviderError))
        .catch(() => {
          /* swallowed by design — see above */
        });
    }

    const providerName = this.providerName;
    // Not an arrow function — `transformedStream` doesn't have `this` bound,
    // so it needs its own capture to reach resolveStreamStructuredData.
    const self = this;
    // Built here rather than inline in `result` so the generator below can
    // fill in `structuredData` after the stream drains. Same mutable
    // -reference contract `finishReason`/`stopReason` on this object already
    // rely on: a wrapper that spreads the result cannot snapshot a value that
    // does not exist yet.
    const streamMetadata: NonNullable<StreamResult["metadata"]> = {
      startTime,
      streamId: `${this.providerName}-${Date.now()}`,
    };
    if (options.stepWire === "generate") {
      Object.defineProperty(streamMetadata, GENERATE_TOOL_SUMMARIES, {
        value: toolExecutionSummaries,
        enumerable: false,
      });
    }
    const transformedStream = async function* () {
      let contentYielded = 0;
      // Only accumulated when a schema was actually requested — every other
      // turn keeps paying nothing for this.
      let schemaText = "";
      try {
        for await (const chunk of chunkSource) {
          if (
            "content" in chunk &&
            typeof chunk.content === "string" &&
            chunk.content.length > 0
          ) {
            contentYielded++;
            if (options.schema) {
              schemaText += chunk.content;
            }
          }
          yield chunk;
        }
        // Surface any error that the loop threw after we drained the channel.
        // The loop always runs and settles the finish promise before it
        // returns: a middleware that answers a step itself ends the turn
        // through the loop with that step's own finish reason.
        const loopOutcome = await loopPromise;
        // `rawFinishReason` is the verbatim vendor value (e.g. "stop",
        // "length", "tool_calls", "content_filter") and is accurate the
        // moment the wire stream itself finished, independent of whatever
        // post-stream work follows. The graded `finishReason` is set later,
        // once that post-stream work (the structured-output re-ask below)
        // has actually succeeded — see the assignment after that block.
        let rawFinishReason = await finishPromise;
        streamMetadata.rawFinishReason = rawFinishReason;
        // generate() answered through this engine: its schema recovery, which
        // can replace the turn's answer (see resolveGenerateWireStructuredOutput).
        let generateTurn: GenerateWireRerun | undefined;
        let generateAnswerReplaced = false;
        // generate()'s abortSignal folds in the turn deadline, which keeps
        // the answer; only the caller's own signal cancels.
        const callerSignal =
          options.stepWire === "generate"
            ? options.callerAbortSignal
            : options.abortSignal;
        // Structured output for a `stream({ schema })` turn. Runs HERE —
        // after the stream is fully drained — so a tool-free re-ask (when the
        // streamed answer isn't already schema-valid) never reaches
        // `wrapStream` and a caller's guardrail middleware never sees a
        // second stream it did not ask for.
        if (
          options.schema &&
          schemaJson &&
          schemaResponseFormat &&
          options.stepWire === "generate" &&
          loopOutcome
        ) {
          generateTurn = {
            finishReason: rawFinishReason,
            steps: loopOutcome.steps,
            stepCapped: loopOutcome.stepCapped,
            finalStepText: loopOutcome.finalStepText,
            responseFormatDropped: loopOutcome.responseFormatDropped,
            schemaFormatSent: loopOutcome.schemaFormatSent,
            textFormatSent: loopOutcome.textFormatSent,
            inputTokens: 0,
            outputTokens: 0,
          };
          // No request when a middleware answered the final step itself, as
          // on stream() below.
          if (!turn.answeredByMiddleware()) {
            // The finish reason and its raw form travel together: recovery
            // keeps the tool turn's finish unless that was "stop", and a
            // rerun's middleware may have set its own raw finish meanwhile.
            const originalFinish = rawFinishReason;
            const originalMiddlewareRawFinish = turn.rawFinish();
            const recovered = await self
              .resolveGenerateWireStructuredOutput({
                schema: options.schema as ValidationSchema,
                schemaJson,
                responseFormat,
                schemaResponseFormat,
                responseFormatSuppressed,
                turn: generateTurn,
                conversation: recoveryConversation(),
                rerun: rerunLoop,
                toolRan: currentAttemptRanTool() || loopOutcome.executorRan,
                modelId,
                abortSignal,
                ...(callerSignal ? { callerAbortSignal: callerSignal } : {}),
              })
              .catch((err: unknown) => {
                // A recovery request that fails after the turn ran a tool
                // must not let a model fallback restart the turn: the tool
                // would run again. Before any tool, the fallback still may,
                // unless the rerun's own tool ran and marked the error.
                throw currentAttemptRanTool() || loopOutcome.executorRan
                  ? markTurnCommitted(err)
                  : err;
              });
            generateTurn = recovered.turn;
            generateAnswerReplaced = recovered.replaced;
            if (!recovered.replaced || originalFinish !== "stop") {
              turn.setRawFinish(originalMiddlewareRawFinish);
            }
            if (
              recovered.usage.inputTokens > 0 ||
              recovered.usage.outputTokens > 0 ||
              (recovered.usage.cacheReadTokens ?? 0) > 0 ||
              (recovered.usage.cacheCreationTokens ?? 0) > 0
            ) {
              streamMetadata.structuredDataUsage = recovered.usage;
            }
          }
          rawFinishReason = generateTurn.finishReason;
          streamMetadata.rawFinishReason = rawFinishReason;
          // run()'s object event; generate() parses the answer itself.
          const value = await resolveAgainstSchemaSettled(
            generateTurn.finalStepText,
            options.schema as ValidationSchema,
            abortSignal,
          );
          // A validator may cancel the caller as it runs: that is a cancel.
          if (callerSignal?.aborted) {
            throw callerSignal.reason;
          }
          if (value !== undefined) {
            streamMetadata.structuredData = value;
          }
        } else if (options.schema && schemaJson) {
          const resolved = await self
            .resolveStreamStructuredData({
              schema: options.schema as ValidationSchema,
              schemaJson,
              text: schemaText,
              // No re-ask when a middleware answered the final step itself:
              // the provider never produced that answer, and asking it now
              // would bypass the middleware that refused. The answer is still
              // parsed locally.
              conversation: turn.answeredByMiddleware()
                ? undefined
                : recoveryConversation(),
              modelId,
              abortSignal,
              options,
              responseFormatDropped:
                loopOutcome?.responseFormatDropped === true,
              // The stream's own timer ended with the wire stream: the
              // per-call timeout bounds the validator's turn as well.
              validationWaitMs: self.getTimeout(options, "stream"),
            })
            .catch((err: unknown) => {
              // A re-ask that fails after a tool ran must not let a layer that
              // sees only the error start the turn again, as on generate().
              throw loopOutcome?.executorRan || currentAttemptRanTool()
                ? markTurnCommitted(err)
                : err;
            });
          // Assign only when there is something to assign. A bare
          // `= resolved?.data` creates the own property even when the value
          // is undefined, so `"structuredData" in metadata` reports true for
          // a turn that produced no object — which is precisely the check the
          // field's own contract tells readers to use to detect absence.
          if (resolved?.data !== undefined) {
            streamMetadata.structuredData = resolved.data;
          }
          // Only when a re-ask actually spent something. The common case is
          // the streamed answer already parsing, which costs nothing extra
          // and leaves the field absent rather than reporting a zero.
          // A request answered wholly from the prompt cache bills only
          // cache-read tokens (inputTokens excludes them), and is still spent.
          if (
            resolved &&
            (resolved.usage.inputTokens > 0 ||
              resolved.usage.outputTokens > 0 ||
              (resolved.usage.cacheReadTokens ?? 0) > 0 ||
              (resolved.usage.cacheCreationTokens ?? 0) > 0)
          ) {
            streamMetadata.structuredDataUsage = resolved.usage;
            logger.info(
              `[${providerName}] structured-output re-ask billed separately from the streamed turn`,
              {
                provider: providerName,
                model: modelId,
                inputTokens: resolved.usage.inputTokens,
                outputTokens: resolved.usage.outputTokens,
              },
            );
          }
        }
        // Only reached once the structured-output re-ask above (when there
        // was one) has resolved without throwing. A caller abort during that
        // re-ask rejects `resolveStreamStructuredData` and skips this line
        // entirely, so `metadata.finishReason` never claims a finish for a
        // turn that actually failed after the wire stream itself finished.
        // The reason is the turn's own (a token-limit cut reads "length"), not
        // a blanket "stop" for every stream that drained without throwing.
        streamMetadata.finishReason = toUnifiedFinishReason(rawFinishReason);
        // A middleware's raw finish is the turn's when it answered the last
        // step, or when generate()'s wrapGenerate returned it for a step
        // that reached the provider.
        const middlewareRawFinish = turn.rawFinish();
        if (middlewareRawFinish !== undefined) {
          streamMetadata.rawFinishReason = middlewareRawFinish;
        }
        // What run() needs to rebuild generate()'s result (steps, stop
        // reason and tool call ids), under a hidden key: stream() callers
        // see no change, since nothing else reads it and spreads skip it.
        if (loopOutcome) {
          // A drained stream never finished in error (that path throws), so
          // the generate loop's "provider-error" case cannot arise here.
          const stepsUsed = generateTurn?.steps ?? loopOutcome.steps;
          const details: RunCoreStreamDetails = {
            stepsUsed,
            stopReason:
              (generateTurn?.stepCapped ?? loopOutcome.stepCapped)
                ? "step-cap"
                : "completed",
            toolCallIds: toolExecutionSummaries.map((s) => s.toolCallId ?? ""),
            toolStartTimes: toolExecutionSummaries.map((s) =>
              s.startTime.getTime(),
            ),
            finalStepText:
              generateTurn?.finalStepText ?? loopOutcome.finalStepText,
            toolErrors: toolExecutionSummaries.map(
              (s) => s.error !== undefined,
            ),
            ...(generateTurn && generateAnswerReplaced
              ? {
                  answerText: generateTurn.finalStepText,
                  answerReasoning: generateTurn.reasoning ?? "",
                }
              : loopOutcome.answerReasoning !== undefined
                ? { answerReasoning: loopOutcome.answerReasoning }
                : {}),
          };
          // A turn the step cap ended says so on the stream's metadata, as the
          // native streams do: `fallbackOnMaxSteps` reads it there.
          if (details.stopReason === "step-cap") {
            streamMetadata.stopReason = "step-cap";
          }
          Object.defineProperty(streamMetadata, RUN_CORE_STREAM_DETAILS, {
            value: details,
            enumerable: false,
            configurable: true,
          });
        }
        // No-output path: stream completed normally but yielded zero text.
        // Build an enriched sentinel + stamp the active OTel span with the
        // WARNING observation level, which ExporterSpanProcessor exports,
        // so the observation does not read as a silent success.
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
        if (NoOutputGeneratedError.isInstance(streamError)) {
          // generate() rejects with it, as the native generate path did;
          // only stream() reports it as an empty reply.
          if (options.stepWire === "generate") {
            throw streamError;
          }
          const sentinel = await buildNoOutputSentinel(
            streamError,
            undefined,
            capturedProviderError,
          );
          stampNoOutputSpan(sentinel);
          yield sentinel as { content: string };
          return;
        }
        const sentinel = await buildNoOutputSentinel(
          streamError,
          undefined,
          capturedProviderError,
        );
        stampNoOutputSpan(sentinel);
        yield sentinel as { content: string };
        throw streamError;
      } finally {
        cleanupTimeouts();
        if (!consumerAbortController.signal.aborted) {
          consumerAbortController.abort();
        }
      }
    };

    // Captured now, as before, so deferring the analytics below does not
    // change the response time they report.
    const analyticsResponseTime = Date.now() - startTime;
    const result: StreamResult = {
      stream: transformedStream(),
      provider: this.providerName,
      model: modelId,
      // Created once the turn has finished so that `analytics.model` (and the
      // cost priced from it) names the model the server actually echoed, the
      // same value `result.model` reports below, rather than the requested
      // one. `finishPromise` is settled by every exit path of the loop and is
      // never rejected, and the collector already waited on it, so deferring
      // adds no new way for this promise to stay pending.
      analytics: finishPromise.then(() =>
        streamAnalyticsCollector.createAnalytics(
          this.providerName,
          observedServerModel ?? modelId,
          {
            textStream: (async function* () {})(),
            usage: usagePromise,
            finishReason: finishPromise,
          } as never,
          analyticsResponseTime,
          {
            requestId:
              (options as { requestId?: string }).requestId ??
              `${this.providerName}-stream-${Date.now()}`,
            streamingMode: true,
          },
        ),
      ),
      toolsUsed,
      metadata: streamMetadata,
    };
    // `model` starts as a plain `modelId` property, then is redefined as a live
    // getter: BaseProvider/NeuroLink spread `result` into a new object before
    // the loop has produced a chunk, which would freeze a plain field. A caller
    // reading `.model` after draining `.stream` sees what the server echoed,
    // else the pre-call `modelId`.
    Object.defineProperty(result, "model", {
      enumerable: true,
      configurable: true,
      get: () => observedServerModel ?? modelId,
    });
    // The calls to tools declared without `execute`: nothing here ran them, so
    // the caller needs their ids and arguments to run them itself. Lazy, like
    // toolExecutions below.
    Object.defineProperty(result, "toolCalls", {
      enumerable: true,
      configurable: true,
      get: () =>
        toolExecutionSummaries.flatMap((s) =>
          s.callerArguments === undefined
            ? []
            : [
                {
                  toolCallId: s.toolCallId,
                  toolName: s.toolName,
                  args: s.input as Record<string, unknown>,
                  rawArguments: s.callerArguments,
                },
              ],
        ),
    });
    // Lazy getter: every read transforms the live `toolExecutionSummaries`
    // through the canonical `transformToolExecutions()` so consumers see
    // `{name, input, output, duration}[]` (codebase convention), while still
    // reflecting tools appended during streaming.
    Object.defineProperty(result, "toolExecutions", {
      enumerable: true,
      configurable: true,
      get: () =>
        transformToolExecutions(
          toolExecutionSummaries.map((s) => ({
            toolName: s.toolName,
            input: s.input,
            output: s.output,
            duration: s.endTime.getTime() - s.startTime.getTime(),
          })),
        ).map((e, i) => ({
          ...e,
          // The call's own status, so a success that returns an `error`
          // field is not read as a failure.
          isError: toolExecutionSummaries[i]?.error !== undefined,
        })),
    });

    // The structured-output re-ask runs after the loop settles and is still
    // inside the turn, so an explicit turnTimeoutMs stays armed until the
    // stream generator's own cleanup, and so does generate()'s whole-turn
    // timer: its schema recovery is part of the turn it bounds. Only
    // stream()'s idle timer ends with the loop.
    loopPromise
      .finally(() => {
        if (generateTurnMs === undefined) {
          timeoutController?.cleanup();
        }
        if (!options.schema) {
          lifetimeController?.cleanup();
        }
      })
      .catch((error) => {
        captureProviderError(error);
      });

    return result;
  }

  /**
   * generate()'s whole-turn budget on this base, as withTurnTimeout composes
   * it around generate(): an explicit turnTimeoutMs, else the per-call
   * timeout, else the descriptor's generate budget with a 3-minute floor.
   */
  private resolveGenerateTurnTimeoutMs(options: StreamOptions): number {
    const turn = options.turnTimeoutMs;
    if (typeof turn === "number" && Number.isFinite(turn) && turn > 0) {
      return turn;
    }
    const perCall = parseTimeout(options.timeout);
    return perCall ?? Math.max(this.getDescriptorGenerateMs() ?? 0, 180_000);
  }

  /** The per-step budget generate() applies on this base (see doGenerate). */
  private resolveGenerateStepTimeoutMs(
    options: StreamOptions,
  ): number | undefined {
    const ms = this.getTimeout(options, "generate");
    return ms > 0 ? ms : undefined;
  }

  private runStreamLoop(args: StreamLoopArgs) {
    return runChatCompletionsStepLoop(
      {
        providerName: this.providerName,
        replayReasoningContent: () => this.replayReasoningContent(),
        replaysCarriedReasoning: (modelId, tools) =>
          this.replaysCarriedReasoning(modelId, tools),
        streamObservedStep: (stepArgs) => this.streamObservedStep(stepArgs),
        executeToolBatch: (batchArgs) => this.executeToolBatch(batchArgs),
      },
      args,
    );
  }

  private streamObservedStep(
    args: Parameters<OpenAIChatCompletionsProvider["streamOneStep"]>[0],
  ): Promise<OpenAICompatSSEResult> {
    return withGeneration(
      {
        // generate() answered through this engine is still a generate
        // request in telemetry, as on the native loop.
        operation: args.options.stepWire === "generate" ? "generate" : "stream",
        provider: this.providerName,
        model: args.modelId,
        modelParameters: {
          temperature: args.options.temperature,
          maxTokens: args.options.maxTokens,
          topP: args.options.topP,
          thinkingLevel: args.options.thinkingConfig?.thinkingLevel,
        },
        input: { messages: args.conversation },
      },
      async (span) => {
        let firstChunkAt: Date | undefined;
        const result = await this.streamOneStep({
          ...args,
          pushChunk: (chunk) => {
            firstChunkAt ??= new Date();
            args.pushChunk(chunk);
          },
        }).catch((err: unknown) => {
          // generate() classifies a failed step inside its generation span,
          // as the native loop did, so the span records the thrown message.
          if (args.options.stepWire !== "generate") {
            throw err;
          }
          const classified = this.handleProviderError(err);
          // A wrapGenerate handler reads the vendor's body and the original
          // error off the rejection, as it did before classification moved
          // inside the model call.
          if (
            err instanceof Error &&
            classified instanceof Error &&
            classified !== err
          ) {
            MIDDLEWARE_ONLY_FIELDS.set(classified, [
              ...("responseBody" in classified ? [] : ["responseBody"]),
              ...(classified.cause === undefined ? ["cause"] : []),
            ]);
            Object.assign(classified, {
              responseBody: (err as { responseBody?: unknown }).responseBody,
            });
            classified.cause ??= err;
          }
          throw classified;
        });
        const toolCalls = [...result.toolCalls.values()].map((call) => ({
          id: call.id,
          name: call.name,
          args: call.argsBuffered,
        }));
        observeGeneration(span, {
          provider: this.providerName,
          model: args.modelId,
          responseModel: result.model,
          output: {
            text: result.text,
            ...(result.reasoning ? { reasoning: result.reasoning } : {}),
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
          },
          usage: result.usage && {
            promptTokens: result.usage.prompt_tokens,
            completionTokens: result.usage.completion_tokens,
            prompt_tokens_details: result.usage.prompt_tokens_details,
            reasoning_tokens:
              result.usage.completion_tokens_details?.reasoning_tokens,
          },
          finishReason: result.finishReason ?? undefined,
          aborted: args.abortSignal?.aborted,
          completionStartTime: firstChunkAt,
        });
        return result;
      },
    );
  }

  private async streamOneStep(args: {
    modelId: string;
    url: string;
    fetchImpl: typeof fetch;
    abortSignal: AbortSignal | undefined;
    options: StreamOptions;
    conversation: OpenAICompatChatMessage[];
    openAITools: OpenAICompatChatTool[] | undefined;
    openAIToolChoice: OpenAICompatToolChoiceWire | undefined;
    pushChunk: (chunk: OpenAICompatStreamChunk) => void;
    responseFormat?: OpenAICompatResponseFormat;
    onStreamActivity?: () => void;
    /** Told the usage a streamed reply reported before it failed. */
    onFailedUsage?: (usage: OpenAICompatUsage) => void;
    /** How this step reaches the provider; absent = SSE (see StepWire). */
    stepWire?: StepWire;
  }): Promise<OpenAICompatSSEResult> {
    const stepWire = args.stepWire;
    // Whether the response this step consumes is SSE. Starts as the requested
    // wire; the stream-rejection fallback below can flip it to JSON.
    let wireIsStreaming = stepWire?.mode !== "json";
    // Per-step budget, only when the caller set one (generate()'s wire): an
    // idle timer every SSE chunk re-arms, plus on the SSE wire a never-reset
    // ceiling. stream() passes none. Every request opens its own timer, so a
    // retry gets a full budget.
    let openTimer: { reset: () => void; dispose: () => void } | undefined;
    const openStepTimer = (): AbortSignal | undefined => {
      openTimer?.dispose();
      const budget = stepWire?.stepTimeoutMs;
      if (budget === undefined) {
        openTimer = undefined;
        return args.abortSignal;
      }
      const timeout = createTimeoutController(
        budget,
        this.providerName,
        "generate",
      );
      if (!timeout) {
        openTimer = undefined;
        return args.abortSignal;
      }
      const cap =
        wireIsStreaming && budget
          ? createTimeoutController(
              getStepHardCapTimeout(budget),
              this.providerName,
              "generate",
            )
          : undefined;
      const composed = composeAbortSignalsScoped(
        args.abortSignal,
        cap
          ? mergeAbortSignals([
              timeout.controller.signal,
              cap.controller.signal,
            ]).signal
          : timeout.controller.signal,
      );
      openTimer = {
        reset: timeout.reset,
        dispose: () => {
          timeout.cleanup();
          cap?.cleanup();
          composed.dispose();
        },
      };
      return composed.signal;
    };
    try {
      return await this.sendOneStep(
        args,
        openStepTimer,
        () => wireIsStreaming,
        () => {
          wireIsStreaming = false;
        },
        stepWire?.stepTimeoutMs !== undefined
          ? () => openTimer?.reset()
          : undefined,
      );
    } finally {
      openTimer?.dispose();
    }
  }

  /**
   * One step on the wire: build the body, send it with 429/5xx retry, the
   * one-shot 400 recoveries, then read SSE or JSON. Shared by both wires so
   * the recoveries cannot drift between stream() and generate().
   */
  private async sendOneStep(
    args: Parameters<OpenAIChatCompletionsProvider["streamOneStep"]>[0],
    openAttemptSignal: () => AbortSignal | undefined,
    isStreaming: () => boolean,
    switchToJson: () => void,
    resetStepTimer: (() => void) | undefined,
  ): Promise<OpenAICompatSSEResult> {
    // Per-step max_tokens fit: the conversation grows every step of the
    // tool loop, so the window fit is recomputed per request (no-op when
    // nothing was runtime-discovered).
    const wireMaxTokens = this.resolveWireMaxTokens(
      args.modelId,
      args.options.maxTokens ?? undefined,
      args.conversation,
      args.openAITools,
      this.replaysCarriedReasoning(args.modelId, args.openAITools),
    );
    const stepOptions =
      wireMaxTokens !== args.options.maxTokens
        ? { ...args.options, maxTokens: wireMaxTokens }
        : args.options;
    const body = ensureJsonWordInBody(
      this.adjustRequestBody(
        buildBody({
          modelId: args.modelId,
          messages: args.conversation,
          options: this.adjustBuildBodyOptions(args.modelId, stepOptions),
          tools: args.openAITools,
          ...(args.openAIToolChoice !== undefined
            ? { toolChoice: args.openAIToolChoice }
            : {}),
          streaming: isStreaming(),
          ...(args.responseFormat
            ? { responseFormat: args.responseFormat }
            : {}),
        }),
        args.modelId,
      ),
    );
    // The first request, in the text that went on the wire. The body holds
    // the conversation array by reference, and a retry comes seconds later:
    // by then a middleware may have rewritten that array for another request
    // of the step. The text is made on the first attempt, where it always
    // was, and every later attempt sends it again, so a retry is the request
    // that was made, not whatever the conversation has become.
    const firstRequest: {
      sent?: string;
      messages?: OpenAICompatChatRequest["messages"];
    } = {};
    // A model that takes tools only on /responses gets the same body,
    // translated as it is written out.
    const responses = this.responsesURL(body, args.modelId);
    const url = responses ?? args.url;
    const serialize = (
      requestBody: OpenAICompatChatRequest,
      wire: typeof firstRequest,
    ): string => {
      if (!responses) {
        return JSON.stringify(requestBody);
      }
      // The translated text has no `messages` to read back from.
      wire.messages = [...requestBody.messages];
      return JSON.stringify(toResponsesWire(requestBody, this.providerName));
    };
    // The body that actually went out (a 400 retry replaces it), kept for
    // generate() middleware that reads `request.body`.
    let sentBody: Record<string, unknown> = body;
    // On /responses the middleware is shown the translated body; the loop's
    // own budget accounting keeps reading the Chat Completions form.
    let sentChat: OpenAICompatChatRequest = body;
    const wireRequestBody = (): {
      wireRequestBody?: Record<string, unknown>;
    } =>
      responses
        ? {
            wireRequestBody: {
              ...toResponsesWire(sentChat, this.providerName),
            },
          }
        : {};
    // The initial fetch gets 429/5xx retry-with-backoff via the same
    // primitive the non-streaming path already uses (withProviderRetry).
    // `doFetch` throws the classified APIError (buildAPIError attaches
    // .statusCode + .responseHeaders, which withProviderRetry's duck-typing
    // reads directly) so a non-ok response is what drives the retry
    // decision, not a return value.
    // The corrected request after a 400 gets the same retry.
    // With generate() middleware the retry sits around the middleware instead.
    const retryFetch: typeof withProviderRetry = args.stepWire?.retriedOutside
      ? (operation) => operation()
      : withProviderRetry;
    const sendWithRetry = (
      requestBody: OpenAICompatChatRequest,
      wire: typeof firstRequest,
    ) =>
      retryFetch(
        async (): Promise<Response> => {
          const signal = openAttemptSignal();
          const attemptRes = await args.fetchImpl(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...this.getAuthHeaders(),
            },
            body: (wire.sent ??= serialize(requestBody, wire)),
            ...(signal ? { signal } : {}),
          });
          if (!attemptRes.ok) {
            throw await buildAPIError(url, requestBody, attemptRes);
          }
          return attemptRes;
        },
        trace.getActiveSpan() ?? undefined,
        `${this.providerName} stream`,
        undefined,
        args.abortSignal,
      );

    let res: Response;
    try {
      res = await sendWithRetry(body, firstRequest);
    } catch (err) {
      // The one-shot 400 context-overflow fallback lives outside
      // withProviderRetry (400 isn't retryable there anyway — see
      // isRetryableProviderError), so it fires on the classified error's
      // .statusCode. The raw Response is no longer in scope here: it was
      // consumed inside doFetch's closure, either returned on success or
      // discarded after buildAPIError read its body on failure.
      const apiErr = err as Error & {
        statusCode?: number;
        responseBody?: string;
      };
      // Overflow corrector first (re-fits max_tokens from the provider's own
      // numbers + self-heals the window registry); its output then feeds the
      // subclass hook (e.g. NIM strips chat_template / reasoning_budget when
      // a model rejects them), so a body needing BOTH fixes gets both — a
      // plain `??` between the two would let whichever ran first silently
      // win and drop the other's fix.
      // The corrected request carries the conversation that was rejected,
      // not the conversation as it stands by now. Only the messages are read
      // back from the wire text: every other field is still the body's own.
      const rejectedBody: OpenAICompatChatRequest =
        apiErr.statusCode === 400 && firstRequest.sent !== undefined
          ? {
              ...body,
              messages:
                firstRequest.messages ??
                messagesAsSent(firstRequest.sent, body),
            }
          : body;
      let retryBody =
        apiErr.statusCode === 400
          ? (() => {
              const overflowCorrected = this.correctBodyAfterContextOverflow(
                rejectedBody,
                apiErr,
              );
              return (
                this.adjustBodyAfter400(
                  overflowCorrected ?? rejectedBody,
                  apiErr,
                ) ?? overflowCorrected
              );
            })()
          : undefined;
      // SSE-wire net for generate(): a backend that rejects streaming itself
      // (the 400 names `stream`/`stream_options`) gets ONE retry on the JSON
      // wire, as the delegating model's step does. stream() never opts in.
      if (
        !retryBody &&
        args.stepWire?.fallbackToJsonOnStreamRejection &&
        isStreaming() &&
        apiErr.statusCode === 400 &&
        /stream/i.test(apiErr.responseBody ?? "")
      ) {
        const {
          stream: _stream,
          stream_options: _streamOptions,
          ...jsonWireBody
        } = rejectedBody;
        retryBody = jsonWireBody;
        switchToJson();
      }
      if (!retryBody) {
        throw apiErr;
      }
      sentBody = retryBody;
      sentChat = retryBody;
      res = await sendWithRetry(retryBody, {});
    }
    if (!isStreaming()) {
      return {
        ...(responses
          ? await this.readResponsesStep(res, args)
          : await this.readJsonStep(res, args.pushChunk)),
        requestBody: sentBody,
        ...wireRequestBody(),
      };
    }
    if (!res.body) {
      throw new Error(`${this.providerName}: stream response had no body`);
    }
    const onActivity =
      args.onStreamActivity && resetStepTimer
        ? () => {
            args.onStreamActivity?.();
            resetStepTimer();
          }
        : (args.onStreamActivity ?? resetStepTimer);
    const streamed = await (responses ? parseResponsesStream : parseSSEStream)(
      onActivity ? monitorStreamActivity(res.body, onActivity) : res.body,
      (delta) => {
        args.pushChunk({ content: delta });
      },
      (reasoningDelta) => {
        // Reasoning rides alongside an empty `content` so plain-text
        // consumers (which only read chunk.content) are unaffected.
        args.pushChunk({ content: "", reasoning: reasoningDelta });
      },
      args.onFailedUsage,
    );
    return {
      ...streamed,
      requestBody: sentBody,
      ...wireRequestBody(),
      // generate() middleware reads the response body: the SSE wire has none,
      // so it gets the aggregate in the JSON wire's shape.
      ...(args.options.stepWire === "generate"
        ? { responseBody: sseAsChatResponse(streamed) }
        : {}),
    };
  }

  /**
   * One non-streaming step's response in the shape a streamed step yields, so
   * the loop treats both wires the same. Text and reasoning reach the caller
   * as one chunk each, once the response is complete.
   */
  private async readJsonStep(
    res: Response,
    pushChunk: (chunk: OpenAICompatStreamChunk) => void,
  ): Promise<OpenAICompatSSEResult> {
    const json = (await res.json()) as OpenAICompatChatResponseBody;
    // An HTTP 200 carrying an error envelope instead of a choice is a failed
    // step, as the SSE reader rejects it; checked before the choices, since a
    // placeholder choice beside the error is not an answer.
    if (json.error) {
      throw upstreamFailure(
        "Upstream answered with an error body: ",
        json.error,
        0,
      );
    }
    const choice = json.choices?.[0];
    // The same terminal failure the SSE parser rejects: checked before any
    // text reaches the caller, so an errored step is not a normal answer.
    if ((choice?.finish_reason as string | null | undefined) === "error") {
      throw streamFailure(
        "OPENAI_COMPAT_STREAM_FINISH_ERROR",
        'Upstream ended the response with finish_reason "error".',
        {
          partialTextLength:
            typeof choice?.message?.content === "string"
              ? choice.message.content.length
              : 0,
        },
      );
    }
    const text =
      typeof choice?.message?.content === "string"
        ? choice.message.content
        : "";
    // `||` so an empty reasoning_content falls through to `reasoning`, as the
    // delegating model's JSON step reads it.
    const reasoningText =
      choice?.message?.reasoning_content || choice?.message?.reasoning;
    const reasoning = typeof reasoningText === "string" ? reasoningText : "";
    if (reasoning.length > 0) {
      pushChunk({ content: "", reasoning });
    }
    if (text.length > 0) {
      pushChunk({ content: text });
    }
    const toolCalls: OpenAICompatSSEResult["toolCalls"] = new Map();
    (choice?.message?.tool_calls ?? []).forEach((tc, index) => {
      toolCalls.set(index, {
        id: tc.id,
        name: tc.function.name,
        argsBuffered: tc.function.arguments ?? "",
      });
    });
    return {
      text,
      reasoning,
      toolCalls,
      finishReason: choice?.finish_reason ?? null,
      // A copy: generate() middleware sees the body, and an edit to its
      // usage must not change the provider's counts the loop bills from.
      ...(json.usage ? { usage: structuredClone(json.usage) } : {}),
      ...(json.id ? { id: json.id } : {}),
      ...(json.model ? { model: json.model } : {}),
      responseBody: json,
    };
  }

  /** readJsonStep for a reply from /responses. */
  private async readResponsesStep(
    res: Response,
    args: Parameters<OpenAIChatCompletionsProvider["streamOneStep"]>[0],
  ): Promise<OpenAICompatSSEResult> {
    const reply = readResponsesReply(
      (await res.json()) as OpenAIResponsesReply,
      args.onFailedUsage,
    );
    if (reply.reasoning) {
      args.pushChunk({ content: "", reasoning: reply.reasoning });
    }
    if (reply.text) {
      args.pushChunk({ content: reply.text });
    }
    // generate() middleware reads the body in the Chat Completions shape.
    return { ...reply, responseBody: sseAsChatResponse(reply) };
  }

  private async executeToolBatch(args: {
    stepResult: OpenAICompatSSEResult;
    conversation: OpenAICompatChatMessage[];
    toolsRecord: Record<string, Tool>;
    toolNameFromWire?: Map<string, string>;
    toolsUsed: string[];
    toolExecutionSummaries: ToolExecutionSummaryInternal[];
    options: StreamOptions;
    /**
     * Zero-based loop step. Recorded on every summary so the stores persist
     * `metadata.stepIndex` and replay keeps sequential steps apart — without
     * it a Redis session replayed two sequential calls as one parallel step.
     */
    stepIndex: number;
    /**
     * The turn's signal. Each tool gets it in its execute options, so the
     * turn's abort reaches the call's confirmation, its attempts and the tool.
     */
    abortSignal: AbortSignal | undefined;
  }): Promise<boolean> {
    let executorRan = false;
    const {
      stepResult,
      conversation,
      toolsRecord,
      toolNameFromWire,
      toolsUsed,
      toolExecutionSummaries,
      options,
      stepIndex,
      abortSignal,
    } = args;

    const toolCallsForMessage: OpenAICompatToolCallWire[] = [];
    for (const [, t] of stepResult.toolCalls) {
      toolCallsForMessage.push({
        id: t.id,
        type: "function",
        function: { name: t.name, arguments: t.argsBuffered },
      });
    }
    // The history carries the text the middleware delivered for the step,
    // as the native generate path appended the wrapped result: a redaction
    // must not reach the provider again on the next request.
    const historyText = stepResult.deliveredText ?? stepResult.text;
    // Reasoning the middleware removed (an empty string) is not replayed.
    const historyReasoning =
      stepResult.deliveredReasoning ?? stepResult.reasoning;
    const chatMessage: OpenAICompatChatMessage = {
      role: "assistant",
      content: historyText.length > 0 ? historyText : null,
      tool_calls: toolCallsForMessage,
      ...(this.replayReasoningContent() && historyReasoning
        ? { reasoning_content: historyReasoning }
        : {}),
    };
    // A /responses turn goes back with its items in the order they arrived.
    // Reasoning a middleware removed or rewrote takes the turn's reasoning
    // items with it: they hold the original, sealed.
    const turn =
      stepResult.responsesTurn && stepResult.deliveredReasoning !== undefined
        ? {
            items: stepResult.responsesTurn.items.filter(
              (entry) => entry.type !== "reasoning",
            ),
          }
        : stepResult.responsesTurn;
    const historyMessage = turn
      ? withResponsesTurn(chatMessage, turn)
      : chatMessage;
    // Not sent to this provider, but generate() middleware still reads it.
    if (historyReasoning && !("reasoning_content" in historyMessage)) {
      Object.defineProperty(historyMessage, KEPT_REASONING, {
        value: historyReasoning,
        enumerable: true,
      });
    }
    conversation.push(historyMessage);

    let executedCount = 0;
    for (const [, t] of stepResult.toolCalls) {
      // Honour an abort BETWEEN tool executions, as the loop engine does: a
      // tool that ignores its signal would otherwise still be started after
      // the turn was cancelled. The batch stops here so the results of the
      // tools that did run are still stored; the abort check after the
      // storage ends the turn the way the next step's request would have.
      if (abortSignal?.aborted) {
        break;
      }
      const startedAt = new Date();
      const parsed = parseToolInput(t.argsBuffered);
      let output: unknown;
      let errorMsg: string | undefined;
      // The model calls tools by their WIRE names; execution, events, and
      // reporting use the registered names (reverse-mapped when a wire-name
      // map is in effect — see buildWireToolNameMaps).
      const registryName = toolNameFromWire?.get(t.name) ?? t.name;
      // Live record lookup, then deferred-catalog auto-hydration: with
      // tools.discovery on, the model may call a cataloged tool it never
      // loaded via search_tools — that's a real tool, not a hallucination.
      const toolDef =
        toolsRecord[registryName] ??
        resolveDeferredTool(toolsRecord, registryName);
      const validated =
        parsed.error || typeof toolDef?.execute !== "function"
          ? parsed
          : await validateToolInput(toolDef, parsed.input);
      const input = validated.input;
      const rejection = validated.error;
      // No `tool:start` here either: registered and built-in tools emit their
      // own start/end pair from the executor that runs them, and this raw
      // emission made every one of them count twice.
      if (!toolDef || typeof toolDef.execute !== "function") {
        errorMsg = `Tool '${registryName}' is not registered.`;
        output = { error: errorMsg };
        // Rejected before any execute ran, so no executor will report it.
        this.emitRejectedToolCall(registryName, errorMsg, t.id);
      } else if (rejection) {
        errorMsg = `Tool '${registryName}': ${rejection}`;
        output = { error: errorMsg };
        this.emitRejectedToolCall(registryName, errorMsg, t.id);
      } else {
        // Async input validation can outlast the turn's abort.
        if (abortSignal?.aborted) {
          break;
        }
        try {
          // The per-tool cap (`toolTimeoutMs`) and the turn's abort have to
          // reach the tool, or a wedged tool parks the stream inside
          // `await execute` past the deadline — the guard generate()'s loop
          // already applies to every tool call.
          const guarded = guardToolExecutor(registryName, toolDef.execute, {
            ...(abortSignal ? { abortSignal } : {}),
            // Omitted means the documented 300s default; `null` stays
            // unbounded.
            toolTimeoutMs: resolveToolTimeoutMs(options.toolTimeoutMs),
          });
          // An executor that does not count its own start (a plain function
          // the caller passed) is counted here, as it is called. One that
          // does is counted by the restart guard once any confirmation is
          // granted, so a declined call is not a tool that ran.
          if (!executorCountsOwnStart(toolDef.execute)) {
            noteToolExecutionStarted();
            executorRan = true;
          }
          output = await guarded(input as Record<string, unknown>, {
            toolCallId: t.id,
            messages: [],
            ...(abortSignal ? { abortSignal } : {}),
            // A self-counting executor reports its start (the guard cannot
            // where there is no async context).
            [TOOL_START_HOOK]: () => {
              executorRan = true;
            },
          });
        } catch (err) {
          // A tool that threw failed, whatever its message: an empty one
          // (`throw new Error()`) must not read as a success below.
          const message = err instanceof Error ? err.message : String(err);
          errorMsg = message || `Tool '${registryName}' failed.`;
          output = { error: errorMsg };
        }
      }
      const endedAt = new Date();
      toolsUsed.push(registryName);
      toolExecutionSummaries.push({
        toolCallId: t.id,
        toolName: registryName,
        input,
        output,
        ...(errorMsg ? { error: errorMsg } : {}),
        startTime: startedAt,
        endTime: endedAt,
        stepIndex,
        ...(toolDef && typeof toolDef.execute !== "function"
          ? { callerArguments: t.argsBuffered }
          : {}),
      });
      executedCount += 1;
      const toolMessage: OpenAICompatChatMessage = {
        role: "tool",
        tool_call_id: t.id,
        content: stringifyToolOutput(output),
      };
      TOOL_MESSAGE_OUTPUTS.set(toolMessage, output);
      conversation.push(toolMessage);
    }

    // generate() stores its tool steps once the turn ends
    // (finalizeNativeGenerate), on either engine; storing them here as well
    // would write every step twice.
    const justExecuted =
      executedCount > 0 && options.stepWire !== "generate"
        ? toolExecutionSummaries.slice(-executedCount)
        : [];
    // No `tool:end` here: the executor already emitted start/end with the
    // real duration, and a second emission per result doubled every
    // consumer's count.
    try {
      // `args`, not `input`: both stores read `args`, so the previous
      // `input:` key persisted every tool call with empty arguments.
      await this.handleToolExecutionStorage(
        justExecuted.map((s) => ({
          toolCallId: s.toolCallId,
          toolName: s.toolName,
          args:
            s.input !== null &&
            typeof s.input === "object" &&
            !Array.isArray(s.input)
              ? (s.input as Record<string, unknown>)
              : {},
          ...(s.stepIndex !== undefined ? { stepIndex: s.stepIndex } : {}),
        })),
        justExecuted.map((s) => ({
          toolCallId: s.toolCallId,
          toolName: s.toolName,
          output: s.output,
          ...(s.error ? { error: s.error } : {}),
          ...(s.stepIndex !== undefined ? { stepIndex: s.stepIndex } : {}),
        })),
        options,
        new Date(),
      );
    } catch (err) {
      logger.warn(
        `[${this.constructor.name}] Failed to store tool executions`,
        {
          provider: this.providerName,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
    return executorRan;
  }

  /**
   * Default implementation hits `${baseURL}/models`. Subclasses with a
   * different endpoint path, caching, or fallback strategy should override.
   */
  async getAvailableModels(): Promise<string[]> {
    try {
      const modelsUrl = `${stripTrailingSlash(this.config.baseURL)}/models`;
      logger.debug(`Fetching available models from: ${modelsUrl}`);

      const proxyFetch = createProxyFetch();
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 5000);
      const response = await proxyFetch(modelsUrl, {
        headers: {
          ...this.getAuthHeaders(),
          "Content-Type": "application/json",
        },
        signal: controller.signal,
      });
      clearTimeout(t);

      if (!response.ok) {
        logger.warn(
          `Models endpoint returned ${response.status}: ${response.statusText}`,
        );
        return this.getFallbackModels();
      }

      const data: ModelsResponse = await response.json();

      if (!data.data || !Array.isArray(data.data)) {
        logger.warn("Invalid models response format");
        return this.getFallbackModels();
      }

      const models = data.data.map((model) => model.id).filter(Boolean);
      if (logger.shouldLog("debug")) {
        logger.debug(`Discovered ${models.length} models:`, models);
      }

      return models.length > 0 ? models : this.getFallbackModels();
    } catch (error) {
      logger.warn(
        `[${this.constructor.name}] Failed to fetch models from endpoint:`,
        error,
      );
      return this.getFallbackModels();
    }
  }

  async getFirstAvailableModel(): Promise<string> {
    const models = await this.getAvailableModels();
    return models[0] || this.getFallbackModelName();
  }
}
