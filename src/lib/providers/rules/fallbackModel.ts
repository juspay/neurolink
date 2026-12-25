/**
 * A provider's default and fallback models, from the `defaultModel` and
 * `fallbackModel` fields in `src/lib/providers/rules/<id>.json`.
 */
import { getProviderRules, listProviderRules } from "./registry.js";

/** The provider's fallback model; throws when its rules file has none. */
export function getFallbackModel(id: string): string {
  const model = getProviderRules(id).fallbackModel;
  if (!model) {
    throw new Error(`Provider rules file "${id}.json" has no fallbackModel`);
  }
  return model;
}

/**
 * The provider's default model for one model family it serves, such as
 * `claude` on Vertex; throws when its rules file has none.
 */
export function getFamilyDefaultModel(id: string, family: string): string {
  const model = getProviderRules(id).familyDefaultModels?.[family];
  if (!model) {
    throw new Error(
      `Provider rules file "${id}.json" has no familyDefaultModels.${family}`,
    );
  }
  return model;
}

/** The provider's default model; throws when its rules file has none. */
export function getDefaultModel(id: string): string {
  const model = getProviderRules(id).defaultModel;
  if (!model) {
    throw new Error(`Provider rules file "${id}.json" has no defaultModel`);
  }
  return model;
}

/** `registryDefaultModel` of a rules file, when the provider has one. */
export function getRegistryDefaultModel(id: string): string | undefined {
  return listProviderRules().find((file) => file.id === id)
    ?.registryDefaultModel;
}

/** `factoryDefaultModel` of a rules file; throws when it has none. */
export function getFactoryDefaultModel(id: string): string {
  const model = getProviderRules(id).factoryDefaultModel;
  if (!model) {
    throw new Error(
      `Provider rules file "${id}.json" has no factoryDefaultModel`,
    );
  }
  return model;
}

/**
 * The default Gemini model, from gemini.json `defaultModel`: used by Google
 * AI Studio, Vertex Gemini, and NeuroLink's own internal Gemini calls.
 */
export function getDefaultGeminiModel(): string {
  return getDefaultModel("gemini");
}
