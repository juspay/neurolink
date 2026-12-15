import { createHash } from "node:crypto";
import { createProxyFetch } from "../../../proxy/proxyFetch.js";
import type { ModelsResponse } from "../../../types/index.js";
import { logger } from "../../../utils/logger.js";
import { stripTrailingSlash } from "../../openaiChatCompletionsClient.js";
import { getCacheDurationMs } from "../../rules/topicRules.js";
import type { resolveProfile } from "./resolveProfile.js";

// Share discoveries across equivalent clients without retaining credentials.
export function discoveryScope(
  url: string,
  headers: Record<string, string>,
): string {
  return createHash("sha256")
    .update(JSON.stringify([url, headers]))
    .digest("hex");
}

export function createRosterCache() {
  const entries = new Map<
    string,
    { models: string[]; time: number; expires: number }
  >();
  return {
    get(scope: string, now: number) {
      const entry = entries.get(scope);
      return entry?.models.length && now < entry.expires ? entry : undefined;
    },
    set(scope: string, models: string[], time: number, duration: number) {
      for (const [key, entry] of entries) {
        if (entry.expires <= time) {
          entries.delete(key);
        }
      }
      entries.set(scope, { models, time, expires: time + duration });
    },
  };
}

const modelsCache = createRosterCache();

export async function discoverProfileModels(
  chat: ReturnType<typeof resolveProfile>,
  cacheKey: NonNullable<
    NonNullable<typeof chat.profile.discovery>["modelsCache"]
  >,
): Promise<string[]> {
  const now = Date.now();
  const root = stripTrailingSlash(chat.config.baseURL);
  const capabilities = chat.capabilities;
  const url = capabilities
    ? `${root}/models`
    : `${root.replace(/\/v1$/, "")}/v1/models`;
  const headers = chat.headers();
  const scope = `${cacheKey}:${discoveryScope(url, headers)}`;
  const cached = modelsCache.get(scope, now);
  if (cached) {
    return cached.models;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await createProxyFetch()(url, {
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
    const data: ModelsResponse = await response.json();
    if (!Array.isArray(data?.data)) {
      throw new Error("Invalid response format: expected data.data array");
    }
    const models = data.data
      .map((model) => model.id)
      .filter((id) => typeof id === "string" && id.length > 0)
      .sort();
    if (models.length > 0) {
      modelsCache.set(scope, models, now, getCacheDurationMs(cacheKey));
      return models;
    }
  } catch (error) {
    logger.warn(`[${chat.profile.id}] Failed to fetch models, using fallback`, {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    clearTimeout(timer);
  }
  // A discovery roster must not become an invalid-model retry list.
  return capabilities?.fallbackModels() ?? chat.fallbackModels();
}
