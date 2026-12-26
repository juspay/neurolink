import type { ProviderModelManifest } from "../../types/index.js";
import {
  aliasesOfManifestModel,
  maxOutputTokensOf,
} from "../../providers/rules/modelFacts.js";

export const ollamaManifest: ProviderModelManifest = {
  defaultContextWindow: 128000,
  models: {
    "gemma4:e2b": {
      // These serve manifest lookups (context window, capabilities). An
      // entry without pricing does not reach MODEL_ALIASES, so a request for
      // "gemma4" is not rewritten to this id; Ollama resolves it itself.
      aliases: aliasesOfManifestModel("ollama", "gemma4:e2b"),
      displayName: "Gemma 4 E2B",
      // ollama.com/library/gemma4: 128K context; tools, vision and thinking.
      contextWindow: 131072,
      // Ollama publishes no output cap; this matches its default in tokens.ts.
      maxOutputTokens: maxOutputTokensOf("ollama", "gemma4:e2b"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "llama4:latest": {
      aliases: aliasesOfManifestModel("ollama", "llama4:latest"),
      displayName: "Llama 4",
      contextWindow: 131072,
      maxOutputTokens: maxOutputTokensOf("ollama", "llama4:latest"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "llama3.3:latest": {
      aliases: aliasesOfManifestModel("ollama", "llama3.3:latest"),
      displayName: "Llama 3.3",
      contextWindow: 131072,
      maxOutputTokens: maxOutputTokensOf("ollama", "llama3.3:latest"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: false,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "llama3.2:latest": {
      aliases: aliasesOfManifestModel("ollama", "llama3.2:latest"),
      displayName: "Llama 3.2 Latest",
      contextWindow: 131072,
      maxOutputTokens: maxOutputTokensOf("ollama", "llama3.2:latest"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: false,
      functionCalling: false,
      reasoning: true,
      jsonMode: false,
    },
    "deepseek-r1:70b": {
      aliases: aliasesOfManifestModel("ollama", "deepseek-r1:70b"),
      displayName: "DeepSeek-R1 70B",
      contextWindow: 65536,
      maxOutputTokens: maxOutputTokensOf("ollama", "deepseek-r1:70b"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: false,
      functionCalling: false,
      reasoning: true,
      jsonMode: false,
    },
    "qwen3:72b": {
      aliases: aliasesOfManifestModel("ollama", "qwen3:72b"),
      displayName: "Qwen 3 72B",
      contextWindow: 131072,
      maxOutputTokens: maxOutputTokensOf("ollama", "qwen3:72b"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: false,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "mistral-large:latest": {
      aliases: aliasesOfManifestModel("ollama", "mistral-large:latest"),
      displayName: "Mistral Large (Local)",
      contextWindow: 131072,
      maxOutputTokens: maxOutputTokensOf("ollama", "mistral-large:latest"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: false,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
  },
};
