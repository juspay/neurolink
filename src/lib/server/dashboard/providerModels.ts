/**
 * `GET /api/dashboard/providers/:id/models`: the models a provider really
 * serves for the key a call would use, and whether a picker may offer it now.
 *
 * A provider that can list is asked itself, with the key and base URL a call
 * would use: an OpenAI-wire provider at
 * `<base>/models` or `<base>/v1/models` (`{ data: [{ id }] }` or
 * `{ models: [...] }`), Ollama at `GET <root>/api/tags`, Anthropic at
 * `GET /v1/models` (`x-api-key`), Google AI Studio at `GET /v1beta/models`.
 * The base URL is the user's own (their key's, or a custom endpoint's), else
 * the house environment's, else the documented default the provider class
 * dials. Only what the provider reports is offered: a listing that fails
 * leaves the provider unavailable with the reason, never a static list.
 *
 * A provider that cannot list (Vertex, Bedrock, SageMaker, Azure, an OAuth-only
 * Anthropic, …) is offered on configuration alone, with the package's known
 * models, `verified: false`, and a free-text entry in the picker.
 *
 * A LiteLLM key whose budget is spent still lists models, then refuses every
 * call; the gateway's own `/key/info` and `/user/info` are read after a live
 * listing, and a spent budget makes the provider unavailable. So does a
 * refusal a recent call met (see `providerAvailability.ts`).
 *
 * Listings are cached per (provider, base URL, key identity) for five
 * minutes; a failure for at most thirty seconds. Never throws.
 */

import type {
  DashboardModelCacheEntry,
  DashboardModelDiscoveryTarget,
  DashboardProviderModels,
  DashboardProviderModelsRequest,
  ProviderDescriptor,
} from "../../types/index.js";
import { AIProviderName } from "../../constants/enums.js";
import { OPENAI_COMPAT_CATALOG } from "../../providers/openaiCompatCatalog.js";
import { createProxyFetch } from "../../proxy/proxyFetch.js";
import { getAllModels } from "../../utils/modelChoices.js";
import { logger } from "../../utils/logger.js";
import { credentialIdentity, refusalOf } from "./providerAvailability.js";
import { checkUserBaseUrl } from "./urlSafety.js";

const DISCOVERY_TIMEOUT_MS = 4_000;
const SUCCESS_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 500;
const MAX_MODELS = 2_000;
const ANTHROPIC_VERSION = "2023-06-01";

/**
 * The base URL a keyless provider dials when nothing names one, exactly as
 * its provider class does (`ollama/client.ts`, `lmStudio.ts`, `llamaCpp.ts`,
 * `litellm/client.ts`).
 */
const KEYLESS_DEFAULT_BASE_URLS: Readonly<Record<string, string>> = {
  [AIProviderName.OLLAMA]: "http://localhost:11434/v1",
  [AIProviderName.LM_STUDIO]: "http://localhost:1234/v1",
  [AIProviderName.LLAMACPP]: "http://localhost:8080/v1",
  [AIProviderName.LITELLM]: "http://localhost:4000",
};

/** The default base URL of a key-based OpenAI-wire provider, as its client dials it. */
const KEYED_DEFAULT_BASE_URLS: ReadonlyMap<string, string> = new Map<
  string,
  string
>([
  [AIProviderName.OPENAI, "https://api.openai.com/v1"],
  [AIProviderName.OPENROUTER, "https://openrouter.ai/api/v1"],
  ...OPENAI_COMPAT_CATALOG.flatMap((entry): [string, string][] =>
    typeof entry.defaultBaseURL === "string"
      ? [[entry.providerName, entry.defaultBaseURL]]
      : [],
  ),
]);

const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
const GOOGLE_AI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";

/** Providers whose wire is not OpenAI's: a base URL there is no `/models` listing. */
const NOT_OPENAI_WIRE: ReadonlySet<string> = new Set<string>([
  AIProviderName.ANTHROPIC,
  AIProviderName.GOOGLE_AI,
  AIProviderName.VERTEX,
  AIProviderName.BEDROCK,
  AIProviderName.SAGEMAKER,
  AIProviderName.AZURE,
  AIProviderName.VOYAGE,
  AIProviderName.JINA,
  AIProviderName.COHERE,
]);

const CACHE = new Map<string, DashboardModelCacheEntry>();

let proxyFetch: typeof fetch | undefined;

function outboundFetch(): typeof fetch {
  proxyFetch ??= createProxyFetch();
  return proxyFetch;
}

function envValue(name: string | undefined): string | undefined {
  const value = name ? process.env[name]?.trim() : undefined;
  return value ? value : undefined;
}

function firstEnv(names: readonly (string | undefined)[]): string | undefined {
  for (const name of names) {
    const value = envValue(name);
    if (value) {
      return value;
    }
  }
  return undefined;
}

/** The house environment's base URL for `descriptor`, when it names one. */
export function houseBaseUrlOf(
  descriptor: ProviderDescriptor,
): string | undefined {
  return firstEnv([
    descriptor.envVars.baseURL,
    ...(descriptor.envVars.baseURLFallbacks ?? []),
  ]);
}

/** The house environment's key for `descriptor`, when it sets one. */
export function houseApiKeyOf(
  descriptor: ProviderDescriptor,
): string | undefined {
  return firstEnv([
    descriptor.envVars.apiKey,
    ...(descriptor.envVars.fallbacks ?? []),
  ]);
}

/** Whether `descriptor` takes a base URL a user may set with their own key. */
export function acceptsBaseUrl(descriptor: ProviderDescriptor): boolean {
  return (
    descriptor.envVars.baseURL !== undefined &&
    !NOT_OPENAI_WIRE.has(descriptor.name)
  );
}

/** The package's static model list for `descriptor`, with the environment's default model first. */
export function staticModelsOf(descriptor: ProviderDescriptor): string[] {
  const models = getAllModels(descriptor.name).filter((m) => m.length > 0);
  const fromEnv = envValue(descriptor.envVars.model);
  const fallback = fromEnv ?? descriptor.defaultModel;
  if (fallback && !models.includes(fallback)) {
    models.unshift(fallback);
  }
  return models;
}

/**
 * The default model among `models`: the environment's `<PROVIDER>_MODEL` when
 * listed, else the descriptor's default when listed, else the first one.
 */
function defaultAmong(
  models: readonly string[],
  descriptor: ProviderDescriptor | undefined,
): string | undefined {
  const fromEnv = descriptor ? envValue(descriptor.envVars.model) : undefined;
  if (fromEnv && models.includes(fromEnv)) {
    return fromEnv;
  }
  if (descriptor?.defaultModel && models.includes(descriptor.defaultModel)) {
    return descriptor.defaultModel;
  }
  return models[0];
}

function sortedUnique(ids: string[]): string[] {
  return [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0))]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_MODELS);
}

function modelIdsOf(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null) {
    return [];
  }
  const body = payload as { data?: unknown; models?: unknown };
  const list = Array.isArray(body.data)
    ? body.data
    : Array.isArray(body.models)
      ? body.models
      : [];
  const ids: string[] = [];
  for (const entry of list) {
    if (typeof entry === "string") {
      ids.push(entry);
      continue;
    }
    if (typeof entry === "object" && entry !== null) {
      const record = entry as { id?: unknown; name?: unknown; model?: unknown };
      const id = record.id ?? record.name ?? record.model;
      if (typeof id === "string") {
        ids.push(id);
      }
    }
  }
  return sortedUnique(ids);
}

/** Google's `{ models: [{ name: "models/<id>", supportedGenerationMethods }] }`, text models only. */
function googleModelIdsOf(payload: unknown): string[] {
  const list =
    typeof payload === "object" && payload !== null
      ? (payload as { models?: unknown }).models
      : undefined;
  if (!Array.isArray(list)) {
    return [];
  }
  const ids: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const record = entry as {
      name?: unknown;
      supportedGenerationMethods?: unknown;
    };
    const methods = Array.isArray(record.supportedGenerationMethods)
      ? record.supportedGenerationMethods
      : [];
    if (
      typeof record.name === "string" &&
      methods.includes("generateContent")
    ) {
      ids.push(record.name.replace(/^models\//, ""));
    }
  }
  return sortedUnique(ids);
}

function stripVersion(baseURL: string): string {
  return baseURL
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v\d+(?:beta\d*)?$/i, "");
}

function listingUrls(target: DashboardModelDiscoveryTarget): string[] {
  const base = target.baseURL.trim().replace(/\/+$/, "");
  const root = stripVersion(base);
  switch (target.style) {
    case "ollama":
      return [`${root}/api/tags`, `${root}/v1/models`];
    case "anthropic":
      return [`${root}/v1/models?limit=1000`];
    case "google":
      return [`${root}/v1beta/models?pageSize=1000`];
    default:
      return /\/v\d+$/i.test(base)
        ? [`${base}/models`]
        : [`${base}/v1/models`, `${base}/models`];
  }
}

function headersFor(
  target: Pick<DashboardModelDiscoveryTarget, "style" | "apiKey">,
): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (!target.apiKey) {
    return headers;
  }
  if (target.style === "anthropic") {
    headers["x-api-key"] = target.apiKey;
    headers["anthropic-version"] = ANTHROPIC_VERSION;
  } else if (target.style === "google") {
    headers["x-goog-api-key"] = target.apiKey;
  } else {
    headers.authorization = `Bearer ${target.apiKey}`;
  }
  return headers;
}

async function getJson(
  url: string,
  target: Pick<DashboardModelDiscoveryTarget, "style" | "apiKey">,
  signal: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const response = await outboundFetch()(url, {
    headers: headersFor(target),
    signal,
    redirect: "manual",
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

function numberField(record: unknown, key: string): number | undefined {
  if (typeof record !== "object" || record === null) {
    return undefined;
  }
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function recordField(record: unknown, key: string): unknown {
  return typeof record === "object" && record !== null
    ? (record as Record<string, unknown>)[key]
    : undefined;
}

function isSpent(record: unknown): boolean {
  const spend = numberField(record, "spend");
  const budget = numberField(record, "max_budget");
  return spend !== undefined && budget !== undefined && spend >= budget;
}

/**
 * Whether the LiteLLM gateway says this key, or the user it belongs to, has
 * no budget left. Best effort: an answer the gateway does not give is "no".
 */
async function liteLlmBudgetSpent(
  target: DashboardModelDiscoveryTarget,
  signal: AbortSignal,
  probeModel: string | undefined,
): Promise<boolean> {
  if (!target.apiKey) {
    return false;
  }
  const root = stripVersion(target.baseURL);
  try {
    const key = await getJson(`${root}/key/info`, target, signal);
    if (key.status === 401 || key.status === 403) {
      // Most virtual keys may call only the model routes, so the budget cannot be read. Ask one
      // token instead: a spent key is refused for free (402); a working key spends a few tokens,
      // once per listing cache period.
      return probeModel
        ? await liteLlmProbeRefused(target, signal, probeModel)
        : false;
    }
    if (key.status !== 200) {
      return false;
    }
    const info = recordField(key.body, "info");
    if (isSpent(info)) {
      return true;
    }
    const userId = recordField(info, "user_id");
    if (typeof userId !== "string" || userId.length === 0) {
      return false;
    }
    const user = await getJson(
      `${root}/user/info?user_id=${encodeURIComponent(userId)}`,
      target,
      signal,
    );
    return user.status === 200 && isSpent(recordField(user.body, "user_info"));
  } catch {
    return false;
  }
}

/** A one-token completion: `true` only when the gateway refuses it as out of budget or quota. */
async function liteLlmProbeRefused(
  target: DashboardModelDiscoveryTarget,
  signal: AbortSignal,
  model: string,
): Promise<boolean> {
  const base = target.baseURL.trim().replace(/\/+$/, "");
  const url = /\/v\d+$/i.test(base)
    ? `${base}/chat/completions`
    : `${base}/v1/chat/completions`;
  const response = await outboundFetch()(url, {
    method: "POST",
    headers: { ...headersFor(target), "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 1,
      messages: [{ role: "user", content: "ok" }],
    }),
    signal,
    redirect: "manual",
  });
  const text = await response.text().catch(() => "");
  return (
    response.status === 402 ||
    /ExceededBudget|over budget|budget_exceeded|insufficient_quota/i.test(text)
  );
}

function failureOfStatus(status: number): string {
  if (status === 401 || status === 403) {
    return `the provider refused this key (HTTP ${status})`;
  }
  if (status === 402) {
    return "the provider says this key has no budget or credit left (HTTP 402)";
  }
  if (status === 429) {
    return "the provider is rate limiting this key (HTTP 429)";
  }
  if (status >= 300 && status < 400) {
    return `the provider's model list redirected (HTTP ${status}), which is not followed`;
  }
  return `the provider's model list answered HTTP ${status}`;
}

async function discover(
  provider: string,
  target: DashboardModelDiscoveryTarget,
): Promise<{ models: string[]; spent: boolean } | { failure: string }> {
  const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  let failure = "the provider listed no models";
  for (const url of listingUrls(target)) {
    try {
      const { status, body } = await getJson(url, target, signal);
      if (status !== 200) {
        failure = failureOfStatus(status);
        if (status === 401 || status === 402 || status === 403) {
          break;
        }
        continue;
      }
      const models =
        target.style === "google" ? googleModelIdsOf(body) : modelIdsOf(body);
      if (models.length === 0) {
        continue;
      }
      const spent =
        provider === AIProviderName.LITELLM &&
        (await liteLlmBudgetSpent(target, signal, models[0]));
      return { models, spent };
    } catch (error) {
      failure =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
          ? "the provider did not list its models within 4 s"
          : "the provider could not be reached to list its models";
    }
  }
  return { failure };
}

function cacheKey(
  provider: string,
  target: DashboardModelDiscoveryTarget,
): string {
  return `${provider}\u0000${credentialIdentity(provider, target)}`;
}

function remember(
  key: string,
  result: DashboardProviderModels,
  ttl: number,
): void {
  if (CACHE.size >= MAX_CACHE_ENTRIES && !CACHE.has(key)) {
    const oldest = CACHE.keys().next().value;
    if (oldest !== undefined) {
      CACHE.delete(oldest);
    }
  }
  CACHE.set(key, { result, expiresAt: Date.now() + ttl });
}

/**
 * The base URL and key a call to the provider would use: the user's own,
 * else the house environment's, else the provider's documented default.
 */
export function callCredentialsOf(request: DashboardProviderModelsRequest): {
  baseURL?: string;
  apiKey?: string;
} {
  const { descriptor, own } = request;
  if (!descriptor) {
    return {
      ...(own?.baseURL ? { baseURL: own.baseURL } : {}),
      ...(own?.apiKey ? { apiKey: own.apiKey } : {}),
    };
  }
  const keyless =
    descriptor.envVars.optional === true || descriptor.localRuntime;
  const baseURL =
    own?.baseURL ??
    houseBaseUrlOf(descriptor) ??
    (keyless
      ? KEYLESS_DEFAULT_BASE_URLS[descriptor.name]
      : KEYED_DEFAULT_BASE_URLS.get(descriptor.name));
  // A base URL the user chose never receives the house key.
  const apiKey =
    own?.baseURL !== undefined
      ? own.apiKey
      : (own?.apiKey ?? houseApiKeyOf(descriptor));
  return {
    ...(baseURL ? { baseURL } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

/** The listing a call's credentials allow, or `undefined` when the provider has no list to ask. */
function targetFor(
  request: DashboardProviderModelsRequest,
): DashboardModelDiscoveryTarget | undefined {
  const { descriptor, own } = request;
  const userSupplied = own?.baseURL !== undefined;
  if (!descriptor) {
    return own?.baseURL
      ? {
          style: "openai",
          baseURL: own.baseURL,
          ...(own.apiKey ? { apiKey: own.apiKey } : {}),
          userSupplied: true,
        }
      : undefined;
  }
  if (descriptor.name === AIProviderName.ANTHROPIC) {
    // Only an API key can be checked here; an OAuth token goes through the
    // provider's own flow, so an OAuth-only setup is offered unverified.
    const apiKey = own?.apiKey ?? envValue(descriptor.envVars.apiKey);
    return apiKey
      ? {
          style: "anthropic",
          baseURL:
            envValue(descriptor.envVars.baseURL) ?? ANTHROPIC_DEFAULT_BASE_URL,
          apiKey,
          userSupplied: false,
        }
      : undefined;
  }
  if (descriptor.name === AIProviderName.GOOGLE_AI) {
    const apiKey = own?.apiKey ?? houseApiKeyOf(descriptor);
    return apiKey
      ? {
          style: "google",
          baseURL:
            envValue(descriptor.envVars.baseURL) ?? GOOGLE_AI_DEFAULT_BASE_URL,
          apiKey,
          userSupplied: false,
        }
      : undefined;
  }
  if (NOT_OPENAI_WIRE.has(descriptor.name)) {
    return undefined;
  }
  const { baseURL, apiKey } = callCredentialsOf(request);
  if (!baseURL) {
    return undefined;
  }
  return {
    style: descriptor.name === AIProviderName.OLLAMA ? "ollama" : "openai",
    baseURL,
    ...(apiKey ? { apiKey } : {}),
    userSupplied,
  };
}

/** The refusal a recent call met on these credentials, applied to a listing result. */
function withRefusal(
  request: DashboardProviderModelsRequest,
  result: DashboardProviderModels,
): DashboardProviderModels {
  const identity = credentialIdentity(
    request.providerId,
    callCredentialsOf(request),
  );
  const refusal = refusalOf(identity);
  if (!refusal) {
    return result;
  }
  const minutes = Math.max(1, Math.ceil((refusal.until - Date.now()) / 60_000));
  return {
    ...result,
    available: false,
    reason: `${refusal.reason}; offered again in ${minutes} min or after a call succeeds`,
  };
}

function unlistedResult(
  descriptor: ProviderDescriptor | undefined,
): DashboardProviderModels {
  const models = descriptor ? staticModelsOf(descriptor) : [];
  const defaultModel = defaultAmong(models, descriptor);
  return {
    models,
    source: models.length > 0 ? "catalog" : "none",
    ...(defaultModel ? { defaultModel } : {}),
    available: true,
    verified: false,
    detail:
      models.length > 0
        ? "This provider has no model list to ask, so it is offered on its configuration alone; these are the package's known models, or type another id."
        : "This provider has no model list to ask; type the model id.",
  };
}

/**
 * Whether a picker may offer the provider, from what is already known: a
 * recent refusal or a cached listing. `undefined` when nothing is known yet.
 * Never makes a request, so the catalog can call it.
 */
export function peekProviderAvailability(
  request: DashboardProviderModelsRequest,
): { available: boolean; reason?: string } | undefined {
  const identity = credentialIdentity(
    request.providerId,
    callCredentialsOf(request),
  );
  const refusal = refusalOf(identity);
  if (refusal) {
    return { available: false, reason: refusal.reason };
  }
  const target = targetFor(request);
  if (!target) {
    return undefined;
  }
  const cached = CACHE.get(cacheKey(request.providerId, target));
  if (!cached || cached.expiresAt <= Date.now()) {
    return undefined;
  }
  return cached.result.available
    ? { available: true }
    : {
        available: false,
        ...(cached.result.reason ? { reason: cached.result.reason } : {}),
      };
}

/** The models `request.providerId` serves for the key a call would use, and whether it may be offered. */
export async function listProviderModels(
  request: DashboardProviderModelsRequest,
): Promise<DashboardProviderModels> {
  const target = targetFor(request);
  if (!target) {
    return withRefusal(request, unlistedResult(request.descriptor));
  }
  if (target.userSupplied) {
    const check = await checkUserBaseUrl(target.baseURL, {
      operator: request.operator,
    });
    if (!check.ok) {
      return {
        models: [],
        source: "none",
        available: false,
        verified: false,
        reason: `the base URL is refused: ${check.reason}`,
      };
    }
  }

  const key = cacheKey(request.providerId, target);
  const cached = CACHE.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return withRefusal(request, cached.result);
  }

  const outcome = await discover(request.descriptor?.name ?? "custom", target);
  let result: DashboardProviderModels;
  if ("failure" in outcome) {
    logger.debug("[Dashboard] model listing failed", {
      provider: request.providerId,
      reason: outcome.failure,
    });
    result = {
      models: [],
      source: "none",
      available: false,
      verified: false,
      reason: outcome.failure,
    };
    remember(key, result, FAILURE_TTL_MS);
    return withRefusal(request, result);
  }
  if (outcome.spent) {
    result = {
      models: [],
      source: "none",
      available: false,
      verified: true,
      reason:
        "the gateway lists models, but this key has no budget left, so every call would be refused",
    };
    remember(key, result, FAILURE_TTL_MS);
    return withRefusal(request, result);
  }
  const defaultModel = defaultAmong(outcome.models, request.descriptor);
  result = {
    models: outcome.models,
    source: "live",
    ...(defaultModel ? { defaultModel } : {}),
    available: true,
    verified: true,
  };
  remember(key, result, SUCCESS_TTL_MS);
  return withRefusal(request, result);
}
