import type { AIProviderName } from "../../../constants/enums.js";
import type {
  CatalogChatHook,
  CatalogChatId,
  CatalogChatProfile,
  CatalogChatResolution,
  CatalogChatValuePolicy,
  NeurolinkCredentials,
  OpenAICompatCredentials,
  ProviderConfigOptions,
} from "../../../types/index.js";
import {
  createAzureAPIKeyConfig,
  createCohereConfig,
  createNvidiaNimConfig,
  createOpenAIConfig,
  getProviderModel,
  validateApiKey,
} from "../../../utils/providerConfig.js";
import { credentialEnv } from "../../../utils/credentialPolicy.js";
import { getOpenAICompatibleConfig } from "../../openaiCompatible/utils.js";
import { stripTrailingSlash } from "../../openaiChatCompletionsClient.js";
import {
  getDefaultModel,
  getFallbackModel,
} from "../../rules/fallbackModel.js";
import {
  getProviderErrorRules,
  getProviderRules,
} from "../../rules/registry.js";
import { authHeaders, getDefaultBaseURL } from "../../rules/topicRules.js";

import { azureEndpoint } from "./hooks/azureEndpoint.js";
import { cohereEmbeddings } from "./hooks/cohereEmbeddings.js";
import {
  ensureLiteLLMModelLimits,
  getLiteLLMAvailableModels,
  getLiteLLMModelAccessDeniedError,
} from "./hooks/litellmDiscovery.js";
import { createLiteLLMEmbeddings } from "./hooks/litellmEmbeddings.js";
import { nimExtraBody, nimStripRejectedField } from "./hooks/nimRecovery.js";
import { createOllamaEmbeddings } from "./hooks/ollamaEmbeddings.js";
import { openaiEmbeddings } from "./hooks/openaiEmbeddings.js";
import { openaiImageGeneration } from "./hooks/openaiImages.js";
import { createOpenRouterDiscovery } from "./hooks/openrouterDiscovery.js";

const validators: Partial<Record<CatalogChatId, () => ProviderConfigOptions>> =
  {
    azure: createAzureAPIKeyConfig,
    cohere: createCohereConfig,
    "nvidia-nim": createNvidiaNimConfig,
    openai: createOpenAIConfig,
  };

const placeholders: Partial<Record<CatalogChatId, string>> = {
  llamacpp: "llamacpp",
  "lm-studio": "lm-studio",
  ollama: "ollama",
  litellm: "sk-anything",
};

function valueOf(
  value: string | undefined,
  policy: CatalogChatValuePolicy,
): string | undefined {
  if (policy === "trimmed") {
    return value?.trim() || undefined;
  }
  return policy === "nonempty" ? value || undefined : (value ?? undefined);
}

function resolveValue(
  credential: string | undefined,
  env: string | undefined,
  policy: CatalogChatResolution,
): string | undefined {
  return valueOf(credential, policy.credential) ?? valueOf(env, policy.env);
}

function normalizeURL(
  raw: string,
  normalize: CatalogChatProfile["credentials"]["normalize"],
): string {
  if (normalize === "ensure-v1") {
    const root = stripTrailingSlash(raw);
    return root.endsWith("/v1") ? root : `${root}/v1`;
  }
  if (normalize === "canonical-openai-v1") {
    try {
      const url = new URL(raw);
      if (
        url.hostname === "api.openai.com" &&
        (!url.pathname || url.pathname === "/")
      ) {
        url.pathname = "/v1";
        return stripTrailingSlash(url.toString());
      }
    } catch {
      // Preserve custom endpoints for the HTTP client to handle.
    }
  }
  return raw;
}

const hooks = {
  "azure.endpoint": azureEndpoint,
  "cohere.embeddings": cohereEmbeddings,
  "litellm.embeddings": createLiteLLMEmbeddings,
  "litellm.modelInfoToLimits": ensureLiteLLMModelLimits,
  "litellm.modelAccessDenied": getLiteLLMModelAccessDeniedError,
  "nvidia-nim.extraBody": nimExtraBody,
  "nvidia-nim.stripRejectedField": nimStripRejectedField,
  "ollama.embeddings": createOllamaEmbeddings,
  "openai.embeddings": openaiEmbeddings,
  "openai.imageGeneration": openaiImageGeneration,
  "openrouter.modelCapabilities": createOpenRouterDiscovery,
} satisfies Record<CatalogChatHook, unknown>;

export function resolveProfile(
  profile: CatalogChatProfile,
  modelName?: string,
  credentials?: OpenAICompatCredentials & NeurolinkCredentials["azure"],
) {
  const { id, models, rules, credentials: policy } = profile;
  const descriptor = getProviderRules("descriptors").descriptors?.find(
    (row) => row.name === id && row.wire === rules.request,
  );
  if (!descriptor) {
    throw new Error(`Missing chat descriptor for ${id}`);
  }
  const selected = <K extends CatalogChatHook>(name: K) =>
    profile.hooks?.includes(name) ? hooks[name] : undefined;
  for (const name of profile.hooks ?? []) {
    if (!hooks[name]) {
      throw new Error(`Missing chat hook ${name}`);
    }
  }
  const env = descriptor.envVars;
  const keyEnv = env.apiKey ?? `${id.toUpperCase().replace(/-/g, "_")}_API_KEY`;
  const placeholder = placeholders[id];
  let apiKey: string | undefined;
  let baseURL: string | undefined;
  // Azure's endpoint and key-pairing checks run before the generic key
  // fallback, so a caller-named endpoint without its own key gets the
  // structured missing-key error rather than the environment-key message.
  const endpoint = selected("azure.endpoint")?.(
    profile,
    modelName,
    credentials,
  );
  if (policy.keySource === "required-pair") {
    // A partial credential override still requires both environment values.
    const pair =
      credentials?.apiKey && credentials.baseURL
        ? credentials
        : getOpenAICompatibleConfig();
    apiKey = resolveValue(credentials?.apiKey, pair.apiKey, policy.apiKey);
    baseURL = resolveValue(credentials?.baseURL, pair.baseURL, policy.baseURL);
  } else {
    apiKey = resolveValue(
      credentials?.apiKey,
      credentialEnv(keyEnv),
      policy.apiKey,
    );
    if (apiKey === undefined) {
      if (policy.keySource === "placeholder") {
        apiKey = placeholder;
      } else if (policy.keySource === "validated") {
        const validator = validators[id];
        if (!validator) {
          throw new Error(`Missing API key validator for ${id}`);
        }
        apiKey = validateApiKey(validator());
      } else {
        throw new Error(
          `${keyEnv} environment variable is required. Get your API key at ${descriptor.setupUrl}`,
        );
      }
    }
    if (policy.urlSource === "transport") {
      baseURL =
        resolveValue(
          credentials?.baseURL,
          env.baseURL ? credentialEnv(env.baseURL) : undefined,
          policy.baseURL,
        ) ?? getDefaultBaseURL(id);
    }
  }
  baseURL = endpoint?.baseURL ?? baseURL;
  if (apiKey === undefined || baseURL === undefined) {
    throw new Error(`Incomplete chat transport for ${id}`);
  }
  const config = { apiKey, baseURL: normalizeURL(baseURL, policy.normalize) };
  const transport = getProviderRules(rules.transport).transport?.[id];
  const authId = transport?.auth ? id : "openai-compatible";
  const referer = policy.refererEnv && process.env[policy.refererEnv]?.trim();
  const title = policy.titleEnv && process.env[policy.titleEnv]?.trim();
  const headers = () => {
    const result = authHeaders(authId, config.apiKey);
    if (referer) {
      result["HTTP-Referer"] = referer;
    }
    if (title) {
      result["X-Title"] = title;
    }
    return result;
  };
  const initial =
    models.default ??
    (descriptor.defaultModelFrom
      ? getDefaultModel(descriptor.defaultModelFrom)
      : (descriptor.defaultModel ?? ""));
  const defaultModel = () =>
    endpoint?.deployment ??
    (models.env ? getProviderModel(models.env, initial) : initial);
  const fallbackModel =
    models.fallbackFrom === "rules"
      ? getFallbackModel(id)
      : models.fallbackModelName;
  const fallbackModels = () => {
    const override = models.fallbacksEnv && process.env[models.fallbacksEnv];
    return override !== undefined
      ? override
          .split(",")
          .map((model) => model.trim())
          .filter(Boolean)
      : [...(models.fallbacks ?? [])];
  };
  const embeddingModel = () =>
    (models.embeddingEnv && process.env[models.embeddingEnv]) ||
    models.embeddingDefault;
  const info = selected("litellm.modelInfoToLimits");
  const infoCache = profile.discovery?.modelInfoCache;
  const capabilities = selected("openrouter.modelCapabilities")?.(
    config.baseURL,
    headers,
    profile,
  );
  const embeddings = (
    format: (error: unknown) => Error,
    handle: (error: unknown) => Error,
  ) =>
    selected("openai.embeddings")?.(config, models, handle) ??
    selected("cohere.embeddings")?.(config, models, format) ??
    selected("ollama.embeddings")?.(profile, config.baseURL, headers, format) ??
    selected("litellm.embeddings")?.(
      config.baseURL,
      config.apiKey,
      models,
      format,
    );
  return {
    profile,
    providerName: id as AIProviderName,
    config,
    modelName: modelName || defaultModel(),
    defaultModel,
    fallbackModelName: () =>
      models.fallbackFrom === "default" ? defaultModel() : fallbackModel,
    fallbackModels,
    embeddingModel,
    placeholder,
    headers,
    endpoint,
    errors: getProviderErrorRules(rules.errors),
    embeddings,
    imageGeneration: selected("openai.imageGeneration"),
    modelAccessDenied: selected("litellm.modelAccessDenied"),
    extraBody: selected("nvidia-nim.extraBody"),
    capabilities,
    supportsTools: capabilities?.supportsTools,
    availableModels:
      capabilities?.getAvailableModels ??
      (info
        ? () =>
            getLiteLLMAvailableModels(config.baseURL, config.apiKey, profile)
        : undefined),
    ensureModelLimits:
      info && infoCache
        ? () => info(config.baseURL, config.apiKey, infoCache)
        : undefined,
    recover: selected("nvidia-nim.stripRejectedField"),
  };
}
