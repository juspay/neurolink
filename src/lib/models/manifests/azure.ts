import type { ProviderModelManifest } from "../../types/index.js";
import {
  aliasesOfRegistryModel,
  maxOutputTokensOf,
} from "../../providers/rules/modelFacts.js";

export const azureManifest: ProviderModelManifest = {
  defaultContextWindow: 128000,
  models: {
    "gpt-5.1": {
      aliases: aliasesOfRegistryModel("azure", "gpt-5.1"),
      displayName: "GPT-5.1 (Azure)",
      contextWindow: 400000,
      maxOutputTokens: maxOutputTokensOf("azure", "gpt-5.1"),
      // learn.microsoft.com, Foundry models sold by Azure: input 272,000.
      maxInputTokens: 272000,
      pricingPerMTok: { input: 0.625, output: 5 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "gpt-5.1-chat": {
      aliases: aliasesOfRegistryModel("azure", "gpt-5.1-chat"),
      displayName: "GPT-5.1 Chat (Azure)",
      contextWindow: 128000,
      maxOutputTokens: maxOutputTokensOf("azure", "gpt-5.1-chat"),
      // learn.microsoft.com, Foundry models sold by Azure: input 111,616.
      maxInputTokens: 111616,
      pricingPerMTok: { input: 0.625, output: 5 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "gpt-5.1-codex": {
      aliases: aliasesOfRegistryModel("azure", "gpt-5.1-codex"),
      displayName: "GPT-5.1 Codex (Azure)",
      contextWindow: 400000,
      maxOutputTokens: maxOutputTokensOf("azure", "gpt-5.1-codex"),
      // learn.microsoft.com, Foundry models sold by Azure: input 272,000.
      maxInputTokens: 272000,
      pricingPerMTok: { input: 1.25, output: 10 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "gpt-5.1-codex-mini": {
      aliases: aliasesOfRegistryModel("azure", "gpt-5.1-codex-mini"),
      displayName: "GPT-5.1 Codex Mini (Azure)",
      contextWindow: 400000,
      maxOutputTokens: maxOutputTokensOf("azure", "gpt-5.1-codex-mini"),
      // learn.microsoft.com, Foundry models sold by Azure: input 272,000.
      maxInputTokens: 272000,
      pricingPerMTok: { input: 1.25, output: 10 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "gpt-5.1-codex-max": {
      aliases: aliasesOfRegistryModel("azure", "gpt-5.1-codex-max"),
      displayName: "GPT-5.1 Codex Max (Azure)",
      contextWindow: 400000,
      maxOutputTokens: maxOutputTokensOf("azure", "gpt-5.1-codex-max"),
      // learn.microsoft.com, Foundry models sold by Azure: input 272,000.
      maxInputTokens: 272000,
      pricingPerMTok: { input: 1.25, output: 10 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "gpt-5-pro": {
      aliases: aliasesOfRegistryModel("azure", "gpt-5-pro"),
      displayName: "GPT-5 Pro (Azure)",
      contextWindow: 256000,
      maxOutputTokens: maxOutputTokensOf("azure", "gpt-5-pro"),
      pricingPerMTok: { input: 1.25, output: 10 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "gpt-5-turbo": {
      aliases: aliasesOfRegistryModel("azure", "gpt-5-turbo"),
      displayName: "GPT-5 Turbo (Azure)",
      contextWindow: 200000,
      maxOutputTokens: maxOutputTokensOf("azure", "gpt-5-turbo"),
      pricingPerMTok: { input: 1.25, output: 10 },
      // Azure publishes no such model (the registry row is deprecated for
      // exactly that reason, modelRegistry.ts ~2550), and vision was
      // deliberately removed from VISION_CAPABILITIES for it — this entry
      // was generated from the registry BEFORE that fix and must not
      // re-advertise a capability an undeployable id cannot have.
      vision: false,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
  },
};
