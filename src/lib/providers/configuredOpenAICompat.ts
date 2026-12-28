import type { AIProviderName } from "../constants/enums.js";
import { matchesProviderTrait } from "../factories/providerDescriptors.js";
import type {
  CatalogChatId,
  CatalogChatProfile,
  EmbedCallOptions,
  EmbedInput,
  EnhancedGenerateResult,
  NeurolinkCredentials,
  OpenAICompatBuildBodyArgs,
  OpenAICompatCatalogEntry,
  OpenAICompatChatMessage,
  OpenAICompatChatRequest,
  OpenAICompatCredentials,
  OpenAICompatResponseFormat,
  StreamOptions,
  TextGenerationOptions,
} from "../types/index.js";
import { ProviderError } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { redactUrlForError } from "../utils/logSanitize.js";
import {
  getProviderModel,
  resolveOpenAICompatConfig,
} from "../utils/providerConfig.js";
import { classifyProviderError } from "../utils/errorClassifier.js";
import { collectEmbedding, collectEmbeddings } from "../core/runEmbed.js";
import { TimeoutError } from "../utils/timeout.js";
import { OpenAIChatCompletionsProvider } from "./openaiChatCompletionsBase.js";
import { classifyWithProviderRules } from "./rules/errorRules.js";
import { getChatProfile } from "./catalog/chat/profiles.js";
import { resolveProfile } from "./catalog/chat/resolveProfile.js";
import {
  profileBodyOptions,
  profileRequestBody,
  profileResponsesURL,
  profileTimeout,
  profileToolSupport,
} from "./catalog/chat/requestPolicies.js";
import {
  getOutputBudgetFields,
  moveToCompletionBudgetField,
} from "./rules/requestFields.js";

const PERPLEXITY_API_HOST = "api.perplexity.ai";
const PERPLEXITY_INTEGRATION = "neurolink";
const TRUSTEDROUTER_API_HOST = "api.trustedrouter.com";
const TRUSTEDROUTER_APP_TITLE = "NeuroLink";

/**
 * Collapse OpenAI's `content` union down to the plain string that
 * string-only vendors accept. Image parts carry no string representation and
 * are dropped — a provider that cannot accept a content array cannot accept
 * inline images either.
 */
const flattenMessageContent = (
  content: OpenAICompatChatMessage["content"],
): string => {
  if (typeof content === "string") {
    return content;
  }
  // An assistant message with tool_calls legitimately has null content;
  // the empty string is its string-only equivalent.
  if (content === null || content === undefined) {
    return "";
  }
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
};

/**
 * Runs ordinary catalog entries and validated companion chat profiles.
 * The resolver binds the named hooks selected by each profile. Both paths
 * share the base client's wire encoding, decoding and retry loop.
 *
 * The exception is a WIRE DIALECT: a vendor that speaks OpenAI for ordinary
 * chat but encodes one part of the request differently. Expressing that as
 * data (the catalog's `messageContentFormat` / `responseFormatDowngrade`)
 * keeps the provider a one-JSON-file entry instead of promoting it to a
 * hand-written subclass over a single incompatibility.
 *
 * Today that is Cloudflare Workers AI, whose OpenAI-compatible endpoint
 * accepts `messages[].content` only as a plain string — never the
 * content-parts array OpenAI allows, and never the `null` that OpenAI uses
 * on an assistant message carrying tool_calls. Its schema rejects both with
 * HTTP 400 ("Type mismatch of '/messages/N/content'"). That bites precisely
 * on the second turn of a tool call, so single-turn chat looks healthy while
 * every tool round-trip fails. Normalizing content to a string below is the
 * whole fix: tools, tool_choice, the `tool` role and `tool_calls` are all
 * accepted as-is.
 *
 * The same shape covers DeepSeek: its `/chat/completions` rejects
 * `response_format: { type: "json_schema" }` outright ("This response_format
 * type is unavailable now"), but accepts `{ type: "json_object" }`. The
 * catalog's `responseFormatDowngrade` quirk downgrades the request so
 * `generate({ schema })` keeps working, matching the
 * `supportsStructuredOutputs: false` behavior of the `@ai-sdk/openai-compatible`
 * provider this replaced.
 */
export class ConfiguredOpenAICompatProvider extends OpenAIChatCompletionsProvider {
  private readonly entry?: OpenAICompatCatalogEntry;
  private readonly chat?: ReturnType<typeof resolveProfile>;

  constructor(
    entry: OpenAICompatCatalogEntry | CatalogChatProfile,
    modelName?: string,
    sdk?: unknown,
    credentials?: OpenAICompatCredentials & NeurolinkCredentials["azure"],
  ) {
    const resolved =
      "id" in entry
        ? resolveProfile(entry, modelName, credentials)
        : {
            providerName: entry.providerName,
            config: resolveOpenAICompatConfig(entry, credentials),
            modelName:
              modelName ||
              getProviderModel(entry.modelEnvVar, entry.defaultModel),
          };
    super(resolved.providerName, resolved.modelName, sdk, resolved.config);
    if ("profile" in resolved) {
      this.chat = resolved;
      void resolved.ensureModelLimits?.();
    } else if (!("id" in entry)) {
      this.entry = entry;
    }
    const label = this.entry?.configOptions.providerName ?? this.providerName;
    logger.debug(`${label} Provider initialized`, {
      modelName: this.modelName,
      providerName: this.providerName,
      baseURL: redactUrlForError(this.config.baseURL),
    });
  }

  protected getProviderName(): AIProviderName {
    return this.providerName;
  }

  protected getDefaultModel(): string {
    if (this.entry) {
      return getProviderModel(this.entry.modelEnvVar, this.entry.defaultModel);
    }
    // BaseProvider calls this during super() for an empty model. Keep it
    // empty so resolveModelName can probe again after a failed discovery.
    return this.chat?.defaultModel() ?? "";
  }

  protected getFallbackModelName(): string {
    return (
      this.entry?.fallbackModelName ??
      this.chat?.fallbackModelName() ??
      super.getFallbackModelName()
    );
  }

  protected getFallbackModels(): string[] {
    return this.entry?.fallbackModels ?? this.chat?.fallbackModels() ?? [];
  }

  protected override getChatCompletionsURL(modelId: string): string {
    return (
      this.chat?.endpoint?.getChatCompletionsURL(modelId) ??
      super.getChatCompletionsURL(modelId)
    );
  }

  protected override responsesURL(
    body: OpenAICompatChatRequest,
    modelId: string,
  ): string | undefined {
    return this.chat
      ? profileResponsesURL(this.chat, body, modelId)
      : undefined;
  }

  protected override adjustBuildBodyOptions(
    modelId: string,
    options: OpenAICompatBuildBodyArgs["options"],
  ): OpenAICompatBuildBodyArgs["options"] {
    return this.chat
      ? profileBodyOptions(this.chat, modelId, options)
      : super.adjustBuildBodyOptions(modelId, options);
  }

  protected override adjustBodyAfter400(
    body: OpenAICompatChatRequest,
    error: Error & { statusCode?: number; responseBody?: string },
  ): OpenAICompatChatRequest | undefined {
    return (
      this.chat?.recover?.(body, error) ?? super.adjustBodyAfter400(body, error)
    );
  }

  protected override useStreamingWireForGenerate(): boolean {
    const name = this.chat?.profile.request?.streamingGenerateEnv;
    return name
      ? process.env[name] !== "false"
      : super.useStreamingWireForGenerate();
  }

  override getTimeout(
    options: TextGenerationOptions | StreamOptions,
    operation: "generate" | "stream" = "generate",
  ): number {
    if (
      this.chat &&
      (options.timeout === undefined || options.timeout === null)
    ) {
      const timeout = profileTimeout(this.chat.profile.request?.timeoutEnv);
      if (timeout !== undefined) {
        return timeout;
      }
    }
    return super.getTimeout(options, operation);
  }

  override async validateConfiguration(): Promise<boolean> {
    const validation = this.chat?.profile.validation;
    if (
      validation === "models" ||
      validation === "models-without-placeholder"
    ) {
      const omit =
        validation === "models-without-placeholder" &&
        (!this.config.apiKey || this.config.apiKey === this.chat?.placeholder);
      return this.probeModelsEndpoint(omit ? {} : this.getAuthHeaders());
    }
    return super.validateConfiguration();
  }

  override getConfiguration() {
    const config = super.getConfiguration();
    const policy = this.chat?.profile.discovery?.configurationModel;
    if (policy) {
      config.model =
        this.modelName ||
        this.resolvedModel ||
        (policy === "resolved-or-default"
          ? config.defaultModel
          : this.getFallbackModelName());
    }
    return config;
  }

  override async getAvailableModels(): Promise<string[]> {
    return this.chat?.availableModels?.() ?? super.getAvailableModels();
  }

  override async ensureModelLimits(): Promise<void> {
    if (this.chat?.ensureModelLimits) {
      await this.chat.ensureModelLimits();
      return;
    }
    return super.ensureModelLimits();
  }

  private profileEmbeddings() {
    return this.chat?.embeddings(
      (error) => this.formatProviderError(error),
      (error) => this.handleProviderError(error),
    );
  }

  async cacheModelCapabilities(): Promise<void> {
    await this.chat?.capabilities?.cacheModelCapabilities();
  }

  protected override getDefaultEmbeddingModel(): string | undefined {
    return this.chat?.embeddingModel() ?? super.getDefaultEmbeddingModel();
  }

  override async embed(
    input: string | EmbedInput,
    modelName?: string,
    callOptions?: EmbedCallOptions,
  ): Promise<number[]> {
    const embeddings = this.profileEmbeddings();
    return collectEmbedding(() =>
      embeddings
        ? embeddings.embed(input, modelName, callOptions)
        : super.embed(input, modelName, callOptions),
    );
  }

  override async embedMany(
    texts: string[],
    modelName?: string,
    callOptions?: EmbedCallOptions,
  ): Promise<number[][]> {
    const embeddings = this.profileEmbeddings();
    return collectEmbeddings(() =>
      embeddings
        ? embeddings.embedMany(texts, modelName, callOptions)
        : super.embedMany(texts, modelName, callOptions),
    );
  }

  protected override async executeImageGeneration(
    options: TextGenerationOptions,
  ): Promise<EnhancedGenerateResult> {
    const generate = this.chat?.imageGeneration;
    return generate
      ? generate(this.config, this.modelName, options)
      : super.executeImageGeneration(options);
  }

  /**
   * See CatalogQuirks.authHeaderStyle. The base class's default is
   * `Authorization: Bearer <apiKey>`; "x-api-key" vendors (Reka's OpenAPI
   * spec declares exactly one security scheme, an apiKey in header
   * `X-Api-Key`) get that header instead, with no Authorization header sent
   * at all — mirrors the Azure profile's header authentication for
   * its `api-key` header.
   */
  protected override getAuthHeaders(): Record<string, string> {
    if (!this.entry) {
      return this.chat?.headers() ?? super.getAuthHeaders();
    }
    const headers: Record<string, string> =
      this.entry.authHeaderStyle === "x-api-key"
        ? { "X-Api-Key": this.config.apiKey }
        : super.getAuthHeaders();
    // Perplexity asks to identify NeuroLink on its own API host only; a
    // custom Perplexity-compatible endpoint gets no attribution header.
    if (
      matchesProviderTrait(this.entry.providerName, "perplexityAttribution") &&
      new URL(this.config.baseURL).hostname === PERPLEXITY_API_HOST
    ) {
      headers["X-Pplx-Integration"] = PERPLEXITY_INTEGRATION;
    }
    // Same for TrustedRouter: a fixed app title, on its own API host only.
    if (
      matchesProviderTrait(
        this.entry.providerName,
        "trustedRouterAttribution",
      ) &&
      new URL(this.config.baseURL).hostname === TRUSTEDROUTER_API_HOST
    ) {
      headers["X-Title"] = TRUSTEDROUTER_APP_TITLE;
    }
    return headers;
  }

  /**
   * The catalog's `capabilities.tools` is the vendor's own answer, probed on
   * the wire when the entry was written; the model registry (the base
   * default) knows nothing about Tier-2 models and answers "supported" for
   * every unknown id. A vendor that declares tools: false must never receive
   * a `tools` array — Mancer's free model rejects one with 400 — so the
   * declaration wins here and the registry is only consulted otherwise.
   * A per-model entry in `modelToolOverrides` (from a "model-dependent"
   * provider whose catalog names which specific models accept tools — see
   * CatalogModelSpec.tools) wins over all of this: it is the same kind of
   * wire-probed fact as `supportsTools`, just scoped to one model instead of
   * the whole provider, so it is checked first and can both grant and
   * withhold tools regardless of what the provider-level flag says.
   *
   * Like the other entry-reading overrides above, this runs only after
   * construction: BaseProvider merely closes over it.
   */
  supportsTools(): boolean {
    if (!this.entry) {
      return (
        (this.chat && profileToolSupport(this.chat, this.modelName)) ??
        super.supportsTools()
      );
    }
    const override = this.entry.modelToolOverrides?.[this.modelName];
    if (override !== undefined) {
      return override;
    }
    if (this.entry.supportsTools === false) {
      return false;
    }
    return super.supportsTools();
  }

  /**
   * The base class drops `response_format` from any request carrying tools,
   * because a generic OpenAI-compatible backend may honour it over tool
   * calling and answer with final-shape JSON on step one instead of running
   * the agentic loop. For a catalog entry that is not a guess — the flag
   * comes from a live wire probe (`capabilities.structuredOutputWithTools`)
   * — so an entry that declares the combination supported sends both and
   * gets the object from the vendor's own constrained decoding in ONE
   * request, instead of falling back to a tool-free re-ask.
   *
   * Conservative by default: only an explicit `true` opts in. A vendor that
   * declares support but rejects the combination at runtime is still caught
   * by `isToolsSchemaConflictError` and retried without structured output,
   * so a stale flag costs one request rather than the turn.
   */
  protected override suppressResponseFormatWithTools(): boolean {
    return (
      (this.entry?.supportsStructuredOutputWithTools ??
        this.chat?.profile.request?.structuredOutputWithTools) !== true
    );
  }

  /**
   * Hold a `response_format` that arrived in `extraBody` to the rules the
   * SDK's own already follows; a no-op for the latter.
   */
  private applyResponseFormatRules(
    body: OpenAICompatChatRequest,
    modelId: string,
  ): OpenAICompatChatRequest {
    if (!body.response_format) {
      return body;
    }
    const { response_format: format, ...rest } = body;
    const kept =
      body.tools?.length && this.suppressResponseFormatWithTools()
        ? undefined
        : this.adjustResponseFormat(format, modelId);
    return kept ? { ...rest, response_format: kept } : rest;
  }

  /**
   * Apply catalog-scoped budget, streaming and message dialects to the final
   * request body. Reapplying these adjustments during a retry preserves the
   * same endpoint contract without changing an already normalized budget.
   */
  protected adjustRequestBody(
    body: OpenAICompatChatRequest,
    modelId: string,
  ): OpenAICompatChatRequest {
    let adjusted = this.applyResponseFormatRules(
      super.adjustRequestBody(body, modelId),
      modelId,
    );
    if (!this.entry) {
      return this.chat
        ? profileRequestBody(this.chat, adjusted, modelId)
        : adjusted;
    }
    if (
      this.entry.maxTokensField ===
      getOutputBudgetFields("openai-chat").maxCompletionTokens
    ) {
      adjusted = moveToCompletionBudgetField("openai-chat", adjusted);
    }
    if (this.entry.omitStreamOptions === true) {
      const { stream_options: _streamOptions, ...withoutStreamOptions } =
        adjusted;
      adjusted = withoutStreamOptions;
    }
    if (
      this.entry.rejectRequiredToolChoice === true &&
      adjusted.tool_choice === "required" &&
      Array.isArray(adjusted.tools) &&
      adjusted.tools.length > 0
    ) {
      throw new ProviderError(
        "tool_choice='required' is not supported by this endpoint; use auto, none or a named tool choice",
        this.providerName,
      );
    }
    if (this.entry.messageContentFormat !== "string") {
      return adjusted;
    }
    return {
      ...adjusted,
      messages: adjusted.messages.map((message) => ({
        ...message,
        content: flattenMessageContent(message.content),
      })),
    };
  }

  protected adjustResponseFormat(
    rf: OpenAICompatResponseFormat | undefined,
    modelId: string,
  ): OpenAICompatResponseFormat | undefined {
    if (
      this.entry?.responseFormatDowngrade === "json-schema-to-json-object" &&
      rf?.type === "json_schema"
    ) {
      return { type: "json_object" };
    }
    return super.adjustResponseFormat(rf, modelId);
  }

  protected replayReasoningContent(): boolean {
    return this.entry?.replayReasoningContent === true;
  }

  public formatProviderError(error: unknown): Error {
    if (!this.entry) {
      const chat = this.chat;
      if (!chat) {
        return error instanceof Error ? error : new Error(String(error));
      }
      const denied = chat.modelAccessDenied?.(error, this.modelName);
      if (denied) {
        return denied;
      }
      return classifyWithProviderRules(
        error,
        chat.errors,
        this.providerName,
        this.modelName,
        {
          vars: () => ({
            model: `${this.modelName}`,
            baseURL: redactUrlForError(this.config.baseURL),
            fallbackModel: this.getFallbackModelName(),
          }),
        },
      );
    }
    // classifyProviderError hard-codes TimeoutError -> NetworkError ahead
    // of any rule table and does not allow a per-provider override. An
    // entry can opt out of that default via timeoutErrorClass (currently
    // only Groq, reproducing its pre-migration subclass's own TimeoutError
    // interception) — checked here, before ever reaching the shared
    // classifier, so every other entry still gets its unmodified default.
    if (error instanceof TimeoutError && this.entry.timeoutErrorClass) {
      return new this.entry.timeoutErrorClass(
        `${this.entry.configOptions.providerName} request timed out: ${error.message}`,
        this.entry.providerName,
      );
    }
    return classifyProviderError(
      error,
      this.entry.errorRules,
      this.entry.providerName,
      this.modelName,
    );
  }
}

export function createChatProvider(
  id: CatalogChatId,
  modelName?: string,
  sdk?: unknown,
  credentials?: OpenAICompatCredentials & NeurolinkCredentials["azure"],
) {
  return new ConfiguredOpenAICompatProvider(
    getChatProfile(id),
    modelName,
    sdk,
    credentials,
  );
}
