/**
 * Exercise the installed ESLint CLI and the repository's real plugin config.
 * Existing source paths keep stdin fixtures inside the TypeScript project.
 * No fixture is written to the source tree.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import * as path from "node:path";
import type { ESLint } from "eslint";
import { assert, defineSuite } from "./helpers/harness.js";

const { test, runSuite } = defineSuite("Provider comparison lint", {
  offline: true,
});
const require = createRequire(import.meta.url);
const cli = path.join(
  path.dirname(require.resolve("eslint/package.json")),
  "bin/eslint.js",
);
const ruleId = "neurolink/no-provider-name-comparisons";

function lint(filePath: string, lines: string[]) {
  const result = spawnSync(
    process.execPath,
    [cli, "--stdin", "--stdin-filename", filePath, "--format", "json"],
    {
      input: `${lines.join("\n")}\n`,
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  if (result.error) {
    throw result.error;
  }
  assert(
    result.status === 0 || result.status === 1,
    `ESLint failed for ${filePath}: ${result.stderr}`,
  );
  const results: ESLint.LintResult[] = JSON.parse(result.stdout);
  assert(results.length === 1, `Expected one lint result for ${filePath}`);
  const messages = results[0].messages;
  for (const message of messages) {
    assert(
      !message.fatal && message.ruleId !== null,
      `Unlinted fixture ${filePath}: ${message.message}`,
    );
  }
  const violations = messages.filter((message) => message.ruleId === ruleId);
  assert(
    violations.every((message) => message.severity === 2),
    `Expected error severity for ${filePath}`,
  );
  return violations.map((message) => message.line);
}

await test("shared SDK code rejects provider comparisons", async () => {
  const lines = [
    'provider === "openai";',
    '"anthropic" !== selected;',
    'name == "google-ai";',
    '"bedrock" != name;',
    "provider === AIProviderName.VERTEX;",
    "AIProviderName.AZURE !== provider;",
    'switch (provider) { case "ollama": break; }',
    "switch (name) { case AIProviderName.GROQ: break; }",
    '["openai", AIProviderName.ANTHROPIC].includes(provider);',
    '(["vertex"] as const).includes(name);',
    'provider.toLowerCase().includes("bedrock");',
    'config.provider.startsWith("openai");',
    'providerName.endsWith("azure");',
    "/^(?:vertex|bedrock)$/i.test(provider);",
    "provider.match(/^anthropic$/);",
    'provider === ("openai" as const);',
    "provider === `openrouter`;",
    'provider === AIProviderName["OPENAI"];',
    'provider === "a2agent";',
  ];
  const actual = lint("src/lib/core/factory.ts", lines);
  const expected = lines.flatMap((_, index) =>
    index === 8 ? [index + 1, index + 1] : [index + 1],
  );
  assert(
    actual.join(",") === expected.join(","),
    `Unexpected comparison diagnostics on lines ${actual.join(",")}`,
  );
});

await test("sentinels, runtime identity and other domains pass", async () => {
  const actual = lint("src/lib/core/factory.ts", [
    'provider === "auto";',
    "provider !== AIProviderName.AUTO;",
    'provider === "unknown";',
    "provider === fallback.provider;",
    "configuredProviders.includes(provider);",
    "[first, second].includes(provider);",
    'switch (kind) { case "generate": break; default: break; }',
    'message.includes("cloudflare");',
    'model.startsWith("openai");',
    "/anthropic/.test(error.message);",
    'const mapping = { provider: "openai" };',
    "const defaultProvider = AIProviderName.OPENAI;",
    'provider === "openai-realtime";',
    'provider === "gemini-live";',
    'provider === "codex";',
    "provider === `custom-${suffix}`;",
  ]);
  assert(actual.length === 0, `Unexpected diagnostics on lines ${actual}`);
});

await test("provider and adapter dialects are exempt", async () => {
  for (const file of [
    "src/lib/providers/sagemaker/detection.ts",
    "src/lib/adapters/video/videoAnalyzer.ts",
  ]) {
    const actual = lint(file, [
      'provider === "anthropic";',
      "provider !== AIProviderName.OPENAI;",
      '["vertex"].includes(provider);',
    ]);
    assert(actual.length === 0, `Unexpected dialect diagnostic in ${file}`);
  }
});

await test("CLI and files with exceptions remain covered", async () => {
  for (const file of [
    "src/cli/commands/auth.ts",
    "src/lib/factories/providerFactory.ts",
  ]) {
    const actual = lint(file, ['provider === "anthropic";']);
    assert(
      actual.length === 1 && actual[0] === 1,
      `Expected a new comparison to fail in ${file}`,
    );
  }
});

await test("an allow-list entry exempts only its own line and provider", async () => {
  // providerFactory.ts:199:vertex is allow-listed in eslint.config.js.
  const filler = Array.from({ length: 198 }, () => "// filler");
  const allowed = lint("src/lib/factories/providerFactory.ts", [
    ...filler,
    'provider === "vertex";',
  ]);
  assert(allowed.length === 0, "the allow-listed comparison was reported");
  const otherProvider = lint("src/lib/factories/providerFactory.ts", [
    ...filler,
    'provider === "anthropic";',
  ]);
  assert(
    otherProvider.length === 1 && otherProvider[0] === 199,
    "a different provider on the allowed line was not reported",
  );
  const otherLine = lint("src/lib/factories/providerFactory.ts", [
    ...filler,
    "// shifted",
    'provider === "vertex";',
  ]);
  assert(
    otherLine.length === 1 && otherLine[0] === 200,
    "the allowed provider on another line was not reported",
  );
});

await runSuite();
