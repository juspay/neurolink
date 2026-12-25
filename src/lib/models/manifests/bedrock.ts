import type { ProviderModelManifest } from "../../types/index.js";
import {
  aliasesOfManifestModel,
  aliasesOfRegistryModel,
  maxOutputTokensOf,
} from "../../providers/rules/modelFacts.js";

// The capability and limit fields below come from that model's AWS Bedrock
// model card (docs.aws.amazon.com/bedrock/latest/userguide/model-card-*.html):
// the Model Details block for contextWindow and maxOutputTokens, and the
// "Features supported using bedrock-runtime endpoint" table for jsonMode (AWS
// calls it "Structured outputs") and functionCalling ("Client-side tool
// calling"). `reasoning` is true only where the card states "Reasoning:
// Supported"; the card omits the line entirely for models that do not.
//
// `pricingPerMTok` is NOT from the model cards — they link out to
// aws.amazon.com/bedrock/pricing rather than carrying rates. Entries here
// either omit it or carry a rate verified separately, so do not assume the
// card backs a pricing figure.
export const bedrockManifest: ProviderModelManifest = {
  defaultContextWindow: 200000,
  models: {
    "amazon.nova-premier-v1:0": {
      aliases: aliasesOfManifestModel("bedrock", "amazon.nova-premier-v1:0"),
      displayName: "Amazon Nova Premier",
      contextWindow: 1000000,
      maxOutputTokens: maxOutputTokensOf("bedrock", "amazon.nova-premier-v1:0"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: false,
    },
    "amazon.nova-pro-v1:0": {
      aliases: aliasesOfManifestModel("bedrock", "amazon.nova-pro-v1:0"),
      displayName: "Amazon Nova Pro",
      contextWindow: 300000,
      maxOutputTokens: maxOutputTokensOf("bedrock", "amazon.nova-pro-v1:0"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: true,
      functionCalling: true,
      reasoning: false,
      jsonMode: false,
    },
    "amazon.nova-lite-v1:0": {
      aliases: aliasesOfManifestModel("bedrock", "amazon.nova-lite-v1:0"),
      displayName: "Amazon Nova Lite",
      contextWindow: 300000,
      maxOutputTokens: maxOutputTokensOf("bedrock", "amazon.nova-lite-v1:0"),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: true,
      functionCalling: true,
      reasoning: false,
      jsonMode: false,
    },
    // 20251101, not the 20251124 launch date — AWS issues the ID from the
    // model snapshot date. See the model card's Programmatic Access table.
    "anthropic.claude-opus-4-5-20251101-v1:0": {
      aliases: aliasesOfRegistryModel(
        "bedrock",
        "anthropic.claude-opus-4-5-20251101-v1:0",
      ),
      displayName: "Claude 4.5 Opus (Bedrock)",
      contextWindow: 200000,
      maxOutputTokens: maxOutputTokensOf(
        "bedrock",
        "anthropic.claude-opus-4-5-20251101-v1:0",
      ),
      pricingPerMTok: { input: 5, output: 25 },
      vision: true,
      functionCalling: true,
      reasoning: true,
      jsonMode: true,
    },
    "meta.llama4-maverick-17b-instruct-v1:0": {
      aliases: aliasesOfManifestModel(
        "bedrock",
        "meta.llama4-maverick-17b-instruct-v1:0",
      ),
      displayName: "Llama 4 Maverick (Bedrock)",
      contextWindow: 1000000,
      maxOutputTokens: maxOutputTokensOf(
        "bedrock",
        "meta.llama4-maverick-17b-instruct-v1:0",
      ),
      // pricingPerMTok omitted: hasPricing() reports no verified rate
      vision: true,
      functionCalling: true,
      reasoning: false,
      jsonMode: false,
    },
  },
};
