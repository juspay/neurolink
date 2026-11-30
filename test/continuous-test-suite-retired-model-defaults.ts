#!/usr/bin/env tsx
import "dotenv/config";

/**
 * Continuous Test Suite — retired/stale model runtime defaults
 *
 * Several silent runtime defaults (RAGAS/guardrails judge models, the
 * LiteLLM and OpenAI provider defaults, health-check "try this instead"
 * recommendations, and static model-suggestion/fallback lists) pointed at
 * models that are either hard-retired (Google's gemini-1.5-pro/flash:
 * "SHUT DOWN. Returns 404." per `src/lib/constants/enums.ts`, and
 * Anthropic's claude-3-haiku, retired from the Anthropic API) or stale
 * (OpenAI's gpt-4o / gpt-4o-mini, superseded per the model-currency map).
 * A caller who never sets the relevant env var, or who hits a "model not
 * found" error and follows the SDK's own suggestion, would be handed a
 * model that 404s or is materially out of date.
 *
 * This is a static source-text guard rather than a live-call test: every
 * fix here is a string-literal default, the fix is "use a different
 * literal," and asserting on the literal in situ is exact, offline, and
 * immune to provider flakiness/API-key availability. It intentionally does
 * NOT touch `constants/tokens.ts`, `constants/contextWindows.ts`,
 * `utils/pricing.ts` (capability/limit/pricing tables keyed by model id,
 * not defaults) or `adapters/providerImageAdapter.ts` (vision-capability
 * allowlist) — those legitimately still list retired ids as table keys.
 *
 * Source: src/lib/evaluation/EvaluatorFactory.ts,
 *         src/lib/evaluation/ragasEvaluator.ts,
 *         src/lib/evaluation/EvaluatorRegistry.ts,
 *         src/lib/middleware/utils/guardrailsUtils.ts,
 *         src/lib/workflow/workflows/multiJudgeWorkflow.ts,
 *         src/lib/providers/litellm/client.ts,
 *         src/lib/providers/openAI/client.ts,
 *         src/lib/providers/openRouter/client.ts,
 *         src/lib/providers/googleVertex/client.ts,
 *         src/lib/providers/nvidiaNim/client.ts,
 *         src/lib/factories/providerDescriptors.ts,
 *         src/lib/factories/providerRegistry.ts,
 *         src/lib/utils/modelChoices.ts,
 *         src/lib/utils/providerHealth.ts (recommendation lists AND the
 *         standalone getConfiguredLiteLLMModel() availability-probe guess)
 *
 * Run: npx tsx test/continuous-test-suite-retired-model-defaults.ts
 *      pnpm run test:retired-model-defaults
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { defineSuite, assert } from "./helpers/harness.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC = path.join(__dirname, "..", "src", "lib");

const { test, runSuite } = defineSuite("Retired Model Defaults Regression", {
  offline: true,
});

function read(relPath: string): string {
  return fs.readFileSync(path.join(SRC, relPath), "utf8");
}

await test("RAGAS evaluator presets no longer default to retired gemini-1.5-flash", async () => {
  const content = read("evaluation/EvaluatorFactory.ts");
  assert(
    !content.includes("gemini-1.5-flash"),
    "EvaluatorFactory.ts must not reference retired gemini-1.5-flash (SHUT DOWN, returns 404) in any preset",
  );
  const currentCount = (content.match(/getDefaultGeminiModel\(\)/g) ?? [])
    .length;
  assert(
    currentCount >= 3,
    `expected the default/lenient/fast presets to all default to the shared Gemini default (getDefaultGeminiModel()), found ${currentCount} occurrences`,
  );
});

await test("RAGASEvaluator class constructor default is not retired gemini-1.5-flash", async () => {
  const content = read("evaluation/ragasEvaluator.ts");
  assert(
    !content.includes("gemini-1.5-flash"),
    "ragasEvaluator.ts must not default evaluationModel to retired gemini-1.5-flash",
  );
  assert(
    content.includes("getDefaultGeminiModel()"),
    "ragasEvaluator.ts must default evaluationModel to the shared Gemini default",
  );
});

await test("EvaluatorRegistry RAGAS metadata default is not retired gemini-1.5-flash", async () => {
  const content = read("evaluation/EvaluatorRegistry.ts");
  assert(
    !content.includes("gemini-1.5-flash"),
    "EvaluatorRegistry.ts must not advertise retired gemini-1.5-flash as the RAGAS evaluator's defaultModel",
  );
  assert(
    content.includes("defaultModel: getDefaultGeminiModel()"),
    "EvaluatorRegistry.ts must advertise the shared Gemini default as the RAGAS evaluator's defaultModel",
  );
});

await test("Guardrails precall evaluation default is not retired gemini-1.5-flash", async () => {
  const content = read("middleware/utils/guardrailsUtils.ts");
  assert(
    !content.includes("gemini-1.5-flash"),
    "guardrailsUtils.ts must not default performPrecallEvaluation's model to retired gemini-1.5-flash",
  );
  assert(
    content.includes("config.evaluationModel || getDefaultGeminiModel()"),
    "guardrailsUtils.ts must default performPrecallEvaluation's model to the shared Gemini default",
  );
});

await test("Multi-judge workflow ensemble no longer includes retired gemini-1.5-flash", async () => {
  const content = read("workflow/workflows/multiJudgeWorkflow.ts");
  assert(
    !content.includes("gemini-1.5-flash"),
    "multiJudgeWorkflow.ts must not add retired gemini-1.5-flash as an ensemble judge/model",
  );
  assert(
    content.includes('model: "gemini-3.5-flash"'),
    "multiJudgeWorkflow.ts must use a current Gemini model, distinct from the base slot's, for the slot it previously pinned to gemini-1.5-flash",
  );
});

await test("Workflow presets no longer pin retired models", async () => {
  const retired: Array<[string, string]> = [
    ["gemini-2.0-flash", "shut down 2026-06-01"],
    ["claude-3-5-sonnet", "retired from the Claude API"],
    ["claude-3-haiku", "retired 2026-04-20"],
    ["gpt-3.5-turbo", "shut down 2026-10-23"],
  ];
  for (const file of [
    "adaptiveWorkflow.ts",
    "consensusWorkflow.ts",
    "fallbackWorkflow.ts",
    "multiJudgeWorkflow.ts",
  ]) {
    const content = read(`workflow/workflows/${file}`);
    for (const [model, why] of retired) {
      assert(
        !content.includes(model),
        `${file} must not pin ${model} (${why})`,
      );
    }
  }
});

await test("LiteLLM provider default and fallback list are current, not stale/retired", async () => {
  const content = read("providers/litellm/client.ts");
  assert(
    /const FALLBACK_LITELLM_MODEL = "openai\/gpt-5\.4-mini";/.test(content),
    "litellm/client.ts FALLBACK_LITELLM_MODEL must be openai/gpt-5.4-mini (was stale openai/gpt-4o-mini)",
  );
  assert(
    !content.includes('"openai/gpt-4o-mini"'),
    "litellm/client.ts must not contain the stale openai/gpt-4o-mini literal anywhere",
  );
  assert(
    !content.includes('"openai/gpt-4o"'),
    "litellm/client.ts getFallbackModels() must not offer stale openai/gpt-4o",
  );
  assert(
    content.includes('"openai/gpt-5.4"'),
    "litellm/client.ts getFallbackModels() must offer current openai/gpt-5.4",
  );
  assert(
    !content.includes('"anthropic/claude-3-haiku"'),
    "litellm/client.ts getFallbackModels() must not offer retired anthropic/claude-3-haiku",
  );
  assert(
    content.includes('"anthropic/claude-haiku-4-5-20251001"'),
    "litellm/client.ts getFallbackModels() must offer current anthropic/claude-haiku-4-5-20251001",
  );
});

await test("OpenAI provider default is not stale gpt-4o", async () => {
  const content = read("providers/openAI/client.ts");
  assert(
    /getProviderModel\("OPENAI_MODEL", "gpt-5\.4"\)/.test(content),
    'openAI/client.ts getOpenAIModel() must default to "gpt-5.4" (was stale "gpt-4o")',
  );
});

await test("OpenRouter fallback model list no longer offers retired google/gemini-1.5-pro", async () => {
  const content = read("providers/openRouter/client.ts");
  assert(
    !content.includes('"google/gemini-1.5-pro"'),
    "openRouter/client.ts hardcoded fallback list must not offer retired google/gemini-1.5-pro",
  );
  assert(
    content.includes('"google/gemini-2.5-pro"'),
    "openRouter/client.ts hardcoded fallback list must offer current google/gemini-2.5-pro",
  );
});

await test("Vertex 'model not available' suggestions drop retired gemini-1.5 ids", async () => {
  const content = read("providers/googleVertex/client.ts");
  assert(
    !content.includes("gemini-1.5-pro") &&
      !content.includes("gemini-1.5-flash"),
    "googleVertex/client.ts getModelSuggestions() must not suggest retired gemini-1.5-pro/flash to a caller recovering from a model-not-found error",
  );
});

await test("CLI model choice lists drop retired gemini-1.5 entries", async () => {
  const content = read("utils/modelChoices.ts");
  assert(
    !content.includes("GoogleAIModels.GEMINI_1_5_PRO") &&
      !content.includes("GoogleAIModels.GEMINI_1_5_FLASH"),
    "modelChoices.ts GOOGLE_AI TOP_MODELS_CONFIG must not list retired GEMINI_1_5_PRO/GEMINI_1_5_FLASH",
  );
  assert(
    !content.includes("VertexModels.GEMINI_1_5_PRO"),
    "modelChoices.ts VERTEX TOP_MODELS_CONFIG must not list retired GEMINI_1_5_PRO",
  );
});

await test("Provider health checks recommend current models, not retired gemini-1.5 ids", async () => {
  // The health-check model lists live in discovery.json healthCheckModels.
  const content =
    read("utils/providerHealth.ts") + read("providers/rules/discovery.json");
  assert(
    !content.includes("GEMINI_1_5_PRO") &&
      !content.includes("GEMINI_1_5_FLASH"),
    "providerHealth.ts and discovery.json healthCheckModels must not recommend retired GEMINI_1_5_PRO/GEMINI_1_5_FLASH for GOOGLE_AI or VERTEX",
  );
  assert(
    !content.includes("gemini-1.5-pro") &&
      !content.includes("gemini-1.5-flash"),
    "providerHealth.ts VERTEX dual-architecture health text must not list retired gemini-1.5-pro/gemini-1.5-flash",
  );
});

await test("Provider health LiteLLM recommendations are current, not stale/retired", async () => {
  // The LiteLLM list lives in discovery.json healthCheckModels.litellm.
  const content =
    read("utils/providerHealth.ts") + read("providers/rules/discovery.json");
  assert(
    !content.includes('"openai/gpt-4o-mini"'),
    "providerHealth.ts LITELLM case must not recommend stale openai/gpt-4o-mini",
  );
  assert(
    !content.includes('"anthropic/claude-3-haiku"'),
    "providerHealth.ts LITELLM case must not recommend retired anthropic/claude-3-haiku",
  );
  assert(
    content.includes('"openai/gpt-5.4-mini"') &&
      content.includes('"anthropic/claude-haiku-4-5-20251001"'),
    "providerHealth.ts LITELLM case must recommend openai/gpt-5.4-mini and anthropic/claude-haiku-4-5-20251001",
  );
});

await test("Provider health LiteLLM availability probe default is not stale gpt-4o-mini", async () => {
  const content = read("utils/providerHealth.ts");
  assert(
    /getConfiguredLiteLLMModel\(\): string \{\s*return process\.env\.LITELLM_MODEL \|\| "openai\/gpt-5\.4-mini";/.test(
      content,
    ),
    "providerHealth.ts getConfiguredLiteLLMModel() must guess openai/gpt-5.4-mini, not stale openai/gpt-4o-mini, when LITELLM_MODEL is unset",
  );
});

await test("NVIDIA NIM default and model picker do not offer the models NVIDIA retired", async () => {
  // NVIDIA answers HTTP 410 for these ("has reached its end of life on
  // 2026-08-26"), so a default or a "Recommended" pick naming one fails every
  // call that omits `model`. The NvidiaNimModels members and the pricing and
  // context-window rows stay (callers compile against them); only defaults and
  // picker entries are checked.
  const retired = [
    "meta/llama-3.3-70b-instruct",
    "meta/llama-3.1-70b-instruct",
    "nvidia/llama-3.3-nemotron-super-49b-v1",
    "mistralai/mixtral-8x22b-instruct-v0.1",
    "LLAMA_3_3_70B_INSTRUCT",
    "LLAMA_3_1_70B_INSTRUCT",
    "NEMOTRON_SUPER_49B",
    "MIXTRAL_8X22B_INSTRUCT",
  ];
  const mentionsRetired = (text: string): boolean =>
    retired.some((id) => text.includes(id));

  const enums = read("constants/enums.ts");
  const nimEnum = enums.slice(enums.indexOf("export enum NvidiaNimModels"));
  const gptOss20b = /^\s*GPT_OSS_20B = "([^"]+)"/m.exec(nimEnum)?.[1];
  const descriptors = JSON.parse(read("providers/rules/descriptors.json")) as {
    descriptors: Array<{ name: string; defaultModel?: string }>;
  };
  const nimDefault = descriptors.descriptors.find(
    (entry) => entry.name === "nvidia-nim",
  )?.defaultModel;
  assert(
    gptOss20b !== undefined && nimDefault === gptOss20b,
    "descriptors.json nvidia-nim defaultModel must be NvidiaNimModels.GPT_OSS_20B's id",
  );

  const registry = read("factories/providerRegistry.ts");
  const registryDefault =
    /process\.env\.NVIDIA_NIM_MODEL \|\|[\s\S]*?(NvidiaNimModels\.\w+)/.exec(
      registry,
    )?.[1];
  assert(
    registryDefault === "NvidiaNimModels.GPT_OSS_20B",
    "providerRegistry.ts must fall back to NvidiaNimModels.GPT_OSS_20B when NVIDIA_NIM_MODEL is unset",
  );

  const client = read("providers/nvidiaNim/client.ts");
  const clientDefault =
    /getProviderModel\(\s*"NVIDIA_NIM_MODEL",[\s\S]*?(NvidiaNimModels\.\w+),/.exec(
      client,
    )?.[1];
  assert(
    clientDefault === "NvidiaNimModels.GPT_OSS_20B",
    "nvidiaNim/client.ts getDefaultNimModel() must fall back to NvidiaNimModels.GPT_OSS_20B",
  );

  const choices = read("utils/modelChoices.ts");
  assert(
    /\[AIProviderName\.NVIDIA_NIM\]: NvidiaNimModels\.GPT_OSS_20B,/.test(
      choices,
    ),
    "modelChoices.ts default model for NVIDIA_NIM must be NvidiaNimModels.GPT_OSS_20B",
  );
  const picker = /\[AIProviderName\.NVIDIA_NIM\]: \[([\s\S]*?)\n {2}\],/.exec(
    choices,
  )?.[1];
  assert(
    picker !== undefined && picker.includes("NvidiaNimModels.GPT_OSS_20B"),
    "modelChoices.ts NVIDIA_NIM picker must list gpt-oss-20b, the default",
  );
  assert(
    picker !== undefined && !mentionsRetired(picker),
    "modelChoices.ts NVIDIA_NIM picker must not offer a model NVIDIA retired",
  );
});

await test("The Gemini default is written once, in gemini.json, and is not gemini-2.5-flash", async () => {
  const gemini = JSON.parse(read("providers/rules/gemini.json")) as {
    defaultModel?: string;
  };
  assert(
    gemini.defaultModel === "gemini-3.8-flash",
    `gemini.json defaultModel must be gemini-3.8-flash, found ${String(gemini.defaultModel)}`,
  );
  const descriptors = JSON.parse(read("providers/rules/descriptors.json")) as {
    descriptors: Array<{
      name: string;
      defaultModel?: string;
      defaultModelFrom?: string;
    }>;
  };
  const googleAi = descriptors.descriptors.find(
    (entry) => entry.name === "google-ai",
  );
  assert(
    googleAi?.defaultModelFrom === "gemini" &&
      googleAi.defaultModel === undefined,
    "descriptors.json google-ai must take its default from gemini.json (defaultModelFrom: gemini)",
  );
  // Every place that used to repeat the Gemini default as a literal.
  for (const file of [
    "providers/googleAiStudio/client.ts",
    "providers/googleVertex/client.ts",
    "core/modelConfiguration.ts",
    "core/evaluation.ts",
    "core/redisConversationMemoryManager.ts",
    "config/conversationMemory.ts",
    "context/contextCompactor.ts",
    "context/fileSummarizationService.ts",
    "routing/requestRouter.ts",
    "utils/modelChoices.ts",
    "evaluation/EvaluatorFactory.ts",
    "evaluation/EvaluatorRegistry.ts",
    "evaluation/ragasEvaluator.ts",
    "middleware/utils/guardrailsUtils.ts",
    "workflow/workflows/multiJudgeWorkflow.ts",
  ]) {
    // Code only: a JSDoc example may name the model.
    const content = read(file)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    // Workflow ensembles pin their models on purpose; only the old default
    // is checked there.
    assert(
      file.startsWith("workflow/") || !/"gemini-3\.8-flash"/.test(content),
      `${file} must read the Gemini default from gemini.json, not repeat "gemini-3.8-flash"`,
    );
    assert(
      !/(?:\|\||\?\?|FAST:|[mM]odel:)\s*"gemini-2\.5-flash"/.test(content),
      `${file} must not default to "gemini-2.5-flash"`,
    );
  }
});

await test("Model pickers and health checks drop the retired gemini-2.0-flash", async () => {
  for (const file of ["utils/modelChoices.ts", "utils/providerHealth.ts"]) {
    const content = read(file);
    assert(
      !/(?:GoogleAIModels|VertexModels)\.GEMINI_2_0_FLASH/.test(content),
      `${file} must not offer gemini-2.0-flash (returns 404 on Google AI Studio and Vertex)`,
    );
  }
});

await runSuite();
