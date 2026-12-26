import type { ProviderModelManifest } from "../../types/index.js";
import {
  aliasesOfManifestModel,
  aliasesOfRegistryModel,
  maxOutputTokensOf,
} from "../../providers/rules/modelFacts.js";

export const mistralManifest: ProviderModelManifest = {
  defaultContextWindow: 128000,
  models: {
    "mistral-large-latest": {
      aliases: aliasesOfRegistryModel("mistral", "mistral-large-latest"),
      displayName: "Mistral Large",
      contextWindow: 131072,
      maxOutputTokens: maxOutputTokensOf("mistral", "mistral-large-latest"),
      pricingPerMTok: { input: 2, output: 6 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "mistral-small-latest": {
      aliases: aliasesOfRegistryModel("mistral", "mistral-small-latest"),
      displayName: "Mistral Small",
      contextWindow: 32768,
      maxOutputTokens: maxOutputTokensOf("mistral", "mistral-small-latest"),
      pricingPerMTok: { input: 0.2, output: 0.6 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "codestral-latest": {
      aliases: aliasesOfRegistryModel("mistral", "codestral-latest"),
      displayName: "Codestral",
      contextWindow: 32768,
      maxOutputTokens: maxOutputTokensOf("mistral", "codestral-latest"),
      pricingPerMTok: { input: 0.3, output: 0.9 },
      vision: false,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "pixtral-large": {
      aliases: aliasesOfManifestModel("mistral", "pixtral-large"),
      displayName: "Pixtral Large",
      contextWindow: 131072,
      maxOutputTokens: maxOutputTokensOf("mistral", "pixtral-large"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
  },
};
