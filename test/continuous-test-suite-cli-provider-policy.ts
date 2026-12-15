#!/usr/bin/env tsx
/** Built CLI provider dispatch with isolated homes and scripted prompt answers. */
import "./helpers/credentialFreeEnv.js";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { assert, defineSuite, tempDir } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh({ entrypoints: ["dist/cli/index.js", "dist/index.js"] });
const { test, runSuite } = defineSuite("CLI provider policy", {
  offline: true,
});
const cli = resolve("dist/cli/index.js");

function environment(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GROK_HOME: join(home, ".grok"),
    NO_COLOR: "1",
    NEUROLINK_DOTENV: "0",
    DOTENV_CONFIG_PATH: "/dev/null",
    NEUROLINK_SKIP_MCP: "true",
    NEUROLINK_TRUST_MCP_CONFIG: "0",
    NEUROLINK_PROXY_IGNORE_LAUNCHD: "1",
    NEUROLINK_PROXY_SHARE_LISTENER: "off",
    NEUROLINK_PROXY_AUTO_UPDATE: "off",
  };
}

function invoke(
  args: string[],
  home = tempDir("nl-cli-policy-"),
  extra: Record<string, string> = {},
  preload?: string,
): string {
  const flags = preload
    ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`]
    : [];
  const result = spawnSync(process.execPath, [...flags, cli, ...args], {
    cwd: home,
    env: { ...environment(home), ...extra },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 45_000,
    killSignal: "SIGKILL",
  });
  assert(result.status === 0, `${args.join(" ")} did not exit successfully`);
  return result.stdout + result.stderr;
}

// Positional native subcommands bypass the wizard dispatcher under test.
for (const [id, banner] of [
  ["google-ai", "Google AI Studio setup incomplete"],
  ["openai", "OpenAI setup incomplete"],
  ["anthropic", "Anthropic setup incomplete"],
  ["azure", "Azure OpenAI setup incomplete"],
  ["bedrock", "Checking for existing AWS Bedrock configuration"],
  ["vertex", "Checking environment"],
  ["huggingface", "Hugging Face is properly configured"],
  ["mistral", "Mistral AI is properly configured"],
  ["openrouter", "OpenRouter Setup"],
] as const) {
  await test(`setup delegates ${id} and completes`, async () => {
    const output = invoke(["setup", "--provider", id, "--check"], undefined, {
      HUGGINGFACE_API_KEY: `hf_${"a".repeat(30)}`,
      MISTRAL_API_KEY: `sk-${"a".repeat(30)}`,
    });
    assert(output.includes(banner), `wrong setup handler for ${id}`);
    assert(output.includes(`--provider ${id}`), `missing completion for ${id}`);
    assert(!output.includes("Setup steps:"), `generic setup used for ${id}`);
  });
}

for (const [id, variable] of [
  ["groq", "GROQ_API_KEY"],
  ["ollama", "OLLAMA_BASE_URL"],
] as const) {
  await test(`setup prints the generic guide for ${id}`, async () => {
    const output = invoke(["setup", "--provider", id, "--non-interactive"]);
    assert(output.includes("Setup steps:"), `missing generic guide for ${id}`);
    assert(output.includes(`export ${variable}=`), `wrong variable for ${id}`);
    assert(output.includes(`--provider ${id}`), `wrong test command for ${id}`);
  });
}

for (const working of ["anthropic", "huggingface", "openai"]) {
  await test(`setup status suggestions with ${working} working`, async () => {
    const sdk = pathToFileURL(resolve("dist/index.js")).href;
    const output = invoke(
      ["setup", "--status"],
      undefined,
      {},
      `import { NeuroLink } from ${JSON.stringify(sdk)};
       NeuroLink.prototype.getProviderStatus = async () => [{
         provider: ${JSON.stringify(working)}, configured: true, status: "working"
       }];`,
    );
    assert(output.includes("1 provider(s) working"), "status fixture missing");
    assert(
      output.includes("Add Anthropic for better analysis") ===
        (working !== "anthropic"),
      "incorrect Anthropic suggestion",
    );
    assert(
      output.includes("Try Hugging Face for free open source models") ===
        (working !== "huggingface"),
      "incorrect Hugging Face suggestion",
    );
  });
}

await test("config init uses its own nine provider handlers", async () => {
  const home = tempDir("nl-config-policy-");
  const expected = {
    openai: "OpenAI API Key (sk-...):",
    bedrock: "AWS Region:",
    vertex: "Google Cloud Project ID:",
    anthropic: "Anthropic API Key:",
    azure: "Azure OpenAI API Key:",
    "google-ai": "Google AI API Key:",
    huggingface: "Hugging Face API Key:",
    ollama: "Ollama base URL:",
    mistral: "Mistral AI API Key:",
  };
  // Use the first question as the saved model so a swapped handler is visible.
  const output = invoke(
    ["config", "init"],
    home,
    {},
    `import inquirer from ${JSON.stringify(import.meta.resolve("inquirer"))};
     inquirer.prompt = async (questions) => {
       const first = questions[0];
       if (first.name === "defaultProvider") {
         return { defaultProvider: "auto", outputFormat: "text", temperature: 0.7,
           enableAnalyticsByDefault: false, enableEvaluationByDefault: false,
           setupProviders: true };
       }
       if (first.name === "selectedProviders") {
         return { selectedProviders: first.choices.map((choice) => choice.value) };
       }
       if (first.name === "authMethod") return { authMethod: "env" };
       return { model: first.message };
     };`,
  );
  assert(output.includes("Configuration saved"), "config wizard did not save");
  const saved = JSON.parse(
    readFileSync(join(home, ".neurolink", "config.json"), "utf8"),
  );
  for (const [id, question] of Object.entries(expected)) {
    assert(
      saved.providers[id]?.model === question,
      `wrong config handler: ${id}`,
    );
  }
  assert(!saved.providers.openrouter, "OpenRouter leaked into config init");
});

for (const [provider, flags, resolved, defaults, warns] of [
  ["anthropic-subscription", [], "anthropic", true, false],
  [
    "anthropic-subscription",
    ["--subscriptionTier", "pro"],
    "anthropic",
    false,
    true,
  ],
  ["anthropic", [], "anthropic", false, false],
  ["anthropic", ["--authMethod", "oauth"], "anthropic", true, false],
  ["openai", ["--authMethod", "oauth"], "openai", true, false],
  ["auto", [], "auto", false, false],
] as const) {
  await test(`stream ${provider} ${flags.join(" ")}`, async () => {
    const output = invoke([
      "stream",
      "probe",
      "--provider",
      provider,
      "--dryRun",
      "--enableAnalytics",
      ...flags,
    ]);
    assert(
      output.includes(`Provider: ${resolved} (`),
      "wrong resolved provider",
    );
    assert(
      output.includes("Subscription tier not specified") === defaults,
      "incorrect subscription default",
    );
    assert(
      output.includes("typically uses OAuth authentication") === warns,
      "incorrect subscription warning",
    );
  });
}

await test("proxy start writes the Grok catalog and reasoning policy", async () => {
  const home = tempDir("nl-grok-policy-");
  mkdirSync(join(home, ".grok"));
  const config = join(home, "proxy-config.yaml");
  const rows = [
    ["via-anthropic", "anthropic", "gpt-4o", "messages", false],
    ["via-claude", " Claude ", "gemini-2.5-pro", "messages", false],
    ["via-openai", "OPENAI", "claude-opus-4-6", "chat_completions", true],
    ["via-vertex", "vertex", "claude-sonnet-4-6", "chat_completions", true],
    ["via-google", "google", "claude-opus-5", "chat_completions", true],
    ["via-studio", "google-ai", "claude-sonnet-5-5", "chat_completions", true],
    ["via-gemini", "gemini", "claude-haiku-4-5", "chat_completions", false],
    ["fallback-claude", "other", "claude-opus-4-6-20260101", "messages", false],
    ["fallback-gemini", "other", "gemini-2.5-pro", "chat_completions", false],
    ["fallback-default", "other", "Claude-opus-5", "chat_completions", false],
    ["Grok-visible", "other", "gpt-4o", "chat_completions", false],
  ] as const;
  const mappings = rows.map(([from, provider, to]) => ({ from, provider, to }));
  writeFileSync(
    config,
    JSON.stringify({
      routing: {
        "model-mappings": [
          ...mappings,
          { from: "grok-hidden", provider: "anthropic", to: "claude-opus-5" },
        ],
      },
    }),
  );
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  await new Promise<void>((done) => listener.close(() => done()));
  if (!address || typeof address === "string") {
    throw new Error("No loopback port available");
  }
  const child = spawn(
    process.execPath,
    [
      cli,
      "proxy",
      "start",
      "--port",
      String(address.port),
      "--config",
      config,
      "--quiet",
    ],
    { cwd: home, env: environment(home), stdio: "ignore" },
  );
  const closed = once(child, "close");
  try {
    const file = join(home, ".grok", "config.toml");
    const deadline = Date.now() + 60_000;
    while (
      !existsSync(file) &&
      child.exitCode === null &&
      Date.now() < deadline
    ) {
      await delay(100);
    }
    assert(existsSync(file), "proxy did not configure Grok");
    const toml = readFileSync(file, "utf8");
    assert(!toml.includes("[model.grok-hidden]"), "built-in Grok id remapped");
    const blocks = toml.split(/(?=^\[model\.)/m);
    for (const [id, , , backend, reasoning] of rows) {
      const block = blocks.find((part) => part.startsWith(`[model.${id}]`));
      if (!block) {
        throw new Error(`missing Grok model ${id}`);
      }
      assert(
        block.includes(`api_backend = "${backend}"`),
        `wrong backend: ${id}`,
      );
      assert(
        block.includes("supports_reasoning_effort = false") === !reasoning,
        `wrong reasoning policy: ${id}`,
      );
      assert(
        block.includes('"anthropic-version"') === (backend === "messages"),
        `wrong headers: ${id}`,
      );
    }
    const gemini = blocks.find((part) =>
      part.startsWith('[model."gemini-2.5-pro"]'),
    );
    assert(
      !!gemini?.includes('api_backend = "chat_completions"'),
      "wrong Gemini backend",
    );
    const claude = blocks.find((part) =>
      part.startsWith("[model.claude-sonnet-4-6]"),
    );
    assert(
      !!claude?.includes('api_backend = "messages"'),
      "wrong Claude backend",
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }
});

await runSuite();
