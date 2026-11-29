/**
 * A provider's default and fallback models, from the `defaultModel` and
 * `fallbackModel` fields in `src/lib/providers/rules/<id>.json`.
 */
import { getProviderRules } from "./registry.js";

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

/**
 * The default Gemini model, from gemini.json `defaultModel`: used by Google
 * AI Studio, Vertex Gemini, and NeuroLink's own internal Gemini calls.
 */
export function getDefaultGeminiModel(): string {
  return getDefaultModel("gemini");
}
