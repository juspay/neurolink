import { createProxyFetch } from "../../../../proxy/proxyFetch.js";
import type {
  CatalogChatProfile,
  OpenRouterModelsResponse,
} from "../../../../types/index.js";
import { isAbortError } from "../../../../utils/errorHandling.js";
import { redactUrlForError } from "../../../../utils/logSanitize.js";
import { logger } from "../../../../utils/logger.js";
import { stripTrailingSlash } from "../../../openaiChatCompletionsClient.js";
import {
  getCacheDurationMs,
  getToolSupportFallback,
} from "../../../rules/topicRules.js";
import { createRosterCache, discoveryScope } from "../discovery.js";

const MODELS_DISCOVERY_TIMEOUT_MS = 5000;
const modelsCache = createRosterCache();
// A successful capability lookup, including an empty set, is authoritative.
// Roster refreshes have never replaced or expired this independent cache.
const capabilitiesByScope = new Map<string, Set<string>>();

// These are discovery defaults only. They must never become model retries.
const DISCOVERY_FALLBACK_MODELS = [
  "anthropic/claude-3.7-sonnet",
  "anthropic/claude-3-5-haiku",
  "anthropic/claude-3-opus",
  "openai/gpt-4o",
  "openai/gpt-4o-mini",
  "openai/gpt-4-turbo",
  "google/gemini-2.0-flash",
  "google/gemini-2.5-pro",
  "meta-llama/llama-3.1-70b-instruct",
  "meta-llama/llama-3.1-8b-instruct",
  "mistralai/mistral-large",
  "mistralai/mixtral-8x7b-instruct",
];

function openRouterSupportsTools(
  modelName: string,
  toolCapableModels: Set<string> | undefined,
): boolean {
  if (toolCapableModels !== undefined) {
    const supported = toolCapableModels.has(modelName);
    logger.debug("OpenRouter: Tool support check (cached)", {
      model: modelName,
      supportsTools: supported,
    });
    return supported;
  }
  const isKnownCapable = getToolSupportFallback("openrouter").some((pattern) =>
    modelName.toLowerCase().includes(pattern.toLowerCase()),
  );
  if (isKnownCapable) {
    logger.debug("OpenRouter: Tool support enabled (pattern match)", {
      model: modelName,
    });
    return true;
  }
  logger.warn("OpenRouter: Unknown model tool capability, disabling tools", {
    model: modelName,
    suggestion:
      "Use a known tool-capable model like anthropic/claude-3.7-sonnet, openai/gpt-4o, or google/gemini-2.0-flash-exp:free",
  });
  return false;
}

function isValidModelsResponse(
  data: unknown,
): data is OpenRouterModelsResponse {
  return (
    data !== null &&
    typeof data === "object" &&
    "data" in data &&
    Array.isArray(data.data)
  );
}

export function createOpenRouterDiscovery(
  baseURL: string,
  getAuthHeaders: () => Record<string, string>,
  profile: CatalogChatProfile,
) {
  const modelsUrl = `${stripTrailingSlash(baseURL)}/models`;
  const duration = getCacheDurationMs(
    profile.discovery?.modelsCache ?? "openrouter.models",
  );

  async function fetchModelsFromAPI(
    headers: Record<string, string>,
  ): Promise<string[]> {
    const functionTag = "OpenRouterProvider.fetchModelsFromAPI";
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      MODELS_DISCOVERY_TIMEOUT_MS,
    );
    try {
      logger.debug(
        `[${functionTag}] Fetching models from ${redactUrlForError(modelsUrl)}`,
      );
      const proxyFetch = createProxyFetch();
      const response = await proxyFetch(modelsUrl, {
        method: "GET",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
      const data: unknown = await response.json();
      if (!isValidModelsResponse(data)) {
        throw new Error("Invalid response format: expected data.data array");
      }
      const models = data.data
        .map((model) => model.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
        .sort();
      logger.debug(`[${functionTag}] Successfully parsed models`, {
        totalModels: models.length,
        sampleModels: models.slice(0, 5),
      });
      return models;
    } catch (error) {
      if (isAbortError(error)) {
        throw new Error(
          `Request timed out after ${MODELS_DISCOVERY_TIMEOUT_MS / 1000} seconds`,
          { cause: error },
        );
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  return {
    supportsTools(modelName: string): boolean {
      return openRouterSupportsTools(
        modelName,
        capabilitiesByScope.get(discoveryScope(modelsUrl, getAuthHeaders())),
      );
    },

    async getAvailableModels(): Promise<string[]> {
      const functionTag = "OpenRouterProvider.getAvailableModels";
      const now = Date.now();
      const headers = getAuthHeaders();
      const scope = discoveryScope(modelsUrl, headers);
      const cached = modelsCache.get(scope, now);
      if (cached) {
        logger.debug(`[${functionTag}] Using cached models`, {
          cacheAge: Math.round((now - cached.time) / 1000),
          modelCount: cached.models.length,
        });
        return cached.models;
      }
      try {
        const dynamicModels = await fetchModelsFromAPI(headers);
        if (dynamicModels.length > 0) {
          modelsCache.set(scope, dynamicModels, now, duration);
          logger.debug(
            `[${functionTag}] Successfully fetched models from API`,
            {
              modelCount: dynamicModels.length,
            },
          );
          return dynamicModels;
        }
      } catch (error) {
        logger.warn(
          `[${functionTag}] Failed to fetch models from API, using fallback`,
          { error: error instanceof Error ? error.message : String(error) },
        );
      }
      logger.debug(`[${functionTag}] Using fallback model list`, {
        modelCount: DISCOVERY_FALLBACK_MODELS.length,
      });
      return [...DISCOVERY_FALLBACK_MODELS];
    },

    async cacheModelCapabilities(): Promise<void> {
      const functionTag = "OpenRouterProvider.cacheModelCapabilities";
      const headers = getAuthHeaders();
      const scope = discoveryScope(modelsUrl, headers);
      if (capabilitiesByScope.has(scope)) {
        return;
      }
      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        MODELS_DISCOVERY_TIMEOUT_MS,
      );
      try {
        const proxyFetch = createProxyFetch();
        const response = await proxyFetch(modelsUrl, {
          method: "GET",
          headers: {
            ...headers,
            "Content-Type": "application/json",
          },
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        const data: unknown = await response.json();
        if (!isValidModelsResponse(data)) {
          throw new Error("Invalid response format");
        }
        const capable = new Set<string>();
        for (const model of data.data) {
          if (model.id && model.supported_parameters?.includes("tools")) {
            capable.add(model.id);
          }
        }
        capabilitiesByScope.set(scope, capable);
        logger.debug(`[${functionTag}] Cached model capabilities`, {
          totalModels: data.data.length,
          toolCapableCount: capable.size,
        });
      } catch (error) {
        logger.warn(
          `[${functionTag}] Failed to cache capabilities, using fallback patterns`,
          { error: error instanceof Error ? error.message : String(error) },
        );
      } finally {
        clearTimeout(timeoutId);
      }
    },
  };
}
