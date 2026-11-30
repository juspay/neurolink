/**
 * Readers for the four topic rules files: transport.json (endpoints and
 * auth), discovery.json (health-check models, cache lifetimes), routing.json
 * (location, image and embedding routing by model) and recovery.json
 * (context overflow, structured-output recovery, field stripping, Bedrock
 * inference-profile geography). Each throws when the entry it needs is
 * missing, so a typo in a JSON key fails loudly rather than silently
 * falling back.
 */
import { matchesErrorSignal } from "./errorSignals.js";
import { getProviderRules } from "./registry.js";
import type {
  ProviderFieldRejection,
  ProviderImageModelRule,
  ProviderTransport,
} from "../../types/index.js";

function required<T>(value: T | undefined, file: string, key: string): T {
  if (value === undefined) {
    throw new Error(`Provider rules file "${file}.json" has no ${key}`);
  }
  return value;
}

function ownEntry<T>(record: Record<string, T> | undefined, key: string) {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

const caseSensitive = new Map<string, RegExp>();
function compileExact(source: string): RegExp {
  let pattern = caseSensitive.get(source);
  if (!pattern) {
    pattern = new RegExp(source);
    caseSensitive.set(source, pattern);
  }
  return pattern;
}

// ---------------------------------------------------------------- transport

function transportOf(id: string): ProviderTransport {
  return required(
    ownEntry(getProviderRules("transport").transport, id),
    "transport",
    `transport.${id}`,
  );
}

/** The base URL a provider uses when none is configured. */
export function getDefaultBaseURL(id: string): string {
  return required(
    transportOf(id).defaultBaseURL,
    "transport",
    `transport.${id}.defaultBaseURL`,
  );
}

/** The header(s) carrying the API key, in the provider's scheme. */
export function authHeaders(id: string, key: string): Record<string, string> {
  const auth = required(
    transportOf(id).auth,
    "transport",
    `transport.${id}.auth`,
  );
  if (auth.scheme === "bearer") {
    return { Authorization: `Bearer ${key}` };
  }
  return {
    [required(auth.header, "transport", `transport.${id}.auth.header`)]: key,
  };
}

/** Headers sent as null so an SDK's default is dropped. */
export function authClearHeaders(id: string): Record<string, null> {
  const clear = transportOf(id).auth?.clear ?? [];
  return Object.fromEntries(clear.map((header) => [header, null]));
}

/** The Vertex AI REST host for a location. */
export function vertexHost(location: string): string {
  const hosts = required(
    getProviderRules("transport").vertexHosts,
    "transport",
    "vertexHosts",
  );
  const global = required(
    getProviderRules("routing").vertexLocation,
    "routing",
    "vertexLocation",
  ).global;
  return location === global
    ? hosts.global
    : hosts.regional.replace("{location}", location);
}

// ---------------------------------------------------------------- discovery

/** Models the health report lists for a provider ([] when none). */
export function getHealthCheckModels(provider: string): string[] {
  const rules = getProviderRules("discovery");
  const models = ownEntry(rules.healthCheckModels, provider);
  if (!models) {
    return [];
  }
  const envName = ownEntry(rules.healthCheckModelEnv, provider);
  const envModel = envName ? process.env[envName] : undefined;
  return envModel ? [envModel, ...models] : [...models];
}

/** How long a discovered value is reused, by `provider.what`. */
export function getCacheDurationMs(key: string): number {
  return required(
    ownEntry(getProviderRules("discovery").cacheDurationsMs, key),
    "discovery",
    `cacheDurationsMs.${key}`,
  );
}

/** The most cache_control markers Anthropic accepts in one request. */
export function getAnthropicMaxCacheBreakpoints(): number {
  return required(
    getProviderRules("discovery").anthropicCacheBreakpoints,
    "discovery",
    "anthropicCacheBreakpoints",
  ).max;
}

/** Tool-capable model substrings used when discovery failed. */
export function getToolSupportFallback(provider: string): string[] {
  return [
    ...required(
      ownEntry(getProviderRules("discovery").toolSupportFallback, provider),
      "discovery",
      `toolSupportFallback.${provider}`,
    ),
  ];
}

// ------------------------------------------------------------------ routing

/** Vertex location env var names and the global location. */
export function getVertexLocationRules(): {
  globalEnv: string;
  imageEnv: string;
  global: string;
} {
  return required(
    getProviderRules("routing").vertexLocation,
    "routing",
    "vertexLocation",
  );
}

/** Vertex models that mishandle maxTokens, when the model config has none. */
export function getVertexMaxTokensIssues(): string[] {
  return [
    ...required(
      getProviderRules("routing").vertexMaxTokensIssues,
      "routing",
      "vertexMaxTokensIssues",
    ),
  ];
}

function imageModelRule(
  provider: string,
  model: string,
): ProviderImageModelRule | undefined {
  return ownEntry(getProviderRules("routing").imageModels, provider)?.find(
    (rule) => compileExact(rule.match).test(model),
  );
}

function imageDefaults(provider: string): { maxN: number; size: string } {
  return required(
    ownEntry(getProviderRules("routing").imageModelDefaults, provider),
    "routing",
    `imageModelDefaults.${provider}`,
  );
}

/** How many images one call asks for: 1, or the request clamped to 1..maxN. */
export function imageCount(provider: string, model: string, requested: number) {
  const maxN =
    imageModelRule(provider, model)?.maxN ?? imageDefaults(provider).maxN;
  return maxN > 1 ? Math.min(Math.max(requested, 1), maxN) : 1;
}

/** The size parameter for an aspect ratio on an image model. */
export function imageSize(
  provider: string,
  model: string,
  aspectRatio: string | undefined,
): string {
  const sizes = imageModelRule(provider, model)?.sizes;
  return (
    (aspectRatio !== undefined ? ownEntry(sizes, aspectRatio) : undefined) ??
    imageDefaults(provider).size
  );
}

/** The image URL path for a model; the id itself when nothing matches. */
export function imagePath(provider: string, model: string): string {
  return (
    ownEntry(getProviderRules("routing").imagePaths, provider)?.find((rule) =>
      compileExact(rule.match).test(model),
    )?.path ?? model
  );
}

/** Which embedding body kind a model takes. */
export function embeddingKind(
  provider: string,
  model: string,
): { novaMultimodal: boolean; multimodal: boolean } {
  const kinds = required(
    ownEntry(getProviderRules("routing").embeddingKinds, provider),
    "routing",
    `embeddingKinds.${provider}`,
  );
  const novaMultimodal = kinds.novaMultimodal.allOf.every((part) =>
    model.includes(part),
  );
  const multimodal =
    kinds.multimodal.anyOf.some((part) => model.includes(part)) ||
    kinds.multimodal.exact.includes(model) ||
    novaMultimodal;
  return { novaMultimodal, multimodal };
}

// ----------------------------------------------------------------- recovery

let overflowPatterns:
  | Array<{ provider: string; patterns: RegExp[] }>
  | undefined;

/** Context-overflow error patterns by provider, in checking order. */
export function getContextOverflowPatterns(): Array<{
  provider: string;
  patterns: RegExp[];
}> {
  overflowPatterns ??= required(
    getProviderRules("recovery").contextOverflowPatterns,
    "recovery",
    "contextOverflowPatterns",
  ).map((entry) => ({
    provider: entry.provider,
    patterns: entry.patterns.map((source) => new RegExp(source, "i")),
  }));
  return overflowPatterns;
}

/** Tokens kept free when refitting max_tokens to a context window. */
export function getContextOverflowRefitMargin(): number {
  return required(
    getProviderRules("recovery").contextOverflowRefit,
    "recovery",
    "contextOverflowRefit",
  ).marginTokens;
}

/** The structured-output recovery a provider scope applies to an error, if any. */
export function recoverAction(
  scope: string,
  error: unknown,
): "schemaInSystemPrompt" | "schemalessJson" | undefined {
  return ownEntry(getProviderRules("recovery").recover, scope)?.find((rule) =>
    rule.onSignals.some((signal) => matchesErrorSignal(signal, error)),
  )?.action;
}

/** The fields a provider strips and retries after a rejecting 400. */
export function getFieldRejection(provider: string): ProviderFieldRejection {
  return required(
    ownEntry(getProviderRules("recovery").fieldRejection, provider),
    "recovery",
    `fieldRejection.${provider}`,
  );
}

/** The Bedrock geography prefix for an AWS region, if one covers it. */
export function bedrockGeoPrefix(region: string): string | undefined {
  return required(
    getProviderRules("recovery").bedrockInferenceProfiles,
    "recovery",
    "bedrockInferenceProfiles",
  ).geo.find((rule) => compileExact(rule.match).test(region))?.prefix;
}

/** The worldwide Bedrock inference-profile prefix, tried last. */
export function bedrockFallbackPrefix(): string {
  return required(
    getProviderRules("recovery").bedrockInferenceProfiles,
    "recovery",
    "bedrockInferenceProfiles",
  ).fallback;
}
