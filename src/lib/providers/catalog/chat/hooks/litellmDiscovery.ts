import {
  clearRuntimeContextWindow,
  clearRuntimeOutputCeiling,
  registerRuntimeContextWindow,
  registerRuntimeOutputCeiling,
} from "../../../../constants/contextWindows.js";
import { createProxyFetch } from "../../../../proxy/proxyFetch.js";
import {
  ModelAccessDeniedError,
  NetworkError,
  isModelAccessDeniedMessage,
  parseAllowedModels,
  type CatalogChatProfile,
  type UnknownRecord,
} from "../../../../types/index.js";
import { isAbortError } from "../../../../utils/errorHandling.js";
import { logger } from "../../../../utils/logger.js";
import { redactUrlForError } from "../../../../utils/logSanitize.js";
import { stripTrailingSlash } from "../../../openaiChatCompletionsClient.js";
import { authHeaders, getCacheDurationMs } from "../../../rules/topicRules.js";
import { createRosterCache, discoveryScope } from "../discovery.js";

const modelInfoInFlight = new Map<string, Promise<void>>();
const modelInfoLastSuccess = new Map<string, number>();

function emptyLimits() {
  return new Map<
    string,
    { maxInputTokens?: number; maxOutputTokens?: number }
  >();
}

// Runtime budgets have no deployment identity. Use the smallest advertised
// limit across every deployment serving a model group.
const modelInfoLimitsByURL = new Map<string, ReturnType<typeof emptyLimits>>();

// The roster cache is shared across instances, independently of /model/info.
const modelsCache = createRosterCache();

export function clearLiteLLMModelsCache(): void {
  modelsCache.clear();
}

export function clearLiteLLMModelLimitsCache(): void {
  modelInfoInFlight.clear();
  modelInfoLastSuccess.clear();
  modelInfoLimitsByURL.clear();
}

function mergeLimits(
  limits: ReturnType<typeof emptyLimits>,
  model: string,
  maxInput: unknown,
  maxOutput: unknown,
): void {
  const usable = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value > 0;
  if (!usable(maxInput) && !usable(maxOutput)) {
    return;
  }
  const existing = limits.get(model) ?? {};
  if (usable(maxInput)) {
    existing.maxInputTokens =
      existing.maxInputTokens === undefined
        ? maxInput
        : Math.min(existing.maxInputTokens, maxInput);
  }
  if (usable(maxOutput)) {
    existing.maxOutputTokens =
      existing.maxOutputTokens === undefined
        ? maxOutput
        : Math.min(existing.maxOutputTokens, maxOutput);
  }
  limits.set(model, existing);
}

async function fetchDiscovery(url: string, apiKey: string): Promise<unknown> {
  const proxyFetch = createProxyFetch();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await proxyFetch(url, {
      method: "GET",
      headers: {
        ...authHeaders("litellm", apiKey),
        "Content-Type": "application/json",
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }
    return await response.json();
  } catch (error) {
    if (isAbortError(error)) {
      throw new NetworkError("Request timed out after 5 seconds", "litellm");
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchLiteLLMModelLimits(baseURL: string, apiKey: string) {
  const data = (await fetchDiscovery(`${baseURL}/model/info`, apiKey)) as {
    data?: Array<{
      model_name?: string;
      model_info?: { max_input_tokens?: number; max_output_tokens?: number };
    }>;
  };
  if (!Array.isArray(data?.data)) {
    throw new Error("Invalid /model/info response: expected data.data array");
  }
  const limits = emptyLimits();
  for (const entry of data.data) {
    const model = entry?.model_name;
    if (typeof model !== "string" || model.length === 0) {
      continue;
    }
    mergeLimits(
      limits,
      model,
      entry?.model_info?.max_input_tokens,
      entry?.model_info?.max_output_tokens,
    );
  }
  return limits;
}

/** Called both at construction and before the first budget calculation. */
export function ensureLiteLLMModelLimits(
  baseURL: string,
  apiKey: string,
  cacheKey: NonNullable<
    CatalogChatProfile["discovery"]
  >["modelInfoCache"] = "litellm.modelInfo",
): Promise<void> {
  const key = stripTrailingSlash(baseURL);
  const lastSuccess = modelInfoLastSuccess.get(key) ?? 0;
  if (Date.now() - lastSuccess < getCacheDurationMs(cacheKey)) {
    return Promise.resolve();
  }
  const inFlight = modelInfoInFlight.get(key);
  if (inFlight) {
    return inFlight;
  }
  const discovery = fetchLiteLLMModelLimits(key, apiKey)
    .then((limits) => {
      if (modelInfoInFlight.get(key) !== discovery) {
        return;
      }
      const previous = modelInfoLimitsByURL.get(key);
      modelInfoLimitsByURL.set(key, limits);
      const merged = emptyLimits();
      for (const urlLimits of modelInfoLimitsByURL.values()) {
        for (const [model, values] of urlLimits) {
          mergeLimits(
            merged,
            model,
            values.maxInputTokens,
            values.maxOutputTokens,
          );
        }
      }
      // Only the refreshed URL can have withdrawn a previously published limit.
      for (const [model, old] of previous ?? []) {
        const current = merged.get(model);
        if (
          old.maxInputTokens !== undefined &&
          current?.maxInputTokens === undefined
        ) {
          clearRuntimeContextWindow("litellm", model);
        }
        if (
          old.maxOutputTokens !== undefined &&
          current?.maxOutputTokens === undefined
        ) {
          clearRuntimeOutputCeiling("litellm", model);
        }
      }
      for (const [model, values] of merged) {
        if (values.maxInputTokens !== undefined) {
          registerRuntimeContextWindow("litellm", model, values.maxInputTokens);
        }
        if (values.maxOutputTokens !== undefined) {
          registerRuntimeOutputCeiling(
            "litellm",
            model,
            values.maxOutputTokens,
          );
        }
      }
      modelInfoLastSuccess.set(key, Date.now());
      if (limits.size > 0) {
        logger.debug(
          "[LiteLLM] Registered runtime model limits from /model/info",
          { baseURL: redactUrlForError(key), models: limits.size },
        );
      }
    })
    .catch((error) => {
      logger.debug(
        "[LiteLLM] /model/info discovery failed; static context-window defaults remain in force",
        { error: error instanceof Error ? error.message : String(error) },
      );
    })
    .finally(() => {
      if (modelInfoInFlight.get(key) === discovery) {
        modelInfoInFlight.delete(key);
      }
    });
  modelInfoInFlight.set(key, discovery);
  return discovery;
}

export function getLiteLLMFallbackModels(
  models: CatalogChatProfile["models"],
): string[] {
  const override = models.fallbacksEnv
    ? process.env[models.fallbacksEnv]
    : undefined;
  // An explicitly empty override disables the built-in fallback list.
  return (
    override
      ?.split(",")
      .map((model) => model.trim())
      .filter((model) => model.length > 0) ?? [...(models.fallbacks ?? [])]
  );
}

export async function getLiteLLMAvailableModels(
  baseURL: string,
  apiKey: string,
  profile: CatalogChatProfile,
): Promise<string[]> {
  const now = Date.now();
  const duration = getCacheDurationMs(
    profile.discovery?.modelsCache ?? "litellm.models",
  );
  // Only the roster endpoint adds its own /v1 prefix.
  const root = stripTrailingSlash(baseURL).replace(/\/v1$/, "");
  const scope = discoveryScope(root, authHeaders("litellm", apiKey));
  const cached = modelsCache.get(scope, now);
  if (cached) {
    logger.debug("[LiteLLMProvider.getAvailableModels] Using cached models", {
      cacheAge: Math.round((now - cached.time) / 1000),
      modelCount: cached.models.length,
    });
    return cached.models;
  }
  try {
    const data = (await fetchDiscovery(`${root}/v1/models`, apiKey)) as {
      data?: Array<{ id?: string }>;
    };
    if (!Array.isArray(data.data)) {
      throw new Error("Invalid response format: expected data.data array");
    }
    const dynamicModels = data.data
      .map((model) => model.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .sort();
    if (dynamicModels.length > 0) {
      modelsCache.set(scope, dynamicModels, now, duration);
      return dynamicModels;
    }
  } catch (error) {
    logger.warn(
      "[LiteLLMProvider.getAvailableModels] Failed to fetch models from API, using fallback",
      { error: error instanceof Error ? error.message : String(error) },
    );
  }
  return getLiteLLMFallbackModels(profile.models);
}

/** Return undefined to continue through the ordinary provider error rules. */
export function getLiteLLMModelAccessDeniedError(
  error: unknown,
  requestedModel: string,
): ModelAccessDeniedError | undefined {
  const record = error as UnknownRecord;
  if (
    typeof record?.message !== "string" ||
    !isModelAccessDeniedMessage(record.message)
  ) {
    return undefined;
  }
  return new ModelAccessDeniedError(record.message, {
    provider: "litellm",
    requestedModel,
    allowedModels: parseAllowedModels(record.message),
  });
}
