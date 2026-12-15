import type { AIProviderName } from "../../../constants/enums.js";
import type {
  CatalogChatHook,
  CatalogChatId,
  CatalogChatProfile,
  CatalogChatResolution,
  CatalogChatValuePolicy,
  EmbedInput,
  EnhancedGenerateResult,
  NeurolinkCredentials,
  OpenAICompatBuildBodyArgs,
  OpenAICompatChatRequest,
  OpenAICompatCredentials,
  ProviderConfigOptions,
  ProviderFieldRejection,
  TextGenerationOptions,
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
import {
  authHeaders,
  getCacheDurationMs,
  getDefaultBaseURL,
  getFieldRejection,
} from "../../rules/topicRules.js";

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

export function chatHookContext(
  providerName: AIProviderName,
  modelName: string,
  config: { baseURL: string; apiKey: string },
  headers: Record<string, string>,
  defaultEmbeddingModel: string | undefined,
  formatProviderError: (error: unknown) => Error,
) {
  return {
    providerName,
    modelName,
    config,
    headers,
    defaultEmbeddingModel,
    formatProviderError,
  };
}

export function resolveProfile(
  profile: CatalogChatProfile,
  modelName?: string,
  credentials?: OpenAICompatCredentials & NeurolinkCredentials["azure"],
  hooks: Partial<
    Record<
      Extract<CatalogChatHook, `${string}.embeddings`>,
      {
        embed: (
          context: ReturnType<typeof chatHookContext>,
          input: string | EmbedInput,
          modelName?: string,
        ) => Promise<number[]>;
        embedMany: (
          context: ReturnType<typeof chatHookContext>,
          texts: string[],
          modelName?: string,
        ) => Promise<number[][]>;
      }
    >
  > & {
    "azure.endpoint"?: (
      modelName: string | undefined,
      credentials: NeurolinkCredentials["azure"],
    ) => {
      baseURL: string;
      deployment: string;
      chatCompletionsURL: (modelId: string) => string;
      useMaxCompletionTokens?: boolean;
    };
    "openai.imageGeneration"?: (
      context: ReturnType<typeof chatHookContext>,
      options: TextGenerationOptions,
    ) => Promise<EnhancedGenerateResult>;
    "litellm.modelInfoToLimits"?: (
      baseURL: string,
      apiKey: string,
      cacheDurationMs: number,
    ) => Promise<void>;
    "litellm.modelAccessDenied"?: (
      error: unknown,
      providerName: AIProviderName,
      modelName: string,
    ) => Error | undefined;
    "nvidia-nim.extraBody"?: (
      modelId: string,
      options: OpenAICompatBuildBodyArgs["options"],
    ) => OpenAICompatBuildBodyArgs["options"];
    "nvidia-nim.stripRejectedField"?: (
      body: OpenAICompatChatRequest,
      error: Error & { statusCode?: number; responseBody?: string },
      rejection: ProviderFieldRejection,
    ) => OpenAICompatChatRequest | undefined;
    "openrouter.modelCapabilities"?: {
      cacheModelCapabilities: (
        context: ReturnType<typeof chatHookContext>,
      ) => Promise<void>;
      supportsTools: (model: string) => boolean | undefined;
      fallbackModels: () => string[];
    };
  } = {},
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
  const endpoint = selected("azure.endpoint")?.(modelName, credentials);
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
  const strip = selected("nvidia-nim.stripRejectedField");
  const rejection = strip && rules.recover ? getFieldRejection(id) : undefined;
  const embeddingName = profile.hooks?.find(
    (name): name is Extract<CatalogChatHook, `${string}.embeddings`> =>
      name.endsWith(".embeddings"),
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
    embeddings: embeddingName ? hooks[embeddingName] : undefined,
    imageGeneration: selected("openai.imageGeneration"),
    modelAccessDenied: selected("litellm.modelAccessDenied"),
    extraBody: selected("nvidia-nim.extraBody"),
    capabilities: selected("openrouter.modelCapabilities"),
    ensureModelLimits:
      info && infoCache
        ? () =>
            info(config.baseURL, config.apiKey, getCacheDurationMs(infoCache))
        : undefined,
    recover:
      strip && rejection
        ? (
            body: OpenAICompatChatRequest,
            error: Error & { statusCode?: number; responseBody?: string },
          ) => strip(body, error, rejection)
        : undefined,
  };
}
