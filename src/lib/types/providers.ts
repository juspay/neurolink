/**
 * Provider-specific type definitions for NeuroLink
 */

import type {
  UnknownRecord,
  JsonValue,
  StreamingCapability,
} from "./common.js";
import type { NeuroLink } from "../neurolink.js";
import type { NativeDialectPolicy } from "./providerRules.js";
import {
  AIProviderName,
  AnthropicModels,
  BedrockModels,
  DeepSeekModels,
  GoogleAIModels,
  LlamaCppModels,
  LMStudioModels,
  NvidiaNimModels,
  OpenAIModels,
  VertexModels,
} from "../constants/enums.js";
import type { ValidationSchema } from "./aliases.js";
import type { STTCredentials } from "./transcribe.js";
import type {
  AvatarCredentials,
  MusicCredentials,
  RealtimeCredentials,
  TTSCredentials,
} from "./mediaCredentials.js";
import type {
  DecideAmbientKeyGuard,
  DecisionLimits,
  DecisionRequest,
  DecisionResult,
} from "./decision.js";
import type { FileToolRootPolicy } from "./fileToolRoots.js";
import type {
  EnhancedGenerateResult,
  TextGenerationOptions,
} from "./generate.js";
import type { MultimodalAudioEntry, MultimodalVideoEntry } from "./file.js";
import type { StreamOptions, StreamResult } from "./stream.js";
import type { ProviderError, ProviderErrorRule } from "./errors.js";
import type { ExternalMCPToolInfo } from "./externalMcp.js";

// Subscription types for Claude/Anthropic authentication and tier management
import type {
  ClaudeSubscriptionTier,
  AnthropicAuthMethod,
  AnthropicAuthConfig,
  SubscriptionInfo,
  OAuthToken,
} from "./subscription.js";
import type { PauseDeadline, Tool } from "./tools.js";

// Language-model handles, embedding/image models, and generation-result shapes.
// These are declared locally in types/aiCompat.ts; consumers should import via
// the package barrel.
export type {
  LanguageModel,
  EmbeddingModel,
  ImageModel,
  GenerateTextResult,
  StepResult,
  ToolCallRepairFunction,
  PrepareStepFunction,
  PrepareStepResult,
  FinishReason,
  LanguageModelUsage,
  LanguageModelRequestMetadata,
  LanguageModelResponseMetadata,
} from "./aiCompat.js";

// Re-export subscription types for convenience
export type {
  ClaudeSubscriptionTier,
  AnthropicAuthMethod,
  AnthropicAuthConfig,
  SubscriptionInfo,
} from "./subscription.js";

// ============================================================================
// TYPE ALIASES
// ============================================================================

/**
 * Generic AI SDK model interface
 */
export type AISDKModel = {
  // This will be refined based on actual AI SDK types
  [key: string]: unknown;
};

/**
 * Union type of all supported model names
 */
export type SupportedModelName =
  | BedrockModels
  | DeepSeekModels
  | OpenAIModels
  | VertexModels
  | GoogleAIModels
  | AnthropicModels
  | NvidiaNimModels
  | LMStudioModels
  | LlamaCppModels;

/**
 * Extract provider names from enum
 */
export type ProviderName = (typeof AIProviderName)[keyof typeof AIProviderName];

// ============================================================================
// MULTI-MODAL EMBEDDING INPUT
// ============================================================================

/**
 * Multi-modal embedding input — accepts text, image, or both.
 * Used by providers that support multi-modal embeddings (e.g. Bedrock Titan Image, Nova Multimodal).
 */
export type EmbedInput = {
  /** Text content to embed */
  text?: string;
  /** Image data as Buffer or base64 string */
  image?: Buffer | string;
  /** MIME type of the image (e.g. "image/png", "image/jpeg") */
  mimeType?: string;
};

/**
 * Per-call options for `embed` / `embedMany`. Optional trailing argument, so
 * providers that ignore it stay compatible.
 */
export type EmbedCallOptions = {
  /** Cancels the in-flight request(s); the call rejects when it aborts. */
  abortSignal?: AbortSignal;
};

/**
 * Provider status information
 */
export type ProviderStatus = {
  provider: string;
  status: "working" | "failed" | "not-configured";
  configured: boolean;
  authenticated: boolean;
  error?: string;
  responseTime?: number;
  model?: string;
  /**
   * Subscription information for providers that support subscription tiers
   * (e.g., Anthropic Claude with Pro/Max/Team/Enterprise subscriptions)
   */
  subscription?: SubscriptionInfo;
  /**
   * The authentication method currently in use for this provider
   */
  authMethod?: AnthropicAuthMethod;
};

/**
 * Structural type for provider errors from external sources.
 * For throwing errors, use the ProviderError class from errors.ts.
 */
export type ProviderErrorLike = Error & {
  code?: string | number;
  statusCode?: number;
  provider?: string;
  originalError?: unknown;
};

/**
 * AWS Credential Configuration for Bedrock provider
 */
export type AWSCredentialConfig = {
  region?: string;
  profile?: string;
  roleArn?: string;
  roleSessionName?: string;
  timeout?: number;
  /** @deprecated Prefer maxAttempts to match AWS SDK v3 config */
  maxRetries?: number;
  /** Number of attempts as per AWS SDK v3 ("retry-mode") */
  maxAttempts?: number;
  enableDebugLogging?: boolean;
  /** Optional service endpoint override (e.g., VPC/Gov endpoints) */
  endpoint?: string;
};

/**
 * Per-provider credential overrides for generate() / stream() calls.
 *
 * When set on `NeurolinkConstructorConfig.credentials`, applies as the default
 * for all calls from that NeuroLink instance. When set on
 * `GenerateOptions.credentials` or `StreamOptions.credentials`, overrides the
 * instance default for that single call.
 *
 * Unset providers fall through to environment variables (existing behaviour).
 */
export type NeurolinkCredentials = {
  openai?: { apiKey?: string; baseURL?: string };
  /**
   * Speech-to-text handlers (`transcribe()`, and `generate`/`stream` with
   * `stt`). One slice per STT provider; see `STTCredentials`.
   */
  stt?: STTCredentials;
  /** Text-to-speech handlers (`generate`/`stream` with `tts`, `TTSProcessor`). */
  tts?: TTSCredentials;
  /** Realtime voice handlers (`RealtimeProcessor.connect`). */
  realtime?: RealtimeCredentials;
  /** Music handlers (`output.mode: "music"`, `MusicProcessor`). */
  music?: MusicCredentials;
  /** Avatar handlers (`output.mode: "avatar"`, `AvatarProcessor`). */
  avatar?: AvatarCredentials;
  /**
   * Anthropic. `baseURL` points the official SDK client at a gateway or proxy
   * instead of `api.anthropic.com` (with or without a trailing `/v1`); it
   * takes precedence over `ANTHROPIC_BASE_URL`, exactly as `apiKey` does over
   * `ANTHROPIC_API_KEY`.
   */
  anthropic?: { apiKey?: string; oauthToken?: string; baseURL?: string };
  googleAiStudio?: { apiKey?: string; baseURL?: string };
  vertex?: {
    projectId?: string;
    location?: string;
    /** Vertex Express Mode — simplified API-key auth */
    apiKey?: string;
    /** Full service-account JSON string */
    serviceAccountKey?: string;
    /** Inline service-account fields (alternative to serviceAccountKey) */
    clientEmail?: string;
    privateKey?: string;
    /**
     * Overrides the Vertex API base URL, e.g. to reach a local stand-in. Used
     * for Gemini and Claude models, in Express Mode and with a project and
     * location. Takes precedence over `GOOGLE_VERTEX_BASE_URL`; a blank value
     * counts as unset.
     */
    baseURL?: string;
  };
  bedrock?: {
    accessKeyId?: string;
    secretAccessKey?: string;
    sessionToken?: string;
    region?: string;
  };
  sagemaker?: {
    accessKeyId?: string;
    secretAccessKey?: string;
    sessionToken?: string;
    region?: string;
    endpoint?: string;
  };
  azure?: {
    apiKey?: string;
    /**
     * Azure resource name; the endpoint becomes
     * `https://<resourceName>.openai.azure.com` (wins over
     * `AZURE_OPENAI_ENDPOINT`). Used only together with `apiKey`: without
     * one it is ignored, or refused under `strictCredentials`.
     */
    resourceName?: string;
    /**
     * Full Azure OpenAI endpoint (`https://<resource>.openai.azure.com`).
     * Wins over `resourceName` and over `AZURE_OPENAI_ENDPOINT`.
     */
    endpoint?: string;
    deploymentName?: string;
    apiVersion?: string;
    // Force `max_completion_tokens` instead of `max_tokens` (reasoning / o-series
    // / gpt-5+ deployments reject max_tokens). Deployment names are user-defined,
    // so set this explicitly when the name doesn't reveal the model. Unset ⇒ a
    // best-effort deployment-name heuristic is used.
    useMaxCompletionTokens?: boolean;
  };
  openrouter?: { apiKey?: string; baseURL?: string };
  litellm?: { apiKey?: string; baseURL?: string };
  openaiCompatible?: { apiKey?: string; baseURL?: string };
  ollama?: { baseURL?: string; apiKey?: string };
  nvidiaNim?: { apiKey?: string; baseURL?: string };
  // apiKey is optional for LM Studio / llama.cpp; use only when running them
  // behind an auth-proxying reverse-proxy.
  lmStudio?: { apiKey?: string; baseURL?: string };
  llamacpp?: { apiKey?: string; baseURL?: string };
  // ── BEGIN GENERATED(credentials): provider catalog (pnpm run codegen:catalog) ──
  a2agent?: { apiKey?: string; baseURL?: string };
  abliteration?: { apiKey?: string; baseURL?: string };
  aboveDev?: { apiKey?: string; baseURL?: string };
  ai21?: { apiKey?: string; baseURL?: string };
  aiand?: { apiKey?: string; baseURL?: string };
  aihubmix?: { apiKey?: string; baseURL?: string };
  aionlabs?: { apiKey?: string; baseURL?: string };
  ambient?: { apiKey?: string; baseURL?: string };
  apiRoute?: { apiKey?: string; baseURL?: string };
  arcee?: { apiKey?: string; baseURL?: string };
  atlara?: { apiKey?: string; baseURL?: string };
  atlasCloud?: { apiKey?: string; baseURL?: string };
  avianIo?: { apiKey?: string; baseURL?: string };
  baiduQianfan?: { apiKey?: string; baseURL?: string };
  baseten?: { apiKey?: string; baseURL?: string };
  beeHeossi?: { apiKey?: string; baseURL?: string };
  byteplusModelark?: { apiKey?: string; baseURL?: string };
  bytez?: { apiKey?: string; baseURL?: string };
  cerebras?: { apiKey?: string; baseURL?: string };
  charmHyper?: { apiKey?: string; baseURL?: string };
  cheaperInference?: { apiKey?: string; baseURL?: string };
  chutes?: { apiKey?: string; baseURL?: string };
  cloudflare?: { apiKey?: string; baseURL?: string; accountId?: string };
  crusoe?: { apiKey?: string; baseURL?: string };
  dashscope?: { apiKey?: string; baseURL?: string };
  deepinfra?: { apiKey?: string; baseURL?: string };
  deepseek?: { apiKey?: string; baseURL?: string };
  empiriolabs?: { apiKey?: string; baseURL?: string };
  featherlessAi?: { apiKey?: string; baseURL?: string };
  fireworks?: { apiKey?: string; baseURL?: string };
  friendli?: { apiKey?: string; baseURL?: string };
  gmicloud?: { apiKey?: string; baseURL?: string };
  gradientai?: { apiKey?: string; baseURL?: string };
  groq?: { apiKey?: string; baseURL?: string };
  hetznerInference?: { apiKey?: string; baseURL?: string };
  huggingFace?: { apiKey?: string; baseURL?: string };
  inceptionLabs?: { apiKey?: string; baseURL?: string };
  inceptron?: { apiKey?: string; baseURL?: string };
  inco?: { apiKey?: string; baseURL?: string };
  inferenceNet?: { apiKey?: string; baseURL?: string };
  ioIntelligence?: { apiKey?: string; baseURL?: string };
  koscompute?: { apiKey?: string; baseURL?: string };
  laya?: { apiKey?: string; baseURL?: string };
  lemonfoxAi?: { apiKey?: string; baseURL?: string };
  lilac?: { apiKey?: string; baseURL?: string };
  llmtech?: { apiKey?: string; baseURL?: string };
  longcat?: { apiKey?: string; baseURL?: string };
  mancer?: { apiKey?: string; baseURL?: string };
  metaModelApi?: { apiKey?: string; baseURL?: string };
  minimax?: { apiKey?: string; baseURL?: string };
  mistral?: { apiKey?: string; baseURL?: string };
  moark?: { apiKey?: string; baseURL?: string };
  modelscope?: { apiKey?: string; baseURL?: string };
  moonshotAi?: { apiKey?: string; baseURL?: string };
  morph?: { apiKey?: string; baseURL?: string };
  naverClovaStudio?: { apiKey?: string; baseURL?: string };
  nebius?: { apiKey?: string; baseURL?: string };
  neuralwatt?: { apiKey?: string; baseURL?: string };
  novita?: { apiKey?: string; baseURL?: string };
  openaiDecisions?: { apiKey?: string; baseURL?: string };
  ovhcloud?: { apiKey?: string; baseURL?: string };
  parasail?: { apiKey?: string; baseURL?: string };
  paretoInference?: { apiKey?: string; baseURL?: string };
  perplexity?: { apiKey?: string; baseURL?: string };
  poolside?: { apiKey?: string; baseURL?: string };
  primeIntellect?: { apiKey?: string; baseURL?: string };
  reka?: { apiKey?: string; baseURL?: string };
  runinfra?: { apiKey?: string; baseURL?: string };
  sakanaAi?: { apiKey?: string; baseURL?: string };
  sambanova?: { apiKey?: string; baseURL?: string };
  sarvam?: { apiKey?: string; baseURL?: string };
  scaledown?: { apiKey?: string; baseURL?: string };
  scaleway?: { apiKey?: string; baseURL?: string };
  siliconflow?: { apiKey?: string; baseURL?: string };
  stackit?: { apiKey?: string; baseURL?: string };
  stepfun?: { apiKey?: string; baseURL?: string };
  subconscious?: { apiKey?: string; baseURL?: string };
  subq?: { apiKey?: string; baseURL?: string };
  synthetic?: { apiKey?: string; baseURL?: string };
  telnyx?: { apiKey?: string; baseURL?: string };
  thinkingMachines?: { apiKey?: string; baseURL?: string };
  tinfoil?: { apiKey?: string; baseURL?: string };
  together?: { apiKey?: string; baseURL?: string };
  umansAi?: { apiKey?: string; baseURL?: string };
  upstage?: { apiKey?: string; baseURL?: string };
  veniceAi?: { apiKey?: string; baseURL?: string };
  vispark?: { apiKey?: string; baseURL?: string };
  vultrInference?: { apiKey?: string; baseURL?: string };
  wafer?: { apiKey?: string; baseURL?: string };
  wandbInference?: { apiKey?: string; baseURL?: string };
  xai?: { apiKey?: string; baseURL?: string };
  xiaomiMimo?: { apiKey?: string; baseURL?: string };
  xor?: { apiKey?: string; baseURL?: string };
  zAi?: { apiKey?: string; baseURL?: string };
  // ── END GENERATED(credentials) ──
  cohere?: { apiKey?: string; baseURL?: string };
  replicate?: {
    apiToken?: string;
    baseUrl?: string;
    apiKey?: string;
    baseURL?: string;
  };
  voyage?: { apiKey?: string; baseURL?: string };
  jina?: { apiKey?: string; baseURL?: string };
  stability?: { apiKey?: string; baseURL?: string };
  ideogram?: { apiKey?: string; baseURL?: string };
  recraft?: { apiKey?: string; baseURL?: string };
  /** TypeSafe (Jev) — the `decide` inference type, not text generation. */
  typesafe?: {
    apiKey?: string;
    baseURL?: string;
    /**
     * Which transport carries the decision request.
     *
     * - `"direct"` — TypeSafe's own API, `POST /v1/systemone`.
     * - `"gateway"` — Vercel's AI Gateway evaluation-model endpoint, which
     *   bills through an existing Vercel account instead of a TypeSafe one.
     *
     * Omitted resolves automatically: `gateway` when only a gateway key is
     * present, `direct` otherwise. The two differ on the wire — the gateway
     * already uses the neutral `boolean`/`probability` vocabulary, carries
     * the model in a header rather than the body, and omits `confidence`
     * entirely — but a caller sees the identical `DecisionResult` either way.
     */
    transport?: "direct" | "gateway";
    /** Vercel AI Gateway key. Defaults to `AI_GATEWAY_API_KEY`. */
    gatewayApiKey?: string;
    /**
     * The gateway transport's evaluation-model route. Defaults to
     * `TYPESAFE_GATEWAY_URL`, then Vercel's own route.
     */
    gatewayURL?: string;
  };
  /**
   * Perplexity Decisions API — the `decide` inference type. The key is the same
   * `PERPLEXITY_API_KEY` the `perplexity` text provider reads, but this slice
   * is separate so the two cannot be mixed up. `baseURL` is optional and
   * defaults to `https://api.perplexity.ai`; requests go to
   * `<baseURL>/v1/decisions`.
   */
  perplexityDecider?: { apiKey?: string; baseURL?: string };
  /**
   * Cloudflare Clef — the `decide` inference type, reached through Workers AI.
   * The token and account id are the ones the `cloudflare` text provider reads
   * (`CLOUDFLARE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`), but this slice is separate
   * so the two cannot be mixed up. Both are required. `baseURL` is optional and
   * defaults to `https://api.cloudflare.com/client/v4`; requests go to
   * `<baseURL>/accounts/<accountId>/ai/run/@cf/cloudflare/<model>`.
   */
  cloudflareClef?: { apiKey?: string; accountId?: string; baseURL?: string };
};

/**
 * Voyage AI /embeddings response shape.
 */
export type VoyageEmbeddingsResponse = {
  object: "list";
  data: { object: "embedding"; embedding: number[]; index: number }[];
  model: string;
  usage?: { total_tokens?: number };
};

/**
 * Jina AI /embeddings response shape (compatible with OpenAI's shape).
 */
export type JinaEmbeddingsResponse = {
  object?: string;
  data: { object?: string; embedding: number[]; index: number }[];
  model?: string;
  usage?: { total_tokens?: number; prompt_tokens?: number };
};

/**
 * Jina AI /rerank response shape.
 */
export type JinaRerankResponse = {
  model?: string;
  results: {
    index: number;
    relevance_score: number;
    document?: { text?: string };
  }[];
  usage?: { total_tokens?: number };
};

/**
 * Stability AI /v2beta/stable-image/generate/{model} response shape
 * (returns either binary directly, or JSON with base64 when Accept is set
 * to application/json). We always request JSON for uniformity.
 */
export type StabilityImageResponse = {
  image?: string; // base64
  finish_reason?: "SUCCESS" | "ERROR" | "CONTENT_FILTERED";
  seed?: number;
};

/**
 * Ideogram /api/v1/ideogram-v3/generate response shape.
 */
export type IdeogramImageResponse = {
  created?: string;
  data: {
    prompt?: string;
    resolution?: string;
    is_image_safe?: boolean;
    seed?: number;
    url?: string;
    style_type?: string;
  }[];
};

/**
 * Recraft /v1/images/generations response shape.
 */
export type RecraftImageResponse = {
  created?: number;
  data: { url?: string; b64_json?: string; image_id?: string }[];
};

/**
 * NVIDIA NIM extra request body parameters passed via `providerOptions.openai.body`.
 * Lives here (not in providers/nvidiaNim.ts) per CLAUDE.md rule 2.
 */
export type NvidiaNimExtraBody = {
  top_k?: number;
  min_p?: number;
  repetition_penalty?: number;
  min_tokens?: number;
  chat_template?: string;
  request_id?: string;
  ignore_eos?: boolean;
  chat_template_kwargs?: {
    thinking?: boolean;
    enable_thinking?: boolean;
    reasoning_budget?: number;
  };
};

/**
 * AWS Credential Validation Result
 */
export type CredentialValidationResult = {
  isValid: boolean;
  credentialSource: string;
  region: string;
  hasExpiration: boolean;
  expirationTime?: Date;
  error?: string;
  debugInfo: {
    accessKeyId: string;
    hasSessionToken: boolean;
    providerConfig: Readonly<Required<AWSCredentialConfig>>;
  };
};

/**
 * Service Connectivity Test Result
 */
export type ServiceConnectivityResult = {
  bedrockAccessible: boolean;
  availableModels: number;
  responseTimeMs: number;
  error?: string;
  sampleModels: string[];
};

/**
 * Model Capabilities - Maximally Reusable
 */
export type ModelCapability =
  | "text"
  | "vision"
  | "function-calling"
  | "embedding"
  | "audio"
  | "video"
  | "code"
  | "reasoning"
  | "multimodal";

/**
 * Model Use Cases - High Reusability
 */
export type ModelUseCase =
  | "chat"
  | "completion"
  | "analysis"
  | "coding"
  | "creative"
  | "reasoning"
  | "translation"
  | "summarization"
  | "classification";

/**
 * Provider health status
 */
export type ProviderHealthStatus =
  | "healthy"
  | "degraded"
  | "unhealthy"
  | "unknown";

/**
 * Stream processing phases
 */
export type StreamPhase =
  | "initializing"
  | "streaming"
  | "processing"
  | "complete"
  | "error";

/**
 * Model Filter Configuration - High Reusability
 */
export type ModelFilter = {
  provider?: string;
  capability?: ModelCapability;
  useCase?: ModelUseCase;
  requireVision?: boolean;
  requireFunctionCalling?: boolean;
  maxTokens?: number;
  costLimit?: number;
};

/**
 * Model Resolution Context - High Reusability
 */
export type ModelResolutionContext = {
  requireCapabilities?: ModelCapability[];
  preferredProviders?: string[];
  useCase?: ModelUseCase;
  budgetConstraints?: {
    maxCostPerRequest?: number;
    maxTokens?: number;
  };
  performance?: {
    maxLatency?: number;
    minQuality?: number;
  };
};

/**
 * Model Statistics Object - High Reusability
 */
export type ModelStats = {
  name: string;
  provider: string;
  capabilities: ModelCapability[];
  useCases: ModelUseCase[];
  performance: {
    avgLatency?: number;
    avgTokensPerSecond?: number;
    reliability?: number;
  };
  pricing?: ModelPricing;
  metadata: {
    [key: string]: JsonValue;
  } & {
    version?: string;
    lastUpdated?: Date;
  };
};

/**
 * Model Pricing Information - High Reusability
 */
export type ModelPricing = {
  inputTokens?: {
    price: number;
    currency: string;
    per: number;
  };
  outputTokens?: {
    price: number;
    currency: string;
    per: number;
  };
  requestPrice?: {
    price: number;
    currency: string;
  };
  tier?: "free" | "basic" | "premium" | "enterprise";
  // Additional properties for models command compatibility
  average?: number;
  min?: number;
  max?: number;
  free?: boolean;
};

/**
 * Provider capabilities
 */
export type ProviderCapabilities = {
  supportsStreaming: boolean;
  supportsTools: boolean;
  supportsImages: boolean;
  supportsAudio: boolean;
  maxTokens?: number;
  supportedModels: string[];
  /**
   * Whether the provider supports subscription-based features and tier management
   * When true, the provider can adapt behavior based on subscription tier
   */
  subscriptionAware?: boolean;
  /**
   * List of authentication methods supported by this provider
   * e.g., ["api_key", "oauth", "session_token", "environment"]
   */
  supportedAuthMethods?: string[];
};

/**
 * Provider configuration specifying provider and its available models (from core types)
 */
export type AIModelProviderConfig = {
  provider: AIProviderName;
  models: SupportedModelName[];
};

/**
 * Provider configuration for individual providers
 */
export type IndividualProviderConfig = {
  apiKey?: string;
  baseURL?: string;
  timeout?: number;
  retries?: number;
  model?: string;
  /**
   * The subscription tier for the provider (e.g., Claude Pro, Max, Team, Enterprise)
   * Used to determine rate limits, available features, and pricing
   */
  subscriptionTier?: ClaudeSubscriptionTier;
  /**
   * The authentication method to use for the provider
   * Supports API key, OAuth, session token, or environment variable
   */
  authMethod?: AnthropicAuthMethod;
  /**
   * Detailed authentication configuration including credentials and options
   */
  authConfig?: AnthropicAuthConfig;
  /**
   * Whether to enable beta features for the provider
   * Beta features may be unstable or subject to change
   */
  enableBetaFeatures?: boolean;
  [key: string]: unknown;
};

/**
 * The `thinking` block of an Anthropic Messages request, as the direct
 * Anthropic and Vertex Claude paths build it from `thinkingConfig`.
 * `adaptive` and `between_tools` are what `fitClaudeThinkingToModel` sends to
 * models that reject `enabled` or `disabled`.
 */
export type AnthropicThinkingParam =
  | { type: "enabled"; budget_tokens: number }
  | { type: "disabled" }
  | { type: "adaptive" }
  | { type: "between_tools" };

/**
 * Anthropic-specific provider configuration
 *
 * @description Extends the base provider configuration with Anthropic-specific
 * options for OAuth, subscription management, and beta features.
 */
export type AnthropicProviderConfig = IndividualProviderConfig & {
  /**
   * The subscription tier for Claude access
   */
  subscriptionTier?: ClaudeSubscriptionTier;

  /**
   * The authentication method to use
   */
  authMethod?: AnthropicAuthMethod;

  /**
   * Whether to enable beta features
   */
  enableBetaFeatures?: boolean;

  /**
   * OAuth token for OAuth authentication.
   * Required when authMethod is "oauth".
   */
  oauthToken?: OAuthToken;

  /**
   * OAuth configuration for OAuth-based authentication
   */
  oauthConfig?: {
    /**
     * OAuth client ID for the application
     */
    clientId?: string;

    /**
     * OAuth redirect URI for the callback
     */
    redirectUri?: string;

    /**
     * OAuth scopes to request
     */
    scopes?: string[];

    /**
     * OAuth authorization endpoint URL
     */
    authorizationEndpoint?: string;

    /**
     * OAuth token endpoint URL
     */
    tokenEndpoint?: string;
  };
};

/**
 * Type guard to check if a configuration is an AnthropicProviderConfig
 *
 * @param config - The configuration object to check
 * @returns True if the configuration is an AnthropicProviderConfig
 *
 * @example
 * ```typescript
 * const config = getProviderConfig();
 * if (isAnthropicConfig(config)) {
 *   // TypeScript knows config is AnthropicProviderConfig here
 *   console.log(config.subscriptionTier);
 *   console.log(config.oauthConfig?.clientId);
 * }
 * ```
 */
export function isAnthropicConfig(
  config: unknown,
): config is AnthropicProviderConfig {
  if (config === null || config === undefined) {
    return false;
  }

  if (typeof config !== "object") {
    return false;
  }

  const configObj = config as Record<string, unknown>;

  // Check for Anthropic-specific properties
  // A config is considered Anthropic if it has:
  // 1. An authMethod that is a valid AnthropicAuthMethod, OR
  // 2. A subscriptionTier that is a valid ClaudeSubscriptionTier, OR
  // 3. An oauthConfig object

  const validAuthMethods = ["api_key", "oauth"];
  const validSubscriptionTiers = [
    "free",
    "pro",
    "max",
    "max_5",
    "max_20",
    "api",
  ];

  // Check for authMethod
  if (
    configObj.authMethod !== undefined &&
    typeof configObj.authMethod === "string" &&
    validAuthMethods.includes(configObj.authMethod)
  ) {
    return true;
  }

  // Check for subscriptionTier
  if (
    configObj.subscriptionTier !== undefined &&
    typeof configObj.subscriptionTier === "string" &&
    validSubscriptionTiers.includes(configObj.subscriptionTier)
  ) {
    return true;
  }

  // Check for oauthConfig
  if (
    configObj.oauthConfig !== undefined &&
    typeof configObj.oauthConfig === "object" &&
    configObj.oauthConfig !== null
  ) {
    return true;
  }

  // Check for authConfig (AnthropicAuthConfig)
  if (
    configObj.authConfig !== undefined &&
    typeof configObj.authConfig === "object" &&
    configObj.authConfig !== null
  ) {
    const authConfig = configObj.authConfig as Record<string, unknown>;
    if (
      authConfig.method !== undefined &&
      typeof authConfig.method === "string" &&
      validAuthMethods.includes(authConfig.method)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Configuration options for provider validation
 */
export type ProviderConfigOptions = {
  providerName: string;
  envVarName: string;
  setupUrl: string;
  description: string;
  instructions: string[];
  fallbackEnvVars?: string[]; // For providers with multiple possible env vars
  // For local providers (LM Studio, llama.cpp) where the envVarName points at
  // a base URL with a working default rather than a required credential.
  // When true, validateApiKey()/validateApiKeyEnhanced() return the env value
  // (or empty string) instead of throwing when it's unset.
  optional?: boolean;
};

/**
 * Minimal credential shape accepted by resolveOpenAICompatConfig() and
 * ConfiguredOpenAICompatProvider. A structural superset of every real
 * per-provider NeurolinkCredentials["<key>"] slice in this family (groq,
 * xai, together, fireworks, perplexity, mistral, cloudflare) — all fields
 * optional, so passing e.g. NeurolinkCredentials["groq"] (which has no
 * accountId) here is always structurally valid.
 */
export type OpenAICompatCredentials = {
  apiKey?: string;
  baseURL?: string;
  accountId?: string;
};

/**
 * One row of the config-driven OpenAI-compatible provider catalog
 * (OPENAI_COMPAT_CATALOG, src/lib/providers/openaiCompatCatalog.ts).
 * Replaces a hand-written OpenAIChatCompletionsProvider subclass for
 * providers whose only differences from every sibling are credentials,
 * base URL, model defaults, and error-message classification.
 */
export type OpenAICompatCatalogEntry = {
  /** Registry key / nl.generate({provider}) value, e.g. "groq". */
  providerName: AIProviderName;
  /** Registry aliases, e.g. ["together-ai", "together"]. */
  aliases: string[];
  /**
   * Env var holding the API key, e.g. "GROQ_API_KEY".
   *
   * Declarative: the key is actually read through `configOptions.envVarName`,
   * which `validateApiKey` consults. This field exists so an entry states its
   * credential source without a caller having to reach into configOptions,
   * and the catalog suite asserts the two always name the same variable — two
   * fields describing one fact are worth nothing if they can disagree.
   */
  apiKeyEnvVar: string;
  /**
   * Env var that can override the base URL, e.g. "GROQ_BASE_URL". Omit
   * for entries that use computedBaseURL instead (e.g. Cloudflare).
   */
  baseURLEnvVar?: string;
  /** Static default base URL. Omit for computedBaseURL entries. */
  defaultBaseURL?: string;
  /**
   * Present only for providers whose base URL is computed from an extra
   * required credential value instead of a static default (Cloudflare's
   * accountId). Deliberately narrow (accountId-shaped) rather than a
   * generic extra-field mechanism — Cloudflare is the only current user.
   */
  computedBaseURL?: {
    /** Env var fallback for the extra value, e.g. "CLOUDFLARE_ACCOUNT_ID". */
    envVar: string;
    /** Thrown when neither credentials.accountId nor envVar supply a value. */
    missingValueMessage: string;
    /** Builds the base URL from the resolved accountId. */
    build: (accountId: string) => string;
  };
  /** Setup/help metadata, passed to validateApiKey(). Not consumed by
   *  classifyProviderError() — that function's ProviderErrorContext has no
   *  docsUrl field; any URL a rule's message needs is inlined in the rule
   *  itself (see Task 4). */
  configOptions: ProviderConfigOptions;
  /** Env var for the default model, e.g. "GROQ_MODEL". */
  modelEnvVar: string;
  /** Default model when modelEnvVar is unset. */
  defaultModel: string;
  /**
   * Whether the vendor accepts native tool definitions, from the catalog's
   * `capabilities.tools`. `false` makes the provider's `supportsTools()`
   * answer false, so no `tools` array ever reaches a wire that rejects one
   * (Mancer's free model answers 400 BAD_PARAMETERS to any tool list).
   * Omitted means "not declared": fall through to the model registry, the
   * same default every hand-written provider uses.
   */
  supportsTools?: boolean;
  /**
   * Per-model override of `supportsTools`, from catalog models whose entry
   * sets `tools` explicitly (CatalogModelSpec.tools) — keyed by the model id
   * exactly as it appears in `models.catalog`. Checked first by
   * ConfiguredOpenAICompatProvider.supportsTools(), so it can both grant and
   * withhold tools regardless of what `supportsTools` says; a model id
   * absent from this map falls through to `supportsTools` unchanged. Built
   * only from models that declare `tools`, so a provider with no per-model
   * overrides gets no field here at all (not an empty object).
   */
  modelToolOverrides?: Record<string, boolean>;
  /**
   * Whether the vendor accepts native tool definitions and `response_format`
   * in the SAME request, from the catalog's
   * `capabilities.structuredOutputWithTools`.
   *
   * The base class (`suppressResponseFormatWithTools`) suppresses
   * `response_format` whenever tools are attached, because a generic
   * OpenAI-compatible backend may honour it over tool calling and answer
   * with final-shape JSON on step 1 instead of running the agentic loop.
   * That is the right default for an unknown endpoint, but for a catalog
   * entry it is not a guess: the flag is set from a live wire probe. `true`
   * lets the request carry both, so the object comes back from the vendor's
   * own constrained decoding in ONE request instead of a tool-free re-ask.
   *
   * Omitted or false keeps the conservative default. A vendor that turns
   * out to reject the combination anyway is still caught by
   * `isToolsSchemaConflictError` and retried without structured output, so
   * a stale `true` costs one request, not the turn.
   */
  supportsStructuredOutputWithTools?: boolean;
  /**
   * The literal passed as ProviderFactory.registerProvider()'s defaultModel
   * argument (resolved before the provider is constructed). Preserves each
   * provider's exact pre-migration registry behavior.
   */
  registryDefaultModel: string;
  /**
   * True for every provider except Mistral: whether the registry-level
   * default also consults modelEnvVar before falling back to
   * registryDefaultModel. False is a pre-existing, intentionally-preserved
   * quirk unique to Mistral's registration (see plan's Design reference).
   */
  registryDefaultModelChecksEnvVar: boolean;
  /** Fallback model name (getFallbackModelName()). */
  fallbackModelName: string;
  /** Fallback model list (getFallbackModels()). */
  fallbackModels: string[];
  /**
   * Error-classification rules, consumed by classifyProviderError. Typed
   * as a mutable array — not readonly — because plan 07's
   * `classifyProviderError(error, rules: ProviderErrorRule[], provider, modelName?)`
   * declares `rules` as `ProviderErrorRule[]`; a `readonly` array here
   * would not be assignable to that parameter without a cast, which rule
   * 14 (no double assertions) and general hygiene both rule out. Each
   * entry's array is still constructed as a fresh literal per provider in
   * Task 4, so nothing actually mutates it at runtime.
   */
  errorRules: ProviderErrorRule[];
  /** See CatalogQuirks.maxTokensField. Preserve the fitted output budget while
   * changing only its wire name; omitted keeps max_tokens. */
  maxTokensField?: "max_completion_tokens";
  /** See CatalogQuirks.omitStreamOptions. Omitted preserves stream usage options. */
  omitStreamOptions?: boolean;
  /**
   * Optional override for the Error subclass a TimeoutError should produce
   * for this entry. classifyProviderError() hard-codes
   * TimeoutError -> NetworkError unconditionally, ahead of any rule table,
   * and does not make that mapping overridable per-provider (see
   * errorClassifier.ts). Groq's pre-migration subclass predates that
   * shared classifier and intercepted TimeoutError itself, returning a
   * plain ProviderError instead — this field lets
   * ConfiguredOpenAICompatProvider reproduce that one documented
   * divergence as data (see its formatProviderError), rather than adding a
   * class-level hook back in. Omit for every entry whose timeout should use
   * the classifier's default (six of the seven catalog entries).
   */
  timeoutErrorClass?: new (message: string, provider?: string) => ProviderError;
  /** See CatalogQuirks.messageContentFormat — a vendor that accepts
   *  `messages[].content` only as a plain string. */
  messageContentFormat?: "string";
  /** See CatalogQuirks.responseFormatDowngrade — a vendor that rejects
   *  `response_format: { type: "json_schema" }` but accepts
   *  `{ type: "json_object" }`. */
  responseFormatDowngrade?: "json-schema-to-json-object";
  /** See CatalogQuirks.replayReasoningContent — a vendor that wants each
   *  assistant turn's `reasoning_content` sent back on later requests. */
  replayReasoningContent?: boolean;
  /** See CatalogQuirks.rejectRequiredToolChoice. Applied only to a nonempty
   * tools request that explicitly requires a tool; no silent auto downgrade. */
  rejectRequiredToolChoice?: boolean;
  /** See CatalogQuirks.authHeaderStyle — a vendor whose chat-completions
   *  endpoint authenticates via `X-Api-Key` instead of the inherited
   *  `Authorization: Bearer` default. */
  authHeaderStyle?: "x-api-key";
};

/** The subset of OpenAICompatCatalogEntry that resolveOpenAICompatConfig()
 *  needs — lets call sites pass a minimal object without the full catalog
 *  entry (e.g. in tests, or a future non-catalog caller). */
export type OpenAICompatConfigInput = Pick<
  OpenAICompatCatalogEntry,
  | "providerName"
  | "apiKeyEnvVar"
  | "baseURLEnvVar"
  | "defaultBaseURL"
  | "computedBaseURL"
  | "configOptions"
>;

// ============================================================================
// CORE PROVIDER INTERFACES
// ============================================================================

/**
 * What a provider's tool loop passes to the `executeTool` handed to
 * `setupToolExecutor`, for one model tool call.
 */
export type ProviderToolExecutorOptions = {
  /** Attempt timeout set when the tool was registered */
  timeout?: number;
  /** Retries set when the tool was registered */
  maxRetries?: number;
  /**
   * The loop's signal for this call: the turn's abort, or the loop's
   * per-tool deadline. `NeuroLink.executeTool` takes it to the call's
   * confirmation, its attempts and the tool's execution context.
   */
  abortSignal?: AbortSignal;
  /**
   * Pauses the loop's deadlines for this call. `NeuroLink.executeTool`'s
   * confirmation gate calls it around the wait for a human.
   */
  pauseDeadline?: PauseDeadline;
};

/**
 * AI Provider type with flexible parameter support
 */
export type AIProvider = {
  // Primary streaming method
  stream(
    optionsOrPrompt: StreamOptions | string,
    analysisSchema?: ValidationSchema,
  ): Promise<StreamResult>;

  generate(
    optionsOrPrompt: TextGenerationOptions | string,
    analysisSchema?: ValidationSchema,
  ): Promise<EnhancedGenerateResult | null>;

  gen(
    optionsOrPrompt: TextGenerationOptions | string,
    analysisSchema?: ValidationSchema,
  ): Promise<EnhancedGenerateResult | null>;

  /**
   * Generate an embedding vector for text or multi-modal input.
   * Accepts either a plain string (text-only) or an EmbedInput object
   * for multi-modal embeddings (text + image).
   */
  embed(
    input: string | EmbedInput,
    modelName?: string,
    callOptions?: EmbedCallOptions,
  ): Promise<number[]>;

  /**
   * Generate embedding vectors for multiple text inputs in batch.
   */
  embedMany(
    texts: string[],
    modelName?: string,
    callOptions?: EmbedCallOptions,
  ): Promise<number[][]>;

  /**
   * Evaluate a state against a batch of typed questions — the `decide`
   * inference type. Implemented by BaseProvider (throws by default, as
   * `embed` does); only providers whose descriptor declares `"decide"` in
   * `inferenceKinds` override it.
   *
   * Optional so external AIProvider implementations still compile; callers
   * must treat absence as "this provider cannot decide".
   */
  decide?(request: DecisionRequest): Promise<DecisionResult>;

  // Tool execution setup - consolidated from NeuroLink SDK
  setupToolExecutor(
    sdk: {
      customTools: Map<string, unknown>;
      executeTool: (
        toolName: string,
        params: unknown,
        options?: ProviderToolExecutorOptions,
      ) => Promise<unknown>;
    },
    functionTag: string,
  ): void;

  /**
   * Propagate trace context from NeuroLink SDK for parent-child span hierarchy.
   * Use this method instead of accessing `_traceContext` directly.
   */
  setTraceContext(ctx: { traceId: string; parentSpanId: string } | null): void;

  /**
   * Bind the built-in file tools to one request's root policy. Optional so
   * custom provider implementations keep compiling; BaseProvider implements it.
   */
  setFileToolRootPolicy?(policy: FileToolRootPolicy | undefined): void;

  /**
   * Whether this provider supports native tool/function calling for the
   * current model. Implemented by BaseProvider (default true); overridden by
   * providers with model-dependent or absent tool support (ollama,
   * huggingface, image providers). Optional for compile compatibility with
   * external AIProvider implementations — callers treat absence as `true`.
   */
  supportsTools?(): boolean;

  /**
   * Ensure runtime-discovered model limits (context window, output-token
   * ceiling) are registered before budget math runs. Implemented by
   * BaseProvider (default no-op); providers with a discovery source override
   * it (LiteLLM `/model/info`). Must never reject — discovery failure
   * degrades to static defaults. Optional for compile compatibility with
   * external AIProvider implementations — callers treat absence as no-op.
   */
  ensureModelLimits?(): Promise<void>;
};

/**
 * Provider attempt result for iteration tracking (converted from interface)
 */
export type ProviderAttempt = {
  provider: AIProviderName;
  model: SupportedModelName;
  success: boolean;
  error?: string;
  stack?: string;
};

/**
 * Error types for provider creation
 */
export type ProviderCreationError = {
  code: "INVALID_PROVIDER" | "CONFIGURATION_ERROR" | "INSTANTIATION_ERROR";
  message: string;
  provider: string;
  details?: Record<string, unknown>;
};

/**
 * Provider factory function type
 */
export type ProviderFactory = (
  modelName?: string,
  providerName?: string,
  sdk?: unknown,
) => Promise<unknown>;

/**
 * Configuration options for the provider registry
 */
export type ProviderRegistryOptions = {
  /**
   * Enable loading of manual MCP configurations from .mcp-config.json
   * Should only be true for CLI mode, false for SDK mode
   */
  enableManualMCP?: boolean;
};

/**
 * Provider metadata type
 */
export type ProviderMetadata = {
  name: string;
  version: string;
  capabilities: ProviderCapability[];
  models: string[];
  healthStatus: ProviderHealthStatus;
};

/**
 * Provider capability type
 */
export type ProviderCapability =
  | "text-generation"
  | "streaming"
  | "tool-calling"
  | "image-generation"
  | "embeddings";

/**
 * Extended tool type that combines AI SDK tools with external MCP tool info
 */
export type ExtendedTool = Tool & Partial<ExternalMCPToolInfo>;

// ============================================================================
// Provider-Specific Type Definitions
// ============================================================================

// ============================================================================
// Amazon Bedrock Provider Types
// ============================================================================

/**
 * Bedrock tool usage structure
 */
export type BedrockToolUse = {
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
};

/**
 * Bedrock tool result structure
 */
export type BedrockToolResult = {
  toolUseId: string;
  content: Array<{ text: string }>;
  status: string;
};

/**
 * Bedrock content block structure
 */
export type BedrockContentBlock = {
  text?: string;
  image?: {
    format: "png" | "jpeg" | "gif" | "webp";
    source: {
      bytes?: Uint8Array | Buffer;
    };
  };
  document?: {
    format:
      | "pdf"
      | "csv"
      | "doc"
      | "docx"
      | "xls"
      | "xlsx"
      | "html"
      | "txt"
      | "md";
    name: string;
    source: {
      bytes?: Uint8Array | Buffer;
    };
  };
  toolUse?: BedrockToolUse;
  toolResult?: BedrockToolResult;
};

/**
 * A Bedrock content block still being assembled from a ConverseStream event
 * sequence. `_inputBuffer` holds the partial tool-call JSON that arrives
 * across several `contentBlockDelta` events and is parsed away at
 * `contentBlockStop`, so it never appears on a finished block.
 */
export type BedrockPendingContentBlock = BedrockContentBlock & {
  _inputBuffer?: string;
};

/** A tool_use block being assembled across Anthropic `input_json_delta` events. */
export type AnthropicPendingToolUse = {
  id: string;
  name: string;
  inputJson: string;
};

/**
 * Bedrock message structure
 */
export type BedrockMessage = {
  role: "user" | "assistant";
  content: BedrockContentBlock[];
};

// ============================================================================
// Google AI Studio Provider Types (Live API)
// ============================================================================

/**
 * Google AI Live media configuration
 */
export type GenAILiveMedia = {
  data: string;
  mimeType: string;
};

/**
 * Live server message inline data
 */
export type LiveServerMessagePartInlineData = {
  data?: string;
};

/**
 * Live server message model turn
 */
export type LiveServerMessageModelTurn = {
  parts?: Array<{ inlineData?: LiveServerMessagePartInlineData }>;
};

/**
 * Live server content structure
 */
export type LiveServerContent = {
  modelTurn?: LiveServerMessageModelTurn;
  interrupted?: boolean;
};

/**
 * Live server message structure
 */
export type LiveServerMessage = {
  serverContent?: LiveServerContent;
};

/**
 * Live connection callbacks
 */
export type LiveConnectCallbacks = {
  onopen?: () => void;
  onmessage?: (message: LiveServerMessage) => void;
  onerror?: (e: { message?: string }) => void;
  onclose?: (e: { code?: number; reason?: string }) => void;
};

/**
 * Live connection configuration
 */
export type LiveConnectConfig = {
  model: string;
  callbacks: LiveConnectCallbacks;
  config: {
    responseModalities: ("TEXT" | "IMAGE" | "AUDIO")[];
    speechConfig: {
      voiceConfig: { prebuiltVoiceConfig: { voiceName: string } };
    };
  };
};

/**
 * Google AI Live session interface
 */
export type GenAILiveSession = {
  sendRealtimeInput?: (payload: {
    media?: GenAILiveMedia;
    event?: string;
  }) => Promise<void> | void;
  sendInput?: (payload: {
    event?: string;
    media?: GenAILiveMedia;
  }) => Promise<void> | void;
  close?: (code?: number, reason?: string) => Promise<void> | void;
};

/**
 * Google AI generateContentStream response chunk
 */
export type GenAIStreamChunk = {
  text?: string;
  functionCalls?: Array<{ name: string; args: Record<string, unknown> }>;
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        inlineData?: {
          data?: string;
          mimeType?: string;
        };
      }>;
    };
  }>;
};

/**
 * Google AI generate content response
 */
export type GenAIGenerateContentResponse = {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        inlineData?: {
          data?: string;
          mimeType?: string;
        };
      }>;
    };
  }>;
};

/**
 * Google AI models API interface
 */
export type GenAIModelsAPI = {
  generateContentStream: (params: {
    model: string;
    contents: Array<{ role: string; parts: unknown[] }>;
    config?: Record<string, unknown>;
  }) => Promise<AsyncIterable<GenAIStreamChunk>>;
  generateContent: (params: {
    model: string;
    contents: Array<{ role: string; parts: unknown[] }>;
    config?: Record<string, unknown>;
  }) => Promise<GenAIGenerateContentResponse>;
  embedContent: (params: {
    model: string;
    contents: string | string[];
    config?: Record<string, unknown>;
  }) => Promise<{
    embeddings?: Array<{ values?: number[] }>;
  }>;
};

/**
 * Google AI client interface
 */
export type GenAIClient = {
  live: { connect: (config: LiveConnectConfig) => Promise<GenAILiveSession> };
  models: GenAIModelsAPI;
};

/**
 * HTTP options for Google GenAI SDK
 * Allows custom fetch implementation for proxy support
 */
export type GoogleGenAIHttpOptions = {
  /** Custom fetch implementation for proxy support */
  fetch?: typeof fetch;
  /** Override the API base URL (e.g. a corporate proxy or mock endpoint) */
  baseUrl?: string;
};

/**
 * Google GenAI constructor type
 * Supports both API key (Google AI Studio) and Vertex AI configurations
 */
export type GoogleGenAIClass = new (
  cfg:
    | { apiKey: string; httpOptions?: GoogleGenAIHttpOptions }
    | {
        vertexai: boolean;
        project: string;
        location: string;
        httpOptions?: GoogleGenAIHttpOptions;
        /** Explicit service-account auth, in place of ambient ADC. */
        googleAuthOptions?: VertexGoogleAuthOptions;
      },
) => GenAIClient;

// ============================================================================
// Google Vertex AI Provider Types
// ============================================================================

/**
 * Google Vertex AI provider settings for native SDK configuration
 * Used with @google/genai SDK in vertexai mode
 *
 * Note: Authentication is handled via environment variables (GOOGLE_APPLICATION_CREDENTIALS)
 * or the temporary credentials file approach, not through these settings fields.
 */
export type GoogleVertexProviderSettings = {
  /** Google Cloud project ID */
  project: string;
  /** Google Cloud region/location (e.g., 'us-central1') */
  location: string;
  /** Optional custom fetch implementation */
  fetch?: typeof fetch;
};

/**
 * Anthropic Vertex AI settings for Claude models on Vertex
 * Used with @anthropic-ai/vertex-sdk
 */
/**
 * The two members `@anthropic-ai/vertex-sdk` actually uses off an auth client.
 *
 * Its declared `AuthClient` is far wider, but `prepareOptions()` only ever
 * awaits `getRequestHeaders()` and reads `projectId` (client.js:109-111).
 * Naming that narrow surface is what lets a caller supply a token directly
 * instead of standing up Application Default Credentials.
 */
export type VertexAnthropicAuthClient = {
  // A `Headers`, as google-auth-library 10 returns: the Vertex SDK 1.x calls
  // `.get()` on it, which a plain object does not have.
  getRequestHeaders: () => Promise<Headers>;
  projectId?: string | null;
};

/**
 * The sampling fields a Messages request still carries on the wire. SDK 1.x no
 * longer declares them on its request types, but NeuroLink sends them (per
 * model, through `resolveSamplingParams`) and reads them back for tracing.
 */
export type AnthropicSamplingParams = {
  temperature?: number;
  top_p?: number;
};

export type AnthropicVertexSettings = {
  /** Google Cloud project ID */
  projectId: string;
  /** Google Cloud region for Anthropic models (e.g., 'us-east5') */
  region: string;
  /** SDK request timeout in milliseconds */
  timeout?: number;
  /** SDK-internal retry budget (transport retries are the orchestrator's job) */
  maxRetries?: number;
  /**
   * Endpoint override. The SDK derives
   * `https://${region}-aiplatform.googleapis.com/v1` by default; a gateway or
   * a compatible endpoint is reached by setting this instead.
   */
  baseURL?: string;
  /** Headers sent with every request (the SDK reads the API version from here). */
  defaultHeaders?: Record<string, string>;
  /**
   * Supply the request credentials directly, bypassing Application Default
   * Credentials.
   *
   * Note that `accessToken` on the SDK's own options does NOT do this: the
   * client stores it and never reads it for auth, so `prepareOptions()` still
   * awaits ADC and a token-only caller fails with a credentials error that
   * names nothing useful. `authClient` is the option that actually works.
   */
  authClient?: VertexAnthropicAuthClient;
  /**
   * A `GoogleAuth` built from explicit service-account credentials, in place
   * of the Application Default Credentials the SDK would otherwise resolve.
   */
  googleAuth?: object;
};

/** Service-account credentials held on a Vertex provider instance. */
export type VertexServiceAccount = {
  type: "service_account";
  client_email: string;
  private_key: string;
  project_id?: string;
};

/** `google-auth-library` options built from a per-call service account. */
export type VertexGoogleAuthOptions = {
  credentials: VertexServiceAccount;
  projectId?: string;
  scopes: string[];
};

// ============================================================================
// OpenAI Compatible Provider Types
// ============================================================================

/**
 * OpenAI-compatible models endpoint response structure
 */
export type ModelsResponse = {
  data: Array<{
    id: string;
    object: string;
    created?: number;
    owned_by?: string;
  }>;
};

/**
 * Default model aliases for easy reference
 */
export const DEFAULT_MODEL_ALIASES = {
  // Latest recommended models per provider
  LATEST_OPENAI: OpenAIModels.GPT_4O,
  FASTEST_OPENAI: OpenAIModels.GPT_4O_MINI,
  LATEST_ANTHROPIC: AnthropicModels.CLAUDE_3_5_SONNET,
  FASTEST_ANTHROPIC: AnthropicModels.CLAUDE_3_5_HAIKU,
  LATEST_GOOGLE: GoogleAIModels.GEMINI_2_5_PRO,
  FASTEST_GOOGLE: GoogleAIModels.GEMINI_3_8_FLASH,

  // Best models by use case
  BEST_CODING: AnthropicModels.CLAUDE_3_5_SONNET,
  BEST_ANALYSIS: GoogleAIModels.GEMINI_2_5_PRO,
  BEST_CREATIVE: AnthropicModels.CLAUDE_3_5_SONNET,
  BEST_VALUE: GoogleAIModels.GEMINI_3_8_FLASH,
} as const;

/**
 * @deprecated Use DEFAULT_MODEL_ALIASES instead. Will be removed in future version.
 */
export const ModelAliases = DEFAULT_MODEL_ALIASES;

/**
 * Default provider configurations
 */
export const DEFAULT_PROVIDER_CONFIGS: AIModelProviderConfig[] = [
  {
    provider: AIProviderName.BEDROCK,
    models: [BedrockModels.CLAUDE_3_7_SONNET, BedrockModels.CLAUDE_3_5_SONNET],
  },
  {
    provider: AIProviderName.VERTEX,
    models: [VertexModels.CLAUDE_4_0_SONNET, VertexModels.GEMINI_3_8_FLASH],
  },
  {
    provider: AIProviderName.OPENAI,
    models: [OpenAIModels.GPT_4O, OpenAIModels.GPT_4O_MINI],
  },
];

// ============================================================================
// Amazon SageMaker Provider Types
// ============================================================================

/**
 * Adaptive semaphore configuration for concurrency management
 */
export type AdaptiveSemaphoreConfig = {
  initialConcurrency: number;
  maxConcurrency: number;
  minConcurrency: number;
};

/**
 * Metrics for adaptive semaphore performance tracking
 */
export type AdaptiveSemaphoreMetrics = {
  activeRequests: number;
  currentConcurrency: number;
  completedCount: number;
  errorCount: number;
  averageResponseTime: number;
  waitingCount: number;
};

/**
 * AWS configuration options for SageMaker client
 */
export type SageMakerConfig = {
  /** AWS region for SageMaker service */
  region: string;
  /** AWS access key ID */
  accessKeyId: string;
  /** AWS secret access key */
  secretAccessKey: string;
  /** AWS session token (optional, for temporary credentials) */
  sessionToken?: string;
  /** Request timeout in milliseconds */
  timeout?: number;
  /** Maximum number of retry attempts */
  maxRetries?: number;
  /** Custom SageMaker endpoint URL (optional) */
  endpoint?: string;
};

/**
 * Model-specific configuration for SageMaker endpoints
 */
export type SageMakerModelConfig = {
  /** SageMaker endpoint name */
  endpointName: string;
  /** Model type for request/response formatting */
  modelType?:
    | "llama"
    | "mistral"
    | "claude"
    | "huggingface"
    | "jumpstart"
    | "custom";
  /** Content type for requests */
  contentType?: string;
  /** Accept header for responses */
  accept?: string;
  /** Custom attributes for the endpoint */
  customAttributes?: string;
  /** Input format specification */
  inputFormat?: "huggingface" | "jumpstart" | "custom";
  /** Output format specification */
  outputFormat?: "huggingface" | "jumpstart" | "custom";
  /** Maximum tokens for generation */
  maxTokens?: number;
  /** Temperature parameter */
  temperature?: number;
  /** Top-p parameter */
  topP?: number;
  /** Stop sequences */
  stopSequences?: string[];
  /** Initial concurrency for batch processing */
  initialConcurrency?: number;
  /** Maximum concurrency for batch processing */
  maxConcurrency?: number;
  /** Minimum concurrency for batch processing */
  minConcurrency?: number;
  /** Maximum concurrent detection tests */
  maxConcurrentDetectionTests?: number;
};

/**
 * SageMaker endpoint information and metadata
 */
export type SageMakerEndpointInfo = {
  /** Endpoint name */
  endpointName: string;
  /** Endpoint ARN */
  endpointArn: string;
  /** Associated model name */
  modelName: string;
  /** EC2 instance type */
  instanceType: string;
  /** Endpoint creation timestamp */
  creationTime: string; // ISO 8601 date string
  /** Last modification timestamp */
  lastModifiedTime: string; // ISO 8601 date string
  /** Current endpoint status */
  endpointStatus:
    | "InService"
    | "Creating"
    | "Updating"
    | "SystemUpdating"
    | "RollingBack"
    | "Deleting"
    | "Failed";
  /** Current instance count */
  currentInstanceCount?: number;
  /** Variant weights for A/B testing */
  productionVariants?: Array<{
    variantName: string;
    modelName: string;
    initialInstanceCount: number;
    instanceType: string;
    currentWeight?: number;
  }>;
};

/**
 * Token usage and billing information
 */
export type SageMakerUsage = {
  /** Number of prompt tokens */
  promptTokens: number;
  /** Number of completion tokens */
  completionTokens: number;
  /** Total tokens used */
  total: number;
  /** Request processing time in milliseconds */
  requestTime?: number;
  /** Model inference time in milliseconds */
  inferenceTime?: number;
  /** Estimated cost in USD */
  estimatedCost?: number;
};

/** What a complete SageMaker reply held, read at its end. */
export type SageMakerReadReply = {
  text: string;
  finishReason?: string;
  usage?: SageMakerUsage;
  /** Hugging Face reports only this count. */
  generatedTokens?: number;
};

/**
 * Parameters for SageMaker endpoint invocation
 */
export type InvokeEndpointParams = {
  /** Endpoint name to invoke */
  EndpointName: string;
  /** Request body as string or Uint8Array */
  Body: string | Uint8Array;
  /** Content type of the request */
  ContentType?: string;
  /** Accept header for response format */
  Accept?: string;
  /** Custom attributes for the request */
  CustomAttributes?: string;
  /** Target model for multi-model endpoints */
  TargetModel?: string;
  /** Target variant for A/B testing */
  TargetVariant?: string;
  /** Inference ID for request tracking */
  InferenceId?: string;
  /**
   * Cancels the in-flight HTTP request, not just the loop around it.
   *
   * Named in camelCase deliberately: every other field here mirrors an AWS
   * `InvokeEndpointCommandInput` member and keeps its PascalCase, whereas this
   * one is a transport option handed to `client.send()` as
   * `@smithy/types` `HttpHandlerOptions` — it is never part of the command
   * payload, and spelling it differently keeps that boundary visible.
   */
  abortSignal?: AbortSignal;
};

/**
 * Response from SageMaker endpoint invocation
 */
export type InvokeEndpointResponse = {
  /** Response body */
  Body?: Uint8Array;
  /** Content type of the response */
  ContentType?: string;
  /** Invoked production variant */
  InvokedProductionVariant?: string;
  /** Custom attributes in the response */
  CustomAttributes?: string;
};

/**
 * Streaming response chunk from SageMaker
 */
export type SageMakerStreamChunk = {
  /** Text content in the chunk */
  content?: string;
  /** Indicates if this is the final chunk */
  done?: boolean;
  /** Usage information (only in final chunk) */
  usage?: SageMakerUsage;
  /** Error information if chunk contains error */
  error?: string;
  /** Finish reason for generation */
  finishReason?:
    | "stop"
    | "length"
    | "tool-calls"
    | "content-filter"
    | "unknown";
  /** Tool call in progress (Phase 2.3) */
  toolCall?: SageMakerStreamingToolCall;
  /** Tool result chunk (Phase 2.3) */
  toolResult?: SageMakerStreamingToolResult;
  /** Structured output streaming (Phase 2.3) */
  structuredOutput?: SageMakerStructuredOutput;
};

/**
 * Tool call information for function calling
 */
export type SageMakerToolCall = {
  /** Tool call identifier */
  id: string;
  /** Tool/function name */
  name: string;
  /** Tool arguments as JSON object */
  arguments: Record<string, unknown>;
  /** Tool call type */
  type: "function";
};

/**
 * Tool result information
 */
export type SageMakerToolResult = {
  /** Tool call identifier */
  toolCallId: string;
  /** Tool name */
  toolName: string;
  /** Tool result data */
  result: unknown;
  /** Execution status */
  status: "success" | "error";
  /** Error message if status is error */
  error?: string;
};

/**
 * Streaming tool call information (Phase 2.3)
 */
export type SageMakerStreamingToolCall = {
  /** Tool call identifier */
  id: string;
  /** Tool/function name */
  name?: string;
  /** Partial or complete arguments as JSON string */
  arguments?: string;
  /** Tool call type */
  type: "function";
  /** Indicates if this tool call is complete */
  complete?: boolean;
  /** Delta text for incremental argument building */
  argumentsDelta?: string;
};

/**
 * Streaming tool result information (Phase 2.3)
 */
export type SageMakerStreamingToolResult = {
  /** Tool call identifier */
  toolCallId: string;
  /** Tool name */
  toolName: string;
  /** Partial or complete result data */
  result?: unknown;
  /** Result delta for incremental responses */
  resultDelta?: string;
  /** Execution status */
  status: "pending" | "running" | "success" | "error";
  /** Error message if status is error */
  error?: string;
  /** Indicates if this result is complete */
  complete?: boolean;
};

/**
 * Structured output streaming information (Phase 2.3)
 */
export type SageMakerStructuredOutput = {
  /** Partial JSON object being built */
  partialObject?: Record<string, unknown>;
  /** JSON delta text */
  jsonDelta?: string;
  /** Current parsing path (e.g., "user.name") */
  currentPath?: string;
  /** Schema validation errors */
  validationErrors?: string[];
  /** Indicates if JSON is complete and valid */
  complete?: boolean;
  /** JSON schema being validated against */
  schema?: Record<string, unknown>;
};

/**
 * Enhanced generation request options
 */
export type SageMakerGenerationOptions = {
  /** Input prompt text */
  prompt: string;
  /** System prompt for context */
  systemPrompt?: string;
  /** Maximum tokens to generate */
  maxTokens?: number;
  /** Temperature for randomness (0-1) */
  temperature?: number;
  /** Top-p nucleus sampling (0-1) */
  topP?: number;
  /** Top-k sampling */
  topK?: number;
  /** Stop sequences to end generation */
  stopSequences?: string[];
  /** Enable streaming response */
  stream?: boolean;
  /** Tools available for function calling */
  tools?: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }>;
  /** Tool choice mode */
  toolChoice?: "auto" | "none" | { type: "tool"; name: string };
};

/**
 * Generation response from SageMaker
 */
export type SageMakerGenerationResponse = {
  /** Generated text content */
  text: string;
  /** Token usage information */
  usage: SageMakerUsage;
  /** Finish reason for generation */
  finishReason: "stop" | "length" | "tool-calls" | "content-filter" | "unknown";
  /** Tool calls made during generation */
  toolCalls?: SageMakerToolCall[];
  /** Tool results if tools were executed */
  toolResults?: SageMakerToolResult[];
  /** Additional metadata */
  metadata?: Record<string, unknown>;
  /** Model version or identifier */
  modelVersion?: string;
};

/**
 * Error codes specific to SageMaker operations
 */
export type SageMakerErrorCode =
  | "VALIDATION_ERROR"
  | "MODEL_ERROR"
  | "INTERNAL_ERROR"
  | "SERVICE_UNAVAILABLE"
  | "CREDENTIALS_ERROR"
  | "NETWORK_ERROR"
  | "ENDPOINT_NOT_FOUND"
  | "THROTTLING_ERROR"
  | "UNKNOWN_ERROR";

/**
 * SageMaker-specific error information
 */
export type SageMakerErrorInfo = {
  /** Error code */
  code: SageMakerErrorCode;
  /** Human-readable error message */
  message: string;
  /** HTTP status code if applicable */
  statusCode?: number;
  /** Original error from AWS SDK */
  cause?: Error;
  /** Endpoint name where error occurred */
  endpoint?: string;
  /** Request ID for debugging */
  requestId?: string;
  /** Retry suggestion */
  retryable?: boolean;
};

/**
 * Batch inference job configuration
 */
export type BatchInferenceConfig = {
  /** Input S3 location */
  inputS3Uri: string;
  /** Output S3 location */
  outputS3Uri: string;
  /** SageMaker model name */
  modelName: string;
  /** Instance type for batch job */
  instanceType: string;
  /** Instance count for batch job */
  instanceCount: number;
  /** Maximum payload size in MB */
  maxPayloadInMB?: number;
  /** Batch strategy */
  batchStrategy?: "MultiRecord" | "SingleRecord";
};

/**
 * Model deployment configuration
 */
export type ModelDeploymentConfig = {
  /** Model name */
  modelName: string;
  /** Endpoint name */
  endpointName: string;
  /** EC2 instance type */
  instanceType: string;
  /** Initial instance count */
  initialInstanceCount: number;
  /** Model data S3 location */
  modelDataUrl: string;
  /** Container image URI */
  image: string;
  /** IAM execution role ARN */
  executionRoleArn: string;
  /** Resource tags */
  tags?: Record<string, string>;
  /** Auto scaling configuration */
  autoScaling?: {
    minCapacity: number;
    maxCapacity: number;
    targetValue: number;
    scaleUpCooldown: number;
    scaleDownCooldown: number;
  };
};

/**
 * Endpoint metrics and monitoring data
 */
export type EndpointMetrics = {
  /** Endpoint name */
  endpointName: string;
  /** Total invocations */
  invocations: number;
  /** Average latency in milliseconds */
  averageLatency: number;
  /** Error rate percentage */
  errorRate: number;
  /** CPU utilization percentage */
  cpuUtilization?: number;
  /** Memory utilization percentage */
  memoryUtilization?: number;
  /** Instance count */
  instanceCount: number;
  /** Timestamp of metrics as ISO 8601 date string */
  timestamp: string;
};

/**
 * Cost estimation data
 */
export type CostEstimate = {
  /** Estimated cost in USD */
  estimatedCost: number;
  /** Currency code */
  currency: string;
  /** Cost breakdown */
  breakdown: {
    /** Instance hours cost */
    instanceCost: number;
    /** Request-based cost */
    requestCost: number;
    /** Total processing hours */
    totalHours: number;
  };
  /** Time period for estimate */
  period?: {
    start: string; // ISO 8601 date string
    end: string; // ISO 8601 date string
  };
};

/**
 * SageMaker generation result type for better type safety
 */
export type SageMakerGenerateResult = {
  text?: string;
  reasoning?:
    | string
    | Array<
        | { type: "text"; text: string; signature?: string }
        | { type: "redacted"; data: string }
      >;
  files?: Array<{ data: string | Uint8Array; mimeType: string }>;
  logprobs?: Array<{
    token: string;
    logprob: number;
    topLogprobs: Array<{ token: string; logprob: number }>;
  }>;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens?: number;
  };
  finishReason:
    | "stop"
    | "length"
    | "content-filter"
    | "tool-calls"
    | "error"
    | "unknown";
  warnings?: Array<{ type: "other"; message: string }>;
  rawCall: { rawPrompt: unknown; rawSettings: Record<string, unknown> };
  rawResponse?: { headers?: Record<string, string> };
  request?: { body?: string };
  toolCalls?: SageMakerToolCall[];
  object?: unknown;
};

export type ProviderHealthStatusOptions = {
  provider: AIProviderName;
  isHealthy: boolean;
  isConfigured: boolean;
  hasApiKey: boolean;
  lastChecked: Date;
  error?: string;
  warning?: string;
  responseTime?: number;
  configurationIssues: string[];
  recommendations: string[];
};

// ============================================================================
// Language Model Adapter Types
// ============================================================================

/**
 * Structural type that captures what AI SDK's `streamText` / `generateText`
 * actually invoke at runtime on a model object.
 *
 * `SageMakerLanguageModel` satisfies this type. Consumers can cast
 * `new SageMakerLanguageModel(...)` to `LanguageModel` via this
 * intermediate type, avoiding `as unknown as LanguageModel`.
 */
export type SageMakerAsLanguageModel = {
  readonly specificationVersion: string;
  readonly provider: string;
  readonly modelId: string;
  readonly supportedUrls: Record<string, RegExp[]>;
  doGenerate(options: Record<string, unknown>): Promise<unknown>;
  doStream(options: Record<string, unknown>): Promise<unknown>;
};

export type ProviderHealthCheckOptions = {
  timeout?: number;
  includeConnectivityTest?: boolean;
  includeModelValidation?: boolean;
  cacheResults?: boolean;
  /**
   * Max age (ms) of a cached health-check result before it is treated as
   * stale. Only consulted when `cacheResults` is true — with
   * `cacheResults: false` this option has no effect. It does not affect the
   * circuit breaker's blacklist expiry, which uses its own fixed window
   * independent of any caller's `maxCacheAge`.
   */
  maxCacheAge?: number;
  /**
   * Whose credentials the check is about, for a host that asks on behalf of
   * a tenant outside any NeuroLink call. With `strictCredentials` the answer
   * is whether these credentials configure the provider: the host's
   * environment is not read, nothing is probed and nothing is cached.
   */
  credentials?: NeurolinkCredentials;
  /**
   * Check under the strict credential policy (see
   * `NeurolinkConstructorConfig.strictCredentials`). Defaults to the policy
   * of the call the check is made from, and to false outside any call.
   */
  strictCredentials?: boolean;
};

/**
 * Outcome of a provider-specific config check's own outbound runtime probe
 * (LiteLLM's `/v1/models`, Ollama's `/api/tags` availability check) — the
 * request `checkLiteLLMConfig`/`checkOllamaConfig` make from inside step 1
 * (`checkEnvironmentConfiguration`), independent of the step-3 connectivity
 * test. `checkProviderHealth`'s circuit breaker needs to know whether this
 * probe ran at all (a blacklisted provider skips it — `ran: false`) and,
 * if it ran, whether it failed, so a dead local proxy counts toward the
 * breaker the same way a failing step-3 probe does. `ran: false` must never
 * move the breaker either way — it is not evidence the provider is up OR
 * down.
 */
export type ProviderRuntimeProbeOutcome = {
  ran: boolean;
  failed: boolean;
};

// ============================================================================
// Provider-Specific Namespace Types
// ============================================================================

/**
 * Amazon Bedrock specific types
 */
export namespace BedrockTypes {
  // Based on AWS SDK Bedrock types
  export type BedrockClient = {
    send(command: unknown): Promise<unknown>;
    config: {
      region?: string;
      credentials?: unknown;
    };
  };

  // Based on AWS SDK types
  export type InvokeModelCommand = {
    input: {
      modelId: string;
      body: string;
      contentType?: string;
    };
  };
}

/**
 * Mistral specific types
 */
export namespace MistralTypes {
  // Based on Mistral SDK types
  export type MistralClient = {
    chat?: {
      complete?: (options: unknown) => Promise<unknown>;
      stream?: (options: unknown) => AsyncIterable<unknown>;
    };
  };
}

/**
 * OpenTelemetry specific types (for telemetry service)
 */
export namespace TelemetryTypes {
  export type Meter = {
    createCounter(name: string, options?: unknown): Counter;
    createHistogram(name: string, options?: unknown): Histogram;
  };

  export type Tracer = {
    startSpan(name: string, options?: unknown): Span;
  };

  export type Counter = {
    add(value: number, attributes?: UnknownRecord): void;
  };

  export type Histogram = {
    record(value: number, attributes?: UnknownRecord): void;
  };

  export type Span = {
    end(): void;
    setStatus(status: unknown): void;
    recordException(exception: unknown): void;
  };
}

// ============================================================================
// OpenRouter Provider Types
// ============================================================================

/**
 * OpenRouter model information from /api/v1/models endpoint
 */
export type OpenRouterModelInfo = {
  /** Model ID in format 'provider/model-name' */
  id: string;
  /** Supported parameters (e.g., 'tools', 'temperature') */
  supported_parameters?: string[];
  /** Model name */
  name?: string;
  /** Model description */
  description?: string;
  /** Pricing information */
  pricing?: {
    prompt?: string;
    completion?: string;
  };
  /** Context length */
  context_length?: number;
};

/**
 * OpenRouter models API response
 */
export type OpenRouterModelsResponse = {
  data: OpenRouterModelInfo[];
};

/**
 * OpenRouter provider static cache properties (for testing/internal use)
 */
export type OpenRouterProviderCache = {
  modelsCache: string[];
  modelsCacheTime: number;
  toolCapableModels: Set<string>;
  capabilitiesCached: boolean;
};

// =============================================================================
// GOOGLE NATIVE GEMINI 3 TYPES (moved from providers/googleNativeGemini3.ts)
// =============================================================================

/** A single function declaration for the Gemini native SDK. */
export type NativeFunctionDeclaration = {
  name: string;
  description: string;
  parametersJsonSchema?: Record<string, unknown>;
};

/** The tools config array expected by the @google/genai SDK. */
export type NativeToolsConfig = Array<{
  functionDeclarations: NativeFunctionDeclaration[];
}>;

/**
 * Return value of buildNativeToolDeclarations.
 *
 * `originalNameMap` lets callers translate a Google-safe (sanitized,
 * suffix-disambiguated) tool name back to the original identifier the
 * SDK consumer registered. Sanitized names are transport-only — they
 * MUST be hidden from tool-call metadata exposed to consumers.
 */
export type NativeToolDeclarationsResult = {
  toolsConfig: NativeToolsConfig;
  executeMap: Map<string, Tool["execute"]>;
  originalNameMap: Map<string, string>;
};

/** A single function call returned by the Gemini model. */
export type NativeFunctionCall = {
  name: string;
  args: Record<string, unknown>;
};

/** A single function response to feed back into the conversation. */
export type NativeFunctionResponse = {
  functionResponse: { name: string; response: unknown };
};

/** Result from collectStreamChunks. */
/**
 * Which turn-level counter a per-chunk Vertex usage delta belongs to.
 *
 * Vertex updates its turn totals incrementally so they stay correct mid-stream
 * — a step killed by an abort, the turn deadline or the stall watchdog still
 * bills the tokens it already reported.
 */
export type VertexUsageCounter = "input" | "output" | "cacheRead" | "reasoning";

export type CollectedChunkResult = {
  rawResponseParts: unknown[];
  stepFunctionCalls: NativeFunctionCall[];
  /** Raw `Candidate.finishReason` from the last chunk that carried one. */
  finishReason?: string;
  inputTokens: number;
  outputTokens: number;
  /**
   * Gemini cached-content tokens (overlapping: included in promptTokenCount).
   * Surfaced so the call site can subtract from input and bill at cacheRead
   * rate. Subtraction happens at the call site, not in the collector.
   */
  cacheReadTokens?: number;
  /** Cache creation tokens (symmetry; Gemini does not emit this). */
  cacheCreationTokens?: number;
  /**
   * Gemini thinking tokens (usageMetadata.thoughtsTokenCount). Billed at the
   * output rate but NOT included in candidatesTokenCount — Gemini reports
   * totalTokenCount = prompt + candidates + thoughts.
   */
  reasoningTokens?: number;
};

// =============================================================================
// PROVIDER TYPE UTILS (moved from providers/providerTypeUtils.ts)
// =============================================================================

/** Language model object shape (LanguageModelV2/V3). */
export type LanguageModelObject = {
  readonly modelId: string;
  readonly provider: string;
};

/**
 * Represents an AI SDK Tool that may carry a legacy `parameters` field
 * (from AI SDK v3/v4) in addition to the current `inputSchema`.
 */
export type ToolWithLegacyParams = {
  description?: string;
  inputSchema?: unknown;
  execute?: (...args: unknown[]) => unknown;
  /** Legacy field from AI SDK v3/v4 */
  parameters?: unknown;
};

// =============================================================================
// PROVIDER FACTORY (from factories/providerFactory.ts)
// =============================================================================

/**
 * Provider constructor interface - supports both sync constructors and async
 * factory functions.
 */
export type ProviderConstructor =
  | {
      new (
        modelName?: string,
        providerName?: string,
        sdk?: NeuroLink,
        region?: string,
        credentials?: UnknownRecord,
      ): AIProvider;
    }
  | ((
      modelName?: string,
      providerName?: string,
      sdk?: NeuroLink,
      region?: string,
      credentials?: UnknownRecord,
    ) => Promise<AIProvider>);

/** Provider registration entry held by ProviderFactory. */
export type ProviderRegistration = {
  constructor: ProviderConstructor;
  defaultModel?: string;
  aliases?: string[];
  descriptor?: ProviderDescriptor;
};

/**
 * The kinds of inference a provider can serve.
 *
 * `generate` and `stream` both produce text. `decide` produces typed,
 * calibrated judgements and no text at all — see src/lib/types/decision.ts.
 * They are peers: a provider may serve any subset.
 */
export type InferenceKind = "generate" | "stream" | "decide" | "transcribe";

/** What a descriptor means when it declares no `inferenceKinds`. */
export const DEFAULT_INFERENCE_KINDS: readonly InferenceKind[] = [
  "generate",
  "stream",
];

/**
 * Single source of truth for one AI provider's static identity: how it's
 * addressed (name/aliases), how it's authenticated (credentialsKey/envVars),
 * what it defaults to (defaultModel), and how the rest of the codebase
 * should treat it (toolSupport/localRuntime/healthCheck/inferenceKinds).
 * Every consumer
 * that used to hand-maintain its own provider table (CLI choices,
 * CREDENTIAL_KEY_MAP, env-var checks, health-check dispatch, auto-select
 * priority, PROMPT_ONLY_TOOL_PROVIDERS) derives from PROVIDER_DESCRIPTORS
 * instead. See src/lib/factories/providerDescriptors.ts for the data.
 */
export type ProviderDescriptor = {
  /** Canonical identity — matches an AIProviderName enum member (never AUTO). */
  name: AIProviderName;
  /** Alternate spellings accepted by the CLI and the alias index (kebab-case, shorthand, legacy names). Does not include `name` itself. */
  aliases: readonly string[];
  /**
   * Which inference types this provider actually serves. Omitted means
   * `["generate", "stream"]`, which is what every text provider is — so every
   * existing descriptor keeps its meaning untouched.
   *
   * This is the one declarative statement of a provider's modality. Before it
   * existed, modality was only implied (by `toolSupport`, `healthCheck` and
   * the auto-select ranks), which is why embedding-only providers like Voyage
   * and Jina have to implement `getAISDKModel()` as a throw: nothing could
   * express that they are not text providers. Consumers that build a
   * generation fallback chain, run the health sweep, or offer CLI model
   * choices should filter on this rather than special-case a provider name.
   */
  inferenceKinds?: readonly InferenceKind[];
  /** Key into NeurolinkCredentials for per-call/per-instance credential overrides. */
  credentialsKey: keyof NeurolinkCredentials;
  /** Environment variables this provider reads at runtime. */
  envVars: {
    /** Primary identity/secret env var. Absent for providers with no required credential (Ollama, LM Studio, llama.cpp) or that use extraRequired instead of a single key (Vertex). */
    apiKey?: string;
    /** Alternate env vars accepted in place of apiKey, checked in order after apiKey. */
    fallbacks?: readonly string[];
    baseURL?: string;
    /** Alternate env vars accepted in place of baseURL. */
    baseURLFallbacks?: readonly string[];
    /** Env var that overrides the static defaultModel at runtime. */
    model?: string;
    /** Alternate env vars accepted in place of model, checked in order after model. */
    modelFallbacks?: readonly string[];
    /** Additional env vars required alongside apiKey (e.g. AWS secret key, Azure endpoint). */
    extraRequired?: readonly string[];
    /** Alternate ways to satisfy extraRequired when it isn't a plain env-var list (e.g. Vertex's file-path-OR-individual-fields auth). Each entry is either a single env var name (satisfied alone) or a nested array of names that must ALL be present together (e.g. Vertex's GOOGLE_AUTH_CLIENT_EMAIL + GOOGLE_AUTH_PRIVATE_KEY pair, which is only valid as a pair). Evaluate with `satisfiesFallbacks()` (providerConfig.ts) rather than re-deriving this logic at each call site. */
    extraRequiredFallbacks?: readonly (string | readonly string[])[];
    /** For an `extraRequired` name that can also be given in `credentials.<credentialsKey>`: the field of that slice that stands for it (e.g. `{ CLOUDFLARE_ACCOUNT_ID: "accountId" }`). A base URL needs no entry; it is matched through `baseURL` above. */
    extraRequiredCredentialFields?: Readonly<Record<string, string>>;
    /** True when the provider is usable with zero configuration (local runtime with a documented default URL, or a documented non-secret default like LiteLLM's "sk-anything"). */
    optional?: boolean;
  };
  /**
   * Static fallback model. The empty string "" is a documented sentinel
   * meaning "no static default — resolved at runtime via envVars.model or
   * provider-side auto-discovery" (used by Bedrock, OpenAI-Compatible,
   * LM Studio, llama.cpp, matching how providerRegistry.ts already passes
   * `undefined` as their defaultModel argument today).
   */
  defaultModel: string;
  toolSupport: "native" | "prompt-only" | "none" | "model-dependent";
  /**
   * The request format this provider's text calls use. `openai-chat` marks
   * the providers built on the shared Chat Completions base (every catalog
   * provider plus OpenAI, OpenAI-Compatible, OpenRouter, Azure, Ollama,
   * LiteLLM, NVIDIA NIM, LM Studio, llama.cpp and Cohere). The runCore collect
   * path reads it to decide which providers it covers. Absent for every
   * provider with its own wire.
   */
  wire?: "openai-chat";
  /** Native text transport metadata. Selecting a route does not start a request. */
  native?: NativeDialectPolicy;
  /** True only for providers that run entirely on the caller's machine with no cloud account (Ollama, LM Studio, llama.cpp). LiteLLM is a local proxy but commonly points at cloud models, so it is deliberately false. */
  localRuntime: boolean;
  /** How ProviderHealthChecker should verify this provider is reachable. */
  healthCheck: "env-only" | "models-probe" | "live-generate";
  /**
   * ORDER (not membership) in the default health sweep
   * (`ProviderHealthChecker.checkAllProvidersHealth` with no explicit
   * list). Lower number = checked and reported first; the sweep's array
   * order is behaviour for its first-healthy fallback consumers. Absent =
   * sorted after every explicitly-prioritized descriptor, in this file's
   * declaration order (a stable sort, so ties never reorder). Originally
   * this field ALSO controlled membership (absent = excluded), which
   * silently dropped every provider added without it from the sweep —
   * issue #1305, ~30 of ~38 registered providers, undocumented. Membership
   * is now `excludeFromHealthSweep` below, which every new descriptor
   * satisfies by default without needing this field at all.
   */
  defaultHealthSweepPriority?: number;
  /**
   * Opt a provider OUT of `checkAllProvidersHealth`'s default sweep. Every
   * registered descriptor participates by default — a newly added provider
   * needs no action to be included, which is the fix for issue #1305
   * (silent, undocumented exclusion of most providers). Set this only for a
   * descriptor that genuinely should never appear in a health rollup; no
   * current descriptor sets it. `checkProviderHealth()` for a single named
   * provider is unaffected either way — this only gates the "all
   * providers" sweep.
   */
  excludeFromHealthSweep?: true;
  /**
   * Preference rank for `getBestHealthyProvider`'s default auto-selection
   * (lower = tried first). Deliberately a SEPARATE ordering from the sweep:
   * auto-select prefers local/cheap runtimes (litellm, ollama) before cloud
   * providers, while the sweep reports the majors first. Absent = not in
   * the default preference list. Replaces the second hand-maintained array
   * that lived inline as getBestHealthyProvider's default parameter.
   */
  autoSelectPreference?: number;
  setupUrl?: string;
  timeouts?: {
    generateMs?: number;
    streamMs?: number;
    decideMs?: number;
    /** Added to `decideMs` per 1,000 estimated state tokens. */
    decideMsPerKStateTokens?: number;
  };
  /**
   * What a `decide` provider can read. Absent means the provider leaves size
   * checks to its own server (TypeSafe). See {@link DecisionLimits}.
   */
  decisionLimits?: DecisionLimits;
  /**
   * Precedence among `decide` providers: lower runs first and no two decide
   * descriptors share a value. resolveDefaultDecisionProvider() returns the
   * first configured provider in this order, so changing a number changes which
   * model routes for every host that configures several. Required on every
   * descriptor that serves `decide`; checked when the descriptors load.
   */
  decideOrder?: number;
  /**
   * Skips this provider's environment key for default resolution while a
   * listed base-URL variable names a host outside the trusted origins. Only a
   * decide provider whose key is also another provider's can use it. See
   * {@link DecideAmbientKeyGuard}.
   */
  ambientKeyGuard?: DecideAmbientKeyGuard;
  /**
   * Ascending priority (1 = tried first) in the auto-select fallback chain
   * used by getBestProvider(). Undefined = not part of the auto-select chain.
   *
   * Priorities favor local and self-hosted deployments first to avoid an
   * external dependency during fallback, then cloud providers according to
   * reliability, feature set and model coverage.
   */
  autoSelectPriority?: number;
  /** Format-validation regex sourced from providerConfig.ts's API_KEY_FORMATS, when one exists for this provider. */
  apiKeyFormatPattern?: RegExp;
  /**
   * True when this provider's credentials are resolved by an external chain
   * or its own config validator rather than by plain env-var presence, so
   * its required-env-vars can't be expressed as "every one of these exact
   * names must be literally set". Examples: Vertex accepts a service-account
   * file OR individual client-email/private-key fields OR a base64 key
   * (an OR, not an AND, of auth paths); Bedrock falls back to the AWS SDK's
   * own default credential chain (shared profile, IAM role) with no env
   * vars required at all; LiteLLM is a documented zero-config local proxy.
   * `ProviderHealthChecker.getRequiredEnvironmentVariables()` returns `[]`
   * for these providers and defers to `checkProviderSpecificConfig()`'s
   * dedicated per-provider check instead of deriving a flat AND-list from
   * `envVars`.
   */
  credentialsResolvedExternally?: boolean;
  /** Named code hooks this provider uses, as `<provider>.<hook>`. */
  hooks?: readonly string[];
  /** "service": availability is asked of the running service, not read from environment variables. */
  availabilityProbe?: "service";
  /** false: never make a live status probe for this provider. */
  liveStatusCheck?: false;
};

// =============================================================================
// IMAGE GEN (from image-gen/ImageGenService.ts)
// =============================================================================

/** Minimal NeuroLink-like instance accepted by the image generation service. */
export type NeuroLinkInstance = {
  generate: (options: Record<string, unknown>) => Promise<unknown>;
};

// =============================================================================
// SAGEMAKER DETECTION (from providers/sagemaker/detection.ts)
// =============================================================================

/** Model type detection result. */
export type ModelDetectionResult = {
  type: StreamingCapability["modelType"];
  confidence: number;
  evidence: string[];
  suggestedConfig?: Partial<SageMakerModelConfig>;
};

/** Endpoint health and metadata information. */
export type EndpointHealth = {
  status: "healthy" | "unhealthy" | "unknown";
  responseTime: number;
  metadata?: Record<string, unknown>;
  modelInfo?: {
    name?: string;
    version?: string;
    framework?: string;
    architecture?: string;
  };
};

/** Configuration object for a detection test wrapper. */
export type DetectionTestConfig = {
  test: () => Promise<void>;
  index: number;
  testName: string;
  endpointName: string;
  semaphore: {
    acquire(): Promise<void>;
    release(): void;
  };
  incrementRateLimit: () => void;
  maxRateLimitRetries: number;
  rateLimitState: { count: number };
};

/** Configuration object for parallel detection test execution. */
export type ParallelDetectionConfig = {
  maxConcurrentTests: number;
  maxRateLimitRetries: number;
  initialRateLimitCount: number;
};

// =============================================================================
// SAGEMAKER DIAGNOSTICS (from providers/sagemaker/diagnostics.ts)
// =============================================================================

/** Individual SageMaker diagnostic result. */
export type DiagnosticResult = {
  name: string;
  category: "configuration" | "connectivity" | "streaming";
  status: "pass" | "fail" | "warning";
  message: string;
  details?: string;
  recommendation?: string;
};

/** Aggregated SageMaker diagnostic report. */
export type DiagnosticReport = {
  overallStatus: "healthy" | "issues" | "critical";
  results: DiagnosticResult[];
  summary: {
    total: number;
    passed: number;
    failed: number;
    warnings: number;
  };
};

// =============================================================================
// SAGEMAKER LANGUAGE MODEL (from providers/sagemaker/language-model.ts)
// =============================================================================

/** SageMaker tool_call item in the OpenAI-compatible payload shape. */
export type SageMakerOpenAIToolCall = {
  type: "function";
  id: string;
  function: {
    name: string;
    arguments: string;
  };
};

// =============================================================================
// GOOGLE AI STUDIO LIVE AUDIO (from providers/googleAiStudio.ts)
// =============================================================================

/**
 * Event pushed through the Google AI Studio voice session's internal queue
 * while audio chunks stream back from the Gemini Live API.
 */
export type GoogleLiveAudioQueueItem =
  | { type: "audio"; audio: import("./stream.js").AudioChunk }
  | { type: "end" }
  | { type: "error"; error: unknown };

// =============================================================================
// GOOGLE VERTEX NATIVE PARTS (from providers/googleVertex.ts)
// =============================================================================

/**
 * Single part inside a Google Vertex "native" (non-AI-SDK) generateContent
 * payload — either inline text or an inline base64 data blob.
 *
 * Despite the "Vertex" prefix, the shape is identical for the Google AI
 * Studio native path (`@google/genai` SDK), so AI Studio re-uses this type.
 */
export type VertexNativePart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } };

/**
 * Part variants that ride the native Gemini agentic tool loop in addition to
 * the plain `VertexNativePart` content shapes: model-issued function calls
 * replayed into history, and the function responses (plus wrap-up nudge text
 * parts) sent back on the next user turn. Mirrors the optional
 * `functionCall` / `functionResponse` members of the @google/genai SDK's
 * `Part` type, so loop contents stay directly assignable to the SDK payload.
 */
export type VertexNativeLoopPart =
  | VertexNativePart
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

/**
 * Subset of `GenerateOptions["input"]` consumed by the shared Gemini-native
 * multimodal-parts builder. Kept narrow so the helper doesn't depend on the
 * full `GenerateOptions` shape. The `images` field mirrors the public
 * `GenerateOptions["input"].images` shape so the helper accepts the same
 * value SDK callers pass in (plain Buffer/string or `ImageWithAltText`).
 */
export type GeminiMultimodalInput = {
  text?: string;
  pdfFiles?: Array<Buffer | string>;
  images?: Array<Buffer | string | { data: Buffer | string; altText?: string }>;
  /**
   * Audio collected during file detection, carried through to the native
   * request as `inlineData`. Distinct from the user-facing `audioFiles`: these
   * are already-materialised bytes with a resolved mime type.
   */
  nativeAudioFiles?: MultimodalAudioEntry[];
  /**
   * Video collected during file detection, carried through to the native
   * request as `inlineData`. Distinct from the user-facing `videoFiles`: these
   * are already-materialised bytes with a resolved mime type and, where it
   * could be measured, the clip's duration.
   */
  nativeVideoFiles?: MultimodalVideoEntry[];
};

/**
 * Internal helpers used by the conversation-history builder in
 * providers/googleVertex.ts to merge interleaved tool call / result turns.
 */
export type VertexToolStep = {
  type: "tool_step";
  callParts: unknown[];
  resultParts: unknown[];
};

export type VertexRegularSegment = {
  type: "regular";
  role: string;
  parts: unknown[];
};

export type VertexSegment = VertexToolStep | VertexRegularSegment;

/**
 * Function declaration shape accepted by the @google/genai SDK when tools are
 * attached to a Vertex generateContent call.
 */
export type VertexGenaiFunctionDeclaration = {
  name: string;
  description: string;
  parametersJsonSchema?: Record<string, unknown>;
};

// =============================================================================
// VERTEX ANTHROPIC (from providers/googleVertex.ts Claude-on-Vertex path)
// =============================================================================

/**
 * Message payload passed to the Anthropic Vertex SDK — mirrors the Anthropic
 * Messages API shape (role + structured content blocks).
 */
/**
 * Anthropic ephemeral prompt-cache breakpoint marker. Placed on a content
 * block / tool / system block to make the rendered prefix up to that point a
 * cache breakpoint. Vertex has NO automatic caching, so these explicit markers
 * are the only way the conversation prefix is cached across turns.
 */
export type VertexAnthropicCacheControl = { type: "ephemeral" };

export type VertexAnthropicMessage = {
  role: "user" | "assistant";
  content:
    | string
    | Array<
        | {
            type: "text";
            text: string;
            cache_control?: VertexAnthropicCacheControl;
          }
        | {
            type: "image";
            source: { type: "base64"; media_type: string; data: string };
            cache_control?: VertexAnthropicCacheControl;
          }
        | {
            type: "document";
            source: { type: "base64"; media_type: string; data: string };
            cache_control?: VertexAnthropicCacheControl;
          }
        | {
            type: "tool_use";
            id: string;
            name: string;
            input: unknown;
            cache_control?: VertexAnthropicCacheControl;
          }
        | {
            type: "tool_result";
            tool_use_id: string;
            content: string;
            cache_control?: VertexAnthropicCacheControl;
          }
        | {
            type: "thinking";
            thinking: string;
            cache_control?: VertexAnthropicCacheControl;
          }
        | {
            type: "redacted_thinking";
            data: string;
            cache_control?: VertexAnthropicCacheControl;
          }
      >;
};

/**
 * System prompt block form accepted by the Anthropic Vertex SDK. Used instead
 * of a bare string when a `cache_control` breakpoint must ride on the system
 * prompt (a string `system` cannot carry one).
 */
export type VertexAnthropicSystemBlock = {
  type: "text";
  text: string;
  cache_control?: VertexAnthropicCacheControl;
};

/** Tool definition accepted by the Anthropic Vertex SDK. */
export type VertexAnthropicTool = {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: string[];
  };
  cache_control?: VertexAnthropicCacheControl;
};

/**
 * Supplies the bearer token for a Vertex publisher call.
 *
 * Exists so a test can stand in for the Google credential lookup: gaxios
 * resolves its transport to node-fetch rather than `globalThis.fetch`, so a
 * test that swaps the global cannot intercept the token exchange.
 */
export type VertexAccessTokenProvider = () => Promise<
  string | null | undefined
>;

/** Input to `applyVertexAnthropicCacheBreakpoints`. */
export type VertexAnthropicCacheInput = {
  system?: string;
  tools?: VertexAnthropicTool[];
  messages: VertexAnthropicMessage[];
  /**
   * Cap on how many of the most-recent messages receive a rolling history
   * breakpoint. Defaults to "use the remaining budget". Two or more gives
   * cross-turn continuity and resilience against Anthropic's 20-block cache
   * lookback window on tool-heavy turns.
   */
  maxHistoryBreakpoints?: number;
};

/** Output of `applyVertexAnthropicCacheBreakpoints` — a cache-annotated request. */
export type VertexAnthropicCacheOutput = {
  system?: string | VertexAnthropicSystemBlock[];
  tools?: VertexAnthropicTool[];
  messages: VertexAnthropicMessage[];
};

/**
 * Content block variants returned by the Anthropic Vertex SDK during streaming
 * and generation — used to narrow responses before handing tool calls back.
 */
export type VertexAnthropicContentBlock =
  | { type: "text"; text: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
    }
  | { type: "tool_result"; tool_use_id: string; content: string };

/** Content block as seen by the trace sanitizer; media blocks carry a `source`. */
export type AnthropicTraceBlock = {
  type: string;
  source?:
    | string
    | { type?: string; media_type?: string; data?: string; url?: string };
};

/** Anthropic message shape accepted by the trace sanitizer. */
export type AnthropicTraceMessage = {
  role: string;
  content: string | AnthropicTraceBlock[];
};
