/**
 * NeuroLink AI Toolkit
 *
 * A unified AI provider interface with support for many AI providers,
 * automatic fallback, streaming, MCP tool integration, HITL security,
 * Redis persistence, and enterprise-grade middleware.
 *
 * NeuroLink provides comprehensive AI functionality with battle-tested
 * patterns extracted from production systems at Juspay.
 *
 * @packageDocumentation
 * @module @juspay/neurolink
 * @category Core
 *
 * @example
 * ```typescript
 * import { NeuroLink } from '@juspay/neurolink';
 *
 * // Create NeuroLink instance
 * const neurolink = new NeuroLink();
 *
 * // Generate with any provider
 * const result = await neurolink.generate({
 *   input: { text: 'Explain quantum computing' },
 *   provider: 'vertex',
 *   model: 'gemini-3-flash-preview'
 * });
 *
 * console.log(result.content);
 * ```
 *
 * @since 1.0.0
 */

// Core exports
import { AIProviderFactory } from "./core/factory.js";
export { AIProviderFactory };

// Provider descriptor exports (single source of truth for provider identity)
export { ProviderFactory } from "./factories/providerFactory.js";
export {
  PROVIDER_DESCRIPTORS,
  PROVIDER_DESCRIPTORS_BY_NAME,
  PROVIDER_ALIAS_INDEX,
} from "./factories/providerDescriptors.js";
// What a host needs to list providers and models, check a provider's health
// and reserve a token budget before a call, with the SDK's own functions.
export { OPENAI_COMPAT_CATALOG } from "./providers/openaiCompatCatalog.js";
export { getAllModels } from "./utils/modelChoices.js";
export { ProviderHealthChecker } from "./utils/providerHealth.js";
export { estimateTokens } from "./utils/tokenEstimation.js";

// Config Manager export
export { NeuroLinkConfigManager as ConfigManager } from "./config/configManager.js";

// Core Infrastructure exports (factory + registry patterns)
export {
  BaseFactory,
  BaseRegistry,
  NeuroLinkFeatureError,
  createErrorFactory,
  withRetry,
  TypedEventEmitter,
} from "./core/infrastructure/index.js";
// ============================================================================
// CLIENT SDK EXPORTS - Type-safe API access for browser and Node.js
// Note: React hooks are NOT re-exported here. Import from '@juspay/neurolink/client'.
// These re-exports intentionally bypass ./client/index.js: that barrel statically
// re-exports ./reactHooks.js, so routing through it makes the ROOT import require
// `react` (an optional peer dep) and crash react-less installs at import time.
// ============================================================================

export {
  // HTTP Client
  NeuroLinkClient,
  createClient,
  NeuroLinkApiError,
} from "./client/httpClient.js";

// ============================================================================
// ARTIFACT STORAGE — backends for externalized tool outputs and banked payloads.
// Pick one with `artifacts.storage` / STORAGE_TYPE, or implement ArtifactStore.
// ============================================================================

export { LocalTempArtifactStore } from "./artifacts/artifactStore.js";
export { RedisArtifactStore } from "./artifacts/redisArtifactStore.js";
export {
  createArtifactStore,
  resolveArtifactStorageType,
} from "./artifacts/artifactStoreFactory.js";

export {
  // AI SDK Adapter
  NeuroLinkLanguageModel,
  NeuroLinkProvider as NeuroLinkAIProvider,
  createNeuroLinkProvider,
  createNeuroLinkModel,
  createStreamingResponse,
  neurolink as neuroLinkAIInstance,
} from "./client/aiSdkAdapter.js";

export {
  // Interceptors
  createApiKeyAuthInterceptor,
  createBearerAuthInterceptor,
  createDynamicAuthInterceptor,
  createLoggingInterceptor,
  createRetryInterceptor,
  createRateLimitInterceptor,
  createRequestTransformInterceptor,
  createResponseTransformInterceptor,
  createCacheInterceptor,
  createTimeoutInterceptor,
  createErrorHandlerInterceptor,
  composeMiddleware,
  conditionalMiddleware,
} from "./client/interceptors.js";

export {
  // Streaming Client
  SSEClient,
  WebSocketStreamingClient,
  createStreamingClient,
  createAsyncStream,
  collectStream,
} from "./client/streamingClient.js";

export {
  // Authentication
  OAuth2TokenManager,
  JWTTokenManager,
  createApiKeyMiddleware,
  createBearerTokenMiddleware,
  createTokenManagerMiddleware,
  createAuthWithRetryMiddleware,
  createMultiAuthMiddleware,
  OAuth2Error,
  OAuth2AuthenticationError as OAuth2AuthError,
  TokenRefreshError,
  decodeJWTPayload,
  isJWTExpired,
  getJWTExpiry,
  getApiKeyFromEnv,
} from "./client/auth.js";

export {
  // Errors
  ErrorCode as ClientErrorCode,
  NeuroLinkError as ClientNeuroLinkError,
  HttpError,
  ClientRateLimitError,
  ClientValidationError,
  ClientAuthenticationError,
  ClientAuthorizationError,
  NotFoundError,
  ClientNetworkError,
  ClientTimeoutError,
  ClientConnectionError,
  AbortError,
  ClientConfigurationError,
  StreamError,
  ClientProviderError,
  ContextLengthError,
  ContentFilterError,
  createErrorFromResponse,
  createErrorFromNative,
  mapStatusToErrorCode,
  isRetryableStatus,
  isRetryableError,
  isNeuroLinkError,
  isApiError,
} from "./client/errors.js";

// The SDK-side error hierarchy `classifyProviderError()` actually throws
// (as opposed to the unrelated `Client*` REST-client errors above). These
// already reach consumers transitively through `export * from
// "./types/index.js"` below, but that makes them public by accident of the
// types barrel's shape — a future reshuffle of that barrel could drop them
// silently. Exporting them here, explicitly, by name, makes the guarantee
// intentional: `catch (e) { if (e instanceof RateLimitError) ... }` against
// `@juspay/neurolink` is a supported, stable pattern, not an implementation
// detail a caller happened to be able to reach. Imported from the barrel
// (never the specific `types/errors.js` file) per Critical Rule 13.
export {
  BaseError,
  ProviderError,
  AuthenticationError,
  AuthorizationError,
  NetworkError,
  RateLimitError,
  InvalidModelError,
} from "./types/index.js";

export {
  AIProviderName,
  BedrockModels,
  OpenAIModels,
  VertexModels,
} from "./constants/enums.js";
// Dynamic Models exports
export { dynamicModelProvider } from "./core/dynamicModels.js";
// Tool Registration utility
export { validateTool } from "./sdk/toolRegistration.js";
// Skills subsystem — manager, stores, and the built-in tool factory
export { SkillsManager } from "./skills/skillsManager.js";
export {
  createSkillStore,
  FileSystemSkillStore,
  InMemorySkillStore,
} from "./skills/skillStores.js";
export { S3SkillStore } from "./skills/skillStoreS3.js";
export { RedisSkillStore } from "./skills/skillStoreRedis.js";
export { createSkillTools } from "./skills/skillTools.js";
// Web toolkit — opt-in webFetch / webMap / webCrawl / webExtract tools and
// the registry of fetcher backends they run on
export { createWebTools } from "./web/webTools.js";
export { WebFetcherRegistry } from "./web/webFetcherRegistry.js";

// Opt-in search providers (Serper, SerpApi, Exa, Brave, Tavily) and the
// webSearch / findSimilar tools. Not part of the default tool set.
export { createSearchTools } from "./search/searchTools.js";
export {
  createSearchProvider,
  SearchProviderRegistry,
  SEARCH_PROVIDER_NAMES,
} from "./search/searchProviderRegistry.js";
export {
  SearchProviderError,
  isSearchProviderError,
} from "./search/searchErrors.js";
// Memory (Hippocampus) — condensation prompt template validation
export { validateCondensationPrompt } from "./memory/condensationPrompt.js";
// Export ALL types from the centralized type barrel
export * from "./types/index.js";
// Error utilities
export { isAbortError } from "./utils/errorHandling.js";
// Strict credentials (`new NeuroLink({ strictCredentials: true })`): tells a
// missing-credential failure apart from any other, through wrapping errors.
export {
  isMissingCredentialError,
  // Runs a callback under a credential policy. For the static media
  // processors (`RealtimeProcessor.connect`, `TTSProcessor.synthesize`, ...)
  // called without a NeuroLink instance: `runWithCredentialPolicy({ strict:
  // true, credentials }, () => RealtimeProcessor.connect(...))`.
  runWithCredentialPolicy,
} from "./utils/credentialPolicy.js";
// Pricing utilities
export { calculateCost, hasPricing } from "./utils/pricing.js";
// Utility exports
export {
  getAvailableProviders,
  getBestProvider,
  isValidProvider,
} from "./utils/providerUtils.js";
// TTS utilities
export { TTSProcessor } from "./utils/ttsProcessor.js";
export { TTS_ERROR_CODES, TTSError } from "./utils/ttsProcessor.js";
export {
  prepareTextForSpeech,
  resolveSpeechSanitizeOptions,
} from "./utils/speechText.js";

// Video utilities
export { VideoProcessor } from "./utils/videoProcessor.js";
export { VIDEO_ERROR_CODES, VideoError } from "./utils/videoProcessor.js";

// Avatar / lip-sync utilities
export { AvatarProcessor } from "./utils/avatarProcessor.js";
export { AVATAR_ERROR_CODES, AvatarError } from "./utils/avatarProcessor.js";

// Music utilities
export { MusicProcessor } from "./utils/musicProcessor.js";
export { MUSIC_ERROR_CODES, MusicError } from "./utils/musicProcessor.js";

// STT / Realtime processors (registries for speech-to-text + live voice)
export { STTProcessor } from "./utils/sttProcessor.js";
// The `transcribe` inference type: STT provider descriptors (precedence
// order = default-provider order), provider-neutral speaker turns, and the
// transcript correction layer `neurolink.transcribe()` runs.
export {
  describeSTTProviderKeys,
  getSTTProviderDescriptor,
  isSTTProviderConfigured,
  listConfiguredSTTProviders,
  resolveDefaultSTTProvider,
  STT_PROVIDER_DESCRIPTORS,
} from "./factories/sttDescriptors.js";
export { buildSpeakerTurns, listSpeakers } from "./utils/speakerTurns.js";
export {
  correctTranscript,
  // Dictation formatting (`correction.format`) on a text of the caller's
  // own: the rule-based passes alone, the full pass with injected model
  // calls, and one text from per-utterance results.
  formatDictationText,
  formatTranscript,
  isCorrectionEnabled,
  joinFormatted,
} from "./voice/correction/index.js";
export { rewriteTranscript } from "./voice/correction/rewrite.js";
// File transcription through the streaming path, and the engine's own upload
// ceiling, so a host's limit matches the one the SDK enforces.
export { fileModeStreamOptions } from "./voice/transcribe.js";
export { MAX_AUDIO_BYTES } from "./utils/sizeGuard.js";
// Transcription sessions: several speakers, listeners in their own languages.
export { TranscriptionSession } from "./voice/session/transcriptionSession.js";
// STT_ERROR_CODES is surfaced via the types barrel (export * from "./types/index.js")
// STTError is re-exported below from the voice/index.js barrel

// ============================================================================
// MEDIA HANDLER CLASSES + AUTO-REGISTRATION
// ============================================================================
// Re-exporting from the voice/music/avatar barrels also triggers their
// module-level auto-registration side effects. Consumers who follow the
// documented `nl.generate(...)` flow get every shipped handler whose API
// key is present in process.env, with no manual registerHandler() needed.

// TTS, STT, Realtime handlers + RealtimeProcessor
export {
  // TTS
  AzureTTS,
  AzureTTSHandler,
  CartesiaTTS,
  CartesiaTTSHandler,
  ElevenLabsTTS,
  ElevenLabsTTSHandler,
  FishAudioTTS,
  FishAudioTTSHandler,
  SixtyDBTTS,
  SixtyDBTTSHandler,
  GoogleTTSHandler,
  OpenAITTS,
  OpenAITTSHandler,
  // STT
  AzureSTT,
  AzureSTTHandler,
  DeepgramSTT,
  DeepgramSTTHandler,
  ElevenLabsSTT,
  ElevenLabsSTTHandler,
  GoogleSTT,
  GoogleSTTHandler,
  OpenAISTT,
  OpenAISTTHandler,
  WhisperSTT,
  WhisperSTTHandler,
  WhistleSTT,
  WhistleSTTHandler,
  // Realtime
  BaseRealtimeHandler,
  GeminiLive,
  GeminiLiveHandler,
  OpenAIRealtime,
  OpenAIRealtimeHandler,
  RealtimeProcessor,
  // Voice error classes (RealtimeError + STTError + VoiceError)
  RealtimeError,
  STTError,
  VoiceError,
  // Auto-registration functions (exposed so consumers can re-run them
  // after mutating process.env at runtime, e.g. in test setups)
  registerDefaultRealtimeHandlers,
  registerDefaultSTTHandlers,
  registerDefaultTTSHandlers,
} from "./voice/index.js";

// Music handlers
export {
  BeatovenMusic,
  BeatovenMusicHandler,
  ElevenLabsMusic,
  ElevenLabsMusicHandler,
  LyriaMusic,
  LyriaMusicHandler,
  registerDefaultMusicHandlers,
  ReplicateMusic,
  ReplicateMusicHandler,
} from "./music/index.js";

// Avatar handlers
export {
  DIDAvatar,
  DIDAvatarHandler,
  HeyGenAvatar,
  HeyGenAvatarHandler,
  registerDefaultAvatarHandlers,
  ReplicateAvatar,
  ReplicateAvatarHandler,
} from "./avatar/index.js";

// Video handlers
export {
  isVertexVideoConfigured,
  KlingVideoHandler,
  registerDefaultVideoHandlers,
  ReplicateVideoHandler,
  RunwayVideoHandler,
  VertexVideoHandler,
} from "./adapters/video/index.js";

// Video *ingestion* capabilities — what each provider does with an attached
// clip. Surfaced because the answer changes what a caller should send: a
// provider on the native path is billed by duration and reads the audio
// track, one on the frame path is billed per keyframe and hears nothing, and
// without a way to ask, the only way to find out is to send a video and read
// the reply.
export {
  canDeliverVideoNatively,
  estimateVideoTokens,
  getVideoProviderConfig,
  isNativeVideoMimeType,
  supportsNativeVideo,
  VIDEO_PROVIDER_CONFIGS,
} from "./adapters/videoFormatSupport.js";

// Image generation + HITL — surfaced from their dedicated barrels
export { ImageGenService } from "./image-gen/ImageGenService.js";
export {
  detectImageMimeType,
  sniffImageMimeType,
} from "./utils/imageDetection.js";
export { HITLManager } from "./hitl/hitlManager.js";

// Provider registry (for tests, advanced consumers, and tools that need to
// invoke registerAllProviders() outside of constructing a NeuroLink instance)
export { ProviderRegistry } from "./factories/providerRegistry.js";

// Main NeuroLink wrapper class and diagnostic types
import { NeuroLink } from "./neurolink.js";
export { NeuroLink };

// Observability configuration types

import {
  ensureTelemetry,
  flushOpenTelemetry,
  getLangfuseHealthStatus,
  getLangfusePrompt,
  isOpenTelemetryInitialized,
  setLangfuseContext,
  shutdownOpenTelemetry,
} from "./services/server/ai/observability/instrumentation.js";

export {
  ensureTelemetry,
  shutdownOpenTelemetry,
  flushOpenTelemetry,
  getLangfuseHealthStatus,
  getLangfusePrompt,
  setLangfuseContext,
  isOpenTelemetryInitialized,
};

// Analytics Middleware exports
export {
  clearAnalyticsMetrics,
  createAnalyticsMiddleware,
  getAnalyticsMetrics,
} from "./middleware/builtin/analytics.js";
export { createLifecycleMiddleware } from "./middleware/builtin/lifecycle.js";
export { MiddlewareFactory } from "./middleware/factory.js";
export {
  clearGlobalMiddleware,
  configureGlobalMiddleware,
} from "./middleware/defaults.js";

// Tool + schema helpers. Previously a consumer reached for `tool()` and
// `jsonSchema()` from the ai package to build tools for generate({tools}).
// That package is no longer a dependency, so the equivalents ship here.
export { tool, jsonSchema, stepCountIs } from "./utils/tool.js";
export { ExporterRegistry } from "./observability/exporterRegistry.js";
export { NoOpExporter } from "./observability/exporters/baseExporter.js";
export {
  createExporterSpanProcessor,
  ExporterSpanProcessor,
} from "./observability/exporterSpanProcessor.js";
export { LangfuseExporter } from "./observability/exporters/langfuseExporter.js";
// Observability modules and types
export {
  getMetricsAggregator,
  MetricsAggregator,
  resetMetricsAggregator,
} from "./observability/metricsAggregator.js";
export {
  AlwaysSampler,
  NeverSampler,
} from "./observability/sampling/samplers.js";
export { TokenTracker } from "./observability/tokenTracker.js";
export { GENAI_ATTRIBUTES, SpanStatus, SpanType } from "./types/index.js";
export { SpanSerializer } from "./observability/utils/spanSerializer.js";
// Middleware exports

// Version
export const VERSION = "1.0.0";

// ============================================================================
// Dynamic Arguments
// ============================================================================
//
// Dynamic arguments let you pass functions instead of static values to
// generate() and stream(). Resolution happens automatically before
// provider dispatch. Pass dynamicContext inline for per-request
// user/tenant/session context that dynamic functions can read.
//
// Example:
//   await neurolink.generate({
//     input: { text: "Hello" },
//     model: (ctx) => ctx.requestContext.tenant?.plan === "enterprise"
//       ? "gpt-4o" : "gpt-4o-mini",
//     dynamicContext: { tenant: { id: "t1", plan: "enterprise" } },
//   });
// ============================================================================

/**
 * Quick start factory function for creating AI provider instances.
 *
 * Creates a configured AI provider instance ready for immediate use.
 * Supports providers including OpenAI, Anthropic, Google AI Studio,
 * Google Vertex, AWS Bedrock, AWS SageMaker, Azure OpenAI, Hugging Face,
 * LiteLLM, Mistral, Ollama, OpenAI Compatible, OpenRouter, and more.
 *
 * @category Factory
 *
 * @param providerName - The AI provider name (e.g., 'bedrock', 'vertex', 'openai')
 * @param modelName - Optional model name to override provider default
 * @returns Promise resolving to configured AI provider instance
 *
 * @example Basic usage
 * ```typescript
 * import { createAIProvider } from '@juspay/neurolink';
 *
 * const provider = await createAIProvider('bedrock');
 * const result = await provider.stream({ input: { text: 'Hello, AI!' } });
 * ```
 *
 * @example With custom model
 * ```typescript
 * const provider = await createAIProvider('vertex', 'gemini-3-flash-preview');
 * ```
 *
 * @see {@link AIProviderFactory.createProvider}
 * @see {@link NeuroLink} for the main SDK class
 * @since 1.0.0
 */
export async function createAIProvider(
  providerName?: string,
  modelName?: string,
) {
  return await AIProviderFactory.createProvider(
    providerName || "bedrock",
    modelName,
  );
}

/**
 * Create provider with automatic fallback for production resilience.
 *
 * Creates both primary and fallback provider instances for high-availability
 * deployments. Automatically switches to fallback on primary provider failure.
 *
 * @category Factory
 *
 * @param primaryProvider - Primary AI provider name (default: 'bedrock')
 * @param fallbackProvider - Fallback AI provider name (default: 'vertex')
 * @param modelName - Optional model name for both providers
 * @returns Promise resolving to object with primary and fallback providers
 *
 * @example Production failover setup
 * ```typescript
 * import { createAIProviderWithFallback } from '@juspay/neurolink';
 *
 * const { primary, fallback } = await createAIProviderWithFallback('bedrock', 'vertex');
 *
 * try {
 *   const result = await primary.generate({ input: { text: 'Hello!' } });
 * } catch (error) {
 *   // Automatically use fallback
 *   const result = await fallback.generate({ input: { text: 'Hello!' } });
 * }
 * ```
 *
 * @example Multi-region setup
 * ```typescript
 * const { primary, fallback } = await createAIProviderWithFallback(
 *   'vertex',      // Primary: US region
 *   'bedrock',     // Fallback: Global
 *   'claude-3-sonnet'
 * );
 * ```
 *
 * @see {@link AIProviderFactory.createProviderWithFallback}
 * @since 1.0.0
 */
export async function createAIProviderWithFallback(
  primaryProvider?: string,
  fallbackProvider?: string,
  modelName?: string,
) {
  return await AIProviderFactory.createProviderWithFallback(
    primaryProvider || "bedrock",
    fallbackProvider || "vertex",
    modelName,
  );
}

/**
 * Create the best available provider based on environment configuration.
 *
 * Intelligently selects the best provider based on available API keys
 * in environment variables. Automatically detects and configures the
 * optimal provider without manual configuration.
 *
 * @category Factory
 *
 * @param requestedProvider - Optional preferred provider name
 * @param modelName - Optional model name
 * @returns Promise resolving to the best configured provider
 *
 * @example Automatic provider selection
 * ```typescript
 * import { createBestAIProvider } from '@juspay/neurolink';
 *
 * // Automatically uses provider with configured API key
 * const provider = await createBestAIProvider();
 * const result = await provider.generate({ input: { text: 'Hello!' } });
 * ```
 *
 * @example With provider preference
 * ```typescript
 * // Tries to use OpenAI, falls back to available provider
 * const provider = await createBestAIProvider('openai');
 * ```
 *
 * @remarks
 * Environment variables checked (in order):
 * - OPENAI_API_KEY
 * - ANTHROPIC_API_KEY
 * - GOOGLE_API_KEY
 * - VERTEX_PROJECT_ID + credentials
 * - AWS credentials for Bedrock
 * - And more...
 *
 * @see {@link AIProviderFactory.createBestProvider}
 * @see {@link getBestProvider} for provider detection utility
 * @since 1.0.0
 */
export async function createBestAIProvider(
  requestedProvider?: string,
  modelName?: string,
) {
  return await AIProviderFactory.createBestProvider(
    requestedProvider,
    modelName,
  );
}

// ============================================================================
// MCP PLUGIN ECOSYSTEM - Universal AI Development Platform
// ============================================================================

/**
 * MCP (Model Context Protocol) Plugin Ecosystem
 *
 * Extensible plugin architecture based on research blueprint for
 * transforming NeuroLink into a Universal AI Development Platform.
 *
 * @example
 * ```typescript
 * import { mcpEcosystem, readFile, writeFile } from '@juspay/neurolink';
 *
 * // Initialize the ecosystem
 * await mcpEcosystem.initialize();
 *
 * // List available plugins
 * const plugins = await mcpEcosystem.list();
 *
 * // Use filesystem operations
 * const content = await readFile('README.md');
 * await writeFile('output.txt', 'Hello from MCP!');
 * ```
 */
export {
  CircuitBreakerManager,
  calculateExpiresAt,
  // MCP Server Factory
  createMCPServer,
  createOAuthProviderFromConfig,
  DEFAULT_HTTP_RETRY_CONFIG,
  DEFAULT_RATE_LIMIT_CONFIG,
  executeMCP,
  FileTokenStorage,
  getMCPStats,
  getServerInfo,
  globalCircuitBreakerManager,
  globalRateLimiterManager,
  // HTTP Transport utilities
  HTTPRateLimiter,
  // OAuth Authentication
  InMemoryTokenStorage,
  // Core MCP ecosystem
  // Simplified MCP exports
  initializeMCPEcosystem,
  isRetryableHTTPError,
  isRetryableStatusCode,
  isTokenExpired,
  listMCPs,
  // Circuit Breaker
  CircuitBreakerOpenError,
  MCPCircuitBreaker,
  mcpLogger,
  NeuroLinkOAuthProvider,
  RateLimiterManager,
  validateServerTools,
  validateTool as validateMCPTool,
  withHTTPRetry,
  // Core MCP Components
  MCPToolRegistry,
  ExternalServerManager,
  MCPClientFactory,
  // MCP Enhancements - Routing, Caching, Batching
  ToolRouter,
  createToolRouter,
  DEFAULT_ROUTER_CONFIG,
  ToolCache,
  createToolCache,
  DEFAULT_CACHE_CONFIG,
  ToolResultCache,
  createToolResultCache,
  RequestBatcher,
  ToolCallBatcher,
  createRequestBatcher,
  createToolCallBatcher,
  DEFAULT_BATCH_CONFIG,
  // MCP Enhancements - Tool Annotations
  inferAnnotations,
  createAnnotatedTool,
  validateAnnotations,
  filterToolsByAnnotations,
  mergeAnnotations,
  getAnnotationSummary,
  requiresConfirmation,
  isSafeToRetry,
  getToolSafetyLevel,
  // MCP Enhancements - Elicitation
  ElicitationManager,
  globalElicitationManager,
  // MCP Enhancements - Enhanced Tool Discovery
  EnhancedToolDiscovery,
  // MCP Enhancements - Registry Client
  MCPRegistryClient,
  globalMCPRegistryClient,
  getWellKnownServer,
  getAllWellKnownServers,
  // MCP Enhancements - Server Base
  MCPServerBase,
  // MCP Enhancements - Multi-Server Manager
  MultiServerManager,
  globalMultiServerManager,
  // MCP Enhancements - Agent Exposure
  AgentExposureManager,
  exposeAgentAsTool,
  exposeAgentsAsTools,
  exposeWorkflowAsTool,
  exposeWorkflowsAsTools,
  globalAgentExposureManager,
  // MCP Enhancements - Server Capabilities
  ServerCapabilitiesManager,
  createTextResource,
  createJsonResource,
  createPrompt,
  // MCP Enhancements - Tool Converter
  neuroLinkToolToMCP,
  mcpToolToNeuroLink,
  batchConvertToMCP,
  batchConvertToNeuroLink,
  sanitizeToolName,
  validateToolName,
  createToolFromFunction,
  mcpProtocolToolToServerTool,
  serverToolToMCPProtocol,
  TOOL_COMPATIBILITY,
  // MCP Enhancements - Tool Integration
  ToolIntegrationManager,
  globalToolIntegrationManager,
  wrapToolWithElicitation,
  wrapToolsWithElicitation,
  createElicitationContext,
  confirmationMiddleware,
  validationMiddleware,
  loggingMiddleware,
  createRetryMiddleware,
  createTimeoutMiddleware,
  createToolMiddlewareChain,
  // MCP Enhancements - Elicitation Protocol
  ElicitationProtocolAdapter,
  globalElicitationProtocol,
  isElicitationProtocolMessage,
  protocolMessageToElicitation,
  elicitationResponseToProtocol,
  createElicitationRequest,
  createElicitationResponse,
  createElicitationCancel,
  createTextInputRequest,
  createSelectRequest,
  createConfirmationRequest,
  createFormRequest,
  // Project MCP config trust + transport URL policy (2026-10 security audit)
  assertMcpTransportUrlAllowed,
  classifyMcpTransportAddress,
  resolveProjectMcpConfigPath,
  setProjectMcpConfigTrustHook,
  getProjectMcpConfigTrustHook,
  summarizeProjectMcpConfig,
  formatProjectMcpConfigSummary,
  getProjectMcpConfigTrustStatus,
  recordTrustedProjectMcpConfig,
  readProjectMcpConfigTrustStore,
  hashProjectMcpConfig,
  getTrustedMcpConfigStorePath,
  PROJECT_MCP_CONFIG_FILENAME,
  TRUST_MCP_CONFIG_ENV,
  TRUST_MCP_CONFIG_FLAG,
  TRUSTED_MCP_CONFIGS_FILENAME,
} from "./mcp/index.js";

// Explicit `.env` loading for SDK hosts. Importing the SDK no longer reads
// `<cwd>/.env` (2026-10 security hardening); call `loadDotenv()` to opt in.
export { loadDotenv, loadProcessDotenv } from "./utils/dotenvBootstrap.js";

// Tool signature deduplication utilities (opt-in, fail-open)
export { computeToolSignature, dedupeTools } from "./core/toolDedup.js";

export { logger } from "./utils/logger.js";
export { getPoolStats, SESSION_ONLY_USER_ID } from "./utils/redis.js";

// Pre-call tool routing cache (ITEM C: LRU+TTL cache + session stickiness)
export { ToolRoutingCache } from "./core/toolRoutingCache.js";

// Pre-call tool routing resolver — exported for host integrations and testing
export {
  resolveToolRoutingExclusions,
  buildToolRoutingCatalog,
  buildRoutingQueryFromHistory,
  DEFAULT_ROUTER_PROMPT_PREFIX,
} from "./core/toolRouting.js";

// Pre-call tool routing — embedding fast-path (ITEM B: L2 semantic retrieval)
export {
  cosineSimilarity,
  ToolEmbeddingIndex,
  selectRelevantToolNames,
} from "./core/toolRoutingEmbedding.js";

// ============================================================================
// EVALUATION SYSTEM - Comprehensive Response Evaluation & Scoring
// ============================================================================

/**
 * Evaluation System Exports
 *
 * A comprehensive evaluation framework for assessing AI response quality,
 * with support for RAGAS-style metrics, custom scorers, and pipeline-based evaluation.
 *
 * @example
 * ```typescript
 * import {
 *   Evaluator,
 *   ScorerRegistry,
 *   EvaluationPipeline,
 *   createFaithfulnessScorer,
 *   createAnswerRelevancyScorer,
 * } from '@juspay/neurolink';
 *
 * // Create a pipeline with multiple scorers
 * const pipeline = new EvaluationPipeline({
 *   scorers: [
 *     createFaithfulnessScorer({ model: 'gpt-4' }),
 *     createAnswerRelevancyScorer({ model: 'gpt-4' }),
 *   ],
 * });
 *
 * // Run evaluation
 * const result = await pipeline.evaluate({
 *   question: 'What is quantum computing?',
 *   answer: 'Quantum computing uses quantum mechanics...',
 *   context: ['Quantum computing is a type of computation...'],
 * });
 * ```
 */
export {
  // Main Evaluator
  Evaluator,
  // Factory and Registry
  EvaluationAggregator,
  EvaluatorFactory,
  getEvaluatorFactory,
  getEvaluatorRegistry,
  // Error utilities
  evaluationErrors,
  isRetryableEvaluationError,
  isEvaluationError,
  createEvaluationFailedError,
  createParseError,
  createStrategyNotFoundError,
  createProviderError,
  createMaxRetriesExceededError,
  createBatchEvaluationError,
  createConfigurationError,
  contextToErrorContext,
  // Hooks
  createLangfuseAdapter,
  startLangfuseAdapter,
  createConsoleLoggerHook,
  createMetricsCollectorHook,
  ObservabilityHooks,
  observabilityHooks,
  pipelineToSpanAttributes,
  scorerToSpanAttributes,
  // Pipeline
  createAndInitializePipeline,
  createPipeline,
  EvaluationPipeline,
  PipelineBuilder,
  Pipelines,
  CODE_GENERATION_PIPELINE,
  COMPREHENSIVE_PIPELINE,
  CUSTOMER_SUPPORT_PIPELINE,
  getPreset,
  getPresetNames,
  MINIMAL_PIPELINE,
  QUALITY_PIPELINE,
  RAG_PIPELINE,
  SAFETY_PIPELINE,
  SUMMARIZATION_PIPELINE,
  // Strategies
  BatchStrategy,
  createBatchStrategy,
  evaluateBatch,
  streamBatchEvaluation,
  createSamplingStrategy,
  DEFAULT_SAMPLING_CONFIG,
  SamplingStrategies,
  SamplingStrategy,
  // Reporting
  createMetricsCollector,
  globalMetricsCollector,
  MetricsCollector,
  createReportGenerator,
  ReportGenerator,
  Reports,
  // Scorers - Base
  BaseScorer,
  DEFAULT_SCORE_SCALE as EVAL_DEFAULT_SCORE_SCALE,
  // Scorers - Custom utilities
  composeScorers,
  createConditionalScorer,
  createFunctionScorer,
  createInvertedScorer,
  createKeywordScorer,
  createRegexScorer,
  createScorerMetadata,
  createSimpleLengthScorer,
  // Scorers - LLM-based
  AnswerRelevancyScorer,
  createAnswerRelevancyScorer,
  BaseLLMScorer,
  DEFAULT_LLM_SCORER_CONFIG,
  BiasDetectionScorer,
  createBiasDetectionScorer,
  ContextPrecisionScorer,
  createContextPrecisionScorer,
  ContextRelevancyScorer,
  createContextRelevancyScorer,
  createFaithfulnessScorer,
  FaithfulnessScorer,
  createHallucinationScorer,
  HallucinationScorer,
  createPromptAlignmentScorer,
  PromptAlignmentScorer,
  createSummarizationScorer,
  SummarizationScorer,
  createToneConsistencyScorer,
  ToneConsistencyScorer,
  createToxicityScorer,
  ToxicityScorer,
  // Scorers - Rule-based
  BaseRuleScorer,
  DEFAULT_RULE_SCORER_CONFIG,
  createContentSimilarityScorer,
  createFormatScorer,
  FormatScorerPresets,
  createKeywordCoverageScorer,
  createLengthScorer,
  LengthScorerPresets,
  // Scorers - Builder & Registry
  ScorerBuilder,
  Scorers,
  ScorerRegistry,
  // RAGAS evaluator + retry manager (legacy + still-supported classes).
  RAGASEvaluator,
  RetryManager,
} from "./evaluation/index.js";

// ============================================================================
// BACKWARD COMPATIBILITY: Legacy generateText Function Exports
// ============================================================================

// Export legacy types for backward compatibility

/**
 * Legacy generateText function for backward compatibility.
 *
 * Provides standalone text generation function for existing code.
 * For new code, use {@link NeuroLink.generate} instead which provides
 * more features including streaming, tools, and structured output.
 *
 * @category Legacy
 * @deprecated Use {@link NeuroLink.generate} for new code
 *
 * @param options - Text generation options
 * @param options.prompt - Input prompt text
 * @param options.provider - AI provider name (e.g., 'bedrock', 'openai')
 * @param options.model - Model name to use
 * @param options.temperature - Sampling temperature (0-2)
 * @param options.maxTokens - Maximum tokens to generate
 * @returns Promise resolving to text generation result with content and metadata
 *
 * @example Basic text generation
 * ```typescript
 * import { generateText } from '@juspay/neurolink';
 *
 * const result = await generateText({
 *   prompt: 'Explain quantum computing in simple terms',
 *   provider: 'bedrock',
 *   model: 'claude-3-sonnet'
 * });
 * console.log(result.content);
 * ```
 *
 * @example With temperature control
 * ```typescript
 * const result = await generateText({
 *   prompt: 'Write a creative story',
 *   provider: 'openai',
 *   temperature: 1.5,
 *   maxTokens: 500
 * });
 * ```
 *
 * @see {@link NeuroLink.generate} for modern API with more features
 * @since 1.0.0
 */
export async function generateText(
  options: import("./types/index.js").TextGenerationOptions,
): Promise<import("./types/index.js").TextGenerationResult> {
  // Create instance on-demand without auto-instantiation
  const neurolink = new NeuroLink();
  return await neurolink.generateText(options);
}

// ============================================================================
// WORKFLOW ENGINE - Multi-Model Orchestration with Judge Scoring
// ============================================================================

/**
 * Workflow Engine for multi-model ensembles with judge-based evaluation
 *
 * Enables sophisticated AI orchestration patterns:
 * - Ensemble execution (parallel multi-model)
 * - Chain execution (sequential fallback)
 * - Adaptive execution (tier-based quality/cost optimization)
 * - Multi-judge voting for consensus
 *
 * @example
 * ```typescript
 * import { neurolink, CONSENSUS_3_WORKFLOW } from '@juspay/neurolink';
 *
 * // Use workflow via generate() with workflowConfig option
 * const result = await neurolink.generate({
 *   input: { text: 'Explain quantum computing' },
 *   workflowConfig: CONSENSUS_3_WORKFLOW,
 * });
 *
 * console.log('Best response:', result.content);
 * console.log('Selected model:', result.workflow?.selectedModel);
 * console.log('Total time:', result.workflow?.metrics?.totalTime);
 * ```
 */

// Workflow registry
export {
  clearRegistry as clearWorkflowRegistry,
  getWorkflow,
  listWorkflows,
  registerWorkflow,
} from "./workflow/core/workflowRegistry.js";
// Workflow execution
export {
  runWorkflow,
  runWorkflowWithStreaming,
} from "./workflow/core/workflowRunner.js";
// Workflow constants
export {
  DEFAULT_SCORE_SCALE,
  WORKFLOW_ENGINE_VERSION,
} from "./workflow/index.js";
// Core workflow types
export {
  calculateModelMetrics,
  compareWorkflows,
  generateSummaryStats,
} from "./workflow/utils/workflowMetrics.js";
// Validation and metrics
export { validateWorkflow } from "./workflow/utils/workflowValidation.js";

// Pre-built workflows - Adaptive
export {
  BALANCED_ADAPTIVE_WORKFLOW,
  createAdaptiveWorkflow,
  QUALITY_MAX_WORKFLOW,
  SPEED_FIRST_WORKFLOW,
} from "./workflow/workflows/adaptiveWorkflow.js";
// Pre-built workflows - Consensus
export {
  CONSENSUS_3_FAST_WORKFLOW,
  CONSENSUS_3_WORKFLOW,
  createConsensus3WithPrompt,
} from "./workflow/workflows/consensusWorkflow.js";
// Pre-built workflows - Fallback
export {
  AGGRESSIVE_FALLBACK_WORKFLOW,
  FAST_FALLBACK_WORKFLOW,
} from "./workflow/workflows/fallbackWorkflow.js";
// Pre-built workflows - Multi-judge
export {
  createMultiJudgeWorkflow,
  MULTI_JUDGE_3_WORKFLOW,
  MULTI_JUDGE_5_WORKFLOW,
} from "./workflow/workflows/multiJudgeWorkflow.js";

// ============================================================================
// MODEL POOL & REQUEST ROUTER - Pluggable pre-call routing + failover
// ============================================================================

/**
 * ModelPool and RequestRouter — opt-in multi-provider failover with
 * error-class-aware cooldown, and a pluggable pre-call provider/model router.
 *
 * @example ModelPool
 * ```typescript
 * import { ModelPool, classifyProviderError } from '@juspay/neurolink';
 *
 * const pool = new ModelPool({
 *   members: [
 *     { provider: 'anthropic', model: 'claude-sonnet-5-5' },
 *     { provider: 'vertex',    model: 'gemini-2.5-flash' },
 *   ],
 *   strategy: 'priority',
 *   cooldownMs: 30_000,
 * });
 * ```
 *
 * @example RequestRouter
 * ```typescript
 * import { createDefaultRequestRouter } from '@juspay/neurolink';
 *
 * const router = createDefaultRequestRouter({
 *   visionTier: { provider: 'vertex', model: 'gemini-2.5-pro' },
 *   largeTier:  { provider: 'anthropic', model: 'claude-opus-4-5' },
 *   smallTier:  { provider: 'anthropic', model: 'claude-haiku-3-5' },
 * });
 * ```
 */
export {
  classifyProviderError,
  ModelPool,
  createDefaultRequestRouter,
  ClassifierRouter,
  classifyHeuristic,
  classifyJev,
} from "./routing/index.js";

// ============================================================================
// Decision inference type (`decide`)
// ============================================================================
/**
 * The `decide` inference type — typed, calibrated judgements from a model that
 * generates no text, alongside `generate` and `stream`.
 *
 * Call it with `neurolink.decide({ state, questions })`, or `tryDecide()` for
 * the fail-open variant every internal consumer uses. TypeSafe's Jev is the
 * first provider; a provider declares the capability with `"decide"` in its
 * descriptor's `inferenceKinds`.
 *
 * Latency on a decision model is flat in question count — 1 question ~393ms,
 * 400 questions ~465ms — while concurrent requests queue. Always batch; never
 * fan out. A `choice` answer carries the full distribution, so one question
 * over N options also ranks all N.
 *
 * @example
 * ```ts
 * import { NeuroLink, readDecisionChoice } from '@juspay/neurolink';
 *
 * const result = await new NeuroLink().tryDecide({   // null if unconfigured
 *   state: ticketText,
 *   questions: {
 *     team: {
 *       type: 'choice',
 *       instructions: 'Which team should handle this?',
 *       criteria: { billing: 'Payments', technical: 'Bugs', sales: 'Pricing' },
 *     },
 *     urgent: { type: 'boolean', instructions: 'Is this urgent?' },
 *   },
 * });
 * const team = result && readDecisionChoice(result.answers, 'team');
 * if (team && team.confidence > 0.7) { route(team.choice); }
 * ```
 */
export {
  decisionBooleanConfidence,
  decisionKey,
  gateDecisionBoolean,
  HOST_DECISION_NAMESPACE,
  isDecisionQuestion,
  readDecisionBoolean,
  readDecisionChoice,
  readDecisionScore,
  readDecisionValue,
  servesInferenceKind,
} from "./utils/decisionAnswers.js";
// The estimator the pre-flight refusal uses, and the flattening behind
// `neurolink.decisionLimits()` — exported so a host measures a state with the
// very function that will judge it.
export {
  estimateDecisionStateTokens,
  resolveDecisionLimitsReading,
  unsupportedDecisionQuestion,
} from "./utils/decisionLimits.js";
export {
  DECISION_PROVIDERS,
  describeDecisionProviderKeys,
  isDecisionProviderConfigured,
  resolveDefaultDecisionProvider,
} from "./factories/providerDescriptors.js";
export {
  TYPESAFE_MAX_REQUEST_TOKENS,
  TYPESAFE_MAX_STATE_TOKENS,
} from "./providers/typesafe.js";

/**
 * The decision consumers.
 *
 * Each takes an injected fail-open `decide` caller — a bound
 * `NeuroLink.tryDecide` — and returns `null` when nothing should change, so a
 * host that wires one into its own pipeline inherits the same degradation
 * contract NeuroLink uses internally: no decision provider configured means
 * the behaviour is exactly what it was before.
 *
 * They are exported because each is independently useful. A host routing its
 * own tool set, compacting its own transcript, or planning its own retrieval
 * should not have to reimplement the question wording, the calibration gates
 * or the asymmetric thresholds that make these work.
 */
export {
  CLASSIFIER_CONTEXT_SCOPES,
  CLASSIFIER_DIFFICULTIES,
  contextScopeToThreshold,
} from "./routing/classifierStrategies.js";
export {
  buildModelCatalog,
  buildRegistryIndex,
  enrichCandidate,
  rankCatalogue,
  reachableTextProviders,
  renderCandidate,
} from "./routing/modelCatalog.js";
export { selectServersByDecision } from "./core/toolRoutingDecision.js";
export {
  selectIrrelevantMessages,
  summaryPreservesContext,
} from "./context/contextDecision.js";
export { decideSearchPlan } from "./rag/retrieval/searchDecision.js";
export {
  DEFAULT_COMPACTION_THRESHOLD,
  resolveHistoryBudget,
} from "./context/budgetChecker.js";

// ============================================================================
// SERVER ADAPTERS - HTTP API Framework Integration
// ============================================================================

// Server Types

/**
 * Server Adapters for exposing NeuroLink as HTTP APIs
 *
 * Supports multiple frameworks: Hono, Express, Fastify, Koa
 *
 * @example
 * ```typescript
 * import { NeuroLink } from '@juspay/neurolink';
 * import { createServer } from '@juspay/neurolink/server';
 *
 * const neurolink = new NeuroLink({ provider: 'openai' });
 * const server = await createServer(neurolink, {
 *   framework: 'hono',
 *   config: { port: 3000 }
 * });
 * await server.start();
 * ```
 */
export {
  // Validation
  AgentExecuteRequestSchema,
  AlreadyRunningError,
  // Framework Adapters
  BaseServerAdapter,
  ConfigurationError,
  // Routes
  createAgentRoutes,
  createAgentWebSocketHandler,
  createAllRoutes,
  // Middleware
  createAuthMiddleware,
  createCacheInvalidator,
  createCacheMiddleware,
  createCompressionMiddleware,
  createDataStreamResponse,
  // Streaming
  createDataStreamWriter,
  createErrorHandlingMiddleware,
  createErrorResponse,
  createFieldValidator,
  createHealthRoutes,
  createLoggingMiddleware,
  createMCPRoutes,
  createMemoryRoutes,
  createNDJSONHeaders,
  createOpenAPIGenerator,
  createRateLimitMiddleware,
  createRequestIdMiddleware,
  createRequestValidationMiddleware,
  createRoleMiddleware,
  createSecurityHeadersMiddleware,
  // Server Factory
  createServer,
  createSessionMiddleware,
  createSlidingWindowRateLimitMiddleware,
  createSSEHeaders,
  createTimingMiddleware,
  createToolRoutes,
  // Error Constants
  ErrorCategory,
  ErrorRecoveryStrategies,
  ErrorSeverity,
  ExpressServerAdapter,
  FastifyServerAdapter,
  generateOpenAPIFromConfig,
  generateOpenAPISpec,
  HandlerError,
  HonoServerAdapter,
  InMemoryCacheStore,
  InMemoryRateLimitStore,
  InvalidAuthenticationError,
  KoaServerAdapter,
  MissingDependencyError,
  NotRunningError,
  // OpenAPI
  pipeAsyncIterableToDataStream,
  RouteConflictError,
  RouteNotFoundError,
  registerAllRoutes,
  // Errors
  ServerAdapterError,
  ServerAdapterErrorCode,
  ServerAdapterFactory,
  ServerAuthenticationError,
  ServerAuthorizationError,
  ServerNameParamSchema,
  ServerRateLimitError,
  ServerStartError,
  ServerStopError,
  ServerTimeoutError,
  ServerValidationError,
  SessionIdParamSchema,
  StreamAbortedError,
  StreamingError,
  ToolArgumentsSchema,
  ToolExecuteRequestSchema,
  ToolNameParamSchema,
  ToolSearchQuerySchema,
  ValidationError,
  validateParams,
  validateQuery,
  validateRequest,
  WebSocketConnectionError,
  // WebSocket
  WebSocketConnectionManager,
  WebSocketError,
  WebSocketMessageRouter,
  wrapError,
} from "./server/index.js";
/**
 * @deprecated Use `ServerTimeoutError` instead — renamed to end the naming
 * collision with the canonical `utils/timeout.ts` `TimeoutError`. Kept as an
 * alias so existing callers importing `TimeoutError` from `@juspay/neurolink`
 * are not broken.
 */
export { ServerTimeoutError as TimeoutError } from "./server/index.js";

// ============================================================================
// RAG DOCUMENT PROCESSING - Retrieval-Augmented Generation
// ============================================================================

// Export RAG types

/**
 * RAG (Retrieval-Augmented Generation) Document Processing
 *
 * Comprehensive RAG system with document loading, chunking, embedding,
 * retrieval, and context assembly capabilities.
 *
 * @example
 * ```typescript
 * import {
 *   MDocument,
 *   loadDocument,
 *   RAGPipeline,
 *   ChunkerRegistry
 * } from '@juspay/neurolink';
 *
 * // Load and process a document
 * const doc = await loadDocument('/path/to/document.md');
 * await doc.chunk({ strategy: 'markdown', config: { maxSize: 1000 } });
 *
 * // Use the full RAG pipeline
 * const pipeline = new RAGPipeline({
 *   embeddingModel: { provider: 'openai', modelName: 'text-embedding-3-small' },
 *   generationModel: { provider: 'openai', modelName: 'gpt-4o-mini' }
 * });
 * await pipeline.ingest(['./docs/*.md']);
 * const response = await pipeline.query('What are the key features?');
 * console.log(response.answer);
 * ```
 */
export {
  // Pipeline
  assembleContext,
  // Reranker
  batchRerank,
  // Chunking
  CharacterChunker,
  ChunkerRegistry,
  CohereRelevanceScorer,
  CrossEncoderReranker,
  // Document Processing
  CSVLoader,
  chunkText,
  createChunker,
  createContextWindow,
  // Retrieval
  createHybridSearch,
  createRAGPipeline,
  createVectorQueryTool,
  // Resilience
  executeWithCircuitBreaker,
  // Metadata Extraction
  extractMetadata,
  formatContextWithCitations,
  // Graph RAG
  GraphRAG,
  getAvailableStrategies,
  getCircuitBreaker,
  getDefaultChunkerConfig,
  getRecommendedStrategy,
  HTMLChunker,
  HTMLLoader,
  InMemoryBM25Index,
  InMemoryVectorStore,
  JSONChunker as RAGJSONChunker,
  JSONLoader,
  LaTeXChunker,
  LLMMetadataExtractor,
  linearCombination,
  loadDocument,
  loadDocuments,
  MarkdownChunker,
  MarkdownLoader,
  MDocument,
  PDFLoader,
  // RAG Integration for generate/stream
  prepareRAGTool,
  processDocument,
  RAGCircuitBreaker,
  RAGCircuitBreakerManager,
  RAGPipeline,
  RAGRetryHandler,
  RecursiveChunker,
  ragCircuitBreakerManager,
  reciprocalRankFusion,
  rerank,
  SemanticChunker,
  ChromaVectorStore,
  PgVectorStore,
  PineconeVectorStore,
  SentenceChunker,
  simpleRerank,
  summarizeContext,
  TextLoader,
  TokenChunker,
  WebLoader,
} from "./rag/index.js";

// Knowledge grounding — lexical-first host-supplied retrieval (no vectors).
// Types flow via the ./types barrel above; these are the runtime values.
export {
  assembleKnowledgeContext,
  buildDocument,
  buildIndexSnapshot,
  DEFAULT_ALIAS_BOOST,
  DEFAULT_CANDIDATE_LIMIT,
  DEFAULT_EXACT_BOOST,
  DEFAULT_FIELD_WEIGHTS,
  DEFAULT_MAX_CONTEXT_TOKENS,
  DEFAULT_RECENT_TURNS,
  DEFAULT_RELATION_LIMIT,
  DEFAULT_RESULT_LIMIT,
  DEFAULT_TIMEOUT_MS,
  KnowledgeGroundingEngine,
  KnowledgeLexicalIndex,
  manifestToSources,
  normalizeAndValidate,
  normalizePhrases,
  normalizeText,
  resolveEntry,
  retrieve,
  tokenize,
} from "./knowledge/index.js";

// Legacy RAGAS evaluation classes are now exported from the unified
// evaluation block above (via ./evaluation/index.js barrel).
// ContextBuilder is the only class not covered by the barrel export.
export { ContextBuilder } from "./evaluation/contextBuilder.js";

// ============================================================================
// AUTHENTICATION PROVIDERS - Multi-provider Auth Integration
// ============================================================================
// Single-sourced from ./auth/index.js.  Only aliases that differ from the
// canonical export name are listed explicitly; everything else is re-exported
// as-is.

export {
  // Factory & Registry
  AuthProviderFactory,
  createAuthProvider,
  AuthProviderRegistry,
  // Unified error factory
  AuthError as AuthErrorFactory,
  AuthErrorCodes,
  // Base Provider
  BaseAuthProvider,
  InMemorySessionStorage,
  AuthProviderError,
  // Auth Middleware (aliased to avoid conflict with server createAuthMiddleware)
  createAuthMiddleware as createAuthProviderMiddleware,
  createRBACMiddleware,
  createProtectedMiddleware,
  createExpressAuthMiddleware,
  createRequestContext,
  extractToken,
  AuthMiddlewareError,
  AuthMiddlewareErrorCodes,
  // Rate Limiting Middleware
  UserRateLimiter,
  MemoryRateLimitStorage,
  RedisRateLimitStorage,
  createRateLimitByUserMiddleware,
  createAuthenticatedRateLimitMiddleware,
  createRateLimitStorage,
  // Session Management
  SessionManager,
  MemorySessionStorage,
  RedisSessionStorage,
  createSessionStorage,
  // Auth Context
  AuthContextHolder,
  globalAuthContext,
  getAuthContext,
  getCurrentUser,
  getCurrentSession,
  isAuthenticated,
  hasRole,
  hasAnyRole,
  hasPermission,
  hasAllPermissions,
  requireAuth,
  requireRole,
  requirePermission,
  requireUser,
  runWithAuthContext,
  createAuthenticatedContext,
  // Request Context
  RequestContext,
  NEUROLINK_RESOURCE_ID_KEY,
  NEUROLINK_THREAD_ID_KEY,
  // Server Bridge
  createAuthValidatorFromProvider,
} from "./auth/index.js";

// ============================================================================
// SAFETY UTILITIES — PII Detection, Response Validation, Tripwires
// ============================================================================

export { detectAndRedactPII } from "./utils/piiDetector.js";
export { validateResponse } from "./utils/responseValidator.js";
export {
  TripwireEvaluator,
  createDefaultTripwireEvaluator,
  commonTripwires,
} from "./utils/tripwireEvaluator.js";

// ============================================================================
// Multi-Agent Orchestration exports
// ============================================================================
export { Agent } from "./agent/agent.js";
export { AgentNetwork } from "./agent/agentNetwork.js";
export {
  TERMINAL_AGENT_PROMPT_V1,
  TERMINAL_AGENT_PROMPT_V2,
  TERMINAL_AGENT_PROMPT_VERSION,
} from "./agent/prompts/terminalAgentPrompt.js";

// Advanced agent orchestration exports
export {
  // Coordination
  AgentCoordinator,
  TaskDistributor,
  // Communication
  MessageBus,
  // Orchestration
  NetworkOrchestrator,
  NetworkTopology,
  TopologyBuilder,
  // Isolated sub-agent runs: the bounded summary of a run's tool executions
  // that a host shows its model when the run produced no text of its own
  buildMechanicalDigest,
} from "./agent/index.js";
// Sub-agents and background delegation as functions of a host instance, for a
// caller that holds the instance but not its methods (`neurolink.runIsolatedAgent`,
// `continueAgent`, `stopAgent`, `spawnDelegate` and `collectDelegates` are the
// same calls). `continueAgent` and `stopAgent` are the names the instance
// methods use for `continueIsolatedAgent` and `stopIsolatedAgent`.
export {
  continueIsolatedAgent,
  continueIsolatedAgent as continueAgent,
  runIsolatedAgent,
  stopIsolatedAgent,
  stopIsolatedAgent as stopAgent,
} from "./agent/isolatedAgentRunner.js";
export {
  collectDelegates,
  spawnDelegate,
} from "./agent/backgroundDelegation.js";
// Scheduling: the class behind `neurolink.tasks`, for a host that runs its own.
export { TaskManager } from "./tasks/taskManager.js";
// Telemetry: the SDK's tracers and span helper, so a host's spans join the
// SDK's traces instead of starting their own.
export { tracers, withSpan } from "./telemetry/index.js";

// ============================================================================
// Local usage exports
// ============================================================================
// Token spend read from each CLI's own session logs, rather than from proxy
// traffic. Exported because the proxy's ledger only sees CLIs that route
// through it; this covers the rest, and covers history predating the proxy.
export {
  createLocalUsageReader,
  getLocalUsageDescriptors,
  getRegisteredLocalUsageCliIds,
  readAllLocalUsage,
  registerLocalUsageReader,
} from "./localUsage/index.js";
