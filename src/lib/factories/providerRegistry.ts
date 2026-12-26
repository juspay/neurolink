import { ProviderFactory } from "./providerFactory.js";
// Lazy loading all providers to avoid circular dependencies
// Removed all static imports - providers loaded dynamically when needed
// This breaks the circular dependency chain completely
import type {
  CatalogChatId,
  DecideCatalogJson,
  NeurolinkCredentials,
  ProviderRegistryOptions,
  UnknownRecord,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import type { NeuroLink } from "../neurolink.js";
import { AIProviderName, NvidiaNimModels } from "../constants/enums.js";
import { PROVIDER_DESCRIPTORS_BY_NAME } from "./providerDescriptors.js";
import {
  getDefaultGeminiModel,
  getDefaultModel,
  getRegistryDefaultModel,
} from "../providers/rules/fallbackModel.js";
import { OPENAI_COMPAT_CATALOG } from "../providers/openaiCompatCatalog.js";
import type { OpenAICompatCredentials } from "../types/index.js";
import { providerChoicesFor } from "./mediaHandlerCatalog.js";
import {
  catalogEnvVar,
  getDecideCatalogEntries,
} from "../providers/catalog/loader.js";

// Keep registration order, aliases and registry defaults independent of
// the direct-construction defaults in the companion profiles.
function chatFactory(id: CatalogChatId) {
  return async (
    modelName?: string,
    _providerName?: string,
    sdk?: NeuroLink,
    _region?: string,
    credentials?: UnknownRecord,
  ) => {
    const { createChatProvider } =
      await import("../providers/configuredOpenAICompat.js");
    return createChatProvider(id, modelName, sdk, credentials);
  };
}

/**
 * Registers the config-driven `decide` providers described by catalog JSON
 * (inferenceKinds ["decide"]). Each one is built by ConfiguredDecisionProvider,
 * loaded lazily like every other provider; its descriptor declares
 * inferenceKinds ["decide"], so nothing in the generation fallback chain can
 * reach it.
 */
export function registerDecideCatalogProviders(
  entries: readonly DecideCatalogJson[],
): void {
  for (const entry of entries) {
    ProviderFactory.registerProvider(
      entry.id,
      async (
        modelName?: string,
        _providerName?: string,
        sdk?: NeuroLink,
        _region?: string,
        credentials?: UnknownRecord,
      ) => {
        const { ConfiguredDecisionProvider } =
          await import("../providers/configuredDecision.js");
        return new ConfiguredDecisionProvider(
          entry,
          modelName,
          sdk,
          credentials,
        );
      },
      process.env[catalogEnvVar(entry, "model")] || entry.models.default,
      [...entry.aliases],
      PROVIDER_DESCRIPTORS_BY_NAME.get(entry.id as AIProviderName),
    );
  }
}

/**
 * The model a registration passes when neither the call nor the environment
 * names one: `registryDefaultModel` in the provider's rules file, else its
 * descriptor's `defaultModel`.
 */
function registryDefaultModel(name: AIProviderName): string | undefined {
  return (
    getRegistryDefaultModel(name) ??
    PROVIDER_DESCRIPTORS_BY_NAME.get(name)?.defaultModel
  );
}

/**
 * Provider Registry - registers all providers with the factory
 * This is where we migrate providers one by one to the new pattern
 */
export class ProviderRegistry {
  private static registered = false;
  private static registrationPromise: Promise<void> | null = null;
  private static options: ProviderRegistryOptions = {
    enableManualMCP: false, // Default to disabled for safety
  };
  /**
   * NEW4: per-handler registration outcomes for the realtime voice
   * providers. `"ok"` = registered; any other string = the error message.
   * Empty until the first `registerAllProviders()` call.
   */
  public static realtimeRegistration: Record<string, "ok" | string> = {};

  /**
   * Returns a snapshot of voice provider registration outcomes so callers
   * can detect at runtime which voice handlers are usable. Useful in
   * health-check endpoints and CI startup probes.
   */
  static getRegistrationReport(): { realtime: Record<string, "ok" | string> } {
    return { realtime: { ...this.realtimeRegistration } };
  }

  /**
   * Register all providers with the factory
   */
  static async registerAllProviders(): Promise<void> {
    if (this.registered) {
      return;
    }
    if (this.registrationPromise) {
      return this.registrationPromise;
    }

    this.registrationPromise = this._doRegister();
    try {
      await this.registrationPromise;
    } catch (error) {
      this.registrationPromise = null; // Allow retry on failure
      throw error;
    }
  }

  /**
   * Internal registration implementation
   *
   * Flat list of ProviderFactory.registerProvider() calls. Providers load via
   * dynamic import() of ../providers/<module>.js only - never static imports
   * (avoids circular dependencies; see CLAUDE.md).
   *
   * Not registered (by design): index.ts, providerTypeUtils.ts,
   * anthropicBaseProvider.ts (legacy; anthropic.ts is live),
   * googleNativeGemini3.ts (shared helpers). Filename != provider ID
   * (e.g. amazonBedrock -> "bedrock"); static scanners that miss dynamic
   * imports may false-positive (Pattern Analysis #1178).
   */
  // eslint-disable-next-line max-lines-per-function
  private static async _doRegister(): Promise<void> {
    try {
      // Register providers with dynamic import factory functions
      const { ProviderFactory } = await import("./providerFactory.js");

      // Register Google AI Studio Provider (our validated baseline)
      ProviderFactory.registerProvider(
        AIProviderName.GOOGLE_AI,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const googleAiCreds =
            credentials as NeurolinkCredentials["googleAiStudio"];
          const { GoogleAIStudioProvider } =
            await import("../providers/googleAiStudio/index.js");
          return new GoogleAIStudioProvider(modelName, sdk, googleAiCreds);
        },
        getDefaultGeminiModel(),
        ["googleAiStudio", "google", "gemini", "google-ai", "google-ai-studio"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.GOOGLE_AI),
      );

      // Register OpenAI provider
      ProviderFactory.registerProvider(
        AIProviderName.OPENAI,
        chatFactory("openai"),
        registryDefaultModel(AIProviderName.OPENAI),
        ["gpt", "chatgpt"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.OPENAI),
      );

      // Register Anthropic provider
      ProviderFactory.registerProvider(
        AIProviderName.ANTHROPIC,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const anthropicCreds =
            credentials as NeurolinkCredentials["anthropic"];
          const { AnthropicProvider } =
            await import("../providers/anthropic/index.js");
          return new AnthropicProvider(
            modelName,
            sdk,
            undefined,
            anthropicCreds,
          );
        },
        getDefaultModel("anthropic"),
        ["claude", "anthropic"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.ANTHROPIC),
      );

      // Register Amazon Bedrock provider
      ProviderFactory.registerProvider(
        AIProviderName.BEDROCK,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          region?: string,
          credentials?: UnknownRecord,
        ) => {
          const bedrockCreds = credentials as NeurolinkCredentials["bedrock"];
          const { AmazonBedrockProvider } =
            await import("../providers/amazonBedrock/index.js");
          return new AmazonBedrockProvider(
            modelName,
            sdk,
            region,
            bedrockCreds,
          );
        },
        undefined, // Let provider read BEDROCK_MODEL from .env
        ["bedrock", "aws"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.BEDROCK),
      );

      // Register Azure OpenAI provider
      ProviderFactory.registerProvider(
        AIProviderName.AZURE,
        chatFactory("azure"),
        process.env.AZURE_MODEL ||
          process.env.AZURE_OPENAI_MODEL ||
          process.env.AZURE_OPENAI_DEPLOYMENT ||
          process.env.AZURE_OPENAI_DEPLOYMENT_ID ||
          registryDefaultModel(AIProviderName.AZURE),
        ["azure", "azureOpenai"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.AZURE),
      );

      // Register Google Vertex AI provider
      ProviderFactory.registerProvider(
        AIProviderName.VERTEX,
        async (
          modelName?: string,
          providerName?: string,
          sdk?: NeuroLink,
          region?: string,
          credentials?: UnknownRecord,
        ) => {
          const vertexCreds = credentials as NeurolinkCredentials["vertex"];
          const { GoogleVertexProvider } =
            await import("../providers/googleVertex/index.js");
          return new GoogleVertexProvider(
            modelName,
            providerName,
            sdk,
            region,
            vertexCreds,
          );
        },
        registryDefaultModel(AIProviderName.VERTEX),
        ["vertex", "googleVertex"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.VERTEX),
      );

      // HuggingFace migrated to the JSON catalog (catalog/huggingface.json)
      // — it is now registered by the "config-driven OpenAI-compatible
      // catalog providers" loop below, not a dedicated block here.

      // Register the config-driven OpenAI-compatible catalog providers
      // (cerebras, groq, xai, together-ai, fireworks, perplexity, mistral,
      // cloudflare, deepseek, huggingface).
      // To add a new OpenAI-compatible provider, add one entry to
      // OPENAI_COMPAT_CATALOG (openaiCompatCatalog.ts) — not a new block here.
      for (const entry of OPENAI_COMPAT_CATALOG) {
        ProviderFactory.registerProvider(
          entry.providerName,
          async (
            modelName?: string,
            _providerName?: string,
            sdk?: NeuroLink,
            _region?: string,
            credentials?: UnknownRecord,
          ) => {
            const { ConfiguredOpenAICompatProvider } =
              await import("../providers/configuredOpenAICompat.js");
            return new ConfiguredOpenAICompatProvider(
              entry,
              modelName,
              sdk,
              credentials as OpenAICompatCredentials | undefined,
            );
          },
          entry.registryDefaultModelChecksEnvVar
            ? process.env[entry.modelEnvVar] || entry.registryDefaultModel
            : entry.registryDefaultModel,
          entry.aliases,
          PROVIDER_DESCRIPTORS_BY_NAME.get(entry.providerName),
        );
      }

      // Register Ollama provider
      ProviderFactory.registerProvider(
        AIProviderName.OLLAMA,
        chatFactory("ollama"),
        process.env.OLLAMA_MODEL || getDefaultModel("ollama"),
        ["ollama", "local"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.OLLAMA),
      );

      // Register LiteLLM provider
      ProviderFactory.registerProvider(
        AIProviderName.LITELLM,
        chatFactory("litellm"),
        process.env.LITELLM_MODEL ||
          registryDefaultModel(AIProviderName.LITELLM),
        ["litellm"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.LITELLM),
      );

      // Register OpenAI Compatible provider
      ProviderFactory.registerProvider(
        AIProviderName.OPENAI_COMPATIBLE,
        chatFactory("openai-compatible"),
        process.env.OPENAI_COMPATIBLE_MODEL || undefined, // Enable auto-discovery when no model specified
        ["openai-compatible", "vllm", "compatible"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.OPENAI_COMPATIBLE),
      );

      // Register OpenRouter provider (300+ models from 60+ providers)
      ProviderFactory.registerProvider(
        AIProviderName.OPENROUTER,
        chatFactory("openrouter"),
        // openrouter.json `registryDefaultModel`: what a factory-built
        // provider is given, ahead of the profile's own default.
        process.env.OPENROUTER_MODEL ||
          registryDefaultModel(AIProviderName.OPENROUTER),
        ["openrouter", "or"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.OPENROUTER),
      );

      // Register Amazon SageMaker provider
      ProviderFactory.registerProvider(
        AIProviderName.SAGEMAKER,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          region?: string,
          credentials?: UnknownRecord,
        ) => {
          const sagemakerCreds =
            credentials as NeurolinkCredentials["sagemaker"];
          const { AmazonSageMakerProvider } =
            await import("../providers/amazonSagemaker.js");
          // The SDK instance carries the event emitter: without it this
          // provider's tools raise no tool:start / tool:end events.
          return new AmazonSageMakerProvider(
            modelName,
            undefined,
            region,
            sdk,
            sagemakerCreds,
          );
        },
        process.env.SAGEMAKER_MODEL ||
          registryDefaultModel(AIProviderName.SAGEMAKER),
        ["sagemaker", "aws-sagemaker"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.SAGEMAKER),
      );

      // DeepSeek migrated to the JSON catalog (catalog/deepseek.json) — it is
      // now registered by the "config-driven OpenAI-compatible catalog
      // providers" loop above, not a dedicated block here.

      // Register NVIDIA NIM provider
      ProviderFactory.registerProvider(
        AIProviderName.NVIDIA_NIM,
        chatFactory("nvidia-nim"),
        process.env.NVIDIA_NIM_MODEL ||
          PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.NVIDIA_NIM)
            ?.defaultModel ||
          NvidiaNimModels.GPT_OSS_20B,
        ["nvidia", "nim", "nvidia-nim"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.NVIDIA_NIM),
      );

      // Register LM Studio provider (local)
      ProviderFactory.registerProvider(
        AIProviderName.LM_STUDIO,
        chatFactory("lm-studio"),
        process.env.LM_STUDIO_MODEL || undefined,
        ["lmstudio", "lm-studio", "lms"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.LM_STUDIO),
      );

      // Register llama.cpp provider (local)
      ProviderFactory.registerProvider(
        AIProviderName.LLAMACPP,
        chatFactory("llamacpp"),
        process.env.LLAMACPP_MODEL || undefined,
        ["llamacpp", "llama.cpp", "llama-cpp"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.LLAMACPP),
      );
      // Register Cohere provider
      ProviderFactory.registerProvider(
        AIProviderName.COHERE,
        chatFactory("cohere"),
        process.env.COHERE_MODEL || registryDefaultModel(AIProviderName.COHERE),
        ["cohere"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.COHERE),
      );

      // Register Voyage AI embeddings provider
      ProviderFactory.registerProvider(
        AIProviderName.VOYAGE,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const voyageCreds = credentials as NeurolinkCredentials["voyage"];
          const { VoyageProvider } = await import("../providers/voyage.js");
          return new VoyageProvider(modelName, sdk, undefined, voyageCreds);
        },
        process.env.VOYAGE_MODEL || registryDefaultModel(AIProviderName.VOYAGE),
        ["voyage", "voyage-ai"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.VOYAGE),
      );

      // Register Jina AI embeddings + reranking provider
      ProviderFactory.registerProvider(
        AIProviderName.JINA,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const jinaCreds = credentials as NeurolinkCredentials["jina"];
          const { JinaProvider } = await import("../providers/jina.js");
          return new JinaProvider(modelName, sdk, undefined, jinaCreds);
        },
        process.env.JINA_MODEL || registryDefaultModel(AIProviderName.JINA),
        ["jina", "jina-ai"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.JINA),
      );

      // Register Stability AI image-gen provider
      ProviderFactory.registerProvider(
        AIProviderName.STABILITY,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const stabilityCreds =
            credentials as NeurolinkCredentials["stability"];
          const { StabilityProvider } =
            await import("../providers/stability.js");
          return new StabilityProvider(
            modelName,
            sdk,
            undefined,
            stabilityCreds,
          );
        },
        process.env.STABILITY_MODEL ||
          registryDefaultModel(AIProviderName.STABILITY),
        ["stability", "stability-ai", "sd"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.STABILITY),
      );

      // Register Ideogram image-gen provider
      ProviderFactory.registerProvider(
        AIProviderName.IDEOGRAM,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const ideogramCreds = credentials as NeurolinkCredentials["ideogram"];
          const { IdeogramProvider } = await import("../providers/ideogram.js");
          return new IdeogramProvider(modelName, sdk, undefined, ideogramCreds);
        },
        process.env.IDEOGRAM_MODEL ||
          registryDefaultModel(AIProviderName.IDEOGRAM),
        ["ideogram"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.IDEOGRAM),
      );

      // Register Replicate LLM provider (multi-modal — also serves video /
      // avatar / music handlers via dedicated processors registered below)
      ProviderFactory.registerProvider(
        AIProviderName.REPLICATE,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const replicateCreds =
            credentials as NeurolinkCredentials["replicate"];
          const { ReplicateProvider } =
            await import("../providers/replicate.js");
          return new ReplicateProvider(
            modelName,
            sdk,
            undefined,
            replicateCreds,
          );
        },
        process.env.REPLICATE_MODEL ||
          registryDefaultModel(AIProviderName.REPLICATE),
        ["replicate"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.REPLICATE),
      );

      // Register Recraft image-gen provider
      ProviderFactory.registerProvider(
        AIProviderName.RECRAFT,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const recraftCreds = credentials as NeurolinkCredentials["recraft"];
          const { RecraftProvider } = await import("../providers/recraft.js");
          return new RecraftProvider(modelName, sdk, undefined, recraftCreds);
        },
        process.env.RECRAFT_MODEL ||
          registryDefaultModel(AIProviderName.RECRAFT),
        ["recraft"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.RECRAFT),
      );

      // Register TypeSafe (Jev) — the `decide` inference type, not text.
      // Its descriptor declares inferenceKinds: ["decide"], so nothing in the
      // generation fallback chain can reach it.
      ProviderFactory.registerProvider(
        AIProviderName.TYPESAFE,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const typesafeCreds = credentials as NeurolinkCredentials["typesafe"];
          const { TypeSafeProvider } = await import("../providers/typesafe.js");
          return new TypeSafeProvider(modelName, sdk, undefined, typesafeCreds);
        },
        process.env.TYPESAFE_MODEL ||
          registryDefaultModel(AIProviderName.TYPESAFE),
        ["jev", "typesafe-ai"],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.TYPESAFE),
      );

      // Register the Perplexity Decisions API — a `decide` provider reached at
      // Perplexity's public endpoint. Its descriptor declares inferenceKinds:
      // ["decide"], so nothing in the generation fallback chain can reach it,
      // and it is registered apart from the `perplexity` text provider.
      ProviderFactory.registerProvider(
        AIProviderName.PERPLEXITY_DECIDER,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const perplexityDeciderCreds =
            credentials as NeurolinkCredentials["perplexityDecider"];
          const { PerplexityDeciderProvider } =
            await import("../providers/perplexityDecider.js");
          return new PerplexityDeciderProvider(
            modelName,
            sdk,
            undefined,
            perplexityDeciderCreds,
          );
        },
        process.env.PERPLEXITY_DECIDER_MODEL ||
          registryDefaultModel(AIProviderName.PERPLEXITY_DECIDER),
        [],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.PERPLEXITY_DECIDER),
      );

      // Register Cloudflare Clef — a `decide` provider reached through the
      // Workers AI REST API. Its descriptor declares inferenceKinds:
      // ["decide"], so nothing in the generation fallback chain can reach it,
      // and it is registered apart from the `cloudflare` text provider.
      ProviderFactory.registerProvider(
        AIProviderName.CLOUDFLARE_CLEF,
        async (
          modelName?: string,
          _providerName?: string,
          sdk?: NeuroLink,
          _region?: string,
          credentials?: UnknownRecord,
        ) => {
          const cloudflareClefCreds =
            credentials as NeurolinkCredentials["cloudflareClef"];
          const { CloudflareClefProvider } =
            await import("../providers/cloudflareClef.js");
          return new CloudflareClefProvider(
            modelName,
            sdk,
            undefined,
            cloudflareClefCreds,
          );
        },
        process.env.CLOUDFLARE_CLEF_MODEL ||
          registryDefaultModel(AIProviderName.CLOUDFLARE_CLEF),
        [],
        PROVIDER_DESCRIPTORS_BY_NAME.get(AIProviderName.CLOUDFLARE_CLEF),
      );

      // The decide providers described by catalog JSON (laya.json and later).
      registerDecideCatalogProviders(getDecideCatalogEntries());

      logger.debug("All AI providers registered successfully");

      // ===== MEDIA HANDLER REGISTRATION =====
      // Single registration path (Task 11): each ecosystem barrel (voice,
      // adapters/video, avatar, music) owns its own provider-name catalog
      // wiring (MEDIA_HANDLER_CATALOG, Task 8) and exposes an idempotent
      // registerDefault*Handlers() function (Task 10) that constructs and
      // registers every shipped handler whose backing credentials are
      // present in process.env. This block's only job is to invoke each of
      // the six functions via dynamic import — no hand-rolled
      // `new XHandler()` + `registerHandler()` calls live here anymore.
      // Each ecosystem keeps its own try/catch so one broken import can't
      // take down the other five (matches the previous block's isolation).

      // ===== TTS HANDLER REGISTRATION =====
      try {
        const { registerDefaultTTSHandlers } =
          await import("../voice/index.js");
        registerDefaultTTSHandlers();
        logger.debug("TTS handler registration attempted", {
          providers: providerChoicesFor("tts"),
        });
      } catch (ttsError) {
        logger.warn(
          "Failed to register TTS handlers - TTS functionality will be unavailable",
          {
            error:
              ttsError instanceof Error ? ttsError.message : String(ttsError),
          },
        );
        // Don't throw - TTS is optional functionality
      }

      // ===== STT HANDLER REGISTRATION =====
      try {
        const { registerDefaultSTTHandlers } =
          await import("../voice/index.js");
        registerDefaultSTTHandlers();
        logger.debug("STT handler registration attempted", {
          providers: providerChoicesFor("stt"),
        });
      } catch (sttError) {
        logger.warn(
          "Failed to register STT handlers - STT functionality will be unavailable",
          {
            error:
              sttError instanceof Error ? sttError.message : String(sttError),
          },
        );
      }

      // ===== REALTIME HANDLER REGISTRATION =====
      try {
        const { registerDefaultRealtimeHandlers, RealtimeProcessor } =
          await import("../voice/index.js");
        registerDefaultRealtimeHandlers();

        // M9 + NEW4: registerDefaultRealtimeHandlers() swallows per-handler
        // construction failures internally (it's a shared, idempotent
        // barrel function used by every entry point — see voice/index.ts),
        // so the exact per-handler exception text the old inline block
        // captured is no longer available here. Recover per-name pass/fail
        // via supports() instead so getRegistrationReport() stays truthful
        // for callers that poll it.
        const realtimeNames = providerChoicesFor("realtime");
        const realtimeOutcomes: Record<string, "ok" | string> = {};
        for (const name of realtimeNames) {
          realtimeOutcomes[name] = RealtimeProcessor.supports(name)
            ? "ok"
            : "registration failed or handler unavailable";
        }
        // NEW4: report the actual per-handler outcomes instead of an
        // unconditional success log. Stored on the registry so callers can
        // introspect via getRegistrationReport().
        ProviderRegistry.realtimeRegistration = realtimeOutcomes;
        const skipped = Object.entries(realtimeOutcomes).filter(
          ([, v]) => v !== "ok",
        );
        if (skipped.length === 0) {
          logger.info(
            `[ProviderRegistry] Realtime handlers registered: ${realtimeNames.join(", ")}`,
          );
        } else {
          logger.warn(
            `[ProviderRegistry] Realtime handlers partial: ${skipped.length} skipped`,
            { outcomes: realtimeOutcomes },
          );
        }
      } catch (realtimeError) {
        logger.warn(
          "Failed to register Realtime handlers - Realtime functionality will be unavailable",
          {
            error:
              realtimeError instanceof Error
                ? realtimeError.message
                : String(realtimeError),
          },
        );
      }

      // ===== VIDEO HANDLER REGISTRATION =====
      try {
        const { registerDefaultVideoHandlers } =
          await import("../adapters/video/index.js");
        registerDefaultVideoHandlers();
        logger.debug("Video handler registration attempted", {
          providers: providerChoicesFor("video"),
        });
      } catch (err) {
        logger.warn(
          `[ProviderRegistry] video registration block failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // ===== AVATAR HANDLER REGISTRATION =====
      try {
        const { registerDefaultAvatarHandlers } =
          await import("../avatar/index.js");
        registerDefaultAvatarHandlers();
        logger.debug("Avatar handler registration attempted", {
          providers: providerChoicesFor("avatar"),
        });
      } catch (avatarError) {
        logger.warn(
          "Failed to register Avatar handlers - Avatar functionality will be unavailable",
          {
            error:
              avatarError instanceof Error
                ? avatarError.message
                : String(avatarError),
          },
        );
      }

      // ===== MUSIC HANDLER REGISTRATION =====
      try {
        const { registerDefaultMusicHandlers } =
          await import("../music/index.js");
        registerDefaultMusicHandlers();
        logger.debug("Music handler registration attempted", {
          providers: providerChoicesFor("music"),
        });
      } catch (musicError) {
        logger.warn(
          "Failed to register Music handlers - Music functionality will be unavailable",
          {
            error:
              musicError instanceof Error
                ? musicError.message
                : String(musicError),
          },
        );
      }

      // Mark registered ONLY after all blocks (AI + voice) attempted, so a
      // subsequent registerAllProviders() call does not short-circuit when an
      // optional handler block silently failed.
      this.registered = true;
    } catch (error) {
      logger.error("Failed to register providers:", error);
      throw error;
    }
  }

  /**
   * Check if providers are registered
   */
  static isRegistered(): boolean {
    return this.registered;
  }

  /**
   * Clear registrations (for testing)
   */
  static clearRegistrations(): void {
    ProviderFactory.clearRegistrations();
    this.registered = false;
    this.registrationPromise = null;
    // Reset realtime registration too — otherwise getRegistrationReport()
    // can surface stale data from a previous run if the realtime block
    // failed before reaching `realtimeRegistration = realtimeOutcomes`.
    ProviderRegistry.realtimeRegistration = {};
  }

  /**
   * Set registry options (should be called before initialization)
   */
  static setOptions(options: ProviderRegistryOptions): void {
    this.options = { ...this.options, ...options };
    logger.debug("Provider registry options updated:", this.options);
  }

  /**
   * Get current registry options
   */
  static getOptions(): ProviderRegistryOptions {
    return { ...this.options };
  }
}

// Note: Providers are registered explicitly when needed to avoid circular dependencies
