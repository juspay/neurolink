/**
 * Model aliases and output-token ceilings, from models.json (`modelAliases`
 * and friends) and limits.json (`providerMaxTokens`). The model registry, the
 * model manifests, `PROVIDER_MAX_TOKENS` and `DEFAULT_MODEL_ALIASES` read
 * them from here. Every reader gets its own copy.
 */
import type {
  ModelInfo,
  ProviderModelManifest,
  ProviderRulesFile,
} from "../../types/index.js";
import { getProviderRules } from "./registry.js";

/** A list held by provider and model id; `undefined` when it has no entry. */
function aliasList(
  block: "modelAliases" | "manifestAliases",
  provider: string,
  model: string,
): string[] | undefined {
  const lists = getProviderRules("models")[block];
  const list = lists?.[provider]?.[model];
  return list ? [...list] : undefined;
}

/** The aliases of a model the model registry lists; throws without an entry. */
export function aliasesOfRegistryModel(
  provider: string,
  model: string,
): string[] {
  const aliases = aliasList("modelAliases", provider, model);
  if (!aliases) {
    throw new Error(`models.json has no modelAliases for ${provider}/${model}`);
  }
  return aliases;
}

/**
 * The aliases of a manifest model that carries no pricing. No fallback to
 * `modelAliases`: the registry row of such a model is written by hand and may
 * list other aliases.
 */
export function aliasesOfManifestModel(
  provider: string,
  model: string,
): string[] {
  const aliases = aliasList("manifestAliases", provider, model);
  if (!aliases) {
    throw new Error(
      `models.json has no manifestAliases for ${provider}/${model}`,
    );
  }
  return aliases;
}

/** Which model wins each alias that two registry models list. */
export function getAliasPrecedence(): Record<string, string> {
  return { ...getProviderRules("models").aliasPrecedence };
}

/** Aliases no model lists. */
export function getExtraAliases(): Record<string, string> {
  return { ...getProviderRules("models").extraAliases };
}

/** limits.json `providerMaxTokens`; throws when it is missing. */
function providerMaxTokens() {
  const block = getProviderRules("limits").providerMaxTokens;
  if (!block) {
    throw new Error("limits.json has no providerMaxTokens");
  }
  return block;
}

/** The ceiling for a provider with no row of its own. */
export function getFallbackMaxTokens(): number {
  return providerMaxTokens().default;
}

/** A provider's own ceiling; throws when limits.json lists none. */
export function getProviderDefaultMaxTokens(provider: string): number {
  const row = providerMaxTokens().providers[provider];
  if (!row) {
    throw new Error(`limits.json has no providerMaxTokens for ${provider}`);
  }
  return row.default;
}

/** One model's output-token ceiling; throws when limits.json lists none. */
export function maxOutputTokensOf(provider: string, model: string): number {
  const rows = providerMaxTokens().providers;
  const tokens = rows[provider]?.models[model];
  if (tokens === undefined) {
    throw new Error(
      `limits.json has no providerMaxTokens for ${provider}/${model}`,
    );
  }
  return tokens;
}

/** Throws with the first few entries that do not hold. */
function rejectUnknown(file: string, problems: string[]): void {
  if (problems.length > 0) {
    throw new Error(`${file}: ${problems.slice(0, 5).join("; ")}`);
  }
}

const sameList = (a: readonly string[], b: readonly string[] | undefined) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * Rejects a models.json that names a model or provider the model registry does
 * not have, or whose `shorthandAliases` differ from `DEFAULT_MODEL_ALIASES`.
 */
export function assertRegistryAliasFacts(
  facts: ProviderRulesFile,
  registry: Readonly<Record<string, ModelInfo>>,
  shorthand: Readonly<Record<string, string>>,
): void {
  const problems: string[] = [];
  const owners = new Map<string, string[]>();
  for (const [provider, models] of Object.entries(facts.modelAliases ?? {})) {
    for (const [id, aliases] of Object.entries(models)) {
      const row = registry[id];
      if (row?.provider !== provider || !sameList(row.aliases, aliases)) {
        problems.push(`modelAliases ${provider}/${id} is not a registry model`);
      }
      for (const alias of aliases) {
        const key = alias.toLowerCase();
        owners.set(key, [...(owners.get(key) ?? []), id]);
      }
    }
  }
  const listedModels = new Set(
    Object.values(facts.modelAliases ?? {}).flatMap(Object.keys),
  );
  for (const id of Object.keys(registry)) {
    if (!listedModels.has(id)) {
      problems.push(`modelAliases lacks the registry model ${id}`);
    }
  }
  // The JSON has no order, so an alias two models list needs a named winner
  // unless a shorthand or extra alias of the same spelling takes it.
  const overridden = new Set([
    ...Object.keys(facts.extraAliases ?? {}),
    ...Object.keys(facts.shorthandAliases ?? {}).map((key) =>
      key.toLowerCase().replace(/_/g, "-"),
    ),
  ]);
  for (const [alias, ids] of owners) {
    if (ids.length > 1 && !overridden.has(alias)) {
      if (!facts.aliasPrecedence?.[alias]) {
        problems.push(`aliasPrecedence lacks the shared alias ${alias}`);
      }
    }
  }
  for (const [alias, id] of Object.entries(facts.aliasPrecedence ?? {})) {
    const ids = owners.get(alias) ?? [];
    if (ids.length < 2 || !ids.includes(id)) {
      problems.push(`aliasPrecedence ${alias} does not pick between models`);
    }
  }
  for (const [alias, id] of Object.entries(facts.extraAliases ?? {})) {
    if (!registry[id]) {
      problems.push(`extraAliases ${alias} names no registry model`);
    }
  }
  const listed = facts.shorthandAliases ?? {};
  const keys = new Set([...Object.keys(listed), ...Object.keys(shorthand)]);
  for (const key of keys) {
    if (listed[key] !== shorthand[key]) {
      problems.push(`shorthandAliases ${key} is not DEFAULT_MODEL_ALIASES`);
    }
  }
  rejectUnknown("models.json", problems);
}

/**
 * Rejects `manifestAliases` and `providerMaxTokens` entries that name a
 * manifest model or provider that does not exist.
 */
export function assertManifestFacts(
  facts: ProviderRulesFile,
  limits: ProviderRulesFile,
  manifests: Readonly<Record<string, ProviderModelManifest>>,
  ceilingProviders: readonly string[],
): void {
  const problems: string[] = [];
  for (const [provider, models] of Object.entries(
    facts.manifestAliases ?? {},
  )) {
    for (const [id, aliases] of Object.entries(models)) {
      const entry = manifests[provider]?.models[id];
      if (!entry || !sameList(entry.aliases, aliases)) {
        problems.push(`manifestAliases ${provider}/${id} is not in a manifest`);
      } else if (entry.pricingPerMTok && id !== "_default") {
        problems.push(`manifestAliases ${provider}/${id} is a priced model`);
      }
    }
  }
  const rows = limits.providerMaxTokens?.providers ?? {};
  for (const [provider, row] of Object.entries(rows)) {
    if (!ceilingProviders.includes(provider)) {
      problems.push(`providerMaxTokens ${provider} is not a provider with one`);
    }
    for (const id of Object.keys(row.models)) {
      if (!manifests[provider]?.models[id]) {
        problems.push(`providerMaxTokens ${provider}/${id} is not a model`);
      }
    }
  }
  rejectUnknown("models.json / limits.json", problems);
}
