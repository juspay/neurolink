import type { ProviderModelManifest } from "../../types/index.js";

export const googleAiManifest: ProviderModelManifest = {
  defaultContextWindow: 1048576,
  models: {
    "gemini-2.5-pro": {
      aliases: ["gemini-pro", "google-flagship", "best-analysis"],
      displayName: "Gemini 2.5 Pro",
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      pricingPerMTok: { input: 1.25, output: 10 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    // The default Gemini model (gemini.json defaultModel). Limits from the
    // Google AI models API and price from ai.google.dev pricing, 2026-11-30
    // (the introductory paid-tier rate, through 2026-12-31).
    "gemini-3.8-flash": {
      aliases: ["gemini-flash", "google-fast", "best-value"],
      displayName: "Gemini 3.8 Flash",
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      pricingPerMTok: { input: 0.75, output: 3.75 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "gemini-2.5-flash": {
      aliases: [],
      displayName: "Gemini 2.5 Flash",
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      pricingPerMTok: { input: 0.3, output: 2.5 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
  },
};
