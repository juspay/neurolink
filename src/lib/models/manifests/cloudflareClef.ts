import type { ProviderModelManifest } from "../../types/index.js";
import { aliasesOfManifestModel } from "../../providers/rules/modelFacts.js";

/**
 * Cloudflare Clef on Workers AI — the `decide` inference type, not text
 * generation, and not the Workers AI text models of the `cloudflare` provider.
 *
 * `contextWindow` is the window Cloudflare's own error messages print: 65,536
 * tokens for `clef` (the figure its model page documents) and 24,576 for
 * `clef-flash`, which printed 65,536 on 2026-10-04 and 24,576 by 2026-10-20.
 * The Workers AI endpoint ignored state text past about 2,048 tokens until
 * 2026-10-04 and read far more on 2026-10-07 (hosted service or model:
 * unknown), so NeuroLink enforces the limit on the descriptor's
 * `decisionLimits`, not this. `vision` describes `generate()`
 * input, which this provider does not serve; its image input is
 * `DecisionRequest.images`.
 *
 * `maxOutputTokens` is required by the manifest type but has no honest value
 * for a model that emits no text, so a small non-zero figure is used.
 */
export const cloudflareClefManifest: ProviderModelManifest = {
  defaultContextWindow: 65_536,
  models: {
    _default: {
      aliases: [],
      contextWindow: 65_536,
      maxOutputTokens: 256,
      vision: false,
      functionCalling: false,
    },
    clef: {
      aliases: aliasesOfManifestModel("cloudflare-clef", "clef"),
      displayName: "Cloudflare Clef (27B)",
      contextWindow: 65_536,
      maxOutputTokens: 256,
      vision: false,
      functionCalling: false,
    },
    "clef-flash": {
      aliases: aliasesOfManifestModel("cloudflare-clef", "clef-flash"),
      displayName: "Cloudflare Clef-flash (9B)",
      contextWindow: 24_576,
      maxOutputTokens: 256,
      vision: false,
      functionCalling: false,
    },
  },
};
