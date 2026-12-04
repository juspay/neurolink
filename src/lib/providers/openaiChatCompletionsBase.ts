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
  recoverAction,
} from "./rules/topicRules.js";
import { trace } from "@opentelemetry/api";
import type { AIProviderName } from "../constants/enums.js";
import {
  getAvailableInputTokens,
  getRuntimeContextWindow,
  getRuntimeOutputCeiling,
  registerRuntimeContextWindow,
  runtimeLimitScopeFor,
} from "../constants/contextWindows.js";
import { guardOpenAICompatConversation } from "../context/openaiCompatLoopGuard.js";
import {
  estimateTokens,
  serializeForEstimate,
} from "../utils/tokenEstimation.js";
import { createNativeGenerateGuard } from "../context/nativeGenerateGuard.js";
import {
  isContextOverflowError,
  parseProviderOverflowDetails,
} from "../context/errorDetection.js";
import { ContextBudgetExceededError } from "../context/errors.js";
import { BaseProvider } from "../core/baseProvider.js";
import { DEFAULT_MAX_STEPS } from "../core/constants.js";
import { streamAnalyticsCollector } from "../core/streamAnalytics.js";
import type { NeuroLink } from "../neurolink.js";
import { createProxyFetch } from "../proxy/proxyFetch.js";
import { observeGeneration } from "../telemetry/observation.js";
import { StepSpans, withGeneration } from "../telemetry/withSpan.js";
import type {
  DeferredUsage,
  LanguageModel,
  LanguageModelV3StreamPart,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  ModelsResponse,
  OpenAICompatBuildBodyArgs,
  OpenAICompatChatChoice,
  OpenAICompatChatMessage,
  OpenAICompatChatRequest,
  OpenAICompatChatResponse,
  OpenAICompatChatTool,
  OpenAICompatMessage,
  OpenAICompatResponseFormat,
  OpenAICompatSSEResult,
  OpenAICompatStreamChunk,
  OpenAICompatStreamLifecycleListeners,
  OpenAICompatToolCallWire,
  OpenAICompatToolChoiceWire,
  OpenAICompatV3CallToolChoice,
  OpenAICompatV3CallTools,
  Schema,
  StreamLoopArgs,
  EnhancedGenerateResult,
  GenerateStopReason,
  TextGenerationOptions,
  ValidationSchema,
  StepResult,
  StreamOptions,
  StreamResult,
  Tool,
  ToolExecutionSummaryInternal,
  ZodUnknownSchema,
  RunCoreStreamDetails,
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
  TimeoutError,
} from "../utils/timeout.js";
import { resolveRequestKind } from "../core/resolveRequestKind.js";
import {
  appendJsonSchemaInstruction,
  hasNativeDoGenerate,
  parseToolInput,
  resolveStepToolChoice,
  runNativeGenerateLoop,
  toNativeToolDeclaration,
  toPrepareStepRecord,
  validateToolInput,
} from "../core/nativeGenerateLoop.js";
import {
  resolveToolExecutionRecords,
  toolCallsFromSummaries,
} from "../core/toolExecutionRecorder.js";
import { RUN_CORE_STREAM_DETAILS } from "../core/runCore.js";
import { convertZodToJsonSchema } from "../utils/schemaConversion.js";
import {
  coerceJsonToSchema,
  recoverScalarRoot,
  schemaAccepts,
} from "../utils/json/coerce.js";
import { resolveToolChoice } from "../utils/toolChoice.js";
import { transformToolExecutions } from "../utils/transformationUtils.js";
import { withProviderRetry } from "../utils/providerRetry.js";
import { resolveDeferredTool } from "../tools/toolDiscovery.js";
import {
  buildAPIError,
  buildBody,
  buildToolsForOpenAI,
  buildWireToolNameMaps,
  createDeferredAnalytics,
  ensureJsonWordInBody,
  estimateWireTokens,
  mapNeuroLinkToolChoice,
  mergeUsage,
  messageBuilderToOpenAI,
  parseSSEStream,
  stringifyToolOutput,
  stripTrailingSlash,
  v3ResponseFormatToOpenAI,
  v3ToolChoiceToOpenAI,
  v3ToolsToOpenAI,
} from "./openaiChatCompletionsClient.js";
import { createStreamChannel } from "../core/streamChannel.js";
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

/**
 * Safety margin (tokens) when fitting `max_tokens` to a runtime-discovered
 * context window: the char-based input estimate and the backend's own prompt
 * framing differ by a few hundred tokens, so an exact fit would still 400.
 */
const WINDOW_FIT_MARGIN_TOKENS = getContextOverflowRefitMargin();

/**
 * Abstract HTTP+SSE provider for OpenAI chat-completions-shaped endpoints.
 */

/**
 * Did the model's text yield an object the caller's schema accepts?
 *
 * This is the trigger for the prompt-side structured-output fallback. It asks
 * the question the ai-package's structured-output parser used to ask by
 * throwing: did the native `response_format` attempt actually produce the
 * object. A schema we cannot validate with accepts everything, so an unknown
 * schema never forces a pointless second request.
 */
/**
 * Thrown internally to unwind to the "keep the original answer" path when a
 * structured-output re-ask completed but did not produce the object. Never
 * escapes executeNativeGenerate.
 */
class StructuredReformatRejected extends Error {}

const yieldsSchemaValidObject = (
  text: string,
  schema: ValidationSchema,
): boolean => {
  const coerced = coerceJsonToSchema(text, schema);
  return coerced !== null && schemaAccepts(schema, coerced.structuredData);
};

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
const resolveAgainstSchema = (
  text: string,
  schema: ValidationSchema,
): unknown | undefined => {
  const coerced = coerceJsonToSchema(text, schema);
  if (coerced !== null && schemaAccepts(schema, coerced.structuredData)) {
    return coerced.structuredData;
  }
  const scalar = recoverScalarRoot(text, schema);
  return scalar.kind === "accepted" ? scalar.value : undefined;
};

/**
 * The one place a finish reason becomes the unified spelling. Accepts the wire's
 * `finish_reason` (`tool_calls`, `content_filter`) and the unified spelling a
 * middleware's own finish part already carries (`tool-calls`, `content-filter`),
 * since both reach the stream path. Anything else, including `stop` and an
 * absent value, reads as `stop`. A wire `error` finish never gets here: the SSE
 * parser throws on it, and on a stream that ended with no terminal marker.
 */
const CHAT_USAGE = getWireUsage("openai-chat");
const CHAT_FINISH_REASONS = getFinishReasonMap(
  "openai-chat",
  "chatCompletions",
);
const toUnifiedFinishReason = (reason: string | null | undefined) =>
  translateFinishReason(CHAT_FINISH_REASONS, reason) as
    | "stop"
    | "length"
    | "tool-calls"
    | "content-filter";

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

async function* v3StreamToChunks(
  stream: ReadableStream<LanguageModelV3StreamPart>,
  onFinish: (
    part: Extract<LanguageModelV3StreamPart, { type: "finish" }>,
  ) => void,
): AsyncIterable<OpenAICompatStreamChunk> {
  const reader = stream.getReader();
  let done = false;
  try {
    while (true) {
      const next = await reader.read();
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

/**
 * Reasoning tokens of two billed generate passes, summed, as an optional field:
 * absent when neither pass reported any.
 */
function sumReasoningTokens(
  a: { reasoningTokens?: number },
  b: { reasoningTokens?: number },
): { reasoningTokens?: number } {
  const total = (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
  return total > 0 ? { reasoningTokens: total } : {};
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
  ): number | undefined {
    const limitScope = runtimeLimitScopeFor(this.config.baseURL);
    const ceiling = getRuntimeOutputCeiling(
      this.providerName,
      modelId,
      limitScope,
    );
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
    const window = getRuntimeContextWindow(
      this.providerName,
      modelId,
      limitScope,
    );
    if (window !== undefined) {
      const estimatedInput = estimateWireTokens(
        messages,
        tools,
        this.providerName,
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
    // Scoped to this endpoint unless it is the operator's: a window a user's
    // own endpoint reports never limits calls to anyone else's.
    registerRuntimeContextWindow(
      this.providerName,
      body.model,
      details.budgetTokens,
      runtimeLimitScopeFor(this.config.baseURL),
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
    const getTimeoutForOptions = (
      opts: Record<string, unknown> | undefined,
    ): number => this.getTimeout((opts ?? {}) as never);

    return {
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
        let json: OpenAICompatChatResponse;
        // Whether the response we end up consuming is SSE. Starts as the
        // provider's wire preference; the 400 fallback below can flip it
        // when a backend rejects `stream`/`stream_options` outright.
        let wireIsStreaming = sseWire;
        try {
          let res = await fetchImpl(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...getAuthHeaders(),
            },
            body: JSON.stringify(body),
            ...(composedSignal ? { signal: composedSignal } : {}),
          });
          if (!res.ok) {
            const apiErr = await buildAPIError(url, body, res);
            // One-shot 400 retry. The overflow corrector runs FIRST (it can
            // re-fit max_tokens from the provider's own numbers and also
            // self-heals the runtime window registry); its output then feeds
            // a subclass hook that may strip a rejected field (e.g. NIM's
            // chat_template / reasoning_budget), so a body that needs BOTH
            // fixes gets both — a plain `??` between the two would let
            // whichever ran first silently win and drop the other's fix. The
            // retry runs under the SAME timeout controller as the first
            // attempt, so the configured timeout caps the overall call —
            // matching the streaming path, which reuses its composed signal
            // for the retry.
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
            res = await fetchImpl(url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                ...getAuthHeaders(),
              },
              body: JSON.stringify(retryBody),
              ...(composedSignal ? { signal: composedSignal } : {}),
            });
            if (!res.ok) {
              throw await buildAPIError(url, retryBody, res);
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
            const sse = await parseSSEStream(monitored, () => {});
            // Re-shape the aggregate into the JSON-wire response so every
            // line below this point (content parts, finish-reason mapping,
            // usage clamping, response metadata) is shared verbatim between
            // the two wires and cannot drift.
            json = {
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
                            function: {
                              name: tc.name,
                              arguments: tc.argsBuffered,
                            },
                          })),
                        }
                      : {}),
                  },
                  finish_reason: sse.finishReason ?? "stop",
                },
              ],
              ...(sse.usage ? { usage: sse.usage } : {}),
            };
          } else {
            json = (await res.json()) as OpenAICompatChatResponse;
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
          request: { body },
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
  }

  /**
   * Streaming path — drives the chat-completions endpoint directly. No
   * streamText, no AI SDK orchestrator. Tool calls, multi-step loops,
   * telemetry, abort handling all inline.
   */
  /**
   * Native non-streaming generate.
   *
   * Drives the SAME `doGenerate` the ai loop drove — `buildDelegatingModel`'s,
   * reached through `getAISDKModel()` — and supplies only the multi-step tool
   * iteration around it. That matters: `doGenerate` is where the JSON-versus-SSE
   * wire choice lives (`useStreamingWireForGenerate()`, false by default), along
   * with the 400 retry, the context-overflow refit and the invalid-model
   * fallback. An earlier attempt ran generate through the STREAMING loop
   * instead and silently began sending `stream: true` on a path that had always
   * sent plain JSON; ten providers returned empty content against a
   * non-streaming body and a stream-rejecting backend failed outright. Loop
   * around doGenerate, never around streamOneStep.
   *
   * Tool turns are appended in the message-builder shape, which
   * `messageBuilderToOpenAI` already round-trips: an assistant message carrying
   * `tool-call` parts, then one `tool` message of `tool-result` parts.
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
    const modelId = await this.resolveModelName();
    // Middleware must wrap the model here. The native loop bypasses
    // BaseProvider.executeGeneration, and with it the only place middleware was
    // ever applied — a probe showed a caller's wrapGenerate running zero times
    // on every native provider while their onFinish still fired, because
    // onFinish had been special-cased and nothing else had.
    const model = await this.getAISDKModelWithMiddleware(options);
    // Runtime guard rather than an assertion: `LanguageModel` is a union that
    // includes a bare string id, and a double assertion through unknown is
    // banned by Critical Rule 14.
    if (!hasNativeDoGenerate(model)) {
      throw this.handleProviderError(
        new Error(`${this.providerName}: model handle exposes no doGenerate()`),
      );
    }
    const doGenerate = model.doGenerate.bind(model);

    const shouldUseTools = !options.disableTools && this.supportsTools();
    // `options.tools` arrives from BaseProvider's merge (getToolsForStream)
    // already event-wrapped, recorder-wrapped and discovery-partitioned. It
    // must be used AS IS: copying it would drop the discovery record's null
    // prototype and non-enumerable resolver, and tools search_tools hydrates
    // later land only in the original object.
    const toolsRecord = shouldUseTools
      ? (options.tools as Record<string, Tool>) || (await this.getAllTools())
      : {};

    // v3 tool shape — the same one doGenerate already converts internally.
    const v3Tools = shouldUseTools
      ? Object.entries(toolsRecord).map(([name, t]) =>
          toNativeToolDeclaration(name, t),
        )
      : undefined;
    const hasTools = !!v3Tools && v3Tools.length > 0;

    // Structured output rides response_format, which is what Output.object did
    // on the ai path. Suppressed where the provider says the combination with
    // tools is rejected.
    const schemaJson = options.schema
      ? (convertZodToJsonSchema(options.schema as ZodUnknownSchema) as Record<
          string,
          unknown
        >)
      : undefined;
    // Suppression is the DEFAULT (see suppressResponseFormatWithTools) and
    // tools ride along on virtually every turn, so for a `generate({ schema })`
    // call this is the ORDINARY path, not an edge case.
    const responseFormatSuppressed =
      schemaJson !== undefined &&
      hasTools &&
      this.suppressResponseFormatWithTools();
    const responseFormat =
      schemaJson && !responseFormatSuppressed
        ? {
            type: "json" as const,
            schema: schemaJson,
          }
        : undefined;

    const conversation = (await this.buildMessagesForStream(
      options as StreamOptions,
    )) as Array<Record<string, unknown>>;

    const toolExecutionSummaries: ToolExecutionSummaryInternal[] = [];
    const runLoop = (
      conv: Array<Record<string, unknown>>,
      format: typeof responseFormat,
      // Omit the tools for a pass that only has to reformat an answer the
      // model has already given. Dropping them is what makes `response_format`
      // legal again on a vendor that refuses the two together.
      withTools: boolean = true,
    ) => {
      // What this pass sends: the initial declarations, which the loop appends
      // to for tools discovery loads mid-turn, so the guard counts them too.
      const passTools = withTools && v3Tools ? [...v3Tools] : undefined;
      return runNativeGenerateLoop(
        {
          doGenerate,
          provider: this.providerName,
          ...createNativeGenerateGuard({
            provider: this.providerName,
            availableInputTokens: getAvailableInputTokens(
              this.providerName,
              modelId,
              options.maxTokens ?? undefined,
            ),
            // Runs on every step of the generate loop, so a cyclic or
            // oversized tool schema must not throw the turn away. Shares the
            // estimator's own serializer: its fallback over-reports, which
            // makes the guard fire rather than silently size the overhead at
            // nothing.
            // Charge the guard only for what this pass actually sends. A
            // reformat pass runs with `withTools === false` and omits `tools`
            // from the request (see the spread below), so counting them here
            // over-reports the fixed overhead. That inflation is not cosmetic:
            // it feeds `planLoopGuardReclaim`, so a large tool schema can push
            // the estimate past the reclaim threshold and drop older tool
            // exchanges out of a reformat request that would have fit.
            getFixedOverheadTokens: () =>
              estimateTokens(
                serializeForEstimate({
                  ...(passTools ? { tools: passTools } : {}),
                  responseFormat: format,
                }),
                this.providerName,
              ),
          }),
          conversation: conv,
          ...(passTools ? { tools: passTools } : {}),
          toolsRecord,
          // The same tool_choice the stream path sends (resolveToolChoice:
          // the caller's choice, else "auto" whenever tools are declared), so
          // generate() and stream() put one request on the wire. "auto" is the
          // Chat Completions default when tools are present, so this changes
          // the bytes, not the vendor's behavior.
          ...(withTools && hasTools
            ? { toolChoice: resolveToolChoice(options, toolsRecord, true) }
            : {}),
          ...(options.toolChoiceSteps !== undefined
            ? { toolChoiceSteps: options.toolChoiceSteps }
            : {}),
          ...(options.prepareStep ? { prepareStep: options.prepareStep } : {}),
          modelId,
          // The per-call `timeout` keeps its per-MODEL-CALL meaning once
          // `turnTimeoutMs` owns the whole-turn deadline, and it reaches the
          // model layer only through this channel. Without it each step fell
          // back to the provider default, so a caller asking for a short
          // per-call timeout got the default on every request.
          ...(typeof options.timeout === "number"
            ? {
                providerOptions: {
                  neurolink: { timeoutMs: options.timeout },
                },
              }
            : {}),
          ...(format ? { responseFormat: format } : {}),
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
          // withProviderRetry + handleProviderError are what the ai loop
          // supplied around each call: without them a 429 surfaces as a raw
          // upstream string instead of a RateLimitError, and a throttle is
          // never retried.
          runStep: (call) =>
            withProviderRetry<Record<string, unknown>>(
              call,
              trace.getActiveSpan() ?? undefined,
              `${this.providerName} generate`,
              undefined,
              options.abortSignal,
            ).catch((err) => {
              throw this.handleProviderError(err);
            }),
          onRejectedToolCall: (name, error, id) =>
            this.emitRejectedToolCall(name, error, id),
        },
        toolExecutionSummaries,
      );
    };

    // Structured output rides `response_format` first. When a vendor rejects
    // that outright — a tools/JSON-mode conflict, or a schema its constrained
    // decoder will not accept — the recovery is to ask for the same object in
    // words instead: drop `response_format` and spell the JSON Schema into the
    // system prompt, letting coerceJsonToSchema recover the object from text.
    //
    // Ported from GenerationHandler's `promptJsonInstruction` fallback on the
    // ai-package path, which has since been deleted — GMI Cloud's MiniMax
    // endpoint, the one it was written for, is a Tier-2 catalog provider on
    // this very base class, so without this the recovery would simply not
    // happen for it.
    let promptSideFallbackRan = false;
    let loop: Awaited<ReturnType<typeof runNativeGenerateLoop>>;
    try {
      loop = await runLoop(conversation, responseFormat);
    } catch (error) {
      const recoverable =
        responseFormat !== undefined &&
        recoverAction("openai-compatible", error) === "schemaInSystemPrompt";
      if (!recoverable) {
        throw error;
      }
      logger.warn(
        `[${this.providerName}] provider rejected response_format — retrying with the schema in the system prompt`,
        { provider: this.providerName, model: modelId },
      );
      // Re-asking after this fallback would bill the same request again.
      promptSideFallbackRan = true;
      loop = await runLoop(
        appendJsonSchemaInstruction(conversation, responseFormat.schema),
        undefined,
      );
    }

    // The vendor can also IGNORE `response_format` and answer in prose without
    // erroring at all — GMI Cloud's MiniMax endpoint does exactly that, and it
    // is the case the fallback was written for. On the ai-package path the
    // structured-output parser threw on the unparseable answer, so the catch
    // above was reached; the native loop has no such parser, so the silent
    // case sailed through and handed the caller prose. Same recovery, keyed on
    // the result rather than on an exception.
    if (
      !promptSideFallbackRan &&
      responseFormat !== undefined &&
      options.schema !== undefined &&
      !yieldsSchemaValidObject(loop.text, options.schema as ValidationSchema)
    ) {
      logger.warn(
        `[${this.providerName}] response_format did not yield a schema-valid object — retrying with the schema in the system prompt`,
        { provider: this.providerName, model: modelId },
      );
      // Unlike the catch above — where the first call threw and reported no
      // usage — this branch is reached from a call that SUCCEEDED and was
      // billed. Replacing `loop` outright would drop the tool phase's tokens
      // from the caller's usage while the vendor still charges for them.
      const rejected = loop;
      const retried = await runLoop(
        appendJsonSchemaInstruction(conversation, responseFormat.schema),
        undefined,
      );
      loop = {
        ...retried,
        inputTokens: rejected.inputTokens + retried.inputTokens,
        outputTokens: rejected.outputTokens + retried.outputTokens,
        cacheReadTokens:
          (rejected.cacheReadTokens ?? 0) + (retried.cacheReadTokens ?? 0),
        cacheWriteTokens:
          (rejected.cacheWriteTokens ?? 0) + (retried.cacheWriteTokens ?? 0),
        ...sumReasoningTokens(rejected, retried),
      };
    }

    // Ordinary case: tools rode along, so response_format was dropped and the
    // model was never asked for JSON at all. Recover it with a tool-free
    // re-ask. See reformatWithoutTools for why it is not done in the prompt.
    if (responseFormatSuppressed && schemaJson && options.schema) {
      loop = await this.reformatWithoutTools({
        toolPhase: loop,
        conversation,
        schemaJson,
        schema: options.schema as ValidationSchema,
        runLoop,
        modelId,
        abortSignal: options.abortSignal,
      });
    }

    const { text, finishReason, toolsUsed } = loop;
    const inputTokens = loop.inputTokens;
    const outputTokens = loop.outputTokens;
    // `loop.rawFinishReason` is where reformatWithoutTools's raw/unified
    // pairing lands — without forwarding it here, that pairing logic is
    // computed but never reaches the caller, and `result.rawFinishReason`
    // is silently undefined regardless of what the tool phase reported.

    // stopReason / stepsUsed parity with the other native loops (Vertex
    // Gemini / Claude / Bedrock) and with the ai-package path this replaced.
    // Without them a consumer cannot tell a completed turn from one the step
    // cap truncated: the turn that ends on a `tool-calls` finish with the
    // budget spent is exactly the case the caller configured `maxSteps` to
    // bound, and reporting it as a plain completion hides that.
    const stepsUsed = loop.steps;
    const stopReason: GenerateStopReason =
      stepsUsed >= (options.maxSteps || DEFAULT_MAX_STEPS) &&
      finishReason === "tool-calls"
        ? "step-cap"
        : finishReason === "error"
          ? "provider-error"
          : "completed";

    const enhanced: EnhancedGenerateResult = {
      content: text,
      provider: this.providerName,
      model: modelId,
      finishReason,
      ...(loop.rawFinishReason
        ? { rawFinishReason: loop.rawFinishReason }
        : {}),
      stopReason,
      stepsUsed,
      usage: {
        input: inputTokens,
        output: outputTokens,
        // `inputTokens` is the disjoint (uncached) figure — doGenerate
        // already subtracts the overlapping prompt_tokens_details.cached_tokens
        // subset before handing it to the loop — so cache tokens must be
        // added back in here to keep `total` billing-complete.
        total:
          inputTokens +
          outputTokens +
          loop.cacheReadTokens +
          loop.cacheWriteTokens,
        // doGenerate reads prompt_tokens_details.cached_tokens, and the loop
        // carries the counters out; discarding them here billed cached input
        // at the full rate in calculateCost and made cache effectiveness
        // invisible. Anthropic's native path already forwards both.
        ...(loop.cacheReadTokens
          ? { cacheReadTokens: loop.cacheReadTokens }
          : {}),
        ...(loop.cacheWriteTokens
          ? { cacheCreationTokens: loop.cacheWriteTokens }
          : {}),
        // Reasoning tokens are a subset of `output`, reported as the stream
        // path reports them (TokenUsage.reasoning); generate() dropped them.
        ...(loop.reasoningTokens ? { reasoning: loop.reasoningTokens } : {}),
      },
      responseTime: Date.now() - startTime,
      ...(loop.reasoning ? { reasoning: loop.reasoning } : {}),
      // Also as the top-level count generate() forwards (neurolink.ts reads
      // result.reasoningTokens), matching what the collect path reports.
      ...(loop.reasoningTokens
        ? { reasoningTokens: loop.reasoningTokens }
        : {}),
      toolsUsed,
      toolCalls: toolCallsFromSummaries(toolExecutionSummaries),
      toolExecutions: resolveToolExecutionRecords(
        options,
        transformToolExecutions(toolExecutionSummaries),
      ),
      enhancedWithTools: toolsUsed.length > 0,
    };

    return this.finalizeNativeGenerate(
      enhanced,
      options,
      startTime,
      toolExecutionSummaries,
    );
  }

  /**
   * Recover structured output on a turn where tools forced `response_format`
   * off the wire.
   *
   * Runs only after the tool turn is complete, and only when its answer does
   * not already satisfy the schema. The re-ask drops the tools, which is what
   * makes native `response_format` legal again on a vendor that refuses the two
   * together, so this is a formatting pass over an answer the model has already
   * produced rather than a second attempt at the question.
   *
   * The schema is deliberately NOT spelled into the tool turn's system prompt
   * instead. That was tried and reverted: a model handed a JSON Schema next to a
   * tool list can read it as another tool — Groq's llama-3.3 answers by calling
   * one named "json", which the server rejects — turning a wrong answer into a
   * hard error.
   *
   * Returns the merged result, or the untouched `toolPhase` whenever the re-ask
   * cannot be run or cannot be trusted, so it can improve an outcome but never
   * degrade one.
   */
  private async reformatWithoutTools(args: {
    toolPhase: Awaited<ReturnType<typeof runNativeGenerateLoop>>;
    conversation: Array<Record<string, unknown>>;
    schemaJson: Record<string, unknown>;
    schema: ValidationSchema;
    runLoop: (
      conv: Array<Record<string, unknown>>,
      format: { type: "json"; schema: Record<string, unknown> } | undefined,
      withTools?: boolean,
    ) => Promise<Awaited<ReturnType<typeof runNativeGenerateLoop>>>;
    modelId: string;
    abortSignal?: AbortSignal;
  }): Promise<Awaited<ReturnType<typeof runNativeGenerateLoop>>> {
    const {
      toolPhase,
      conversation,
      schemaJson,
      schema,
      runLoop,
      modelId,
      abortSignal,
    } = args;
    let loop = toolPhase;
    // A function, not a captured boolean: the signal is read once before the
    // re-ask and again after it, and it can legitimately flip in between — a
    // const would let the compiler narrow the second read away.
    const isCancelled = (): boolean => abortSignal?.aborted === true;
    // The suppressed case, which is the ordinary one: tools rode along, so
    // `response_format` was dropped — and because BOTH branches above are keyed
    // on `responseFormat !== undefined`, the very condition that dropped it also
    // disabled the fallback that would have asked for the object in words. The
    // model was never asked for JSON in any form, answered in prose, and
    // `structuredData` came back unset, breaking the documented
    // `generate({ schema })` guarantee.
    //
    // The fix is NOT to spell the schema into the system prompt of the tool
    // turn. That collides with the tool-call channel: Groq's llama-3.3, handed
    // a JSON Schema while tools are declared, answers by trying to call a tool
    // literally named "json", and the server rejects the turn outright — a hard
    // error where there used to be a merely wrong answer.
    //
    // Instead, let the tool turn finish untouched and re-ask ONCE with the
    // tools removed, which is what makes native `response_format` legal again.
    // By then the tool phase is over and this is a pure formatting pass over an
    // answer the model has already produced.
    //
    // Wrapped so it can only ever improve the outcome: if the reformat pass
    // fails for any reason, the original tool-phase result stands and the turn
    // succeeds exactly as it did before.
    if (
      // Nothing to reformat. An empty completion has its own handling
      // downstream, and asking a model to restate a blank answer as JSON
      // invites it to invent one.
      loop.text.trim().length > 0 &&
      // Already cancelled: starting a second request here could only burn
      // quota on a turn nobody is waiting for.
      !isCancelled() &&
      !yieldsSchemaValidObject(loop.text, schema)
    ) {
      logger.warn(
        `[${this.providerName}] tools suppressed response_format and the answer is not schema-valid — re-asking once without tools`,
        { provider: this.providerName, model: modelId },
      );
      // Every request this block makes is billed, including the ones whose
      // ANSWER is discarded — a re-ask the vendor answered off-schema, and a
      // re-ask rejected below for still not being the object. Accumulate as
      // each response lands rather than reading the survivor at the end,
      // because the acceptance throw unwinds past the merge: reporting only
      // the kept response would bill a four-request turn as a two-request one.
      const billedReask = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      };
      const bill = (
        billed: Awaited<ReturnType<typeof runNativeGenerateLoop>>,
      ): void => {
        billedReask.inputTokens += billed.inputTokens;
        billedReask.outputTokens += billed.outputTokens;
        billedReask.cacheReadTokens += billed.cacheReadTokens ?? 0;
        billedReask.cacheWriteTokens += billed.cacheWriteTokens ?? 0;
        billedReask.reasoningTokens += billed.reasoningTokens ?? 0;
      };
      try {
        // `conversation` is load-bearing here, and its contents are not
        // obvious: runNativeGenerateLoop PUSHES each assistant tool-call turn
        // and each tool-result turn onto this very array, but breaks out before
        // pushing the final text answer. So it already carries the whole tool
        // exchange and is missing exactly one message — the answer — which is
        // what the assistant turn below supplies. That is what lets the
        // reformat restate tool-derived values instead of re-answering blind.
        // If that loop is ever changed to build a new array instead of pushing
        // onto its input, this call must be changed to take the loop's
        // conversation, or the reformat goes blind to the tools.
        const reaskConversation = [
          ...conversation,
          { role: "assistant", content: toolPhase.text },
          {
            role: "user",
            content:
              // "value", not "object": ValidationSchema also accepts array
              // and scalar roots (z.array(...), z.string()). Demanding an
              // object told a compliant model to emit something those roots
              // can never satisfy, so yieldsSchemaValidObject rejected every
              // such re-ask and the recovery silently never fired for them.
              "Return that same answer as a single JSON value conforming to " +
              "the required schema. No prose before or after it, and no " +
              "markdown code fence.",
          },
        ];
        // Two strategies, native first. A vendor can reject the SCHEMA itself
        // rather than the request: Groq answers a non-object root with
        // "invalid JSON schema for response_format: schema must have type
        // 'object'", so every array- and scalar-root schema fails here. The
        // non-suppressed path already degrades to spelling the schema into the
        // prompt (its catch classifies that error via
        // isToolsSchemaConflictError); this path has to do the same or the
        // recovery is dead for exactly the roots the "value" wording was meant
        // to serve. Still tools-free either way, so response_format stays legal.
        let reformatted;
        let schemaSpelledOut = false;
        try {
          reformatted = await runLoop(
            reaskConversation,
            { type: "json" as const, schema: schemaJson },
            false,
          );
          bill(reformatted);
        } catch (nativeFormatError) {
          if (isCancelled()) {
            throw nativeFormatError;
          }
          logger.warn(
            `[${this.providerName}] the re-ask's response_format was rejected — retrying with the schema in the prompt`,
            {
              provider: this.providerName,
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
            false,
          );
          bill(reformatted);
          schemaSpelledOut = true;
        }
        // A vendor whose `response_format` cannot carry a schema does not
        // reject the request — it accepts it and answers with JSON of a shape
        // it invented, because the schema never reached the model. DeepSeek is
        // the standing case: it supports only `json_object`, so the native
        // re-ask above returns well-formed JSON echoing the format envelope
        // (`{"type":"json_object","value":…}`) instead of the schema, and the
        // acceptance check below would keep the prose and count the recovery a
        // loss. The rejection branch already knows the remedy, so reach it by
        // OUTCOME as well as by exception: one more tools-free pass with the
        // schema spelled into the prompt. It costs an extra request only on a
        // turn that was already going to be thrown away.
        if (
          !schemaSpelledOut &&
          !isCancelled() &&
          !yieldsSchemaValidObject(reformatted.text, schema)
        ) {
          logger.warn(
            `[${this.providerName}] the re-ask's response_format carried no schema — retrying with the schema in the prompt`,
            { provider: this.providerName, model: modelId },
          );
          reformatted = await runLoop(
            appendJsonSchemaInstruction(reaskConversation, schemaJson),
            undefined,
            false,
          );
          bill(reformatted);
        }
        // Accept the reformat ONLY if it actually produced the object. Sending
        // response_format is not the same as being obeyed: some vendors ignore
        // it outright (the branch above this one exists for precisely that),
        // and the pass can also be cut short by the same maxTokens cap the
        // prose answer just used. Without this check a substantive prose answer
        // could be replaced by a worse non-answer, which is the one thing this
        // fallback must never do.
        if (!yieldsSchemaValidObject(reformatted.text, schema)) {
          logger.warn(
            `[${this.providerName}] the tool-free re-ask did not yield a schema-valid object either; keeping the original answer`,
            { provider: this.providerName, model: modelId },
          );
          throw new StructuredReformatRejected();
        }
        // Keep the tool phase's accounting. The reformat pass ran without
        // tools, so on its own it reports no tool use and only its own tokens —
        // publishing that verbatim would erase the tools the turn really did
        // call and under-report what the turn really did cost.
        loop = {
          ...reformatted,
          toolsUsed: [
            ...new Set([...toolPhase.toolsUsed, ...reformatted.toolsUsed]),
          ],
          inputTokens: toolPhase.inputTokens + billedReask.inputTokens,
          outputTokens: toolPhase.outputTokens + billedReask.outputTokens,
          cacheReadTokens:
            (toolPhase.cacheReadTokens ?? 0) + billedReask.cacheReadTokens,
          cacheWriteTokens:
            (toolPhase.cacheWriteTokens ?? 0) + billedReask.cacheWriteTokens,
          ...sumReasoningTokens(toolPhase, billedReask),
          // NOT summed. `steps` is the agentic-loop budget that `maxSteps`
          // bounds, and the reformat is not a tool step — it runs after the
          // loop, with no tools. Adding it lets `stepsUsed` exceed the very
          // bound it is measured against, and pushes a tool phase that stopped
          // one step short of the cap over the `stepsUsed >= maxSteps`
          // threshold below, reporting a "step-cap" that never happened.
          steps: toolPhase.steps,
          // Only the TOOL phase can end for an alarming reason — the reformat
          // runs without tools and stops on its own — so any tool-phase reason
          // other than a clean "stop" is a signal the caller must still get.
          // Taking the reformat's cheerful "stop" verbatim would erase it:
          // "tool-calls" is what the step-cap stopReason just below is derived
          // from, and "length" is what tells the truncation machinery the
          // underlying answer was cut off. A turn cut short would report itself
          // as a clean completion. Deferring to the reformat only on a clean
          // tool phase also lets a reformat that itself hit the cap surface its
          // own "length".
          //
          // `rawFinishReason` moves WITH it. It arrives via the spread, so
          // taking the tool phase's unified reason while leaving the reformat's
          // raw one would hand a consumer a contradictory pair — unified
          // "length" beside raw "stop".
          ...(toolPhase.finishReason !== "stop"
            ? {
                finishReason: toolPhase.finishReason,
                // Override unconditionally: even when the tool phase has no
                // raw reason of its own, the reformat's raw "stop" must not
                // survive alongside a non-"stop" unified reason — that
                // contradictory pairing is exactly what this block exists to
                // prevent.
                rawFinishReason: toolPhase.rawFinishReason,
              }
            : { finishReason: reformatted.finishReason }),
        };
      } catch (reformatError) {
        // A caller who cancelled deserves their cancellation, but OUR OWN turn
        // deadline must not turn an answer they used to receive into an error:
        // withTurnTimeout races no timer, it only translates errors, so a
        // deadline reached DURING the reformat would do exactly that. The two
        // are distinguishable even though both arrive on one composed signal —
        // AbortSignal.any propagates the reason of whichever fired, and the
        // turn timer aborts with a TimeoutError. So: our deadline keeps the
        // tool-phase answer, a caller's abort propagates.
        if (isCancelled() && !(abortSignal?.reason instanceof TimeoutError)) {
          throw reformatError;
        }
        if (!(reformatError instanceof StructuredReformatRejected)) {
          logger.warn(
            `[${this.providerName}] the tool-free structured-output re-ask failed; keeping the original answer`,
            {
              provider: this.providerName,
              model: modelId,
              error:
                reformatError instanceof Error
                  ? reformatError.message
                  : String(reformatError),
            },
          );
        }
        // The answer is the tool phase's, but the cost is not: the re-ask
        // requests above were charged for whether or not their answers were
        // used. `loop` is still the untouched tool phase here — the merge
        // above never ran — so carry the bill onto it.
        loop = {
          ...loop,
          inputTokens: loop.inputTokens + billedReask.inputTokens,
          outputTokens: loop.outputTokens + billedReask.outputTokens,
          cacheReadTokens:
            (loop.cacheReadTokens ?? 0) + billedReask.cacheReadTokens,
          cacheWriteTokens:
            (loop.cacheWriteTokens ?? 0) + billedReask.cacheWriteTokens,
          ...sumReasoningTokens(loop, billedReask),
        };
      }
    }
    return loop;
  }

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
   * re-asked once without tools — the same recovery `reformatWithoutTools`
   * performs for generate(), reusing its acceptance rule
   * (`yieldsSchemaValidObject`) and its two-strategy fallback (native
   * `response_format` first, the schema spelled into the prompt if a vendor
   * rejects that).
   *
   * Returns `undefined` on every failure path rather than throwing: a turn
   * whose text the caller has already consumed and streamed to their UI must
   * not be turned into an error by a follow-up they never asked for.
   */
  private async resolveStreamStructuredData(args: {
    schema: ValidationSchema;
    schemaJson: Record<string, unknown>;
    text: string;
    conversation: Array<Record<string, unknown>> | undefined;
    modelId: string;
    abortSignal?: AbortSignal;
    options: StreamOptions;
  }): Promise<
    | {
        data: unknown;
        usage: { inputTokens: number; outputTokens: number };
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
      const model = await this.getAISDKModelWithMiddleware(options);
      if (!hasNativeDoGenerate(model)) {
        return undefined;
      }
      logger.warn(
        `[${this.providerName}] streamed answer is not schema-valid — re-asking once without tools`,
        { provider: this.providerName, model: modelId },
      );
      const doGenerate = model.doGenerate.bind(model);
      // Every request here is billed, including one whose ANSWER is
      // discarded (a native-format attempt the vendor rejected, or a re-ask
      // that came back off-schema). Accumulate as each response lands rather
      // than reading the survivor, for the same reason the generate path
      // does: otherwise a two-request recovery reports as one.
      const billed = { inputTokens: 0, outputTokens: 0 };
      const runLoop = (
        conv: Array<Record<string, unknown>>,
        format: { type: "json"; schema: Record<string, unknown> } | undefined,
      ) =>
        runNativeGenerateLoop(
          {
            doGenerate,
            provider: this.providerName,
            conversation: conv,
            toolsRecord: {},
            modelId,
            ...(format ? { responseFormat: format } : {}),
            maxSteps: 1,
            ...(options.maxTokens
              ? { maxOutputTokens: options.maxTokens }
              : {}),
            ...(abortSignal ? { abortSignal } : {}),
            runStep: (call) => call(),
          },
          [],
        ).then((loopResult) => {
          billed.inputTokens += loopResult.inputTokens;
          billed.outputTokens += loopResult.outputTokens;
          return loopResult;
        });
      // `conversation` here is the STREAMING loop's own array (see
      // executeToolBatch), which is already wire-shaped: an assistant turn
      // that called a tool carries a real `tool_calls` field and the matching
      // reply is a `{role: "tool", tool_call_id, content}` message — not the
      // ai-sdk-parts shape `messageBuilderToOpenAI` expects from `doGenerate`'s
      // `options.prompt`. Re-running `runNativeGenerateLoop` on those turns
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
        if (isCancelled()) {
          throw nativeFormatError;
        }
        logger.warn(
          `[${this.providerName}] the stream re-ask's response_format was rejected — retrying with the schema in the prompt`,
          {
            provider: this.providerName,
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
      // Sending response_format is not the same as being obeyed: accept the
      // reformat only if it actually produced the object.
      const reaskedValue = resolveAgainstSchema(reformatted.text, schema);
      if (reaskedValue === undefined) {
        logger.warn(
          `[${this.providerName}] the tool-free stream re-ask did not yield a schema-valid value either; leaving structuredData unset`,
          { provider: this.providerName, model: modelId },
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
        `[${this.providerName}] the tool-free structured-output re-ask failed for a stream; leaving structuredData unset`,
        {
          provider: this.providerName,
          model: modelId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return undefined;
    }
  }

  protected async executeStream(
    options: StreamOptions,
    _analysisSchema?: ZodUnknownSchema | Schema<unknown>,
  ): Promise<StreamResult> {
    this.validateStreamOptions(options);

    const startTime = Date.now();
    const timeout = this.getTimeout(options, "stream");
    const timeoutController = createTimeoutController(
      timeout,
      this.providerName,
      "stream",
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
      // Same identity rule as executeNativeGenerate: the merged record is
      // the discovery hot record and is never copied here.
      toolsRecord = shouldUseTools
        ? (options.tools as Record<string, Tool>) || (await this.getAllTools())
        : {};
      // Wire-name mapping: only materializes when a registered tool name is
      // outside the OpenAI-compatible alphabet (see buildWireToolNameMaps).
      wireNameMaps = shouldUseTools
        ? buildWireToolNameMaps(Object.keys(toolsRecord))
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
    const responseFormat: OpenAICompatResponseFormat | undefined =
      schemaJson && !responseFormatSuppressed
        ? this.adjustResponseFormat(
            v3ResponseFormatToOpenAI({ type: "json", schema: schemaJson }),
            modelId,
          )
        : undefined;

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

    // Model middleware on the streaming path.
    //
    // The base model below is not `buildDelegatingModel()`'s — that one's
    // `doGenerate` is a single wire call and its `doStream` is a stub. This
    // one's `doStream` starts the real multi-step stream loop, which is what
    // "produce the stream for this request" means here. Wrapping it gives the
    // streaming path the contract the generate path has always had:
    // `transformParams` can rewrite the prompt before a byte is sent, and
    // `wrapStream` can observe, filter, or replace the stream outright.
    //
    // Honoured on the way back in: `prompt`, `maxOutputTokens`, `temperature`,
    // `topP` and `stopSequences`. `tools` is offered read-only — a
    // middleware that rewrites it gets a WARN rather than a silent drop,
    // because re-deriving the wire tool list here would diverge from
    // `buildToolsForOpenAI`.
    const v3Tools = openAITools?.map((t) => ({
      type: "function" as const,
      name: t.function.name,
      description: t.function.description,
      inputSchema: t.function.parameters,
    }));
    const v3Params: LanguageModelV3CallOptions = {
      prompt: promptMessages as LanguageModelV3CallOptions["prompt"],
      ...(v3Tools ? { tools: v3Tools } : {}),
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
    };

    let loopPromise:
      | Promise<
          Awaited<ReturnType<OpenAIChatCompletionsProvider["runStreamLoop"]>>
        >
      | undefined;
    // The wire conversation only exists once `doStream` actually runs, and it
    // is built from the MIDDLEWARE-TRANSFORMED prompt, so it cannot be
    // reconstructed from `promptMessages` afterwards. Captured here so the
    // post-drain structured-output re-ask (resolveStreamStructuredData) can
    // build on the same turn the model actually saw. Stays undefined when a
    // middleware short-circuits the request — the case where there is no
    // turn to build on at all.
    let loopConversation: Array<Record<string, unknown>> | undefined;
    // Cell-3 identity fix: the last model id the SERVER actually echoed on
    // the wire (via `onModelObserved`, see `runStreamLoop`), distinct from
    // the pre-call resolved/requested `modelId` below. Stays undefined for
    // backends that never echo `model` on a chunk, in which case the
    // `result.model` getter falls back to `modelId` — unchanged behavior.
    let observedServerModel: string | undefined;
    const providerNameForLoop = this.providerName;
    const streamBaseModel: LanguageModelV3 = {
      specificationVersion: "v3" as const,
      provider: providerNameForLoop,
      modelId,
      supportedUrls: {},
      doGenerate: async (params) => {
        const model = await this.getAISDKModel();
        if (typeof model === "string") {
          throw new Error("Native model handle required");
        }
        return model.doGenerate(params);
      },
      doStream: async (params) => {
        if (params?.tools !== undefined && params.tools !== v3Tools) {
          logger.warn(
            `${providerNameForLoop}: middleware rewrote 'tools' on the streaming path; tool rewrites are not applied to the wire request yet — the original tool list was sent.`,
          );
        }
        const transformedPrompt = Array.isArray(params?.prompt)
          ? (params.prompt as OpenAICompatMessage[])
          : promptMessages;
        const conversation = messageBuilderToOpenAI(
          transformedPrompt,
          wireNameMaps?.toWire,
          this.replayReasoningContent(),
        );
        loopConversation = conversation as Array<Record<string, unknown>>;
        const sampled: StreamOptions = {
          ...options,
          ...(typeof params?.maxOutputTokens === "number"
            ? { maxTokens: params.maxOutputTokens }
            : {}),
          ...(typeof params?.temperature === "number"
            ? { temperature: params.temperature }
            : {}),
          ...(typeof params?.topP === "number" ? { topP: params.topP } : {}),
          // An empty list is kept, so a middleware can clear the caller's stop
          // sequences as well as replace them.
          ...(Array.isArray(params?.stopSequences)
            ? { stopSequences: params.stopSequences }
            : {}),
        };
        loopPromise = this.runStreamLoop({
          maxSteps,
          modelId,
          url,
          fetchImpl,
          abortSignal,
          onStreamActivity: timeoutController?.reset,
          options: sampled,
          conversation,
          openAITools,
          // No declared tools → no tool_choice, and the hook is not consulted:
          // a forced choice on a tool-less request is a 400.
          stepToolChoice: async (step, steps) =>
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
                  wireNameMaps?.toWire,
                )
              : undefined,
          toolsRecord,
          toolNameFromWire: wireNameMaps?.fromWire,
          toolsUsed,
          toolExecutionSummaries,
          pushChunk: channel.push,
          closeChannel: channel.close,
          resolveUsage,
          resolveFinish,
          responseFormat,
          onModelObserved: (model) => {
            observedServerModel = model;
          },
        });
        const completion: Promise<LanguageModelV3StreamPart> = loopPromise.then(
          () =>
            Promise.all([usagePromise, finishPromise]).then(
              ([usage, reason]) => ({
                type: "finish" as const,
                finishReason: { unified: reason },
                usage: {
                  inputTokens: {
                    total: usage.promptTokens,
                    cacheRead: usage.cacheReadTokens,
                  },
                  outputTokens: { total: usage.completionTokens },
                },
              }),
            ),
        );
        // The producer can reject before the consumer pulls its terminal event.
        void completion.catch(() => undefined);
        return {
          stream: chunksToV3Stream(channel.iterable, completion, () =>
            consumerAbortController.abort(),
          ),
        };
      },
    };

    // A middleware chain that blocks (guardrails' precall path) returns its own
    // stream without calling `doStream`, so the loop may never start. Every
    // later reader of `loopPromise` has to tolerate that.
    let chunkSource: AsyncIterable<OpenAICompatStreamChunk>;
    try {
      const wrappedStreamModel = await this.applyMiddlewareToModel(
        streamBaseModel,
        options,
      );
      if (typeof wrappedStreamModel === "string") {
        throw new Error("Native stream model handle required");
      }
      const { stream } = await wrappedStreamModel.doStream(v3Params);
      chunkSource = v3StreamToChunks(stream, (part) => {
        if (!loopPromise) {
          const input = part.usage.inputTokens.total ?? 0;
          const output = part.usage.outputTokens.total ?? 0;
          // `total` is cache-INCLUSIVE (OpenAI-style prompt_tokens), so the
          // cached portion has to be split out here the same way
          // doGenerate/toDeferredUsage do — otherwise this branch bills the
          // cached tokens at the full input rate instead of the cheaper
          // cacheRead rate. Clamped like the other call sites in this file
          // in case a gateway reports cacheRead > total.
          const { rest: uncachedInput, part: cacheRead } = splitIncludedCount(
            input,
            part.usage.inputTokens.cacheRead ?? 0,
          );
          resolveUsage({
            promptTokens: uncachedInput,
            completionTokens: output,
            totalTokens: input + output,
            ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
          });
          resolveFinish(part.finishReason.unified);
        }
      });
    } catch (error) {
      consumerAbortController.abort();
      channel.close();
      cleanupTimeouts();
      throw error;
    }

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
        // `loopPromise` is undefined when a middleware blocked the request
        // before `doStream` ran, in which case there is no loop to surface.
        const loopOutcome = await loopPromise;
        // Native loops settle the finish promise before returning. A
        // middleware can close its synthetic stream without calling doStream,
        // leaving no loop to settle it. A promise settles once, so an explicit
        // finish part already observed still wins.
        //
        // `rawFinishReason` is the verbatim vendor value (e.g. "stop",
        // "length", "tool_calls", "content_filter") and is accurate the
        // moment the wire stream itself finished, independent of whatever
        // post-stream work follows. The graded `finishReason` is set later,
        // once that post-stream work (the structured-output re-ask below)
        // has actually succeeded — see the assignment after that block.
        if (!loopPromise) {
          resolveFinish("stop");
        }
        const rawFinishReason = await finishPromise;
        streamMetadata.rawFinishReason = rawFinishReason;
        // Structured output for a `stream({ schema })` turn. Runs HERE —
        // after the stream is fully drained — so a tool-free re-ask (when the
        // streamed answer isn't already schema-valid) never reaches
        // `wrapStream` and a caller's guardrail middleware never sees a
        // second stream it did not ask for.
        //
        // When a middleware short-circuited the request, `loopPromise` is
        // undefined and `schemaText` is empty, so this resolves to nothing
        // and the field stays absent rather than hanging a reader.
        if (options.schema && schemaJson) {
          const resolved = await self.resolveStreamStructuredData({
            schema: options.schema as ValidationSchema,
            schemaJson,
            text: schemaText,
            conversation: loopConversation,
            modelId,
            abortSignal,
            options,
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
          if (
            resolved &&
            (resolved.usage.inputTokens > 0 || resolved.usage.outputTokens > 0)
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
        // What run() needs to rebuild generate()'s result (steps, stop
        // reason and tool call ids), under a hidden key: stream() callers
        // see no change, since nothing else reads it and spreads skip it.
        if (loopOutcome) {
          // A drained stream never finished in error (that path throws), so
          // the generate loop's "provider-error" case cannot arise here.
          const unified = toUnifiedFinishReason(rawFinishReason);
          const details: RunCoreStreamDetails = {
            stepsUsed: loopOutcome.steps,
            stopReason:
              loopOutcome.steps >= maxSteps && unified === "tool-calls"
                ? "step-cap"
                : "completed",
            toolCallIds: toolExecutionSummaries.map((s) => s.toolCallId ?? ""),
            toolStartTimes: toolExecutionSummaries.map((s) =>
              s.startTime.getTime(),
            ),
            finalStepText: loopOutcome.finalStepText,
          };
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
        if (!loopPromise) {
          resolveUsage({
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
          });
          resolveFinish("stop");
        }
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
    // Cell-3 identity fix: `model` starts as a plain `modelId` data property
    // above (satisfying StreamResult's type and giving every reader a value
    // even before the loop starts), then gets redefined as a live getter.
    // A plain reassignment (`result.model = observedServerModel`) would not
    // survive `preserveLiveStreamAccessors`' re-wrapping at the
    // BaseProvider/NeuroLink boundaries — those boundaries spread `result`
    // into a new object BEFORE the background loop has produced a single
    // chunk, which freezes a plain field at its construction-time value.
    // Re-defining as a getter (the same mechanism already used for
    // `toolExecutions` below) means every boundary's spread re-applies the
    // getter itself, so a caller reading `.model` after draining `.stream`
    // sees whatever the server actually echoed, falling back to the
    // pre-call resolved `modelId` when the backend never echoed one.
    Object.defineProperty(result, "model", {
      enumerable: true,
      configurable: true,
      get: () => observedServerModel ?? modelId,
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
        ),
    });

    // The structured-output re-ask runs after the loop settles and is still
    // inside the turn, so an explicit turnTimeoutMs stays armed until the
    // stream generator's own cleanup. Only the idle timer ends with the loop.
    loopPromise
      ?.finally(() => {
        timeoutController?.cleanup();
        if (!options.schema) {
          lifetimeController?.cleanup();
        }
      })
      .catch((error) => {
        captureProviderError(error);
      });

    return result;
  }

  private async runStreamLoop(args: StreamLoopArgs): Promise<{
    finishReason: string;
    usage: OpenAICompatChatResponse["usage"];
    /** Model calls the loop made, the figure generate() reports as stepsUsed. */
    steps: number;
    /** The last step's text: generate()'s answer, which replaces per step. */
    finalStepText: string;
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
      onModelObserved,
      onStreamActivity,
    } = args;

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
    const stepSpans = new StepSpans("stream");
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

      for (let step = 0; step < maxSteps; step++) {
        stepsRun = step + 1;
        stepSpans.begin(step + 1);
        const openAIToolChoice = await stepToolChoice(step, stepRecords);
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
              `${this.providerName}: ${Object.keys(hydrated).length} tool(s) hydrated mid-turn via discovery: ${Object.keys(hydrated).join(", ")}`,
            );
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
        const guarded = guardOpenAICompatConversation({
          conversation,
          availableInputTokens: getAvailableInputTokens(
            this.providerName,
            modelId,
            options.maxTokens ?? undefined,
          ),
          // Tool definitions ride outside the message array. Passing an empty
          // message list yields the tools-only overhead, and reuses the same
          // estimator the wire path already trusts.
          fixedOverheadTokens: estimateWireTokens(
            [],
            openAITools,
            this.providerName,
          ),
          provider: this.providerName,
          observedPromptTokens: lastObservedPromptTokens,
          // Both halves of the calibration ratio must describe the same
          // request: the tokens the provider reported, and this guard's own
          // estimate for what was sent to earn them.
          previousSentEstimate: lastSentEstimate,
          onSentEstimate: (tokens) => {
            lastSentEstimate = tokens;
          },
        });
        if (guarded) {
          conversation.length = 0;
          conversation.push(...guarded);
        }

        const stepResult = await stepSpans.run(() =>
          this.streamObservedStep({
            modelId,
            url,
            fetchImpl,
            abortSignal,
            options,
            conversation,
            openAITools,
            openAIToolChoice,
            pushChunk,
            responseFormat,
            onStreamActivity,
          }),
        );
        lastObservedPromptTokens = stepResult.usage?.prompt_tokens;
        stepFinish = stepResult.finishReason;
        lastStepText = stepResult.text;
        if (stepResult.usage) {
          stepUsage = mergeUsage(stepUsage, stepResult.usage);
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
          break;
        }

        await stepSpans.run(() =>
          this.executeToolBatch({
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
        const executed = toolExecutionSummaries.slice(
          -stepResult.toolCalls.size,
        );
        // prompt_tokens includes cached_tokens; report the disjoint figures so
        // a prepareStep hook sees the same numbers from stream() and generate().
        const stepCounts = readWireUsage(CHAT_USAGE, stepResult.usage);
        const stepCachedSplit = splitIncludedCount(
          stepCounts.input ?? 0,
          stepCounts.cacheRead ?? 0,
        );
        stepRecords.push(
          toPrepareStepRecord({
            stepNumber: step,
            content: [
              ...(stepResult.text
                ? [{ type: "text", text: stepResult.text }]
                : []),
              ...executed.map((s) => ({
                type: "tool-call",
                toolCallId: s.toolCallId,
                toolName: s.toolName,
                input: s.input,
              })),
            ],
            text: stepResult.text,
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
          }),
        );
      }

      resolveUsage(toDeferredUsage());
      resolveFinish(stepFinish ?? "stop");
      closeChannel();
      return {
        finishReason: stepFinish ?? "stop",
        usage: stepUsage,
        steps: stepsRun,
        finalStepText: lastStepText,
      };
    } catch (err) {
      logger.error(`${this.providerName}: Stream error`, {
        error: err instanceof Error ? err.message : String(err),
      });
      // Steps that completed before the failure were billed — report them
      // instead of zeroing the whole turn.
      resolveUsage(toDeferredUsage());
      resolveFinish("error");
      closeChannel();
      throw err;
    } finally {
      stepSpans.end();
    }
  }

  private streamObservedStep(
    args: Parameters<OpenAIChatCompletionsProvider["streamOneStep"]>[0],
  ): Promise<OpenAICompatSSEResult> {
    return withGeneration(
      {
        operation: "stream",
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
  }): Promise<OpenAICompatSSEResult> {
    // Per-step max_tokens fit: the conversation grows every step of the
    // tool loop, so the window fit is recomputed per request (no-op when
    // nothing was runtime-discovered).
    const wireMaxTokens = this.resolveWireMaxTokens(
      args.modelId,
      args.options.maxTokens ?? undefined,
      args.conversation,
      args.openAITools,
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
          streaming: true,
          ...(args.responseFormat
            ? { responseFormat: args.responseFormat }
            : {}),
        }),
        args.modelId,
      ),
    );
    // The initial fetch gets 429/5xx retry-with-backoff via the same
    // primitive the non-streaming path already uses (withProviderRetry).
    // `doFetch` throws the classified APIError (buildAPIError attaches
    // .statusCode + .responseHeaders, which withProviderRetry's duck-typing
    // reads directly) so a non-ok response is what drives the retry
    // decision, not a return value.
    const doFetch = async (): Promise<Response> => {
      const attemptRes = await args.fetchImpl(args.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...this.getAuthHeaders(),
        },
        body: JSON.stringify(body),
        ...(args.abortSignal ? { signal: args.abortSignal } : {}),
      });
      if (!attemptRes.ok) {
        throw await buildAPIError(args.url, body, attemptRes);
      }
      return attemptRes;
    };

    let res: Response;
    try {
      res = await withProviderRetry(
        doFetch,
        trace.getActiveSpan() ?? undefined,
        `${this.providerName} stream`,
        undefined,
        args.abortSignal,
      );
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
      const retryBody =
        apiErr.statusCode === 400
          ? (() => {
              const overflowCorrected = this.correctBodyAfterContextOverflow(
                body,
                apiErr,
              );
              return (
                this.adjustBodyAfter400(overflowCorrected ?? body, apiErr) ??
                overflowCorrected
              );
            })()
          : undefined;
      if (!retryBody) {
        throw apiErr;
      }
      res = await args.fetchImpl(args.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...this.getAuthHeaders(),
        },
        body: JSON.stringify(retryBody),
        ...(args.abortSignal ? { signal: args.abortSignal } : {}),
      });
      if (!res.ok) {
        throw await buildAPIError(args.url, retryBody, res);
      }
    }
    if (!res.body) {
      throw new Error(`${this.providerName}: stream response had no body`);
    }
    return parseSSEStream(
      args.onStreamActivity
        ? monitorStreamActivity(res.body, args.onStreamActivity)
        : res.body,
      (delta) => {
        args.pushChunk({ content: delta });
      },
      (reasoningDelta) => {
        // Reasoning rides alongside an empty `content` so plain-text
        // consumers (which only read chunk.content) are unaffected.
        args.pushChunk({ content: "", reasoning: reasoningDelta });
      },
    );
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
  }): Promise<void> {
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
    conversation.push({
      role: "assistant",
      content: stepResult.text.length > 0 ? stepResult.text : null,
      tool_calls: toolCallsForMessage,
      ...(this.replayReasoningContent() && stepResult.reasoning
        ? { reasoning_content: stepResult.reasoning }
        : {}),
    });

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
      executedCount += 1;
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
        try {
          output = await toolDef.execute(input as never, {
            toolCallId: t.id,
            messages: [],
            ...(abortSignal ? { abortSignal } : {}),
          });
        } catch (err) {
          errorMsg = err instanceof Error ? err.message : String(err);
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
      });
      conversation.push({
        role: "tool",
        tool_call_id: t.id,
        content: stringifyToolOutput(output),
      });
    }

    const justExecuted =
      executedCount > 0 ? toolExecutionSummaries.slice(-executedCount) : [];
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
    // An abort during the batch's last tool: the turn ends with it even when
    // no step follows to make a request that would throw it.
    abortSignal?.throwIfAborted();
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
