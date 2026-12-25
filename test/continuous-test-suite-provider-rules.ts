#!/usr/bin/env tsx
/**
 * Continuous Test Suite — provider rules as JSON.
 *
 * Provider behaviour now lives in `src/lib/providers/rules/<id>.json`, read by
 * shared rule engines, instead of being hard-coded in each provider class.
 * This suite proves three things against the BUILT package:
 *
 *   1. Every rules file is valid (strict schema, regexes compile).
 *   2. The rules really drive behaviour: for every rule a real HTTP response
 *      can reach, a provider created through `AIProviderFactory` is pointed at
 *      a local stand-in that returns that response, and the error it throws
 *      must carry the class and the message written in that provider's JSON
 *      file (read from `dist/`, not copied into this file).
 *   3. No provider hand-codes error rules again (`match: (ctx) =>` tables).
 *   4. Finish reasons come from the `finishReasons` tables: a stand-in ends a
 *      completion with each wire value and generate() must report the value
 *      in the JSON table, and no provider or proxy file keeps its own switch.
 *   5. Token usage is read through the rules files: cache reads that OpenAI
 *      counts inside the prompt are split out of the input count, and no
 *      provider spells out OpenAI's usage field names by hand again.
 *   6. Context windows come from limits.json: every entry is what the
 *      shipped lookup returns, apart from a named list a model manifest
 *      overrides.
 *   7. Tool choices and tool names on the wire are what openai-chat.json
 *      says: a stand-in records the request body generate() sends.
 *   8. Vision model lists and image limits come from vision.json, and no
 *      file keeps its own list of model-family patterns.
 *   9. models.json and limits.json `providerMaxTokens` are rejected when they
 *      miss a registry model or name a model or provider that does not exist,
 *      `PROVIDER_MAX_TOKENS` equals `providerMaxTokens`, and the factory
 *      default read from the JSON alone is what createProvider passes to
 *      every built-in provider.
 *
 * Rule 15 exception (listed in eslint.config.js): the schema and registry
 * are imported from `../dist/providers/rules/`, which no package entry point
 * exports, because whether a JSON file is well-formed cannot be seen through
 * generate(). The context-window lookup is imported from
 * `../dist/constants/contextWindows.js` for the same reason: generate() never
 * reports the window it budgeted against. `ProviderImageAdapter` is imported
 * from `../dist/adapters/providerImageAdapter.js` because its vision lists
 * and image limits are not reachable through any package export. Every
 * other behaviour check drives AIProviderFactory.
 *
 * ALL-DIST module graph (rule 15): `AIProviderFactory` comes from
 * `../dist/index.js`; the rules registry and schema are the shipped modules
 * under `../dist/providers/rules/`. Offline: every request goes to a stand-in
 * on 127.0.0.1, and `credentialFreeEnv` removes every real credential and
 * points HOME at an empty directory before anything loads.
 *
 * Run: pnpm run test:provider-rules
 */
import "./helpers/credentialFreeEnv.js";
import "./helpers/requireFreshDist.js";
import http from "node:http";
import http2 from "node:http2";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  AIProviderFactory,
  DEFAULT_MODEL_ALIASES,
  NeuroLink,
  tool,
} from "../dist/index.js";
import {
  getProviderRules,
  listProviderRules,
} from "../dist/providers/rules/registry.js";
import {
  getFinishReasonMap,
  translateFinishReason,
} from "../dist/providers/rules/finishReasons.js";
import { providerRulesFileSchema } from "../dist/providers/rules/schema.js";
import {
  compileToolNameRules,
  getToolChoiceMap,
  getToolNameRules,
  translateToolChoice,
} from "../dist/providers/rules/toolRules.js";
import { ProviderImageAdapter } from "../dist/adapters/providerImageAdapter.js";
import {
  getAvailableInputTokens,
  getContextWindowSize,
  MODEL_CONTEXT_WINDOWS,
} from "../dist/constants/contextWindows.js";
import { PROVIDER_MAX_TOKENS } from "../dist/core/constants.js";
import { MODEL_REGISTRY } from "../dist/models/modelRegistry.js";
import { MANIFEST_REGISTRY } from "../dist/models/manifestRegistry.js";
import {
  aliasesOfManifestModel,
  assertManifestFacts,
  assertRegistryAliasFacts,
} from "../dist/providers/rules/modelFacts.js";
import { ProviderFactory } from "../dist/factories/providerFactory.js";
import { ProviderRegistry } from "../dist/factories/providerRegistry.js";
import { classifyWithProviderRules } from "../dist/providers/rules/errorRules.js";
import { TimeoutError } from "../dist/utils/timeout.js";
import {
  descriptorHasHook,
  findBuiltInDescriptor,
  findModelEnvGroup,
  matchProviderDescriptor,
  matchesProviderTrait,
  PROVIDER_DESCRIPTORS,
} from "../dist/factories/providerDescriptors.js";
import { inModelFamily } from "../dist/providers/rules/modelFamilies.js";
import {
  nativeTransportMode,
  resolveNativeDialect,
} from "../dist/providers/rules/nativeDialect.js";
import { getRequestDefault } from "../dist/providers/rules/requestDefaults.js";
import {
  collectNativeLoop,
  nativeLoopEvents,
} from "../dist/core/nativeDialect.js";
import { PROVIDER_RETRY, RetryUtils } from "../dist/constants/retry.js";
import { validateProviderEnvVars } from "../dist/utils/providerUtils.js";
import { aiCoreServer } from "../dist/mcp/servers/aiProviders/aiCoreServer.js";
import {
  getDefaultGeminiModel,
  getFamilyDefaultModel,
} from "../dist/providers/rules/fallbackModel.js";
import {
  MODEL_TOKEN_LIMITS,
  PROVIDER_TOKEN_LIMITS,
  TokenUtils,
} from "../dist/constants/tokens.js";
import { assert, defineSuite, HardFail } from "./helpers/harness.js";

const { test, runSuite } = defineSuite("Provider rules as JSON", {
  offline: true,
  perTestTimeoutMs: 120_000,
});

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");

// ---------------------------------------------------------------------------
// Stand-in servers: one HTTP/1.1 for every provider, one h2c for Bedrock
// (the AWS SDK speaks HTTP/2 to it). Each answers with the current scenario.
// ---------------------------------------------------------------------------

const body = (value: unknown) => JSON.stringify(value);
const SCENARIOS: Record<string, [number, string]> = {
  "401-invalid-key": [
    401,
    body({
      error: { message: "Invalid API key provided", type: "invalid_api_key" },
    }),
  ],
  "401-unauthorized": [401, "Unauthorized"],
  "403-auth-failed": [
    403,
    body({
      error: { message: "Authorization failed", type: "permission_error" },
    }),
  ],
  "403-quota": [
    403,
    body({ error: { message: "quota exceeded for this account" } }),
  ],
  "404-model": [
    404,
    body({
      error: {
        message: "The model `x` does not exist",
        code: "model_not_found",
      },
    }),
  ],
  "404-plain": [404, "Not Found"],
  "429-rate": [
    429,
    body({
      error: { message: "Rate limit reached", type: "rate_limit_error" },
    }),
  ],
  "429-quota": [
    429,
    body({
      error: {
        message: "You exceeded your current quota",
        type: "insufficient_quota",
      },
    }),
  ],
  "500-internal": [500, "Internal Server Error"],
  "400-tools": [
    400,
    body({ error: { message: "tools are not supported for this model" } }),
  ],
  "400-no-endpoints": [
    400,
    body({ error: { message: "No endpoints found for model x" } }),
  ],
  "402-credits": [402, body({ error: { message: "insufficient_credits" } })],
  "400-access-denied": [
    400,
    body({ message: "AccessDeniedException: not authorized" }),
  ],
  "400-invalid-argument": [
    400,
    body({
      error: {
        code: 400,
        message: "Request contains an invalid argument.",
        status: "INVALID_ARGUMENT",
      },
    }),
  ],
  // Bodies that carry one rule's own pattern words, for rules whose status
  // match an earlier rule would otherwise win.
  "400-ValidationException": [400, "ValidationException"],
  "400-rate-limit": [400, body({ error: { message: "rate limit" } })],
  "400-trial-limit": [400, body({ error: { message: "trial limit" } })],
  "400-RATE_LIMIT_EXCEEDED": [
    400,
    body({ error: { message: "RATE_LIMIT_EXCEEDED" } }),
  ],
  "400-QUOTA_EXCEEDED": [400, body({ error: { message: "QUOTA_EXCEEDED" } })],
  "400-ECONNRESET": [400, body({ error: { message: "ECONNRESET" } })],
  "400-ECONNREFUSED": [400, body({ error: { message: "ECONNREFUSED" } })],
  "400-500-in-message": [400, body({ error: { message: "500" } })],
  "400-server-error": [400, body({ error: { message: "server error" } })],
  "400-model-not-found": [400, body({ error: { message: "model not found" } })],
  "400-model_not_found": [400, body({ error: { message: "model_not_found" } })],
};
let current = "401-invalid-key";
let cachedUsage = false;
const requestBodies: string[] = [];
const requestUrls: string[] = [];

// A Gemini generateContent answer ending with `finishReason` (a Gemini value
// such as STOP or MAX_TOKENS), as JSON or as the SSE that
// streamGenerateContent sends.
function geminiResponse(
  res: http.ServerResponse,
  url: string,
  finishReason: string,
): void {
  const answer = {
    candidates: [
      {
        content: { role: "model", parts: [{ text: "ok" }] },
        finishReason,
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: 3,
      candidatesTokenCount: 1,
      totalTokenCount: 4,
    },
    modelVersion: "m",
  };
  if (url.includes("streamGenerateContent")) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${body(answer)}\n\n`);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(body(answer));
}

// A successful OpenAI chat completion ending with `finish_reason`, as JSON or
// as SSE depending on what the client asked for.
function finishResponse(
  res: http.ServerResponse,
  requestBody: string,
  finishReason: string,
): void {
  const streamed = /"stream"\s*:\s*true/.test(requestBody);
  const usage = cachedUsage
    ? {
        prompt_tokens: 10,
        completion_tokens: 2,
        total_tokens: 12,
        prompt_tokens_details: { cached_tokens: 4 },
      }
    : { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
  if (!streamed) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      body({
        id: "c1",
        object: "chat.completion",
        created: 1,
        model: "m",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "ok" },
            finish_reason: finishReason,
          },
        ],
        usage,
      }),
    );
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (choice: unknown, extra: object = {}) =>
    `data: ${body({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [choice], ...extra })}\n\n`;
  res.write(chunk({ index: 0, delta: { role: "assistant", content: "ok" } }));
  res.write(
    chunk({ index: 0, delta: {}, finish_reason: finishReason }, { usage }),
  );
  res.end("data: [DONE]\n\n");
}

const h1 = http.createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on("data", (part: Buffer) => parts.push(part));
  req.on("end", () => {
    requestBodies.push(Buffer.concat(parts).toString("utf8"));
    requestUrls.push(req.url ?? "");
    if (current.startsWith("gemini:")) {
      geminiResponse(res, req.url ?? "", current.slice("gemini:".length));
      return;
    }
    if (current.startsWith("finish:")) {
      finishResponse(
        res,
        Buffer.concat(parts).toString("utf8"),
        current.slice("finish:".length),
      );
      return;
    }
    if (current === "hang") {
      return; // never answer: the caller's own timeout fires
    }
    const [status, payload] = SCENARIOS[current];
    res.writeHead(status, {
      "content-type": payload.startsWith("{")
        ? "application/json"
        : "text/plain",
      "retry-after": "0",
    });
    res.end(payload);
  });
});
const h2 = http2.createServer();
h2.on("stream", (stream) => {
  stream.resume();
  stream.on("end", () => {
    if (current === "hang") {
      return;
    }
    const [status, payload] = SCENARIOS[current];
    stream.respond({
      ":status": status,
      "content-type": "application/json",
      "retry-after": "0",
      "x-amzn-errortype":
        current === "400-access-denied"
          ? "AccessDeniedException"
          : status === 429
            ? "ThrottlingException"
            : "ValidationException",
    });
    stream.end(payload.startsWith("{") ? payload : body({ message: payload }));
  });
});
await new Promise<void>((resolve) => h1.listen(0, "127.0.0.1", resolve));
await new Promise<void>((resolve) => h2.listen(0, "127.0.0.1", resolve));
const portOf = (server: http.Server | http2.Http2Server) => {
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
};
const base = `http://127.0.0.1:${portOf(h1)}`;
const h2base = `http://127.0.0.1:${portOf(h2)}`;
const CLOSED = "http://127.0.0.1:1";

// Placeholder credentials and the stand-in's address, per provider.
Object.assign(process.env, {
  OPENROUTER_API_KEY: "k",
  OPENROUTER_BASE_URL: `${base}/v1`,
  NVIDIA_NIM_API_KEY: "k",
  NVIDIA_NIM_BASE_URL: `${base}/v1`,
  LITELLM_API_KEY: "k",
  LITELLM_BASE_URL: `${base}/v1`,
  OPENAI_COMPATIBLE_API_KEY: "k",
  OPENAI_COMPATIBLE_BASE_URL: `${base}/v1`,
  OPENAI_COMPATIBLE_MODEL: "m",
  OPENAI_API_KEY: "k",
  OPENAI_BASE_URL: `${base}/v1`,
  COHERE_API_KEY: "k",
  COHERE_BASE_URL: `${base}/compatibility/v1`,
  ANTHROPIC_API_KEY: "k",
  ANTHROPIC_BASE_URL: base,
  OLLAMA_BASE_URL: base,
  LM_STUDIO_BASE_URL: `${base}/v1`,
  LLAMACPP_BASE_URL: `${base}/v1`,
  AZURE_OPENAI_API_KEY: "k",
  AZURE_OPENAI_ENDPOINT: base,
  AZURE_OPENAI_DEPLOYMENT: "d",
  GOOGLE_AI_API_KEY: "k",
  GOOGLE_AI_BASE_URL: base,
  GOOGLE_VERTEX_API_KEY: "k",
  GOOGLE_VERTEX_BASE_URL: base,
  AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "placeholder",
  AWS_REGION: "us-east-1",
  AWS_ENDPOINT_URL_BEDROCK_RUNTIME: h2base,
  NEUROLINK_DISABLE_ANALYTICS: "1",
});

const PROVIDERS: Record<
  string,
  { model: string; baseEnv: string; unreachable: string }
> = {
  anthropic: {
    model: "claude-sonnet-4-6",
    baseEnv: "ANTHROPIC_BASE_URL",
    unreachable: CLOSED,
  },
  azure: {
    model: "gpt-4o-mini",
    baseEnv: "AZURE_OPENAI_ENDPOINT",
    unreachable: CLOSED,
  },
  bedrock: {
    model: "anthropic.claude-sonnet-4-6",
    baseEnv: "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    unreachable: CLOSED,
  },
  cohere: {
    model: "command-r",
    baseEnv: "COHERE_BASE_URL",
    unreachable: `${CLOSED}/v1`,
  },
  "google-ai": {
    model: "gemini-2.5-flash",
    baseEnv: "GOOGLE_AI_BASE_URL",
    unreachable: CLOSED,
  },
  litellm: {
    model: "gpt-4o-mini",
    baseEnv: "LITELLM_BASE_URL",
    unreachable: `${CLOSED}/v1`,
  },
  llamacpp: {
    model: "loaded-model",
    baseEnv: "LLAMACPP_BASE_URL",
    unreachable: `${CLOSED}/v1`,
  },
  "lm-studio": {
    model: "local-model",
    baseEnv: "LM_STUDIO_BASE_URL",
    unreachable: `${CLOSED}/v1`,
  },
  "nvidia-nim": {
    model: "meta/llama-3.1-8b-instruct",
    baseEnv: "NVIDIA_NIM_BASE_URL",
    unreachable: `${CLOSED}/v1`,
  },
  ollama: {
    model: "llama3.2",
    baseEnv: "OLLAMA_BASE_URL",
    unreachable: CLOSED,
  },
  openai: {
    model: "gpt-4o-mini",
    baseEnv: "OPENAI_BASE_URL",
    unreachable: `${CLOSED}/v1`,
  },
  "openai-compatible": {
    model: "m",
    baseEnv: "OPENAI_COMPATIBLE_BASE_URL",
    unreachable: `${CLOSED}/v1`,
  },
  openrouter: {
    model: "openai/gpt-4o-mini",
    baseEnv: "OPENROUTER_BASE_URL",
    unreachable: `${CLOSED}/v1`,
  },
  vertex: {
    model: "gemini-2.5-flash",
    baseEnv: "GOOGLE_VERTEX_BASE_URL",
    unreachable: CLOSED,
  },
};

// Every (provider, response, rule) a real HTTP response reaches, found by
// driving every provider through every response and matching the thrown
// message against its rules ("hang" never answers, so the caller's own
// timeout fires). 60 of the 61 rules are reached. The exception is Vertex
// rule #0 (errorName TimeoutError): a Vertex timeout surfaces as a raw
// AbortError that no Vertex rule matches.
const CASES: Array<[provider: string, scenario: string, ruleIndex: number]> = [
  ["anthropic", "401-invalid-key", 0],
  ["anthropic", "429-rate", 1],
  ["anthropic", "unreachable", 2],
  ["anthropic", "500-internal", 3],
  ["anthropic", "403-auth-failed", 4],
  ["azure", "401-unauthorized", 0],
  ["bedrock", "400-access-denied", 0],
  ["bedrock", "429-rate", 1],
  ["bedrock", "400-ValidationException", 2],
  ["bedrock", "401-invalid-key", 3],
  ["cohere", "401-unauthorized", 0],
  ["cohere", "400-rate-limit", 1],
  ["cohere", "404-plain", 2],
  ["cohere", "400-trial-limit", 3],
  ["google-ai", "401-invalid-key", 0],
  ["google-ai", "400-RATE_LIMIT_EXCEEDED", 1],
  ["google-ai", "404-model", 2],
  ["google-ai", "400-ECONNRESET", 3],
  ["google-ai", "400-500-in-message", 4],
  ["google-ai", "403-auth-failed", 5],
  ["litellm", "hang", 0],
  ["litellm", "400-ECONNREFUSED", 1],
  ["litellm", "401-invalid-key", 2],
  ["litellm", "429-rate", 3],
  ["litellm", "400-model-not-found", 4],
  ["llamacpp", "unreachable", 0],
  ["llamacpp", "400-tools", 1],
  ["lm-studio", "unreachable", 0],
  ["lm-studio", "404-plain", 1],
  ["nvidia-nim", "401-invalid-key", 0],
  ["nvidia-nim", "400-rate-limit", 1],
  ["nvidia-nim", "403-auth-failed", 2],
  ["nvidia-nim", "404-model", 3],
  ["nvidia-nim", "403-quota", 4],
  ["ollama", "unreachable", 0],
  ["ollama", "404-model", 1],
  ["ollama", "404-plain", 2],
  ["openai", "401-unauthorized", 0],
  ["openai", "429-quota", 1],
  ["openai", "429-rate", 2],
  ["openai", "400-model_not_found", 3],
  ["openai-compatible", "hang", 0],
  ["openai-compatible", "400-ECONNREFUSED", 1],
  ["openai-compatible", "401-invalid-key", 2],
  ["openai-compatible", "404-model", 3],
  ["openrouter", "hang", 0],
  ["openrouter", "400-ECONNREFUSED", 1],
  ["openrouter", "401-invalid-key", 2],
  ["openrouter", "400-rate-limit", 3],
  ["openrouter", "400-model-not-found", 4],
  ["openrouter", "402-credits", 5],
  ["openrouter", "400-no-endpoints", 6],
  ["openrouter", "400-tools", 7],
  // Rule #1 is the VPC Service Controls refusal; the matrix has no such case.
  ["vertex", "401-invalid-key", 2],
  ["vertex", "404-model", 3],
  ["vertex", "400-QUOTA_EXCEEDED", 4],
  ["vertex", "400-ECONNRESET", 5],
  ["vertex", "400-server-error", 6],
  ["vertex", "400-invalid-argument", 7],
  ["vertex", "400-tools", 8],
];

// The fixed text of a message hook, for rules whose wording is built in code.
const HOOK_TEXT: Record<string, string> = {
  "vertex.modelUnavailable": "is not available in region",
  "vertex.rateLimit": "rate limit / shared-capacity exhausted",
};

const CLASS_NAME: Record<string, string> = {
  authentication: "AuthenticationError",
  "rate-limit": "RateLimitError",
  "invalid-model": "InvalidModelError",
  network: "NetworkError",
  provider: "ProviderError",
};

/** Throws the provider's error for one response, or fails if none is thrown. */
async function errorFor(provider: string, scenario: string): Promise<Error> {
  const spec = PROVIDERS[provider];
  const saved = process.env[spec.baseEnv];
  if (scenario === "unreachable") {
    process.env[spec.baseEnv] = spec.unreachable;
  } else {
    current = scenario;
  }
  try {
    const instance = await AIProviderFactory.createProvider(
      provider,
      spec.model,
      false,
    );
    await instance.generate({
      prompt: "hi",
      disableTools: true,
      timeout: scenario === "hang" ? 400 : 15_000,
      maxTokens: 16,
    });
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  } finally {
    process.env[spec.baseEnv] = saved;
  }
  throw new Error(
    `${provider} / ${scenario}: expected an error, but generate() succeeded`,
  );
}

await test("every rules file passes the strict schema", async () => {
  const files = listProviderRules();
  assert(
    files.length >= 14,
    `expected at least 14 rules files, found ${files.length}`,
  );
  for (const file of files) {
    const result = providerRulesFileSchema.safeParse(file);
    assert(
      result.success,
      `${file.id}.json is invalid: ${result.success ? "" : result.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`,
    );
  }
});

await test("the schema rejects a malformed rule", async () => {
  const broken = structuredClone(listProviderRules()[0]);
  const rules = broken.errors?.rules ?? [];
  rules[0] = { ...rules[0], pattern: "([unclosed" };
  rules.push({ class: "provider" });
  const result = providerRulesFileSchema.safeParse({
    ...broken,
    unknownKey: 1,
  });
  assert(
    !result.success,
    "a file with a bad regex, a trigger-less rule and an unknown key was accepted",
  );
  const messages = result.success
    ? []
    : result.error.issues.map((issue) => issue.message);
  for (const expected of [
    "must compile as a regular expression",
    "rule has no trigger",
    "rule needs `message` or `messageHook`",
  ]) {
    assert(
      messages.some((message) => message.includes(expected)),
      `missing schema error: ${expected}`,
    );
  }
});

for (const [provider, scenario, ruleIndex] of CASES) {
  await test(`${provider}: ${scenario} classified by rule #${ruleIndex} of ${provider}.json`, async () => {
    const rule = getProviderRules(provider).errors?.rules[ruleIndex];
    if (rule === undefined) {
      throw new HardFail(`${provider}.json has no rule #${ruleIndex}`);
    }
    const error = await errorFor(provider, scenario);
    const expectedClass = CLASS_NAME[rule.class];
    assert(
      error.constructor.name === expectedClass,
      `${provider} / ${scenario}: expected ${expectedClass} from rule #${ruleIndex}, got ${error.constructor.name}`,
    );
    const template = rule.messageHook
      ? HOOK_TEXT[rule.messageHook]
      : rule.message;
    if (template === undefined) {
      throw new HardFail(`rule #${ruleIndex} has no message to check`);
    }
    const fixedParts = template
      .split(/\{[A-Za-z]+\}/)
      .filter((part) => part.trim().length > 0);
    for (const part of fixedParts) {
      assert(
        error.message.includes(part),
        `${provider} / ${scenario}: the message does not contain the text of rule #${ruleIndex} in ${provider}.json`,
      );
    }
  });
}

// Finish reasons: every wire value in openai-chat.json's table, plus one the
// table does not list, sent by the stand-in; generate() must report what the
// JSON table says. Changing a value in the JSON changes these results.
const CHAT_FINISH = getFinishReasonMap("openai-chat", "chatCompletions");
for (const wire of [...Object.keys(CHAT_FINISH.map), "stop", "brand_new"]) {
  if (wire === "error") {
    continue; // the SSE parser throws on a wire `error` finish by design
  }
  await test(`openai-compatible: finish_reason "${wire}" reported as openai-chat.json says`, async () => {
    current = `finish:${wire}`;
    const instance = await AIProviderFactory.createProvider(
      "openai-compatible",
      "m",
      false,
    );
    const result = await instance.generate({
      prompt: "hi",
      disableTools: true,
      timeout: 15_000,
      maxTokens: 16,
    });
    const expected = translateFinishReason(CHAT_FINISH, wire);
    assert(
      result?.finishReason === expected,
      `finish_reason "${wire}": expected "${expected}" from openai-chat.json, got "${result?.finishReason}"`,
    );
  });
}

// Usage: OpenAI reports cache reads inside prompt_tokens. openai-chat.json's
// `usage` block names that field, so the provider must move those 4 tokens
// out of the input count and report them as cache reads.
await test("openai-compatible: cached prompt tokens split out as openai-chat.json says", async () => {
  current = "finish:stop";
  cachedUsage = true;
  try {
    const instance = await AIProviderFactory.createProvider(
      "openai-compatible",
      "m",
      false,
    );
    const result = await instance.generate({
      prompt: "hi",
      disableTools: true,
      timeout: 15_000,
      maxTokens: 16,
    });
    const usage = result?.usage;
    assert(
      usage?.input === 6 && usage.cacheReadTokens === 4 && usage.output === 2,
      `expected input 6, cacheReadTokens 4, output 2; got ${JSON.stringify(usage)}`,
    );
  } finally {
    cachedUsage = false;
  }
});

await test("every finish-reason table is reachable by name", async () => {
  for (const file of listProviderRules()) {
    for (const name of Object.keys(file.finishReasons ?? {})) {
      assert(
        getFinishReasonMap(file.id, name) !== undefined,
        `${file.id}.json finishReasons.${name} is not loadable`,
      );
    }
  }
});

await test("no provider or proxy hand-codes a finish-reason switch", async () => {
  const offenders: string[] = [];
  const reasonCase =
    /case\s+"(?:max_tokens|MAX_TOKENS|content_filter|end_turn|stop_sequence)"\s*:/;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.name.endsWith(".ts") &&
        reasonCase.test(fs.readFileSync(full, "utf8"))
      ) {
        offenders.push(path.relative(root, full));
      }
    }
  };
  walk(path.join(root, "src", "lib", "providers"));
  walk(path.join(root, "src", "lib", "proxy"));
  assert(
    offenders.length === 0,
    `finish-reason tables belong in src/lib/providers/rules/<id>.json; switches found in: ${offenders.join(", ")}`,
  );
});

await test("no provider hand-codes OpenAI's cached-token split", async () => {
  const file = path.join(
    root,
    "src",
    "lib",
    "providers",
    "openaiChatCompletionsBase.ts",
  );
  assert(
    !/\w\??\.prompt_tokens_details\??\.cached_tokens/.test(
      fs.readFileSync(file, "utf8"),
    ),
    "openaiChatCompletionsBase.ts reads prompt_tokens_details.cached_tokens by hand; read it through readWireUsage and openai-chat.json",
  );
});

// Entries in limits.json that a model manifest overrides, so the lookup
// returns the manifest's value instead. Each must still disagree; when the
// two sources are reconciled, delete the entry here.
const MANIFEST_OVERRIDES: Record<string, number> = {};

await test("context windows come from limits.json", async () => {
  const windows = getProviderRules("limits").contextWindows ?? {};
  let checked = 0;
  for (const [provider, models] of Object.entries(windows)) {
    // A catalog provider with the same id replaces the whole entry.
    if (MODEL_CONTEXT_WINDOWS[provider] !== models) {
      continue;
    }
    for (const [model, size] of Object.entries(models)) {
      if (model === "_default") {
        continue;
      }
      const got = getContextWindowSize(provider, model);
      const override = MANIFEST_OVERRIDES[`${provider}/${model}`];
      if (override !== undefined) {
        assert(
          got === override && got !== size,
          `${provider}/${model} is listed as manifest-overridden but the lookup returned ${got}; update MANIFEST_OVERRIDES`,
        );
      } else {
        assert(
          got === size,
          `${provider}/${model}: limits.json says ${size}, the lookup returned ${got}`,
        );
      }
      checked++;
    }
  }
  assert(checked >= 150, `only ${checked} context-window entries checked`);
});

await test("no provider hand-codes an error-rule table", async () => {
  const providersDir = path.join(root, "src", "lib", "providers");
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.name.endsWith(".ts") &&
        /match:\s*\(\s*ctx\s*\)\s*=>/.test(fs.readFileSync(full, "utf8"))
      ) {
        offenders.push(path.relative(root, full));
      }
    }
  };
  walk(providersDir);
  assert(
    offenders.length === 0,
    `error rules belong in src/lib/providers/rules/<id>.json; hand-written rule tables found in: ${offenders.join(", ")}`,
  );
});

// Tool choice and tool names: a tool whose name is outside the OpenAI wire
// alphabet, forced by name and by "required". The request body generate()
// sends must carry the name and the tool_choice that openai-chat.json gives.
const WIRE_NAMES = compileToolNameRules(getToolNameRules("openai-chat"));
const CHAT_TOOL_CHOICE = getToolChoiceMap("openai-chat", "neurolink");
const ODD_TOOL = "mcp:fs/read file";
for (const choice of [
  "required",
  { type: "tool", toolName: ODD_TOOL },
] as const) {
  await test(`openai-compatible: toolChoice ${JSON.stringify(choice)} sent as openai-chat.json says`, async () => {
    current = "finish:stop";
    requestBodies.length = 0;
    const instance = await AIProviderFactory.createProvider(
      "openai-compatible",
      "m",
      false,
    );
    await instance.generate({
      prompt: "hi",
      timeout: 15_000,
      maxTokens: 16,
      tools: {
        [ODD_TOOL]: tool({
          description: "read a file",
          inputSchema: z.object({ path: z.string() }),
          execute: async () => "contents",
        }),
      },
      toolChoice: choice as never,
    });
    const sent = JSON.parse(requestBodies[0] ?? "{}") as {
      tools?: Array<{ function?: { name?: string } }>;
      tool_choice?: unknown;
    };
    const wireName = WIRE_NAMES.sanitize(ODD_TOOL);
    const expected = translateToolChoice(
      CHAT_TOOL_CHOICE,
      choice,
      () => wireName,
    );
    const names = (sent.tools ?? []).map((t) => t.function?.name);
    assert(
      wireName !== ODD_TOOL &&
        names.includes(wireName) &&
        !names.includes(ODD_TOOL),
      `tool name: expected "${wireName}" from openai-chat.json toolNames among ${JSON.stringify(names)}`,
    );
    assert(
      JSON.stringify(sent.tool_choice) === JSON.stringify(expected),
      "tool_choice on the wire differs from openai-chat.json",
    );
  });
}

await test("vision model lists and image limits come from vision.json", async () => {
  const rules = getProviderRules("vision");
  let checked = 0;
  for (const [provider, models] of Object.entries(rules.visionModels ?? {})) {
    const got = ProviderImageAdapter.getSupportedModels(provider);
    assert(
      JSON.stringify(got) === JSON.stringify(models),
      `${provider}: vision.json lists ${models.length} vision models, the adapter returned ${got.length}`,
    );
    checked++;
  }
  for (const [provider, limit] of Object.entries(rules.imageLimits ?? {})) {
    if (typeof limit !== "number") {
      continue;
    }
    let threw = false;
    try {
      ProviderImageAdapter.validateImageCount(limit + 1, provider);
    } catch {
      threw = true;
    }
    ProviderImageAdapter.validateImageCount(limit, provider);
    assert(
      threw,
      `${provider}: ${limit + 1} images should exceed vision.json's limit of ${limit}`,
    );
    checked++;
  }
  assert(checked >= 30, `only ${checked} vision entries checked`);
});

await test("no file hand-codes a tool-choice switch or a model-family list", async () => {
  const offenders: string[] = [];
  const handCoded = [/case\s+"required"\s*:/, /:\s*RegExp\[\]\s*=\s*\[/];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".ts")) {
        const text = fs.readFileSync(full, "utf8");
        if (handCoded.some((re) => re.test(text))) {
          offenders.push(path.relative(root, full));
        }
      }
    }
  };
  for (const dir of ["providers", "models", "adapters"]) {
    walk(path.join(root, "src", "lib", dir));
  }
  assert(
    offenders.length === 0,
    `tool-choice maps and model families belong in src/lib/providers/rules/; found in: ${offenders.join(", ")}`,
  );
});

await test("the Claude thinking-budget clamps read anthropic.json thinkingLimits", async () => {
  // The limits must come from the rules file, not a literal: a hand-written
  // `maxTokens - 1024` or `< 1024` comparison in either Claude path fails.
  const handCoded = /maxTokens\s*-\s*\d{3,}|(?:budget|clamped)\s*<\s*\d{3,}/;
  const offenders = [
    "src/lib/providers/anthropic/client.ts",
    "src/lib/providers/googleVertex/client.ts",
  ].filter((file) =>
    handCoded.test(fs.readFileSync(path.join(root, file), "utf8")),
  );
  assert(
    offenders.length === 0,
    `thinking limits belong in anthropic.json thinkingLimits; found in: ${offenders.join(", ")}`,
  );
  const limits = (
    JSON.parse(
      fs.readFileSync(
        path.join(root, "src/lib/providers/rules/anthropic.json"),
        "utf8",
      ),
    ) as { thinkingLimits?: Record<string, unknown> }
  ).thinkingLimits;
  assert(
    typeof limits?.minBudgetTokens === "number" &&
      typeof limits?.answerReserveTokens === "number",
    "anthropic.json has no thinkingLimits block",
  );
});

await test("shared code asks model-families.json instead of testing model names", async () => {
  // A hand-written test of a model id against a vendor or family name in
  // these shared files is the pattern this suite exists to stop: the
  // question belongs in a modelFamilies entry, read through inModelFamily.
  const nameTest =
    /(?:startsWith|includes)\(\s*["'](?:claude|gemini|gpt)[^"']*["']\s*\)|\/\^?(?:claude|gemini|gpt)[^/\n]*\/i?\.test\(|(?:opus|sonnet|haiku)\/\.test\(|\.includes\(\s*["'](?:opus|sonnet|haiku)["']\s*\)/;
  const files = [
    "src/lib/core/modules/structuredOutputPolicy.ts",
    "src/lib/utils/modelDetection.ts",
    "src/lib/utils/pricing.ts",
    "src/lib/utils/imageProcessor.ts",
    "src/lib/utils/tokenLimits.ts",
    "src/lib/adapters/audioFormatSupport.ts",
    "src/lib/adapters/videoFormatSupport.ts",
    "src/lib/adapters/providerImageAdapter.ts",
    "src/lib/config/modelSpecificPrompts.ts",
  ];
  const offenders = files.filter((file) =>
    nameTest.test(
      fs
        .readFileSync(path.join(root, file), "utf8")
        .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ""),
    ),
  );
  assert(
    offenders.length === 0,
    `model-name tests belong in model-families.json; found in: ${offenders.join(", ")}`,
  );
  const families = getProviderRules("model-families");
  const unknown = (families.caseSensitiveFamilies ?? []).filter(
    (name) => !families.modelFamilies?.[name],
  );
  assert(
    unknown.length === 0,
    `caseSensitiveFamilies names a family modelFamilies lacks: ${unknown.join(", ")}`,
  );
  const ceilings = getProviderRules("anthropic").outputTokenCeilings;
  assert(
    (ceilings?.rules.length ?? 0) > 0 && (ceilings?.default ?? 0) > 0,
    "anthropic.json has no outputTokenCeilings rules",
  );
});

await test("Ollama's default and fallback models come from ollama.json", async () => {
  const fallback = getProviderRules("ollama").fallbackModel;
  assert(
    typeof fallback === "string" && fallback.length > 0,
    "ollama.json has no fallbackModel",
  );
  const ollamaDir = path.join(root, "src", "lib", "providers", "ollama");
  const offenders = fs
    .readdirSync(ollamaDir)
    .filter((file) =>
      /(?:FALLBACK|DEFAULT)_OLLAMA_MODEL\s*=\s*(?:["'`]|OllamaModels\.)/.test(
        fs.readFileSync(path.join(ollamaDir, file), "utf8"),
      ),
    );
  assert(
    offenders.length === 0,
    `the Ollama default and fallback models belong in ollama.json; a literal is in: ${offenders.join(", ")}`,
  );
  assert(
    getProviderRules("ollama").defaultModel === fallback,
    "ollama.json's defaultModel and fallbackModel should both be the quickstart model",
  );
  // The provider factory and descriptor pick the default too; neither may
  // name a model of its own.
  const defaultSites = [
    "src/lib/factories/providerRegistry.ts",
    "src/lib/factories/providerDescriptors.ts",
  ].filter((file) =>
    /OLLAMA_MODEL \|\| OllamaModels\.|defaultModel: OllamaModels\./.test(
      fs.readFileSync(path.join(root, file), "utf8"),
    ),
  );
  assert(
    defaultSites.length === 0,
    `the Ollama default belongs in ollama.json; hard-coded in: ${defaultSites.join(", ")}`,
  );
  // End to end: a generate() that names no model sends the default.
  const savedModel = process.env.OLLAMA_MODEL;
  delete process.env.OLLAMA_MODEL;
  current = "401-invalid-key";
  requestBodies.length = 0;
  await new NeuroLink({ conversationMemory: { enabled: false } })
    .generate({
      provider: "ollama",
      input: { text: "hi" },
      maxTokens: 16,
      disableTools: true,
      disableInternalFallback: true,
    })
    .catch(() => undefined);
  if (savedModel !== undefined) {
    process.env.OLLAMA_MODEL = savedModel;
  }
  const defaultModel = getProviderRules("ollama").defaultModel;
  const sentModels = requestBodies.map((raw) => {
    try {
      return (JSON.parse(raw) as { model?: unknown }).model;
    } catch {
      return undefined;
    }
  });
  assert(
    sentModels.includes(defaultModel),
    "a generate() naming no Ollama model did not send ollama.json's defaultModel",
  );
  // The model-not-found message names the fallback, so a live error shows
  // which value is in use.
  const error = await errorFor("ollama", "404-model");
  assert(
    error.message.includes(`'${fallback}'`),
    "the Ollama model-not-found message does not name ollama.json's fallbackModel",
  );
});

await test("a Vertex Gemini generate that hits its time limit returns its terminal result", async () => {
  // The turn clock aborts the request; generate() must end the turn with its
  // time-limit result. It used to re-await the failed drain and throw a bare
  // AbortError ("This operation was aborted") instead.
  current = "hang";
  const instance = await AIProviderFactory.createProvider(
    "vertex",
    PROVIDERS.vertex.model,
    false,
  );
  let result: { stopReason?: string; content?: string } | undefined;
  let thrown: unknown;
  try {
    result = (await instance.generate({
      prompt: "hi",
      disableTools: true,
      timeout: 400,
      maxTokens: 16,
    })) as { stopReason?: string; content?: string } | undefined;
  } catch (error) {
    thrown = error;
  }
  assert(
    thrown === undefined,
    `generate() threw ${thrown instanceof Error ? thrown.name : typeof thrown} instead of returning the time-limit result`,
  );
  assert(
    result?.stopReason === "time-limit",
    `expected stopReason "time-limit", got ${String(result?.stopReason)}`,
  );
  assert(
    typeof result?.content === "string" && result.content.length > 0,
    "the time-limit result has no message",
  );
});

await test("a Vertex Claude generate timeout gets vertex.json rule #0's message", async () => {
  // The Anthropic SDK reports a timeout as "Request timed out." with no
  // distinctive error name; rule #0 matches that text as well as TimeoutError.
  const ruleMessage = getProviderRules("vertex").errors?.rules[0]?.message;
  if (ruleMessage === undefined) {
    throw new HardFail("vertex.json has no rule #0 message");
  }
  current = "hang";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  let thrown: unknown;
  try {
    await nl.generate({
      provider: "vertex",
      model: "claude-sonnet-4-5",
      credentials: { vertex: { apiKey: "k", baseURL: base } },
      input: { text: "hi" },
      disableTools: true,
      timeout: 400,
      maxTokens: 16,
      disableInternalFallback: true,
    });
  } catch (error) {
    thrown = error;
  }
  if (!(thrown instanceof Error)) {
    throw new HardFail("the timed-out Vertex Claude call did not throw");
  }
  assert(
    thrown.message.includes(ruleMessage),
    "the Vertex Claude timeout does not carry vertex.json rule #0's message",
  );
});

await test("structured-output error signals and request defaults come from JSON", async () => {
  // A hand-written copy of a signal pattern or default value in code fails.
  const checks: Array<[string, RegExp]> = [
    [
      "src/lib/core/modules/structuredOutputPolicy.ts",
      /too many states|cannot be combined with|unsupported response/i,
    ],
    ["src/lib/providers/openaiChatCompletionsClient.ts", /\^\(o\\d\|gpt-5\)/],
    [
      "src/lib/providers/anthropic/client.ts",
      /max_tokens\s*>\s*\d{3,}|300_000/,
    ],
    ["src/lib/providers/amazonBedrock/client.ts", /temperature\s*\?\?\s*\d/],
  ];
  const offenders = checks
    .filter(([file, pattern]) =>
      pattern.test(
        fs
          .readFileSync(path.join(root, file), "utf8")
          .replace(/^\s*(\/\/|\*).*$/gm, ""),
      ),
    )
    .map(([file]) => file);
  assert(
    offenders.length === 0,
    `these values belong in the rules JSON; found in code: ${offenders.join(", ")}`,
  );
  const signals = getProviderRules("structured-output").errorSignals ?? {};
  for (const name of [
    "toolsSchemaConflict",
    "schemaComplexity",
    "responseFormatUnsupported",
  ]) {
    assert(
      (signals[name]?.length ?? 0) > 0,
      `structured-output.json has no errorSignals.${name}`,
    );
  }
  assert(
    getProviderRules("bedrock").requestDefaults?.temperature !== undefined &&
      getProviderRules("anthropic").requestDefaults
        ?.largeOutputThresholdTokens !== undefined,
    "bedrock.json or anthropic.json is missing requestDefaults",
  );
});

await test("the final_result tool's name, description and instructions come from structured-output.json", async () => {
  const tool = getProviderRules("structured-output").finalResultTool;
  if (tool === undefined) {
    throw new HardFail("structured-output.json has no finalResultTool");
  }
  // No provider may spell the tool's name, description or instructions again.
  const files = [
    "src/lib/providers/googleVertex/client.ts",
    "src/lib/providers/anthropic/structuredOutput.ts",
    "src/lib/providers/anthropic/client.ts",
    "src/lib/providers/googleNativeGemini3/utils.ts",
  ];
  const handCoded =
    /"final_result"|'final_result'|Return the final structured result|IMPORTANT: (?:You MUST call|When you have gathered)|call final_result\b/;
  const offenders = files.filter((file) =>
    handCoded.test(
      fs
        .readFileSync(path.join(root, file), "utf8")
        .replace(/^\s*(\/\/|\*).*$/gm, ""),
    ),
  );
  assert(
    offenders.length === 0,
    `final_result texts belong in structured-output.json; found in: ${offenders.join(", ")}`,
  );
  // End to end: a structured-output call to Claude on Vertex sends the JSON's
  // tool and instruction. (Direct Anthropic adds the tool only when the caller
  // passes tools of its own; Vertex Claude always does.)
  // Any scenario works: the request body is recorded before the stand-in answers.
  current = "401-invalid-key";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  requestBodies.length = 0;
  await nl
    .generate({
      provider: "vertex",
      model: "claude-sonnet-4-5",
      credentials: { vertex: { apiKey: "k", baseURL: base } },
      input: { text: "hi" },
      schema: z.object({ answer: z.string() }),
      maxTokens: 64,
      disableTools: true,
      disableInternalFallback: true,
    })
    .catch(() => undefined);
  const sent = requestBodies
    .map((raw) => {
      try {
        return JSON.parse(raw) as { tools?: unknown; system?: unknown };
      } catch {
        return undefined;
      }
    })
    .find((b) => Array.isArray(b?.tools));
  const sentTool = (
    sent?.tools as Array<{ name?: string; description?: string }> | undefined
  )?.find((t) => t.name === tool.name);
  if (sentTool === undefined) {
    throw new HardFail(
      "the Vertex Claude request carried no final_result tool",
    );
  }
  assert(
    sentTool.description === tool.description,
    "the tool description differs from structured-output.json",
  );
  const system = JSON.stringify(sent?.system ?? "");
  assert(
    system.includes(
      JSON.stringify(
        // The system block is sent trimmed, without the leading blank lines.
        tool.instructions.mustCall.replaceAll("{tool}", tool.name).trim(),
      ).slice(1, -1),
    ),
    "the system prompt lacks structured-output.json's mustCall instruction",
  );
});

await test("Anthropic Messages request fields, tool-result text and replay rules come from anthropic.json", async () => {
  const rules = getProviderRules("anthropic");
  const fields = rules.requestFields;
  if (fields === undefined || rules.toolResults === undefined) {
    throw new HardFail("anthropic.json has no requestFields or toolResults");
  }
  // No Anthropic Messages builder may write these wire keys or texts by hand.
  const files = [
    "src/lib/providers/anthropic/client.ts",
    "src/lib/providers/anthropic/loopAdapter.ts",
    "src/lib/providers/googleVertex/client.ts",
    "src/lib/context/anthropicLoopGuard.ts",
  ];
  const handCoded =
    /\b(?:max_tokens|top_p|stop_sequences|is_error)\s*:|\.(?:max_tokens|top_p)\b|"server_tool_use"|Error executing tool|Earlier tool exchanges were removed|=== "max_tokens"|\b600_000\b|\b4_000\b/;
  const offenders = files.filter((file) =>
    handCoded.test(
      fs
        .readFileSync(path.join(root, file), "utf8")
        .replace(/^\s*(\/\/|\*).*$/gm, "")
        .replace(/`[^`]*`/g, "``"),
    ),
  );
  assert(
    offenders.length === 0,
    `Anthropic Messages wire rules belong in anthropic.json; found in: ${offenders.join(", ")}`,
  );
  // End to end: a direct Anthropic generate() sends the JSON's field names.
  current = "401-invalid-key";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  requestBodies.length = 0;
  await nl
    .generate({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      input: { text: "hi" },
      maxTokens: 64,
      temperature: 0.2,
      disableTools: true,
      disableInternalFallback: true,
    })
    .catch(() => undefined);
  const sent = requestBodies
    .map((raw) => {
      try {
        return JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    })
    .find((body) => body !== undefined && "messages" in body);
  if (sent === undefined) {
    throw new HardFail("the stand-in recorded no Anthropic request");
  }
  assert(
    sent[fields.maxTokens] === 64 && sent[fields.temperature] === 0.2,
    "the Anthropic request does not carry anthropic.json's field names",
  );
});

/** The first recorded request body that has `messages`, parsed. */
function firstRequestBody(): Record<string, unknown> {
  for (const raw of requestBodies) {
    try {
      const body = JSON.parse(raw) as Record<string, unknown>;
      if ("messages" in body) {
        return body;
      }
    } catch {
      // not JSON; keep looking
    }
  }
  throw new HardFail("the stand-in recorded no request with messages");
}

for (const call of ["generate", "stream"] as const) {
  await test(`a caller's topP and stopSequences reach the wire on ${call}() (OpenAI and Anthropic)`, async () => {
    current = "401-invalid-key";
    const nl = new NeuroLink({ conversationMemory: { enabled: false } });
    for (const [provider, model, stopKey] of [
      ["openai", "gpt-4o-mini", "stop"],
      ["anthropic", "claude-sonnet-4-20250514", "stop_sequences"],
    ] as const) {
      requestBodies.length = 0;
      const options = {
        provider,
        model,
        input: { text: "hi" },
        maxTokens: 64,
        topP: 0.9,
        stopSequences: ["END"],
        disableTools: true,
        disableInternalFallback: true,
      };
      if (call === "generate") {
        await nl.generate(options).catch(() => undefined);
      } else {
        await nl
          .stream(options)
          .then(async (result) => {
            for await (const _chunk of result.stream) {
              // drain
            }
          })
          .catch(() => undefined);
      }
      const sent = firstRequestBody();
      assert(sent.top_p === 0.9, `${provider} ${call}(): top_p was not sent`);
      assert(
        JSON.stringify(sent[stopKey]) === JSON.stringify(["END"]),
        `${provider} ${call}(): stop sequences were not sent`,
      );
    }
  });
}

await test("Claude models that reject temperature with top_p get only temperature", async () => {
  current = "401-invalid-key";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  const sentFor = async (model: string) => {
    requestBodies.length = 0;
    await nl
      .generate({
        provider: "anthropic",
        model,
        input: { text: "hi" },
        maxTokens: 64,
        temperature: 0.3,
        topP: 0.9,
        disableTools: true,
        disableInternalFallback: true,
      })
      .catch(() => undefined);
    return firstRequestBody();
  };
  const exclusive = await sentFor("claude-sonnet-4-5");
  assert(
    exclusive.temperature === 0.3 && !("top_p" in exclusive),
    "claude-sonnet-4-5 should get temperature and no top_p",
  );
  const both = await sentFor("claude-sonnet-4-20250514");
  assert(
    both.temperature === 0.3 && both.top_p === 0.9,
    "claude-sonnet-4-20250514 accepts both and should get both",
  );
});

await test("a Claude-on-Vertex request with thinking on carries no temperature or top_p", async () => {
  current = "401-invalid-key";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  requestBodies.length = 0;
  await nl
    .generate({
      provider: "vertex",
      model: "claude-sonnet-4-20250514",
      credentials: { vertex: { apiKey: "k", baseURL: base } },
      input: { text: "hi" },
      maxTokens: 4096,
      temperature: 0.3,
      topP: 0.9,
      thinkingConfig: { enabled: true, budgetTokens: 2048 },
      disableTools: true,
      disableInternalFallback: true,
    })
    .catch(() => undefined);
  const sent = firstRequestBody();
  assert(
    typeof sent.thinking === "object" && sent.thinking !== null,
    "the Vertex Claude request did not enable thinking, so this measured nothing",
  );
  assert(
    !("temperature" in sent) && !("top_p" in sent),
    "a Vertex Claude thinking request still carries temperature or top_p",
  );
});

await test("Claude 5 gets adaptive thinking and older Claude keeps a budget, on the direct and Vertex paths", async () => {
  current = "401-invalid-key";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  try {
    const thinkingSent = async (
      provider: "anthropic" | "vertex",
      model: string,
    ) => {
      requestBodies.length = 0;
      await nl
        .generate({
          provider,
          model,
          ...(provider === "vertex"
            ? { credentials: { vertex: { apiKey: "k", baseURL: base } } }
            : {}),
          input: { text: "hi" },
          maxTokens: 4096,
          thinkingConfig: { enabled: true, budgetTokens: 2048 },
          disableTools: true,
          disableInternalFallback: true,
        })
        .catch(() => undefined);
      return firstRequestBody().thinking;
    };
    for (const provider of ["anthropic", "vertex"] as const) {
      const modern = await thinkingSent(provider, "claude-sonnet-5-5");
      assert(
        JSON.stringify(modern) === JSON.stringify({ type: "adaptive" }),
        `${provider} claude-sonnet-5-5 did not get thinking {type: "adaptive"}`,
      );
      const older = await thinkingSent(provider, "claude-sonnet-4-6");
      assert(
        JSON.stringify(older) ===
          JSON.stringify({ type: "enabled", budget_tokens: 2048 }),
        `${provider} claude-sonnet-4-6 did not keep thinking enabled with its budget`,
      );
    }
  } finally {
    await nl.shutdown?.();
  }
});

await test("thinking disabled reaches Sonnet 5.5 as between_tools and older Claude as disabled, on the direct and Vertex paths", async () => {
  current = "401-invalid-key";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  try {
    const thinkingSent = async (
      provider: "anthropic" | "vertex",
      model: string,
    ) => {
      requestBodies.length = 0;
      await nl
        .generate({
          provider,
          model,
          ...(provider === "vertex"
            ? { credentials: { vertex: { apiKey: "k", baseURL: base } } }
            : {}),
          input: { text: "hi" },
          maxTokens: 256,
          thinkingConfig: { type: "disabled" },
          disableTools: true,
          disableInternalFallback: true,
        })
        .catch(() => undefined);
      const sent = firstRequestBody();
      assert(
        "messages" in sent,
        `${provider} ${model}: the request never reached the mock, so this measured nothing`,
      );
      return sent.thinking;
    };
    for (const provider of ["anthropic", "vertex"] as const) {
      const modern = await thinkingSent(provider, "claude-sonnet-5-5");
      assert(
        JSON.stringify(modern) === JSON.stringify({ type: "between_tools" }),
        `${provider} claude-sonnet-5-5 did not get thinking {type: "between_tools"}`,
      );
      const older = await thinkingSent(provider, "claude-sonnet-4-6");
      assert(
        JSON.stringify(older) === JSON.stringify({ type: "disabled" }),
        `${provider} claude-sonnet-4-6 did not get thinking {type: "disabled"}`,
      );
    }
  } finally {
    await nl.shutdown?.();
  }
});

await test("claude-haiku-5-5 gets no temperature or top_p", async () => {
  current = "401-invalid-key";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  try {
    requestBodies.length = 0;
    await nl
      .generate({
        provider: "anthropic",
        model: "claude-haiku-5-5",
        input: { text: "hi" },
        maxTokens: 64,
        temperature: 0.3,
        topP: 0.9,
        disableTools: true,
        disableInternalFallback: true,
      })
      .catch(() => undefined);
    const sent = firstRequestBody();
    assert(
      sent.model === "claude-haiku-5-5",
      "the request never reached the mock, so this measured nothing",
    );
    assert(
      !("temperature" in sent) && !("top_p" in sent),
      "claude-haiku-5-5 rejects sampling parameters but was sent them",
    );
  } finally {
    await nl.shutdown?.();
  }
});

await test("a middleware's stopSequences reach the OpenAI stream() wire, including an empty list", async () => {
  const sendWith = async (replacement: string[]) => {
    current = "401-invalid-key";
    requestBodies.length = 0;
    await new NeuroLink({ conversationMemory: { enabled: false } })
      .stream({
        provider: "openai",
        model: "gpt-4o-mini",
        input: { text: "hi" },
        maxTokens: 64,
        stopSequences: ["END"],
        disableTools: true,
        disableInternalFallback: true,
        middleware: {
          middleware: [
            {
              specificationVersion: "v3",
              metadata: { id: "stop-rewrite", name: "Stop rewrite" },
              transformParams: async ({ params }) => ({
                ...params,
                stopSequences: replacement,
              }),
            },
          ],
          enabledMiddleware: ["stop-rewrite"],
        },
      })
      .then(async (result) => {
        for await (const _chunk of result.stream) {
          // drain
        }
      })
      .catch(() => undefined);
    return firstRequestBody();
  };
  const replaced = await sendWith(["HALT"]);
  assert(
    JSON.stringify(replaced.stop) === JSON.stringify(["HALT"]),
    "a middleware's replacement stop list was not sent",
  );
  const cleared = await sendWith([]);
  assert(
    !("stop" in cleared),
    "a middleware that clears the stop list still sent one",
  );
});

await test("Azure gpt-5.1 input is capped at Azure's input limit, not the window less the output", async () => {
  // Microsoft's model table: gpt-5.1 400,000 window with 272,000 input;
  // gpt-5.1-chat 128,000 with 111,616 input.
  for (const [model, cap] of [
    ["gpt-5.1", 272000],
    ["gpt-5.1-codex", 272000],
    ["gpt-5.1-chat", 111616],
  ] as const) {
    const available = getAvailableInputTokens("azure", model, 1000);
    assert(
      available === cap,
      `azure ${model}: ${available} input tokens available, expected ${cap}`,
    );
  }
  // A model without an input cap is unchanged: window less the output.
  assert(
    getAvailableInputTokens("azure", "gpt-4o", 1000) ===
      getContextWindowSize("azure", "gpt-4o") - 1000,
    "azure gpt-4o's available input changed although it has no input cap",
  );
});

await test("rule edge cases: a Vertex 429 keeps its rate-limit class, Cohere digits match whole, a timeout keeps a literal $&", async () => {
  const errorsOf = (id: string) => {
    const errors = getProviderRules(id).errors;
    if (errors === undefined) {
      throw new HardFail(`${id}.json has no errors block`);
    }
    return errors;
  };
  const withStatus = (status: number, message: string) =>
    Object.assign(new Error(message), { status });
  // The provider clients supply the message hooks their rules name; these
  // checks look at the class and the timeout text, so a stub stands in.
  const stubHooks = (id: string) =>
    Object.fromEntries(
      errorsOf(id)
        .rules.filter((rule) => rule.messageHook !== undefined)
        .map((rule) => [rule.messageHook as string, () => "stub message"]),
    );
  const vertex429 = classifyWithProviderRules(
    withStatus(429, "Request timed out."),
    errorsOf("vertex"),
    "vertex",
    "gemini-2.5-flash",
    { hooks: stubHooks("vertex") },
  );
  assert(
    vertex429.constructor.name === "RateLimitError",
    `a Vertex 429 reading "Request timed out." became ${vertex429.constructor.name}, not RateLimitError`,
  );
  const vertexBare = classifyWithProviderRules(
    new Error("Request timed out."),
    errorsOf("vertex"),
    "vertex",
    "claude-sonnet-4-5",
    { hooks: stubHooks("vertex") },
  );
  assert(
    vertexBare.constructor.name === "NetworkError",
    `a status-less "Request timed out." became ${vertexBare.constructor.name}, not NetworkError`,
  );
  const cohere = classifyWithProviderRules(
    withStatus(500, "Internal server error; request identifier 1401"),
    errorsOf("cohere"),
    "cohere",
    undefined,
    { hooks: stubHooks("cohere") },
  );
  assert(
    cohere.constructor.name !== "AuthenticationError",
    "a Cohere 500 naming request identifier 1401 was classified as an authentication error",
  );
  const timeout = classifyWithProviderRules(
    new TimeoutError("Waiting for $& after 30000ms", 30000),
    errorsOf("google-ai"),
    "google-ai",
    "gemini-2.5-flash",
    { hooks: stubHooks("google-ai") },
  );
  assert(
    timeout.message.includes("Waiting for $& after"),
    "the timeout message did not preserve a literal $&",
  );
});

await test("the thinking-limits schema rejects a zero answer reserve", async () => {
  const anthropic = getProviderRules("anthropic");
  const zeroReserve = {
    ...anthropic,
    thinkingLimits: { minBudgetTokens: 1024, answerReserveTokens: 0 },
  };
  assert(
    !providerRulesFileSchema.safeParse(zeroReserve).success,
    "anthropic.json with answerReserveTokens 0 passed the schema",
  );
  assert(
    providerRulesFileSchema.safeParse(anthropic).success,
    "the checked-in anthropic.json no longer passes the schema",
  );
});

/** Source text with comments and template literals blanked out. */
function codeOf(file: string): string {
  return fs
    .readFileSync(path.join(root, file), "utf8")
    .replace(/^\s*(\/\/|\*).*$/gm, "")
    .replace(/`[^`]*`/g, "``");
}

/** Every recorded request body that has `messages`, parsed. */
function requestsWithMessages(): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const raw of requestBodies) {
    try {
      const body = JSON.parse(raw) as Record<string, unknown>;
      if ("messages" in body) {
        out.push(body);
      }
    } catch {
      // not JSON
    }
  }
  return out;
}

await test("OpenAI Chat Completions request fields come from openai-chat.json", async () => {
  const fields = getProviderRules("openai-chat").requestFields;
  if (fields?.maxCompletionTokens === undefined) {
    throw new HardFail(
      "openai-chat.json has no requestFields.maxCompletionTokens",
    );
  }
  const files = [
    "src/lib/providers/openaiChatCompletionsClient.ts",
    "src/lib/providers/openaiChatCompletionsBase.ts",
    "src/lib/providers/catalog/chat/hooks/azureEndpoint.ts",
    "src/lib/providers/catalog/chat/requestPolicies.ts",
    "src/lib/providers/configuredOpenAICompat.ts",
  ];
  const handCoded =
    /\b(?:max_tokens|max_completion_tokens|top_p|presence_penalty|frequency_penalty)\s*:|\.(?:max_tokens|max_completion_tokens|top_p|presence_penalty|frequency_penalty|seed|stop)\b\s*=|"max_completion_tokens"|"max_tokens"/;
  const offenders = files.filter((file) => handCoded.test(codeOf(file)));
  assert(
    offenders.length === 0,
    `OpenAI Chat Completions field names belong in openai-chat.json; found in: ${offenders.join(", ")}`,
  );
  current = "finish:stop";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  requestBodies.length = 0;
  // The penalties and seed are not GenerateOptions fields; stream() passes
  // its options through whole, so it is the call that carries them.
  await nl
    .stream({
      provider: "openai-compatible",
      model: "m",
      input: { text: "hi" },
      maxTokens: 64,
      temperature: 0.2,
      topP: 0.9,
      presencePenalty: 0.5,
      frequencyPenalty: 0.25,
      seed: 7,
      stopSequences: ["END"],
      disableTools: true,
      disableInternalFallback: true,
    } as Parameters<typeof nl.stream>[0])
    .then(async (r) => {
      for await (const _ of r.stream) {
        // drain
      }
    })
    .catch(() => undefined);
  const [sent] = requestsWithMessages();
  if (sent === undefined) {
    throw new HardFail("the stand-in recorded no OpenAI-compatible request");
  }
  assert(
    sent[fields.maxTokens] === 64 &&
      sent[fields.temperature] === 0.2 &&
      sent[fields.topP] === 0.9 &&
      fields.presencePenalty !== undefined &&
      sent[fields.presencePenalty] === 0.5 &&
      fields.frequencyPenalty !== undefined &&
      sent[fields.frequencyPenalty] === 0.25 &&
      fields.seed !== undefined &&
      sent[fields.seed] === 7 &&
      JSON.stringify(sent[fields.stopSequences]) === JSON.stringify(["END"]),
    "the OpenAI-compatible request does not carry openai-chat.json's field names",
  );
  // OpenAI and Azure move a reasoning model's budget to the other field;
  // a classic model keeps the ordinary one.
  for (const [provider, model, moved] of [
    ["openai", "gpt-5-mini", true],
    ["azure", "gpt-5", true],
    ["openai", "gpt-4o-mini", false],
  ] as const) {
    requestBodies.length = 0;
    await nl
      .generate({
        provider,
        model,
        input: { text: "hi" },
        maxTokens: 64,
        disableTools: true,
        disableInternalFallback: true,
      })
      .catch(() => undefined);
    const [sent] = requestsWithMessages();
    if (sent === undefined) {
      throw new HardFail(`the stand-in recorded no ${provider} request`);
    }
    const [kept, dropped] = moved
      ? [fields.maxCompletionTokens, fields.maxTokens]
      : [fields.maxTokens, fields.maxCompletionTokens];
    assert(
      sent[kept] === 64 && !(dropped in sent),
      `${provider} ${model} sent its output budget under the wrong openai-chat.json field`,
    );
  }
});

await test("chatToolsNeedReasoningOff matches dated snapshot ids", () => {
  // The provider strips any "vendor/" prefix before asking, so the family
  // itself is matched against the bare id.
  for (const [model, expected] of [
    ["gpt-5.6-sol-2026-11-05", true],
    ["gpt-5.6-2026-11-05", true],
    ["gpt-6-sol-2026-11-05", true],
    ["gpt-6.1-terra-2026-11-05", true],
    ["gpt-6-astra-2026-11-05", false],
    ["gpt-6-sol-preview", false],
  ] as const) {
    assert(
      inModelFamily("chatToolsNeedReasoningOff", model) === expected,
      `${model}: expected chatToolsNeedReasoningOff to be ${expected}`,
    );
  }
});

// Chat Completions refuses function tools on these models unless reasoning is
// switched off: "function tools conflict with the default 'reasoning_effort'"
// (400, probed live against api.openai.com on 2026-12-25).
for (const call of ["generate", "stream"] as const) {
  await test(`OpenAI: ${call}() sends reasoning_effort "none" only where a model needs it to take tools`, async () => {
    current = "finish:stop";
    const nl = new NeuroLink({ conversationMemory: { enabled: false } });
    for (const [model, withTools, expected] of [
      ["gpt-5.6-sol", true, "none"],
      ["gpt-5.6-terra", true, "none"],
      ["gpt-5.6-luna", true, "none"],
      ["gpt-6-sol", true, "none"],
      ["gpt-6-luna", true, "none"],
      ["gpt-6.1-terra", true, "none"],
      // Dated and provider-prefixed ids are the same model.
      ["gpt-6-sol-2026-11-05", true, "none"],
      ["openai/gpt-6-sol", true, "none"],
      // No tools: the model keeps its default reasoning.
      ["gpt-6-sol", false, undefined],
      // These take tools as they are.
      ["gpt-5.5", true, undefined],
      ["gpt-5.4", true, undefined],
      // These reject "none", so sending it would swap one 400 for another.
      ["gpt-6-astra", true, undefined],
      ["gpt-6.1-sol", true, undefined],
    ] as const) {
      requestBodies.length = 0;
      const options = {
        provider: "openai",
        model,
        input: { text: "hi" },
        disableInternalFallback: true,
        ...(withTools
          ? {
              tools: {
                local_time: tool({
                  description: "The current time",
                  inputSchema: z.object({}),
                  execute: async () => ({ time: "13:30" }),
                }),
              },
            }
          : { disableTools: true }),
      };
      if (call === "generate") {
        await nl.generate(options);
      } else {
        const result = await nl.stream(options);
        for await (const _ of result.stream) {
          // drain
        }
      }
      const [sent] = requestsWithMessages();
      if (sent === undefined) {
        throw new HardFail(`the stand-in recorded no ${model} request`);
      }
      assert(
        Array.isArray(sent.tools) === withTools,
        `${model}: expected the request ${withTools ? "to carry" : "to have no"} tools`,
      );
      assert(
        sent.reasoning_effort === expected,
        `${model} ${withTools ? "with" : "without"} tools: reasoning_effort was ${String(sent.reasoning_effort)}, expected ${String(expected)}`,
      );
    }
  });
}

await test("Anthropic tool declarations take their schema field from anthropic.json", async () => {
  const fields = getProviderRules("anthropic").requestFields;
  if (fields?.toolSchema === undefined) {
    throw new HardFail("anthropic.json has no requestFields.toolSchema");
  }
  const files = [
    "src/lib/core/nativeToolFormat.ts",
    "src/lib/providers/anthropic/client.ts",
    "src/lib/providers/anthropic/structuredOutput.ts",
    "src/lib/providers/googleVertex/client.ts",
  ];
  const offenders = files.filter((file) =>
    /\binput_schema\b|"input_schema"/.test(codeOf(file)),
  );
  assert(
    offenders.length === 0,
    `the tool schema field belongs in anthropic.json; found in: ${offenders.join(", ")}`,
  );
  current = "401-invalid-key";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  const lookup = tool({
    description: "Look up a fact.",
    inputSchema: z.object({ q: z.string() }),
    execute: async () => "Paris",
  });
  for (const extra of [
    { tools: { lookup } },
    {
      schema: z.object({ city: z.string() }),
      output: { format: "json" as const },
      disableTools: true,
    },
  ]) {
    requestBodies.length = 0;
    await nl
      .generate({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        input: { text: "hi" },
        disableInternalFallback: true,
        ...extra,
      } as Parameters<typeof nl.generate>[0])
      .catch(() => undefined);
    const [sent] = requestsWithMessages();
    const tools = (sent?.tools ?? []) as Array<Record<string, unknown>>;
    assert(
      tools.length > 0 &&
        tools.every((t) => typeof t[fields.toolSchema as string] === "object"),
      "an Anthropic tool declaration lacks anthropic.json's schema field",
    );
  }
});

await test("a caller's topK reaches the wire on generate() (Gemini on Vertex)", async () => {
  current = "401-invalid-key";
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  requestBodies.length = 0;
  await nl
    .generate({
      provider: "vertex",
      model: "gemini-2.5-flash",
      credentials: { vertex: { apiKey: "k", baseURL: base } },
      input: { text: "hi" },
      topK: 5,
      disableTools: true,
      disableInternalFallback: true,
    })
    .catch(() => undefined);
  const sent = requestBodies
    .map((raw) => {
      try {
        return JSON.parse(raw) as { generationConfig?: { topK?: number } };
      } catch {
        return undefined;
      }
    })
    .find((body) => body?.generationConfig !== undefined);
  if (sent === undefined) {
    throw new HardFail("the stand-in recorded no Gemini request");
  }
  assert(
    sent.generationConfig?.topK === 5,
    "generate() dropped the caller's topK",
  );
});

await test("output token limits come from limits.json", async () => {
  const limits = getProviderRules("limits").outputTokenLimits;
  if (
    limits === undefined ||
    getProviderRules("limits").modelTokenLimits === undefined
  ) {
    throw new HardFail(
      "limits.json has no outputTokenLimits or modelTokenLimits",
    );
  }
  assert(
    JSON.stringify(PROVIDER_TOKEN_LIMITS) ===
      JSON.stringify({ ...limits.tables, DEFAULT: limits.default }),
    "PROVIDER_TOKEN_LIMITS differs from limits.json",
  );
  assert(
    JSON.stringify(MODEL_TOKEN_LIMITS) ===
      JSON.stringify(getProviderRules("limits").modelTokenLimits),
    "MODEL_TOKEN_LIMITS differs from limits.json",
  );
  for (const [provider, table] of Object.entries(limits.providerTables)) {
    const rows = limits.tables[table];
    assert(
      TokenUtils.getProviderTokenLimit(provider) === rows.default,
      `${provider}: the limit is not limits.json's ${table} default`,
    );
    for (const [model, limit] of Object.entries(rows)) {
      assert(
        TokenUtils.getProviderTokenLimit(provider, model) === limit,
        `${provider}: ${model} is not limits.json's ${table} entry`,
      );
    }
  }
  assert(
    TokenUtils.getProviderTokenLimit("no-such-provider") === limits.default,
    "an unknown provider does not get limits.json's default",
  );
  assert(
    !/case "|"claude-|"gpt-|"gemini-/.test(
      codeOf("src/lib/constants/tokens.ts"),
    ),
    "tokens.ts still hand-codes a provider table or model id",
  );
  const broken = {
    ...getProviderRules("limits"),
    outputTokenLimits: {
      ...limits,
      providerTables: { openai: "NO_SUCH_TABLE" },
    },
  };
  assert(
    !providerRulesFileSchema.safeParse(broken).success,
    "a providerTables entry naming a missing table passed the schema",
  );
});

await test("the Vertex Claude default model comes from vertex.json", async () => {
  const model = getFamilyDefaultModel("vertex", "claude");
  assert(
    model === getProviderRules("vertex").familyDefaultModels?.claude,
    "getFamilyDefaultModel does not read vertex.json",
  );
  assert(
    !/"claude-sonnet-4-5@20250929",\n\s*\);/.test(
      fs.readFileSync(
        path.join(root, "src/lib/providers/googleVertex/client.ts"),
        "utf8",
      ),
    ),
    "the Vertex Claude paths still fall back to a hard-coded model",
  );
});

await test("a Vertex image count with no model is checked against vision.json's default", async () => {
  const vertex = getProviderRules("vision").imageLimits?.vertex;
  const limit = typeof vertex === "number" ? vertex : vertex?.default;
  if (limit === undefined) {
    throw new HardFail("vision.json has no vertex image limit");
  }
  let threw = false;
  try {
    ProviderImageAdapter.validateImageCount(limit + 1, "vertex");
  } catch {
    threw = true;
  }
  ProviderImageAdapter.validateImageCount(limit, "vertex");
  assert(
    threw,
    "a Vertex call with no model and too many images passed validation",
  );
});

await test("provider policies preserve spelling, aliases and match order", async () => {
  assert(
    matchesProviderTrait("bedrock", "canonicalLimitLookup") &&
      !matchesProviderTrait("aws", "canonicalLimitLookup") &&
      !matchesProviderTrait("AWS", "canonicalLimitLookup", { aliases: true }) &&
      matchesProviderTrait("AWS", "canonicalLimitLookup", {
        aliases: true,
        caseSensitive: false,
      }) &&
      matchesProviderTrait("BEDROCK", "canonicalLimitLookup", {
        caseSensitive: false,
      }) &&
      !matchesProviderTrait("AWS", "canonicalLimitLookup", {
        caseSensitive: false,
      }),
    "alias expansion and case folding must be independent",
  );
  assert(
    matchProviderDescriptor("googleVertex", { aliases: true })?.name ===
      "vertex" &&
      !matchProviderDescriptor("googlevertex", { aliases: true }) &&
      findBuiltInDescriptor("googlevertex")?.name === "vertex",
    "the original alias lookup changed",
  );
  assert(
    matchesProviderTrait("google", "googleImageBase64") &&
      !matchesProviderTrait("gemini", "googleImageBase64") &&
      matchesProviderTrait("perplexity", "perplexityAttribution") &&
      matchesProviderTrait("mistral", "handVisionModels") &&
      matchesProviderTrait("codex", "proxyCodex") &&
      matchesProviderTrait("anthropic-subscription", "subscriptionLogin"),
    "literal catalog and proxy spellings changed",
  );
  assert(
    descriptorHasHook("aws", "bedrock.healthConfig") &&
      descriptorHasHook("ollama", "ollama.streamToolGate") &&
      descriptorHasHook("litellm", "litellm.connectivityHeaders") &&
      !descriptorHasHook("openai", "litellm.modelsEndpoint"),
    "health hooks or existing Ollama hooks changed",
  );
  assert(
    findModelEnvGroup("azureOpenai")?.vars[0] === "AZURE_OPENAI_MODEL" &&
      findModelEnvGroup("googleVertex")?.label === "Vertex" &&
      findModelEnvGroup("aws") === undefined,
    "factory substring precedence changed",
  );
  assert(
    inModelFamily("registryEconomy", "FLASH") &&
      !inModelFamily("fastRoute", "FLASH") &&
      inModelFamily("grokAdaptiveThinking", "claude-opus-4-6") &&
      !inModelFamily("grokAdaptiveThinking", "claude-opus-4-6-preview") &&
      !inModelFamily("geminiId", "Gemini-3"),
    "model family case or boundaries changed",
  );
});

await test("native routes retain each host's operation modes", async () => {
  for (const [provider, model, wire, generate, stream] of [
    ["aws", "x", "bedrock-converse", "json", "stream"],
    ["anthropic", "x", "anthropic-messages", "json", "stream"],
    ["vertex", "gateway/CLAUDE", "anthropic-messages", "json", "stream"],
    ["vertex", "gemini-3", "gemini", "stream", "stream"],
    ["google-ai", "gemini-3", "gemini", "stream", "stream"],
    ["sagemaker", "x", "hf-tgi", "json", "stream-or-synthetic"],
  ] as const) {
    const route = resolveNativeDialect(provider, model);
    assert(
      route?.wire === wire &&
        nativeTransportMode(route, "generate") === generate &&
        nativeTransportMode(route, "stream") === stream,
      `incorrect native route for ${provider} and ${model}`,
    );
  }
  assert(
    resolveNativeDialect("vertex", "claude-sonnet-5")?.transportHook ===
      "vertex.messages" &&
      resolveNativeDialect("vertex", "gemini-3")?.historyHook ===
        "vertex.geminiHistory" &&
      !resolveNativeDialect("openai", "claude") &&
      !resolveNativeDialect("mistral", "gemini") &&
      getRequestDefault("gemini", "temperature") === 1 &&
      getRequestDefault("sagemaker", "temperature") === 0.7 &&
      getRequestDefault("sagemaker", "topP") === 0.9 &&
      getRequestDefault("bedrock", "systemPrompt").length > 0,
    "native defaults, hooks or Chat Completions boundary changed",
  );
  const rules = getProviderRules("descriptors");
  const descriptor = rules.descriptors?.find(
    (entry) => entry.native && !entry.native.overrides,
  );
  if (!descriptor?.native) {
    throw new HardFail("missing native descriptor");
  }
  const native = descriptor.native;
  const override = { ...native, family: "claudeRoutedOnVertex" };
  for (const invalid of [
    { traitLists: { unknownPolicy: ["vertex"] } },
    { traitLists: { healthKeyBypass: [] } },
    { modelEnvGroups: [{ match: ["x"], label: "X", vars: ["bad"] }] },
    { requestDefaults: { topP: 1.1 } },
    { requestDefaults: { systemPrompt: "" } },
    { descriptors: [{ ...descriptor, wire: "openai-chat" }] },
    ...[
      { wire: "unknown" },
      { generate: "guess" },
      { stream: "json" },
      { system: "unknown" },
      { transportHook: "unqualified" },
      { historyHook: "" },
      { overrides: [{ ...override, family: "unknownFamily" }] },
      { overrides: [override, override] },
      { unexpected: true },
    ].map((patch) => ({
      descriptors: [{ ...descriptor, native: { ...native, ...patch } }],
    })),
  ]) {
    assert(
      !providerRulesFileSchema.safeParse({ ...rules, ...invalid }).success,
      "invalid native or policy data passed validation",
    );
  }
});

await test("stopping at start closes the native loop stream", async () => {
  let closed = false;
  const stream = (async function* () {
    try {
      yield { content: "unread" };
    } finally {
      closed = true;
    }
  })();
  const events = nativeLoopEvents(
    {
      stream,
      resultPromise: Promise.resolve({
        text: "unread",
        toolCalls: [],
        toolExecutions: [],
        usage: { inputTokens: 1, outputTokens: 1 },
        finishReason: "stop",
        rawStopReason: undefined,
        aborted: false,
        conversation: [],
      }),
    },
    {
      provider: "anthropic",
      model: "fixture",
      requestId: "fixture",
      usage: () => ({ input: 1, output: 1, total: 2 }),
    },
  );
  const first = await events.next();
  assert(!first.done && first.value.type === "start", "expected start first");
  await events.return(undefined);
  assert(closed, "native stream stayed open after start");
});

await test("stopping at start does not wait for a native stream's first chunk", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let closed = false;
  const stream = (async function* () {
    try {
      await gate;
      yield { content: "late" };
    } finally {
      closed = true;
    }
  })();
  const events = nativeLoopEvents(
    {
      stream,
      resultPromise: Promise.resolve({
        text: "late",
        toolCalls: [],
        toolExecutions: [],
        usage: { inputTokens: 1, outputTokens: 1 },
        finishReason: "stop",
        rawStopReason: undefined,
        aborted: false,
        conversation: [],
      }),
    },
    {
      provider: "anthropic",
      model: "fixture",
      requestId: "fixture",
      usage: () => ({ input: 1, output: 1, total: 2 }),
    },
  );
  const first = await events.next();
  assert(!first.done && first.value.type === "start", "expected start first");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    events.return(undefined).then(() => "returned"),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("hung"), 1000);
    }),
  ]);
  clearTimeout(timer);
  release();
  assert(outcome === "returned", "return() waited for the first chunk");
  for (let tick = 0; tick < 10 && !closed; tick++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert(closed, "native stream was not closed once its first chunk arrived");
});

await test("a native loop keeps its final answer and paired tool records", async () => {
  const collected = await collectNativeLoop(
    {
      stream: (async function* () {
        yield { content: "earlier", reasoning: "why" };
        yield { content: "answer" };
      })(),
      resultPromise: Promise.resolve({
        text: "answer",
        toolCalls: [{ id: "a", name: "lookup", args: { n: 1 } }],
        toolExecutions: [
          { id: "a", name: "lookup", input: { n: 1 }, output: 2 },
        ],
        usage: { inputTokens: 3, outputTokens: 2 },
        finishReason: "stop",
        rawStopReason: "end_turn",
        aborted: false,
        conversation: [],
      }),
    },
    {
      provider: "anthropic",
      model: "fixture",
      requestId: "fixture",
      stepsUsed: () => 2,
      usage: ({ inputTokens, outputTokens }) => ({
        input: inputTokens,
        output: outputTokens,
        total: inputTokens + outputTokens,
      }),
    },
  );
  assert(
    collected.content === "answer" &&
      collected.reasoning === "why" &&
      collected.stepsUsed === 2 &&
      collected.rawFinishReason === "end_turn" &&
      collected.usage?.total === 5 &&
      collected.toolCalls[0]?.toolCallId === "a" &&
      collected.toolExecutions[0]?.output === 2,
    "native collection lost the final answer or tool pairing",
  );
});

await test("hand-written provider descriptors come from descriptors.json", async () => {
  const entries = getProviderRules("descriptors").descriptors;
  if (entries === undefined) {
    throw new HardFail("descriptors.json has no descriptors");
  }
  const built = PROVIDER_DESCRIPTORS.slice(0, entries.length);
  assert(
    JSON.stringify(built.map((d) => d.name)) ===
      JSON.stringify(entries.map((e) => e.name)),
    "PROVIDER_DESCRIPTORS does not start with descriptors.json's entries in order",
  );
  const formats = getProviderRules("credentials").apiKeyFormats ?? {};
  for (const [i, entry] of entries.entries()) {
    const descriptor = built[i];
    assert(
      entry.apiKeyFormat === undefined ||
        descriptor.apiKeyFormatPattern?.source === formats[entry.apiKeyFormat],
      `${entry.name}: apiKeyFormat does not resolve to credentials.json's pattern`,
    );
    assert(
      JSON.stringify(descriptor.envVars) === JSON.stringify(entry.envVars) &&
        descriptor.localRuntime === entry.localRuntime,
      `${entry.name}: the runtime descriptor differs from descriptors.json`,
    );
  }
  assert(
    descriptorHasHook("ollama", "ollama.serviceDiagnostic") &&
      descriptorHasHook("local", "ollama.serviceDiagnostic") &&
      !descriptorHasHook("lm-studio", "ollama.serviceDiagnostic"),
    "hooks are not read from descriptors.json by name and alias",
  );
  assert(
    findBuiltInDescriptor("bedrock")?.liveStatusCheck === false &&
      findBuiltInDescriptor("openai")?.liveStatusCheck === undefined,
    "liveStatusCheck is not read from descriptors.json",
  );
  // Every timeout the descriptor type declares is accepted by the rules schema.
  const withPerKTimeout = {
    ...getProviderRules("descriptors"),
    descriptors: [
      {
        ...entries[0],
        timeouts: { ...entries[0].timeouts, decideMsPerKStateTokens: 150 },
      },
    ],
  };
  assert(
    providerRulesFileSchema.safeParse(withPerKTimeout).success,
    "descriptors.json rejects timeouts.decideMsPerKStateTokens",
  );
  const shared = [
    "src/lib/neurolink.ts",
    "src/lib/utils/providerUtils.ts",
    "src/lib/models/modelRegistry.ts",
    "src/lib/action/actionInputs.ts",
    "src/lib/constants/retry.ts",
    "src/lib/mcp/servers/aiProviders/aiCoreServer.ts",
    "src/lib/factories/providerDescriptors.ts",
  ];
  const nameCheck =
    /(===|!==)\s*"(ollama|bedrock|sagemaker|litellm|lm-studio|llamacpp|openai|anthropic|vertex|google-ai|googleai|azure|mistral|huggingface)"|case "(ollama|bedrock|openai|anthropic|vertex|googleai|azure|gemini|google-ai|huggingface|mistral|litellm)":/;
  const offenders = shared.filter((file) => nameCheck.test(codeOf(file)));
  assert(
    offenders.length === 0,
    `provider traits belong in descriptors.json; a provider-name check is back in: ${offenders.join(", ")}`,
  );
  const both = {
    ...getProviderRules("descriptors"),
    descriptors: [
      { ...entries[0], defaultModel: "x", defaultModelFrom: "ollama" },
    ],
  };
  assert(
    !providerRulesFileSchema.safeParse(both).success,
    "a descriptor with both defaultModel and defaultModelFrom passed the schema",
  );
});

await test("retry policies come from retry.json", async () => {
  const policies = getProviderRules("retry").retryPolicies;
  if (policies === undefined) {
    throw new HardFail("retry.json has no retryPolicies");
  }
  assert(
    JSON.stringify(PROVIDER_RETRY) === JSON.stringify(policies.tables),
    "PROVIDER_RETRY differs from retry.json",
  );
  for (const [provider, table] of Object.entries(policies.providerTables)) {
    assert(
      JSON.stringify(RetryUtils.getProviderRetryConfig(provider)) ===
        JSON.stringify(policies.tables[table]),
      `${provider}: the retry policy is not retry.json's ${table}`,
    );
  }
  assert(
    JSON.stringify(RetryUtils.getProviderRetryConfig("no-such-provider")) ===
      JSON.stringify(policies.default),
    "an unknown provider does not get retry.json's default",
  );
});

await test("credential checks come from credentials.json", async () => {
  const checks = getProviderRules("credentials").credentialChecks;
  if (checks === undefined) {
    throw new HardFail("credentials.json has no credentialChecks");
  }
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/API_KEY|AWS_|AZURE|GOOGLE|VERTEX|HF_TOKEN/.test(key)) {
      delete process.env[key];
    }
  }
  try {
    for (const [spelling, check] of Object.entries(checks)) {
      const result = validateProviderEnvVars(spelling);
      if (check === "none") {
        assert(
          result.isValid && result.missingVars.length === 0,
          `${spelling}: a "none" check still reported missing variables`,
        );
      } else {
        assert(
          !result.isValid && result.missingVars.length > 0,
          `${spelling}: the ${check} check did not run`,
        );
      }
    }
    assert(
      validateProviderEnvVars("no-such-provider").warnings.some((w) =>
        w.startsWith("Unknown provider"),
      ),
      "a spelling missing from credentialChecks is not reported as unknown",
    );
    for (const inherited of ["constructor", "toString", "__proto__"]) {
      const result = validateProviderEnvVars(inherited);
      assert(
        result.warnings.some((w) => w.startsWith("Unknown provider")),
        `"${inherited}" was treated as a provider spelling`,
      );
    }
  } finally {
    Object.assign(process.env, saved);
  }
});

await test("the MCP provider report derives capabilities from provider data", async () => {
  const tool = aiCoreServer.tools["check-provider-status"];
  const report = async (provider: string) => {
    const result = (await tool.execute(
      { provider, includeCapabilities: true },
      {},
    )) as {
      data?: { providers?: Array<{ capabilities?: Record<string, unknown> }> };
    };
    return result.data?.providers?.[0]?.capabilities ?? {};
  };
  const ollama = await report("ollama");
  const anthropic = await report("anthropic");
  assert(
    ollama.localExecution === true &&
      ollama.openSource === true &&
      ollama.streaming === true,
    "the ollama report does not follow its descriptor and descriptors.json labels",
  );
  assert(
    anthropic.multimodal === true &&
      anthropic.maxTokens === TokenUtils.getProviderTokenLimit("anthropic"),
    "the anthropic report does not follow vision.json and limits.json",
  );
  const alias = await report("local");
  assert(
    JSON.stringify(alias) === JSON.stringify(ollama),
    "an alias does not report the same capabilities as its provider",
  );
  for (const provider of ["voyage", "jina", "stability"]) {
    assert(
      (await report(provider)).streaming === false,
      `${provider} returns no text, but is reported as streaming`,
    );
  }
  const unknown = await report("no-such-provider");
  assert(
    unknown.streaming === false &&
      unknown.multimodal === false &&
      unknown.localExecution === false,
    "an unknown provider is reported with capabilities",
  );
});

await test("Gemini: the default model comes from gemini.json, and a small maxTokens leaves room for thoughts", async () => {
  // gemini.json is the one place the Gemini default is written; the
  // google-ai descriptor and both Gemini clients read it.
  const gemini = getProviderRules("gemini");
  assert(
    gemini.defaultModel === "gemini-3.8-flash" &&
      getDefaultGeminiModel() === gemini.defaultModel,
    "gemini.json defaultModel must be gemini-3.8-flash and getDefaultGeminiModel() must return it",
  );
  assert(
    findBuiltInDescriptor("google-ai")?.defaultModel === gemini.defaultModel,
    "the google-ai descriptor must take its defaultModel from gemini.json",
  );
  const headroom = gemini.reasoning?.unrequestedThinkingHeadroomTokens;
  if (!headroom) {
    throw new HardFail(
      "gemini.json has no reasoning.unrequestedThinkingHeadroomTokens",
    );
  }

  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  const savedModel = process.env.GOOGLE_AI_MODEL;
  delete process.env.GOOGLE_AI_MODEL;
  const send = async (
    options: Record<string, unknown>,
  ): Promise<{
    config: Record<string, unknown>;
    url: string;
    finishReason?: string;
  }> => {
    requestBodies.length = 0;
    requestUrls.length = 0;
    const result = await nl.generate({
      provider: "google-ai",
      input: { text: "hi" },
      disableTools: true,
      disableInternalFallback: true,
      ...options,
    } as Parameters<typeof nl.generate>[0]);
    const index = requestUrls.findIndex((url) =>
      /:(?:stream)?generateContent/i.test(url),
    );
    if (index < 0) {
      throw new HardFail(
        "the stand-in recorded no Gemini generateContent call",
      );
    }
    const sent = JSON.parse(requestBodies[index]) as {
      generationConfig?: Record<string, unknown>;
    };
    return {
      config: sent.generationConfig ?? {},
      url: requestUrls[index],
      finishReason: result?.finishReason,
    };
  };
  try {
    current = "gemini:STOP";
    // No model named: the request goes to gemini.json's default.
    const unnamed = await send({ maxTokens: 20 });
    assert(
      unnamed.url.includes(`/models/${gemini.defaultModel}:`),
      "a google-ai call with no model did not go to gemini.json's defaultModel",
    );
    // A model that thinks unasked gets the headroom on top of maxTokens.
    assert(
      unnamed.config.maxOutputTokens === 20 + headroom,
      "gemini-3.8-flash with maxTokens 20 and no thinking did not send maxTokens plus the headroom",
    );
    // A maxTokens at or above the threshold already leaves room: unchanged.
    const below = gemini.reasoning?.unrequestedThinkingHeadroomBelowMaxTokens;
    if (!below) {
      throw new HardFail(
        "gemini.json has no reasoning.unrequestedThinkingHeadroomBelowMaxTokens",
      );
    }
    const large = await send({ model: "gemini-3.8-flash", maxTokens: below });
    assert(
      large.config.maxOutputTokens === below,
      "a maxTokens at the headroom threshold was not sent unchanged",
    );
    // Thinking asked for: maxTokens is sent as is.
    const thinking = await send({
      model: "gemini-3.8-flash",
      maxTokens: 20,
      thinkingConfig: { thinkingLevel: "low" },
    });
    assert(
      thinking.config.maxOutputTokens === 20,
      "with thinking on, maxOutputTokens was not maxTokens",
    );
    // A Flash-Lite model does not think unasked: no headroom.
    const lite = await send({ model: "gemini-3.5-flash-lite", maxTokens: 20 });
    assert(
      lite.config.maxOutputTokens === 20,
      "gemini-3.5-flash-lite (not in thinksByDefault) did not send maxTokens unchanged",
    );
    // stopSequences and topK reach the request, and a reply cut short by
    // the output limit says so.
    current = "gemini:MAX_TOKENS";
    const cut = await send({
      model: "gemini-3.8-flash",
      maxTokens: 20,
      stopSequences: ["5"],
      topK: 3,
    });
    assert(
      JSON.stringify(cut.config.stopSequences) === JSON.stringify(["5"]) &&
        cut.config.topK === 3,
      "stopSequences or topK did not reach the Google AI request",
    );
    assert(
      cut.finishReason === "length",
      'a Google AI reply that ended with MAX_TOKENS did not report finishReason "length"',
    );
  } finally {
    try {
      await nl.shutdown?.();
    } finally {
      if (savedModel === undefined) {
        delete process.env.GOOGLE_AI_MODEL;
      } else {
        process.env.GOOGLE_AI_MODEL = savedModel;
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 9. Transport, discovery, routing and recovery come from their topic files.
// ---------------------------------------------------------------------------

await test("no provider hand-codes a default base URL or a Bearer header", async () => {
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.name.endsWith(".ts") &&
        !full.includes(`${path.sep}rules${path.sep}`)
      ) {
        const text = fs.readFileSync(full, "utf8");
        if (
          /_DEFAULT_BASE_URL = "https?:/.test(text) ||
          /Bearer \$\{/.test(text.replace(/^\s*(\/\/|\*).*$/gm, ""))
        ) {
          offenders.push(path.relative(path.join(root, "src", "lib"), full));
        }
      }
    }
  };
  walk(path.join(root, "src", "lib", "providers"));
  // Bearer headers built from config (configured decide and OpenAI-compatible
  // endpoints) and the OAuth/Google-token sign-in paths stay code by design.
  const allowed = new Set([
    path.join("providers", "configuredDecision.ts"),
    path.join("providers", "configuredOpenAICompat.ts"),
    path.join("providers", "anthropic", "client.ts"),
    path.join("providers", "googleVertex", "client.ts"),
    path.join("providers", "nvidiaNim", "constants.ts"),
  ]);
  const unexpected = offenders.filter((file) => !allowed.has(file));
  if (unexpected.length > 0) {
    console.error("hand-coded transport:", unexpected);
  }
  assert(
    unexpected.length === 0,
    `${unexpected.length} provider file(s) hand-code a base URL or Bearer header instead of transport.json`,
  );
});

await test("each recovery in recovery.json retries with the recorded request bytes", async () => {
  const golden = JSON.parse(
    fs.readFileSync(
      path.join(here, "fixtures", "provider-recovery-requests.json"),
      "utf8",
    ),
  ).requests as Record<string, string[]>;
  const seen: string[] = [];
  const reply = (res: http.ServerResponse, code: number, payload: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
      delete body.metadata;
      seen.push(JSON.stringify(body));
      const url = req.url ?? "";
      if (url.includes("/chat/completions")) {
        if (url.startsWith("/rf400/") && body.response_format) {
          return reply(res, 400, {
            error: {
              message:
                "The model does not support 'json_schema' response format. Supported formats: text",
            },
          });
        }
        if (url.startsWith("/nim400/") && body.chat_template) {
          return reply(res, 400, {
            error: {
              message:
                "Request field chat_template is not supported for this model",
            },
          });
        }
        const json =
          !!body.response_format ||
          JSON.stringify(body.messages ?? [])
            .toLowerCase()
            .includes("json");
        return reply(res, 200, {
          id: "c1",
          object: "chat.completion",
          created: 1,
          model: body.model ?? "m",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: json ? '{"city":"Paris"}' : "done",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        });
      }
      const cfg = body.generationConfig ?? {};
      if (
        url.startsWith("/vx400/") &&
        (cfg.responseSchema || cfg.responseJsonSchema)
      ) {
        return reply(res, 400, {
          error: {
            code: 400,
            message:
              "The specified schema produces a constraint that has too many states for serving.",
            status: "INVALID_ARGUMENT",
          },
        });
      }
      const gemini = {
        candidates: [
          {
            content: { role: "model", parts: [{ text: '{"city":"Paris"}' }] },
            finishReason: "STOP",
            index: 0,
          },
        ],
        usageMetadata: {
          promptTokenCount: 5,
          candidatesTokenCount: 1,
          totalTokenCount: 6,
        },
      };
      if (/stream/i.test(url)) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify(gemini)}\n\n`);
        return;
      }
      reply(res, 200, gemini);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const saved = { ...process.env };
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  const schema = z.object({ city: z.string() });
  const mismatched: string[] = [];
  const check = async (key: string, run: () => Promise<unknown>) => {
    seen.length = 0;
    await run();
    if (JSON.stringify(seen) !== JSON.stringify(golden[key])) {
      mismatched.push(key);
      const want = golden[key] ?? [];
      const at = seen.findIndex((body, i) => body !== want[i]);
      const got = seen[at] ?? "";
      const expected = want[at] ?? "";
      let offset = 0;
      while (offset < got.length && got[offset] === expected[offset]) {
        offset++;
      }
      console.error(
        `recovery fixture ${key}: ${seen.length} request(s) vs ${want.length}; request ${at} differs at byte ${offset}`,
      );
      console.error(
        "  got     :",
        got.slice(Math.max(0, offset - 60), offset + 120),
      );
      console.error(
        "  recorded:",
        expected.slice(Math.max(0, offset - 60), offset + 120),
      );
    }
  };
  try {
    Object.assign(process.env, {
      NVIDIA_NIM_API_KEY: "local-fixture-key",
      NVIDIA_NIM_BASE_URL: `${base}/nim400/v1`,
      NVIDIA_NIM_CHAT_TEMPLATE: "{{ messages }}",
      OPENAI_COMPATIBLE_API_KEY: "local-fixture-key",
      OPENAI_COMPATIBLE_BASE_URL: `${base}/rf400/v1`,
      OPENAI_COMPATIBLE_MODEL: "mock-model",
    });
    const common = {
      input: { text: "hi" },
      disableTools: true,
      disableInternalFallback: true,
    };
    await check("nvidia-nim:meta/llama-3.1-8b-instruct", () =>
      nl.generate({
        ...common,
        provider: "nvidia-nim",
        model: "meta/llama-3.1-8b-instruct",
      }),
    );
    await check("openai-compatible:mock-model", () =>
      nl.generate({
        ...common,
        provider: "openai-compatible",
        model: "mock-model",
        schema,
        output: { format: "json" },
      }),
    );
    for (const model of ["gemini-3.8-flash", "gemini-2.5-flash"]) {
      await check(`vertex:${model}`, () =>
        nl.generate({
          ...common,
          provider: "vertex",
          model,
          schema,
          output: { format: "json" },
          credentials: {
            vertex: { apiKey: "express-key", baseURL: `${base}/vx400` },
          },
        }),
      );
    }
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, saved);
    await nl.shutdown?.();
    server.close();
  }
  assert(
    mismatched.length === 0,
    `${mismatched.length} recovery fixture(s) sent different request bytes than the recorded ones`,
  );
});

await test("generate() and stream() declare a tool's parameters the same way", async () => {
  // tool({ parameters }) and a tool carrying inputSchema must reach the wire
  // with their full schema on both paths; generate() used to send `parameters`
  // tools as an empty object schema.
  const bodies: Array<{
    tools?: Array<{ function?: { name?: string; parameters?: unknown } }>;
  }> = [];
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
      bodies.push(body);
      const base = { id: "c1", created: 1, model: body.model ?? "m" };
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "done" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const saved = { ...process.env };
  Object.assign(process.env, {
    OPENAI_COMPATIBLE_API_KEY: "local-fixture-key",
    OPENAI_COMPATIBLE_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    OPENAI_COMPATIBLE_MODEL: "mock-model",
  });
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  const args = z.object({ a: z.number(), b: z.number() });
  const execute = async ({ a, b }: { a: number; b: number }) => ({
    sum: a + b,
  });
  // tool() returns its argument unchanged, so plain objects are exactly what
  // the docs' tool({ parameters }) form produces; its types only name
  // inputSchema, which is why the parameters form is written out here.
  const styles: Record<string, unknown> = {
    parameters: { description: "Add two numbers.", parameters: args, execute },
    inputSchema: {
      description: "Add two numbers.",
      inputSchema: args,
      execute,
    },
  };
  const declared = (name: string) => {
    const found = bodies[0]?.tools?.find((t) => t.function?.name === name);
    return JSON.stringify(found?.function?.parameters ?? null);
  };
  const problems: string[] = [];
  try {
    for (const [style, addTool] of Object.entries(styles)) {
      const opts = {
        provider: "openai-compatible",
        model: "mock-model",
        input: { text: "add 2 and 3" },
        tools: { add: addTool },
        disableInternalFallback: true,
        maxSteps: 1,
      } as Parameters<typeof nl.generate>[0];
      bodies.length = 0;
      await nl.generate(opts);
      const onGenerate = declared("add");
      bodies.length = 0;
      const streamed = await nl.stream(opts as Parameters<typeof nl.stream>[0]);
      for await (const _ of streamed.stream) {
        // drain
      }
      const onStream = declared("add");
      const props =
        (
          JSON.parse(onGenerate) as {
            properties?: Record<string, unknown>;
          } | null
        )?.properties ?? {};
      if (!("a" in props) || !("b" in props)) {
        problems.push(`${style}: generate() declared no a/b`);
      }
      if (onGenerate !== onStream) {
        problems.push(
          `${style}: generate() and stream() declared different schemas`,
        );
      }
    }
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, saved);
    await nl.shutdown?.();
    server.close();
  }
  if (problems.length > 0) {
    console.error("tool schema problems:", problems);
  }
  assert(
    problems.length === 0,
    `${problems.length} tool-schema mismatch(es) between generate() and stream()`,
  );
});

await test("models.json and providerMaxTokens reject unknown and missing entries", async () => {
  const models = getProviderRules("models");
  const limits = getProviderRules("limits");
  const ceilings = Object.keys(PROVIDER_MAX_TOKENS).filter(
    (key) => key !== "default",
  );
  const registryCheck = (facts: typeof models) =>
    assertRegistryAliasFacts(facts, MODEL_REGISTRY, DEFAULT_MODEL_ALIASES);
  const manifestCheck = (facts: typeof models, tokens: typeof limits) =>
    assertManifestFacts(facts, tokens, MANIFEST_REGISTRY, ceilings);
  registryCheck(models);
  manifestCheck(models, limits);

  const rejected: Array<[string, () => void]> = [];
  const registryCase = (name: string, edit: (f: typeof models) => void) => {
    const facts = structuredClone(models);
    edit(facts);
    rejected.push([name, () => registryCheck(facts)]);
  };
  const manifestCase = (
    name: string,
    edit: (f: typeof models, l: typeof limits) => void,
  ) => {
    const facts = structuredClone(models);
    const tokens = structuredClone(limits);
    edit(facts, tokens);
    rejected.push([name, () => manifestCheck(facts, tokens)]);
  };
  registryCase("ghost registry model", (f) => {
    f.modelAliases!.openai["ghost-model"] = [];
  });
  registryCase("ghost registry provider", (f) => {
    f.modelAliases!.ghost = { "gpt-4o": ["gpt4o"] };
  });
  registryCase("missing registry model", (f) => {
    delete f.modelAliases!.openai["gpt-4o"];
  });
  registryCase("ghost precedence", (f) => {
    f.aliasPrecedence!["ghost-alias"] = "ghost-model";
  });
  registryCase("missing precedence", (f) => {
    delete f.aliasPrecedence!["claude-opus-latest"];
  });
  registryCase("ghost extra alias", (f) => {
    f.extraAliases!.ghost = "ghost-model";
  });
  registryCase("changed shorthand", (f) => {
    f.shorthandAliases!.LATEST_OPENAI = "ghost-model";
  });
  manifestCase("ghost manifest model", (f) => {
    f.manifestAliases!.anthropic["ghost-model"] = ["ghost-alias"];
  });
  manifestCase("ghost manifest provider", (f) => {
    f.manifestAliases!.ghost = { "ghost-model": [] };
  });
  manifestCase("priced manifest model", (f) => {
    f.manifestAliases!.openai = { "gpt-4o": f.modelAliases!.openai["gpt-4o"] };
  });
  manifestCase("ghost ceiling model", (_f, l) => {
    l.providerMaxTokens!.providers.openai.models["ghost-model"] = 1;
  });
  manifestCase("ghost ceiling provider", (_f, l) => {
    l.providerMaxTokens!.providers.ghost = { default: 1, models: {} };
  });

  const accepted = rejected.filter(([, run]) => {
    try {
      run();
      return true;
    } catch {
      return false;
    }
  });
  assert(
    accepted.length === 0,
    `accepted: ${accepted.map(([name]) => name).join(", ")}`,
  );
});

await test("a deleted manifest alias override does not fall back to the registry list", async () => {
  const overrides = getProviderRules("models").manifestAliases!.anthropic;
  const saved = overrides["claude-sonnet-5-5"];
  delete overrides["claude-sonnet-5-5"];
  let threw = false;
  try {
    aliasesOfManifestModel("anthropic", "claude-sonnet-5-5");
  } catch {
    threw = true;
  } finally {
    overrides["claude-sonnet-5-5"] = saved;
  }
  assert(threw, "the manifest took another list instead of failing");
});

await test("the factory default read from the JSON alone is what createProvider passes", async () => {
  // The factory default is what is left with no model in the environment.
  // Earlier cases set some, and registration reads them once, so register
  // again without them.
  const savedEnv = { ...process.env };
  for (const name of Object.keys(process.env)) {
    if (/(_MODEL(_ID)?|_DEPLOYMENT(_ID)?)$/.test(name)) {
      delete process.env[name];
    }
  }
  ProviderRegistry.clearRegistrations();
  await ProviderRegistry.registerAllProviders();
  const readJson = (file: string) =>
    JSON.parse(
      fs.readFileSync(path.join(root, "src/lib/providers", file), "utf8"),
    );
  const rules = (id: string) =>
    fs.existsSync(path.join(root, `src/lib/providers/rules/${id}.json`))
      ? readJson(`rules/${id}.json`)
      : {};
  // The reading rule of rules/README.md "Factory default model".
  const expected = new Map<string, string | undefined>();
  for (const d of readJson("rules/descriptors.json").descriptors) {
    const own = rules(d.name);
    const described = d.defaultModelFrom
      ? rules(d.defaultModelFrom).defaultModel
      : d.defaultModel;
    expected.set(
      d.name,
      own.factoryDefaultModel ??
        own.registryDefaultModel ??
        (described || undefined),
    );
  }
  for (const file of fs.readdirSync(
    path.join(root, "src/lib/providers/catalog"),
  )) {
    if (!file.endsWith(".json") || file.endsWith(".schema.json")) {
      continue;
    }
    const entry = readJson(`catalog/${file}`);
    expected.set(
      entry.id,
      entry.models.registryDefaultModel ?? entry.models.default,
    );
  }

  const problems: string[] = [];
  for (const [provider, model] of expected) {
    const registration = ProviderFactory.getProviderInfo(provider);
    if (!registration) {
      problems.push(`${provider} is not registered`);
      continue;
    }
    const original = registration.constructor;
    let passed: string | undefined = "<not constructed>";
    // Returns an empty stand-in once it has the model. Throwing instead would
    // make createProvider log an error trace for every provider.
    registration.constructor = async (name?: string) => {
      passed = name;
      return {} as never;
    };
    try {
      await ProviderFactory.createProvider(provider);
    } catch {
      problems.push(`${provider}: createProvider threw`);
    } finally {
      registration.constructor = original;
    }
    if (passed !== model) {
      problems.push(`${provider}: JSON ${model}, factory ${passed}`);
    }
  }
  Object.assign(process.env, savedEnv);
  ProviderRegistry.clearRegistrations();
  for (const { name } of PROVIDER_DESCRIPTORS) {
    if (!expected.has(name)) {
      problems.push(`${name} has no descriptor or catalog entry`);
    }
  }
  if (problems.length > 0) {
    console.error("factory default problems:", problems);
  }
  assert(
    problems.length === 0,
    `${problems.length} factory default mismatch(es)`,
  );
});

await test("PROVIDER_MAX_TOKENS is limits.json providerMaxTokens", async () => {
  const block = getProviderRules("limits").providerMaxTokens;
  const expected = {
    ...Object.fromEntries(
      Object.entries(block?.providers ?? {}).map(([provider, row]) => [
        provider,
        { default: row.default, ...row.models },
      ]),
    ),
    default: block?.default,
  };
  const sorted = (value: unknown) =>
    JSON.stringify(value, (_key, v) =>
      v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).sort())
        : v,
    );
  assert(
    sorted(PROVIDER_MAX_TOKENS) === sorted(expected),
    "PROVIDER_MAX_TOKENS and limits.json providerMaxTokens differ",
  );
});

h1.close();
h2.close();
await runSuite();
