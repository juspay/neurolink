/**
 * Converts the JSON authoring format into the runtime
 * OpenAICompatCatalogEntry shape the registry loop consumes. All
 * knowledge about deriving env vars, template interpolation and error
 * rule matching lives HERE — the JSON stays declarative.
 */
import {
  CATALOG_JSON_ENTRIES,
  DECIDE_CATALOG_JSON_ENTRIES,
} from "./index.generated.js";
import { DEFAULT_ERROR_RULES } from "../../utils/errorClassifier.js";
import { ProviderError } from "../../types/index.js";
import { compileErrorRules } from "../rules/errorRules.js";
import { getProviderErrorRules, getProviderRules } from "../rules/registry.js";
import { parseCatalogChatProfile } from "./schema.js";
import type {
  CatalogChatProfile,
  CatalogEnvSource,
  CatalogKeySource,
  CatalogSetupSource,
  DecideCatalogJson,
  OpenAICompatCatalogEntry,
  ProviderCatalogJson,
  ProviderErrorRule,
  ProviderConfigOptions,
} from "../../types/index.js";
import type { AIProviderName } from "../../constants/enums.js";

// Duplicated from tools/codegen-catalog.ts intentionally: src/ must not
// import from tools/ (build-time tooling depends on runtime source, not the
// reverse).
function toCamelCase(id: string): string {
  return id.replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

// Resolves the NeurolinkCredentials key for an entry — respects a
// credentialsKey override (required where the derived camelCase would
// rename a pre-existing public credential field; see together-ai). Single
// source of truth shared with codegen's own credentialsKeyFor() so the
// generated NeurolinkCredentials keys and any runtime consumer (Task 7's
// descriptors) can never drift from each other.
export function catalogCredentialsKey(entry: CatalogKeySource): string {
  return entry.credentialsKey ?? toCamelCase(entry.id);
}

export function catalogEnvVar(
  entry: CatalogEnvSource,
  kind: "apiKey" | "baseURL" | "model",
): string {
  const override = entry.wire.envOverrides?.[kind];
  if (override) {
    return override;
  }
  const base = entry.id.toUpperCase().replace(/-/g, "_");
  return kind === "apiKey"
    ? `${base}_API_KEY`
    : kind === "baseURL"
      ? `${base}_BASE_URL`
      : `${base}_MODEL`;
}

function interpolate(
  template: string,
  entry: CatalogSetupSource,
  modelName?: string,
  rawMessage?: string,
): string {
  return template
    .replace(/\{apiKeyEnvVar\}/g, catalogEnvVar(entry, "apiKey"))
    .replace(/\{setupUrl\}/g, entry.setup.url)
    .replace(/\{model\}/g, modelName ?? "")
    .replace(/\{message\}/g, rawMessage ?? "");
}

export function buildCatalogConfigOptions(
  entry: CatalogSetupSource,
): ProviderConfigOptions {
  return {
    providerName: entry.displayName,
    envVarName: catalogEnvVar(entry, "apiKey"),
    setupUrl: entry.setup.url,
    description: entry.setup.description ?? "API key",
    instructions: entry.setup.instructions.map((line) =>
      interpolate(line, entry),
    ),
    ...(entry.wire.apiKeyFallbackEnvVars
      ? { fallbackEnvVars: entry.wire.apiKeyFallbackEnvVars }
      : {}),
  };
}

function buildErrorRules(entry: ProviderCatalogJson): ProviderErrorRule[] {
  // Catalog rules are a subset of the provider-rules format, so they compile
  // through the same engine as every provider's rules file.
  const vars = {
    apiKeyEnvVar: catalogEnvVar(entry, "apiKey"),
    setupUrl: entry.setup.url,
  };
  return [
    ...compileErrorRules(entry.errorRules, { vars: () => vars }),
    ...DEFAULT_ERROR_RULES,
  ];
}

// Recursively freezes a value in place and returns it. Used only on a
// structuredClone()d graph below — never on CATALOG_JSON_ENTRIES itself —
// so this never touches the module-level singleton.
function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
    return Object.freeze(value) as T;
  }
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    return Object.freeze(value) as T;
  }
  return value;
}

// Returns a deep clone of the catalog graph, frozen at every level, never
// the module-level singleton by reference or anything sharing its nested
// objects/arrays — CATALOG_JSON_ENTRIES is reused on every call, so handing
// out (a shallow copy of) the live array would let any one caller's
// mutation corrupt catalog state for the rest of the process, and freezing
// only the outer array left `entry.aliases`, `entry.models.fallbacks`,
// `entry.models.catalog` etc. shared and mutable despite the `readonly`
// return type. structuredClone() first (so the frozen graph never aliases
// CATALOG_JSON_ENTRIES's own objects), then deepFreeze() the clone. All
// current callers only .find/.map/.flatMap/.filter/iterate, so this is
// behavior-preserving for them.
export function freezeCatalogCopy<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

export function getCatalogJsonEntries(): readonly ProviderCatalogJson[] {
  return freezeCatalogCopy(CATALOG_JSON_ENTRIES);
}

/** Companion profiles use existing descriptors and never create catalog entries. */
export function loadCatalogChatProfile(
  raw: unknown,
  sourcePath: string,
): CatalogChatProfile {
  const profile = parseCatalogChatProfile(raw, sourcePath);
  const { id, rules, credentials, hooks, request, discovery } = profile;
  const filename = sourcePath.split(/[\\/]/).pop();
  if (filename !== `${id}.json`) {
    throw new Error(
      `Chat profile filename does not match ${id}: ${sourcePath}`,
    );
  }
  const descriptor = getProviderRules("descriptors").descriptors?.find(
    (row) => row.name === id,
  );
  if (!descriptor || descriptor.wire !== rules.request) {
    throw new Error(`Missing ${rules.request} descriptor for ${id}`);
  }
  for (const reference of Object.values(rules)) {
    if (reference !== undefined) {
      getProviderRules(reference);
    }
  }
  getProviderErrorRules(rules.errors);
  const transport = getProviderRules(rules.transport).transport?.[id];
  const auth =
    transport?.auth ??
    getProviderRules(rules.transport).transport?.["openai-compatible"]?.auth;
  if (!transport || auth?.scheme !== credentials.auth) {
    throw new Error(`Invalid transport or authentication scheme for ${id}`);
  }
  if (credentials.urlSource === "transport" && !transport.defaultBaseURL) {
    throw new Error(`Missing default base URL for ${id}`);
  }
  if (
    (request?.completionBudget === "deployment-override") !==
    Boolean(hooks?.includes("azure.endpoint"))
  ) {
    throw new Error(
      `Deployment budget and endpoint must be configured together for ${id}`,
    );
  }
  if (hooks?.includes("nvidia-nim.stripRejectedField") && !rules.recover) {
    throw new Error(`Missing recovery rules for ${id}`);
  }
  if (
    Boolean(discovery?.modelInfoCache) !==
    Boolean(hooks?.includes("litellm.modelInfoToLimits"))
  ) {
    throw new Error(
      `Model information cache and limits hook must agree for ${id}`,
    );
  }
  if (
    (request?.tools === "discovered") !==
    Boolean(hooks?.includes("openrouter.modelCapabilities"))
  ) {
    throw new Error(`Discovered tools require a capabilities hook for ${id}`);
  }
  return freezeCatalogCopy(profile);
}

/** The `decide` entries, copied and frozen exactly as getCatalogJsonEntries() does. */
export function getDecideCatalogEntries(): readonly DecideCatalogJson[] {
  return freezeCatalogCopy(DECIDE_CATALOG_JSON_ENTRIES);
}

/** Build runtime provider entries with only the quirks each catalog opts into. */
export function buildCatalogEntries(): OpenAICompatCatalogEntry[] {
  return CATALOG_JSON_ENTRIES.map((entry) => {
    // Only models whose entry sets `tools` explicitly contribute a row —
    // see CatalogModelSpec.tools and OpenAICompatCatalogEntry.modelToolOverrides.
    const modelToolOverrides = Object.fromEntries(
      Object.entries(entry.models.catalog).flatMap(([modelId, spec]) =>
        spec.tools !== undefined ? [[modelId, spec.tools] as const] : [],
      ),
    );
    const base: OpenAICompatCatalogEntry = {
      providerName: entry.id as AIProviderName,
      aliases: [entry.id, ...entry.aliases],
      apiKeyEnvVar: catalogEnvVar(entry, "apiKey"),
      configOptions: buildCatalogConfigOptions(entry),
      modelEnvVar: catalogEnvVar(entry, "model"),
      defaultModel: entry.models.default,
      registryDefaultModel:
        entry.models.registryDefaultModel ?? entry.models.default,
      registryDefaultModelChecksEnvVar:
        entry.quirks?.registryDefaultIgnoresModelEnvVar !== true,
      fallbackModelName:
        entry.models.fallbackModelName ??
        entry.models.fallbacks[1] ??
        entry.models.fallbacks[0],
      fallbackModels: [...entry.models.fallbacks],
      errorRules: buildErrorRules(entry),
      // "model-dependent" leaves this field unset entirely (not the string
      // itself, which OpenAICompatCatalogEntry.supportsTools types as
      // boolean|undefined) so ConfiguredOpenAICompatProvider.supportsTools()
      // falls through to the model-registry default, same as an entry that
      // never set this field at all.
      ...(typeof entry.capabilities.tools === "boolean"
        ? { supportsTools: entry.capabilities.tools }
        : {}),
      ...(Object.keys(modelToolOverrides).length > 0
        ? { modelToolOverrides }
        : {}),
      // Unlike `tools`, `capabilities.structuredOutputWithTools` is a plain
      // required boolean in the schema (no "model-dependent" member), so this
      // is a direct passthrough — `false` and `true` both carry meaning to
      // ConfiguredOpenAICompatProvider.suppressResponseFormatWithTools().
      supportsStructuredOutputWithTools:
        entry.capabilities.structuredOutputWithTools,
    };
    const { baseURLTemplate } = entry.wire;
    if (baseURLTemplate) {
      // Schema constrains extraCredentials to exactly one entry (Task 1) —
      // [0] is the whole list by construction, mirroring the deliberately
      // accountId-shaped runtime computedBaseURL type.
      const extra = entry.wire.extraCredentials?.[0] ?? "accountId";
      base.computedBaseURL = {
        envVar: `${entry.id.toUpperCase().replace(/-/g, "_")}_${extra.replace(/([A-Z])/g, "_$1").toUpperCase()}`,
        missingValueMessage:
          entry.wire.missingCredentialMessage ??
          `Missing ${extra} for ${entry.displayName}`,
        build: (value: string) =>
          baseURLTemplate.replaceAll(`{${extra}}`, value),
      };
    } else {
      base.baseURLEnvVar = catalogEnvVar(entry, "baseURL");
      base.defaultBaseURL = entry.wire.baseURL;
    }
    if (entry.quirks?.maxTokensField) {
      base.maxTokensField = entry.quirks.maxTokensField;
    }
    if (entry.quirks?.omitStreamOptions !== undefined) {
      base.omitStreamOptions = entry.quirks.omitStreamOptions;
    }
    if (entry.quirks?.messageContentFormat) {
      base.messageContentFormat = entry.quirks.messageContentFormat;
    }
    if (entry.quirks?.timeoutErrorClass === "provider") {
      base.timeoutErrorClass = ProviderError;
    }
    if (entry.quirks?.responseFormatDowngrade) {
      base.responseFormatDowngrade = entry.quirks.responseFormatDowngrade;
    }
    if (entry.quirks?.replayReasoningContent) {
      base.replayReasoningContent = true;
    }
    if (entry.quirks?.rejectRequiredToolChoice !== undefined) {
      base.rejectRequiredToolChoice = entry.quirks.rejectRequiredToolChoice;
    }
    if (entry.quirks?.authHeaderStyle) {
      base.authHeaderStyle = entry.quirks.authHeaderStyle;
    }
    return base;
  });
}
