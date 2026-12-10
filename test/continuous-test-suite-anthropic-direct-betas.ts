#!/usr/bin/env tsx

/**
 * Continuous Test Suite — beta headers on direct Anthropic API-key traffic.
 * Offline: reads the header set from the built package's `getAuthHeaders()`;
 * no request is made.
 *
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-anthropic-direct-betas.ts
 */

import { AIProviderFactory } from "../dist/index.js";
import { defineSuite, assert } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh();

const { test, runSuite } = defineSuite(
  "Anthropic direct API-key beta headers",
  {
    offline: true,
  },
);

const SUBSCRIPTION_BETA = "claude-code-20250219";
const STREAMING_BETA = "fine-grained-tool-streaming-2025-05-14";
const MODEL = "claude-sonnet-5-5";

type HeaderSource = { getAuthHeaders: () => Record<string, string> };

function hasAuthHeaders(value: unknown): value is HeaderSource {
  return (
    typeof value === "object" &&
    value !== null &&
    "getAuthHeaders" in value &&
    typeof value.getAuthHeaders === "function"
  );
}

/** The `anthropic-beta` list a provider built with `credentials` would send. */
async function betasFor(credentials: {
  apiKey: string;
  baseURL?: string;
}): Promise<string[]> {
  // Clear ambient settings that would switch the provider off the plain-key path.
  const saved: Record<string, string | undefined> = {};
  for (const name of [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_AUTH_METHOD",
  ]) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  try {
    const provider: unknown = await AIProviderFactory.createProvider(
      "anthropic",
      MODEL,
      false,
      undefined,
      undefined,
      { anthropic: credentials },
    );
    if (!hasAuthHeaders(provider)) {
      assert(false, "the Anthropic provider exposes getAuthHeaders()");
      return [];
    }
    const header = provider.getAuthHeaders()["anthropic-beta"] ?? "";
    return header
      .split(",")
      .map((beta) => beta.trim())
      .filter(Boolean);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value !== undefined) {
        process.env[name] = value;
      }
    }
  }
}

await test("a plain API key with no base URL does not send the subscription beta", async () => {
  const betas = await betasFor({ apiKey: "sk-ant-api03-offline-test-key" });
  assert(
    !betas.includes(SUBSCRIPTION_BETA),
    "the direct API-key path leaves the Claude Code subscription beta out",
  );
  assert(
    betas.includes(STREAMING_BETA),
    "the direct API-key path still sends fine-grained tool streaming",
  );
});

await test("a base URL keeps the proxy beta list", async () => {
  const betas = await betasFor({
    apiKey: "sk-ant-api03-offline-test-key",
    baseURL: "http://127.0.0.1:9",
  });
  assert(
    betas.includes(SUBSCRIPTION_BETA),
    "the base-URL path still sends the Claude Code subscription beta",
  );
  assert(
    betas.includes(STREAMING_BETA),
    "the base-URL path still sends fine-grained tool streaming",
  );
});

await runSuite();
