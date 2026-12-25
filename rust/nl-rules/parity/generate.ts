/**
 * Writes what the TypeScript code answers for every provider and lookup the
 * `nl-rules` crate implements. `cargo test` compares the crate against it.
 *
 *   pnpm exec tsx rust/nl-rules/parity/generate.ts <output.json> [sample.json]
 *
 * This is not a test suite. It reads the code from `src/`, because the rule
 * readers are not exported from the built package. Requests and replies are
 * captured at `fetch`; nothing leaves the process.
 */

import { writeFileSync } from "node:fs";
import {
  MODEL_CONTEXT_WINDOWS,
  getCatalogOutputCeiling,
} from "../../../src/lib/constants/contextWindows.js";
import { RetryUtils } from "../../../src/lib/constants/retry.js";
import { TokenUtils } from "../../../src/lib/constants/tokens.js";
import { ProviderFactory } from "../../../src/lib/factories/providerFactory.js";
import { ProviderRegistry } from "../../../src/lib/factories/providerRegistry.js";
import {
  PROVIDER_DESCRIPTORS,
  findBuiltInDescriptor,
} from "../../../src/lib/factories/providerDescriptors.js";
import {
  MODEL_ALIASES,
  resolveProviderModelAlias,
  resolveSamplingParams,
} from "../../../src/lib/models/modelRegistry.js";
import {
  buildCatalogEntries,
  getCatalogJsonEntries,
} from "../../../src/lib/providers/catalog/loader.js";
import { getChatProfile } from "../../../src/lib/providers/catalog/chat/profiles.js";
import { profileTimeout } from "../../../src/lib/providers/catalog/chat/requestPolicies.js";
import { ConfiguredOpenAICompatProvider } from "../../../src/lib/providers/configuredOpenAICompat.js";
import {
  buildAPIError,
  v3ResponseFormatToOpenAI,
} from "../../../src/lib/providers/openaiChatCompletionsClient.js";
import { classifyWithProviderRules } from "../../../src/lib/providers/rules/errorRules.js";
import {
  getFinishReasonMap,
  translateFinishReason,
} from "../../../src/lib/providers/rules/finishReasons.js";
import { inModelFamily } from "../../../src/lib/providers/rules/modelFamilies.js";
import { getProviderRules } from "../../../src/lib/providers/rules/registry.js";
import {
  compileToolNameRules,
  getToolChoiceMap,
  getToolNameRules,
  translateToolChoice,
} from "../../../src/lib/providers/rules/toolRules.js";
import {
  getUsageDialect,
  readUsageCounts,
} from "../../../src/lib/providers/rules/wireUsage.js";
import {
  redactQuotedUrlSecrets,
  redactUrlForError,
  redactUrlSecrets,
} from "../../../src/lib/utils/logSanitize.js";
import { hasRestrictedOutputLimit } from "../../../src/lib/utils/modelDetection.js";
import { withProviderRetry } from "../../../src/lib/utils/providerRetry.js";
import { parseRetryAfterMs } from "../../../src/lib/utils/retryAfter.js";
import { TimeoutError } from "../../../src/lib/utils/timeout.js";
import {
  getSafeMaxTokens,
  resolveClaudeMaxTokens,
} from "../../../src/lib/utils/tokenLimits.js";
import { extractTokenUsage } from "../../../src/lib/utils/tokenUtils.js";
import { inputs, random } from "./samples.js";

const out = process.argv[2];
const sampleOut = process.argv[3];
if (!out) {
  throw new Error("usage: generate.ts <output.json> [sample.json]");
}

const NOW = Date.parse("2026-10-18T12:00:00Z");
Date.now = () => NOW;
const KEY = "sk-test-not-real-0000000000000000000000000000000000000000";

const cases: { op: string; args: unknown; expected: unknown }[] = [];
/** Edge inputs, one of each, which the recorded sample always holds. */
const edges: { op: string; args: unknown; expected: unknown }[] = [];
const add = (op: string, args: unknown, expected: unknown) =>
  cases.push({ op, args, expected: expected === undefined ? null : expected });

/** Runs `answer`; a thrown error becomes `{ threw: message }`. */
const attempt = <T>(answer: () => T): T | { threw: string } => {
  try {
    return answer();
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) };
  }
};

const basePath = process.env.PATH;
const useEnv = (env: Record<string, string>) => {
  process.env = { PATH: basePath, ...env };
};
useEnv({});

const catalog = new Map(
  buildCatalogEntries().map((e) => [String(e.providerName), e]),
);
const catalogJson = getCatalogJsonEntries();
const rulesIds = [
  "anthropic",
  "azure",
  "bedrock",
  "cohere",
  "gemini",
  "google-ai",
  "litellm",
  "llamacpp",
  "lm-studio",
  "nvidia-nim",
  "ollama",
  "openai",
  "openai-chat",
  "openai-compatible",
  "openrouter",
  "proxy",
  "sagemaker",
  "vertex",
];
const profileIds = PROVIDER_DESCRIPTORS.filter(
  (d) => d.wire === "openai-chat" && !catalog.has(d.name),
).map((d) => String(d.name));
const chatIds = [...profileIds, ...catalog.keys()];

// ------------------------------------------------------------- descriptors

for (const d of PROVIDER_DESCRIPTORS) {
  add(
    "provider",
    { name: d.name },
    {
      name: d.name,
      aliases: [...d.aliases],
      credentialsKey: d.credentialsKey,
      defaultModel: d.defaultModel,
      toolSupport: d.toolSupport,
      apiKeyEnv: d.envVars.apiKey ?? null,
      apiKeyFallbackEnvs: [...(d.envVars.fallbacks ?? [])],
      baseUrlEnv: d.envVars.baseURL ?? null,
      modelEnv: d.envVars.model ?? null,
      extraRequiredEnv: [...(d.envVars.extraRequired ?? [])],
      setupUrl: d.setupUrl ?? null,
    },
  );
  for (const name of [d.name, ...d.aliases, String(d.name).toUpperCase()]) {
    add("resolve", { name }, findBuiltInDescriptor(name)?.name);
  }
}
for (const name of ["", "nope", "open ai"]) {
  add("resolve", { name }, findBuiltInDescriptor(name)?.name);
}

// Set before any provider is built: building one can start a request.
type Wire = { url: string; body: Record<string, unknown> };
let reply: { status: number; body: unknown } = { status: 200, body: {} };
let seen: Wire | undefined;

const completion = (finish: string | null, usage: unknown) => ({
  id: "x",
  model: "m",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "hi" },
      finish_reason: finish,
    },
  ],
  ...(usage === undefined ? {} : { usage }),
});

globalThis.fetch = async (url, init) => {
  if (!String(url).includes("/chat/completions")) {
    return new Response(JSON.stringify({ data: [] }), {
      headers: { "content-type": "application/json" },
    });
  }
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  seen = { url: String(url), body };
  if (body.stream) {
    const full = reply.body as ReturnType<typeof completion> & {
      usage?: unknown;
    };
    const chunk = {
      id: "x",
      model: "m",
      choices: [
        {
          index: 0,
          delta: { content: "hi" },
          finish_reason: full.choices[0].finish_reason,
        },
      ],
      usage: full.usage,
    };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }
  return new Response(JSON.stringify(reply.body), {
    status: reply.status,
    headers: { "content-type": "application/json" },
  });
};

// -------------------------------------------------------------- connection

type Creds = { apiKey?: string; baseURL?: string; accountId?: string };

const build = (id: string, model: string | undefined, creds?: Creds) => {
  const entry = catalog.get(id);
  return new ConfiguredOpenAICompatProvider(
    entry ?? getChatProfile(id as Parameters<typeof getChatProfile>[0]),
    model,
    undefined,
    creds,
  );
};
const call = <T>(target: object, method: string, ...args: unknown[]): T =>
  Reflect.get(target, method).apply(target, args) as T;

/** Every variable a provider reads for its connection. */
const envFor = (id: string): Record<string, string> => {
  const d = findBuiltInDescriptor(id);
  const env: Record<string, string> = {};
  if (d?.envVars.apiKey) {
    env[d.envVars.apiKey] = KEY;
  }
  for (const name of d?.envVars.extraRequired ?? []) {
    env[name] = name.endsWith("BASE_URL") ? "http://127.0.0.1:9/v1" : "acct-1";
  }
  return env;
};

const connectVariants = (id: string) => {
  const d = findBuiltInDescriptor(id);
  const base = envFor(id);
  const variants: {
    env: Record<string, string>;
    creds?: Creds;
    model?: string;
  }[] = [
    { env: base },
    { env: {} },
    { env: base, model: "given/model-1" },
    {
      env: base,
      creds: {
        apiKey: "  sk-test-not-real-cred-0000000000000000000000000000000 ",
      },
    },
    {
      env: {},
      creds: { apiKey: KEY, baseURL: "http://127.0.0.1:9/custom/v1/" },
    },
    { env: base, creds: { baseURL: "  ", apiKey: "  " } },
    { env: {}, creds: { apiKey: KEY, accountId: " acct-2 " } },
  ];
  for (const name of [d?.envVars.baseURL, d?.envVars.model]) {
    if (name) {
      variants.push({
        env: {
          ...base,
          [name]:
            name === d?.envVars.model
              ? "env-model"
              : " http://127.0.0.1:9/env ",
        },
      });
    }
  }
  for (const name of d?.envVars.fallbacks ?? []) {
    variants.push({ env: { [name]: KEY } });
  }
  if (id === "perplexity") {
    variants.push({
      env: base,
      creds: { baseURL: "https://api.perplexity.ai" },
    });
  }
  if (id === "openrouter") {
    variants.push({
      env: {
        ...base,
        OPENROUTER_REFERER: " https://example.test ",
        OPENROUTER_APP_NAME: "app",
      },
    });
  }
  if (id === "openai" || id === "ollama") {
    for (const baseURL of [
      "https://api.openai.com",
      "https://api.openai.com/",
      "https://api.openai.com/v1",
      "http://127.0.0.1:9",
      "http://127.0.0.1:9///",
      "http://127.0.0.1:9/v1/",
    ]) {
      variants.push({ env: base, creds: { baseURL } });
    }
  }
  return variants;
};

// Built as `generate()` builds a provider: through the registry, which picks
// the model when none is named. The registry reads the environment when it
// registers.
const register = async (env: Record<string, string>) => {
  useEnv(env);
  ProviderRegistry.clearRegistrations();
  ProviderFactory.clearRegistrations();
  await ProviderRegistry.registerAllProviders();
};

const unnamed = (model: string) => (model.trim() === "" ? "" : model);

const connected = async (id: string, model?: string, creds?: Creds) => {
  const credentialsKey = findBuiltInDescriptor(id)?.credentialsKey ?? id;
  try {
    const p = await ProviderFactory.createProvider(
      id,
      model,
      undefined,
      undefined,
      creds ? { [credentialsKey]: creds } : undefined,
    );
    const config = Reflect.get(p, "config") as {
      apiKey: string;
      baseURL: string;
    };
    return {
      baseUrl: config.baseURL,
      apiKey: config.apiKey,
      // A name blank after `trim()` counts as none to `resolveModelName`,
      // which then lists the server's models.
      model: unnamed(Reflect.get(p, "modelName") as string),
      fallbackModelName: call<string>(p, "getFallbackModelName"),
      headers: call<Record<string, string>>(p, "getAuthHeaders"),
      url: call<string>(p, "getChatCompletionsURL", "m"),
    };
  } catch (error) {
    return { threw: error instanceof Error ? error.message : String(error) };
  }
};

for (const id of chatIds) {
  for (const v of connectVariants(id)) {
    await register(v.env);
    add(
      "connect",
      {
        provider: id,
        env: v.env,
        model: v.model ?? null,
        credentials: v.creds ?? {},
      },
      await connected(id, v.model, v.creds),
    );
  }
}

// Every alias of the TypeScript model registry, named to every chat provider:
// the crate gives the same model and parameters, or refuses.
for (const id of chatIds) {
  const env = envFor(id);
  await register(env);
  for (const alias of Object.keys(MODEL_ALIASES)) {
    add(
      "connect",
      { provider: id, env, model: alias, credentials: {} },
      await connected(id, alias),
    );
    add(
      "sampling",
      { provider: id, model: alias },
      resolveSamplingParams(
        id,
        alias,
        { temperature: 0.5, topP: 0.9 },
        "parity",
      ),
    );
  }
}

// ------------------------------------------- requests and replies on the wire

type DoGenerate = {
  doGenerate: (options: Record<string, unknown>) => Promise<{
    finishReason: unknown;
    usage: unknown;
  }>;
};

const PROMPT = [{ role: "user", content: [{ type: "text", text: "hello" }] }];
const MESSAGES = [{ role: "user", content: "hello" }];
const TOOL = {
  type: "function",
  name: "lookup",
  description: "d",
  inputSchema: { type: "object", properties: {} },
};
const SCHEMA_FORMAT = {
  type: "json",
  schema: { type: "object", properties: { a: { type: "string" } } },
};

const requestOptions: Record<string, unknown>[] = [
  {},
  {
    maxOutputTokens: 77,
    temperature: 0.5,
    topP: 0.9,
    presencePenalty: 0.1,
    frequencyPenalty: 0.2,
    seed: 7,
    stopSequences: ["a", "b"],
  },
  { maxOutputTokens: 40000, temperature: 0.3 },
  { topP: 0.4, stopSequences: [] },
  { tools: [TOOL], toolChoice: { type: "auto" } },
  { tools: [TOOL], toolChoice: { type: "required" } },
  { toolChoice: { type: "required" } },
  { responseFormat: SCHEMA_FORMAT },
  { responseFormat: SCHEMA_FORMAT, tools: [TOOL] },
  { responseFormat: { type: "json" } },
  {
    responseFormat: { type: "json" },
    prompt: [
      { role: "user", content: [{ type: "text", text: "as JSON please" }] },
    ],
  },
];

const bodyModels = (id: string) => [
  ...new Set([
    catalog.get(id)?.defaultModel ?? "served-model",
    "gpt-5.4",
    "o3-mini",
    "vendor/gemini-2.5-pro",
    "claude-opus-5",
    "claude-sonnet-4-5",
    "openai/o1",
  ]),
];

const askOnce = async (
  id: string,
  model: string,
  options: Record<string, unknown>,
) => {
  const p = build(id, model, { apiKey: KEY, baseURL: "http://127.0.0.1:9/v1" });
  const wireModel = await call<Promise<DoGenerate>>(p, "getAISDKModel");
  seen = undefined;
  return wireModel.doGenerate({ prompt: PROMPT, ...options });
};

for (const id of chatIds) {
  useEnv(envFor(id));
  for (const [index, model] of bodyModels(id).entries()) {
    for (const [number, options] of requestOptions.entries()) {
      // Every option set on the first model, a shorter set on the others.
      if (index > 0 && ![0, 1, 2, 7].includes(number)) {
        continue;
      }
      reply = { status: 200, body: completion("stop", undefined) };
      let thrown: string | undefined;
      const limit =
        (options.maxOutputTokens as number | undefined) ??
        getSafeMaxTokens(id, model);
      try {
        await askOnce(id, model, {
          ...options,
          ...(limit === undefined ? {} : { maxOutputTokens: limit }),
        });
      } catch (error) {
        thrown = error instanceof Error ? error.message : String(error);
      }
      const wire = seen as Wire | undefined;
      const body = wire?.body;
      const prompt = options.prompt as
        | { content: { text: string }[] }[]
        | undefined;
      const format = options.responseFormat as Parameters<
        typeof v3ResponseFormatToOpenAI
      >[0];
      // What the tool layer hands on, taken from the wire: tool schemas are
      // rewritten by TypeScript code, which the crate does not do.
      const given = {
        model,
        messages: prompt
          ? [{ role: "user", content: prompt[0].content[0].text }]
          : MESSAGES,
        maxTokens: limit ?? null,
        temperature: options.temperature ?? null,
        topP: options.topP ?? null,
        presencePenalty: options.presencePenalty ?? null,
        frequencyPenalty: options.frequencyPenalty ?? null,
        seed: options.seed ?? null,
        stop: options.stopSequences ?? [],
        tools: body?.tools ?? (options.tools ? [{ type: "function" }] : null),
        toolChoice:
          body?.tool_choice ??
          (options.toolChoice as { type: string } | undefined)?.type ??
          null,
        responseFormat: format ? v3ResponseFormatToOpenAI(format) : null,
        stream: body?.stream === true,
        // `tools` and `responseFormat` above are what TypeScript sends.
        wireSchemas: true,
        maxTokensResolved: limit !== undefined,
      };
      add("body", { provider: id, request: given }, body ?? { threw: thrown });
    }
  }
}

// Reply decoding: finish reasons and usage, for every provider.
const usages: unknown[] = [
  undefined,
  { prompt_tokens: 100, completion_tokens: 40, total_tokens: 150 },
  { prompt_tokens: 100, completion_tokens: 40, total_tokens: 0 },
  {
    prompt_tokens: 100,
    completion_tokens: 40,
    total_tokens: 140,
    prompt_tokens_details: { cached_tokens: 30 },
    completion_tokens_details: { reasoning_tokens: 7 },
  },
  {
    prompt_tokens: 10,
    completion_tokens: 4,
    prompt_tokens_details: { cached_tokens: 30 },
    completion_tokens_details: { reasoning_tokens: 9 },
  },
  {
    prompt_tokens: -1,
    completion_tokens: 4,
    prompt_tokens_details: { cached_tokens: 3 },
  },
  {
    completion_tokens: 4,
    prompt_tokens_details: { cached_tokens: 3 },
    completion_tokens_details: { reasoning_tokens: -2 },
  },
  {
    prompt_tokens: 5,
    completion_tokens: 6,
    prompt_tokens_details: { cached_tokens: -3 },
  },
];
const finishes = [
  "stop",
  "length",
  "tool_calls",
  "content_filter",
  "function_call",
  "eos",
  "end_turn",
  "STOP",
  null,
];

// Read from the analytics of `stream()`, which carries the turn loop's counts
// (the loop `generate()` runs too).
for (const id of chatIds) {
  useEnv(envFor(id));
  const usageSet = id === "openai" ? usages : [usages[3]];
  // A stream without a finish reason is a truncation error, not a result.
  const finishSet =
    id === "openai" ? finishes.filter((f) => f !== null) : ["length"];
  for (const usage of usageSet) {
    for (const finish of finishSet) {
      reply = { status: 200, body: completion(finish, usage) };
      const p = build(id, "served-model", {
        apiKey: KEY,
        baseURL: "http://127.0.0.1:9/v1",
      });
      const streamed = await p.stream({
        input: { text: "hello" },
        disableTools: true,
      });
      for await (const chunk of streamed.stream) {
        void chunk;
      }
      const analytics = (await streamed.analytics) as {
        tokenUsage: unknown;
        context: { finishReason: string };
      };
      add(
        "reply",
        { usage: usage ?? null, finish },
        {
          finish: analytics.context.finishReason,
          usage: analytics.tokenUsage,
        },
      );
    }
  }
}

// ----------------------------------------------------------------- errors

type ErrorRuleJson = {
  status?: number | number[];
  statusRange?: number[];
  messageStatus?: number | number[];
  patternStatuses?: number[];
  bodyErrorType?: string | string[];
  errorName?: string | string[];
  errorCode?: string | string[];
  pattern?: string;
  allPatterns?: string[];
  notPattern?: string;
  messageWhen?: { pattern: string }[];
  caseSensitive?: boolean;
};

const list = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

const genericMessages = [
  "Incorrect API key provided",
  "Invalid API key",
  "API_KEY_INVALID",
  "Unauthorized",
  "Rate limit reached",
  "model_not_found",
  "Model not found",
  "The model `x` does not exist",
  "deployment d-1 not found",
  "unknown model route",
  "unknown model: q",
  "unable to access this model",
  "The model gateway route was not found",
  "Not Found",
  "no such route",
  "ECONNREFUSED 127.0.0.1",
  "network unreachable",
  "Connection error.",
  "Internal server error",
  "Bad Gateway",
  "error 503 while routing",
  "status code 502",
  "max_tokens (500) exceeds the model limit",
  "429 Too Many Requests",
  "HTTP/1.1 401",
  "something odd happened",
  "see https://user:secret@host.test/path?token=abc#frag now",
  "Quota exceeded",
  "insufficient_quota",
  "context_length_exceeded: maximum context length is 8 tokens",
  "model 'llama' not found, try pulling it first",
  "billing: insufficient balance",
  "access denied",
];

const rulesOf = (id: string): ErrorRuleJson[] => {
  const entry = catalogJson.find((e) => e.id === id);
  if (entry) {
    return entry.errorRules as ErrorRuleJson[];
  }
  const rulesId = id;
  return (getProviderRules(rulesId).errors?.rules ?? []) as ErrorRuleJson[];
};

const errorInputs = (id: string) => {
  const rules = rulesOf(id);
  const statuses = new Set<number>([
    400, 401, 403, 404, 408, 409, 422, 429, 500, 502, 503, 599,
  ]);
  const triggers: { message: string; type?: string }[] = [];
  const own = new Set<number>();
  for (const rule of rules) {
    const named = [
      ...list(rule.status),
      ...list(rule.statusRange),
      ...list(rule.messageStatus),
      ...list(rule.patternStatuses),
    ];
    for (const status of named) {
      for (const near of [status - 1, status, status + 1]) {
        if (near >= 400 && near <= 599) {
          statuses.add(near);
          own.add(status);
        }
      }
    }
    for (const status of list(rule.messageStatus)) {
      triggers.push(
        { message: `error ${status}` },
        { message: `${status} {}` },
        { message: `id ${status} tokens` },
      );
    }
    for (const type of list(rule.bodyErrorType)) {
      triggers.push({ message: "typed", type });
    }
    for (const name of [...list(rule.errorName), ...list(rule.errorCode)]) {
      triggers.push({ message: String(name) });
    }
    for (const source of [
      rule.pattern,
      ...(rule.allPatterns ?? []),
      rule.notPattern,
      ...(rule.messageWhen ?? []).map((c) => c.pattern),
    ]) {
      if (!source) {
        continue;
      }
      const regex = new RegExp(source, rule.caseSensitive ? "" : "i");
      const hits = inputs(source, 6).filter((text) => regex.test(text));
      for (let i = 0; i < Math.min(4, hits.length); i++) {
        triggers.push({ message: hits[random(hits.length)] });
      }
    }
    if (rule.allPatterns) {
      const parts = rule.allPatterns.map((s) =>
        inputs(s, 4).find((t) => new RegExp(s, "i").test(t) && t.trim()),
      );
      triggers.push({ message: parts.join(" ") });
    }
  }
  return { statuses: [...statuses], own: [...own], triggers };
};

const describe = (error: unknown) => {
  const e = error as Error & { statusCode?: number; retryAfterMs?: number };
  return {
    class: e.constructor.name,
    message: e.message,
    status: e.statusCode ?? null,
    retryAfterMs: e.retryAfterMs ?? null,
  };
};

const HEADERS: Record<string, string>[] = [
  {},
  { "retry-after": "3" },
  { "retry-after": "61" },
  { "retry-after": "Sun, 18 Oct 2026 12:00:30 GMT" },
  { "x-ratelimit-reset": "6m0s" },
  { "x-ratelimit-remaining": "0" },
];

for (const id of chatIds) {
  useEnv(envFor(id));
  const connection = {
    provider: id,
    env: {},
    model: "served-model",
    credentials: { apiKey: KEY, baseURL: "http://u:pw@127.0.0.1:9/v1?k=1" },
  };
  let p: ConfiguredOpenAICompatProvider;
  try {
    p = build(id, connection.model, connection.credentials);
  } catch {
    continue;
  }
  const classify = async (
    status: number,
    message: string,
    type: string | undefined,
    headers: Record<string, string>,
  ) => {
    const body =
      random(12) === 0
        ? message
        : JSON.stringify({ error: { message, ...(type ? { type } : {}) } });
    const raw = await buildAPIError(
      "http://127.0.0.1:9/v1/chat/completions",
      { model: "served-model", messages: [] },
      new Response(body, { status, headers }),
    );
    add(
      "classify",
      { connection, failure: { kind: "http", status, headers, body } },
      describe(call(p, "handleProviderError", raw)),
    );
  };
  const { statuses, own, triggers } = errorInputs(id);
  for (const status of statuses) {
    await classify(status, "something odd happened", undefined, {});
  }
  const near = [...new Set([...own, 400, 401, 403, 404, 429, 500])];
  for (const [index, trigger] of triggers.entries()) {
    await classify(400, trigger.message, trigger.type, {});
    await classify(
      near[index % near.length],
      trigger.message,
      trigger.type,
      {},
    );
    await classify(
      near[(index + 3) % near.length],
      trigger.message,
      trigger.type,
      {},
    );
  }
  for (const [index, message] of genericMessages.entries()) {
    await classify(
      near[index % near.length],
      message,
      undefined,
      HEADERS[index % HEADERS.length],
    );
    await classify(400, message, undefined, {});
    await classify(404, message, undefined, {});
  }
  await classify(429, "slow down", "insufficient_quota", {});
  const transport: {
    message: string;
    causeMessage?: string;
    errorCode?: string;
    timedOut?: boolean;
  }[] = [
    {
      message: "fetch failed",
      causeMessage: "connect ECONNREFUSED 127.0.0.1:9",
      errorCode: "ECONNREFUSED",
    },
    {
      message: "fetch failed",
      causeMessage: "other side closed",
      errorCode: "UND_ERR_SOCKET",
    },
    { message: "fetch failed", causeMessage: "bad http://a:b@h.test/x?sig=1" },
    { message: "boom" },
    {
      message: "Timed out after 5ms at http://u:p@h.test/?t=1",
      timedOut: true,
    },
  ];
  for (const failure of transport) {
    let raw: Error;
    if (failure.timedOut) {
      raw = new TimeoutError(failure.message, 5);
    } else {
      const cause = failure.causeMessage
        ? Object.assign(
            new Error(failure.causeMessage),
            failure.errorCode ? { code: failure.errorCode } : {},
          )
        : undefined;
      raw = new TypeError(failure.message, { cause });
    }
    add(
      "classify",
      {
        connection,
        failure: { kind: "transport", errorName: raw.name, ...failure },
      },
      describe(call(p, "handleProviderError", raw)),
    );
  }
}

// The shared default rules are TypeScript code; these inputs are built from
// the text of their patterns.
const DEFAULT_PATTERNS = [
  "API_KEY_INVALID|Invalid API key|Unauthorized|invalid_api_key",
  "rate limit|model_not_found|model not found",
  "model[_ ]?not[_ ]?found|(?:unknown|no such|invalid|unsupported) model( route| gateway| api)?",
  "\\b(?:model|deployment)\\b( route| endpoint| hosts| x-1\\.5)? (?:does not exist|not found|unavailable|not available|not supported)",
  "(?:does not exist|not found) .{0,9}(?:model|deployment)( server| v2)?",
  "unable to access.{0,9}model( proxy)?",
  "ECONNRESET|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|connection",
  "server error|bad gateway|service unavailable|gateway timeout",
  "error \\D{0,12} 5\\d\\d|5\\d\\d \\D{0,12} error|status(?: code)? \\D{0,12} 5\\d\\d",
];
for (const id of ["openai-compatible", "groq"]) {
  useEnv(envFor(id));
  const connection = {
    provider: id,
    env: {},
    model: "served-model",
    credentials: { apiKey: KEY, baseURL: "http://127.0.0.1:9/v1" },
  };
  const p = build(id, connection.model, connection.credentials);
  for (const source of DEFAULT_PATTERNS) {
    for (const message of inputs(source, 8)) {
      for (const status of [400, 404]) {
        const body = JSON.stringify({ error: { message } });
        const raw = await buildAPIError(
          "http://127.0.0.1:9",
          { model: "served-model", messages: [] },
          new Response(body, { status }),
        );
        add(
          "classify",
          { connection, failure: { kind: "http", status, headers: {}, body } },
          describe(call(p, "handleProviderError", raw)),
        );
      }
    }
  }
}

// The errors blocks of the native providers' rules files.
for (const id of rulesIds) {
  const errors = getProviderRules(id).errors;
  if (!errors) {
    continue;
  }
  const hooks = {
    "vertex.modelUnavailable": () => "<hook>",
    "vertex.rateLimit": () => "<hook>",
  };
  const vars = {
    model: "served-model",
    baseURL: "http://h.test",
    fallbackModel: "fb",
  };
  const { statuses, triggers } = errorInputs(id);
  const tried = [
    ...triggers,
    ...genericMessages.map((message) => ({
      message,
      type: undefined as string | undefined,
    })),
  ];
  for (const [index, trigger] of tried.entries()) {
    for (const status of [undefined, statuses[index % statuses.length], 400]) {
      const body = trigger.type
        ? JSON.stringify({ error: { type: trigger.type } })
        : undefined;
      const raw = Object.assign(new Error(trigger.message), {
        ...(status === undefined ? {} : { status, statusCode: status }),
        ...(body ? { responseBody: body } : {}),
      });
      const result = classifyWithProviderRules(
        raw,
        errors,
        id,
        "served-model",
        { hooks, vars: () => vars },
      );
      add(
        "rulesClassify",
        {
          id,
          model: "served-model",
          vars,
          failure: {
            message: trigger.message,
            status: status ?? null,
            body: body ?? null,
          },
        },
        result.message.includes("<hook>")
          ? { hook: true }
          : { class: result.constructor.name, message: result.message },
      );
    }
  }
}

// ------------------------------------------------------------------ retry

for (const status of [400, 401, 408, 409, 429, 499, 500, 503, 599]) {
  for (const headers of HEADERS) {
    for (const type of [undefined, "insufficient_quota"]) {
      const body = JSON.stringify({
        error: { message: "m", ...(type ? { type } : {}) },
      });
      const raw = await buildAPIError(
        "http://127.0.0.1:9",
        { model: "m", messages: [] },
        new Response(body, { status, headers }),
      );
      const waits: number[] = [];
      await withProviderRetry(
        async () => {
          throw raw;
        },
        undefined,
        "parity",
        async (ms) => {
          waits.push(ms);
        },
      ).catch(() => undefined);
      // `withProviderRetry` marks a suppressed error, so each case gets its own.
      add("retry", { status, headers, body }, waits);
    }
  }
}

const hints = [
  "0",
  "1",
  "1.5",
  "0.0004",
  "120",
  "60.001",
  "99999999999999999999",
  "",
  " 7 ",
  "7s",
  "500ms",
  "6m0s",
  "1h30m",
  "2H",
  "0.49999999999999994ms",
  "1.4999999999999998ms",
  "0.5ms",
  "2.5ms",
  "1.5m",
  "5x",
  "soon",
  "Sun, 18 Oct 2026 12:00:00 GMT",
  "Sun, 18 Oct 2026 12:01:00 GMT",
  "Sat, 17 Oct 2026 12:00:00 GMT",
  "2026-10-18T12:00:05Z",
  "2026-10-18T12:00:05.250Z",
  "2026-10-18T17:30:09+05:30",
  "1000000000",
  "1792324860",
  "1792324860000",
  "1792324799.5",
  "999999999",
];
// Date-like text, most of it slightly wrong: the crate reads a value as
// `Date.parse` does, or refuses it.
const two = (n: number) => String(n).padStart(2, "0");
const maybe = <T>(usual: T, odd: T[]): T =>
  random(6) === 0 ? odd[random(odd.length)] : usual;
for (let i = 0; i < 1500; i++) {
  const year = maybe(String(2025 + random(4)), [
    "26",
    "1969",
    "0000",
    "10000",
    "+002026",
  ]);
  const month = random(12);
  const day = maybe(two(1 + random(28)), ["00", "29", "30", "31", "32", "7"]);
  const hour = maybe(two(random(24)), ["24", "25", "7"]);
  const minute = maybe(two(random(60)), ["60", "5"]);
  const second = maybe(two(random(60)), ["60", "61"]);
  const names = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
  const weekday = maybe("Sun", ["Mon", "Sunday", "Xyz", "sun"]);
  const monthName = maybe(names[month], ["october", "OCT", "Foo"]);
  const zone = maybe(" GMT", [" UTC", "", " +0100", " PST"]);
  const offset = maybe("Z", ["", "z", "+05:30", "-08:00", "+24:00", "+0530"]);
  const seconds = maybe(`:${second}`, ["", `:${second}.5`, `:${second}.1234`]);
  hints.push(
    i % 2
      ? `${weekday}, ${day} ${monthName} ${year} ${hour}:${minute}:${second}${zone}`
      : `${year}-${maybe(two(month + 1), ["00", "13", "1"])}-${day}${maybe("T", [" ", "t"])}${hour}:${minute}${seconds}${offset}`,
  );
}
// Durations, which `Date.parse` must not read.
for (let i = 0; i < 1500; i++) {
  let text = "";
  for (let n = random(3); n >= 0; n--) {
    text += `${random(random(2) ? 100 : 100000)}${random(4) ? "" : `.${random(1000)}`}`;
    text += ["ms", "s", "m", "h", "S", "M", "H"][random(7)];
  }
  hints.push(text);
}
hints.push(
  "-1",
  "1.",
  "+5",
  "Dec",
  "GMT",
  "later",
  "in 5",
  "5 seconds",
  "2026",
  "tomorrow",
);
for (const value of hints) {
  for (const header of ["retry-after", "x-ratelimit-reset"]) {
    const headers = { [header]: value.trim() };
    add("retryAfter", { headers }, parseRetryAfterMs(headers));
  }
}

for (const provider of [
  ...chatIds,
  ...rulesIds,
  "OpenAI",
  "google_ai",
  "Azure-OpenAI",
  "nope",
]) {
  add("retryPolicy", { provider }, RetryUtils.getProviderRetryConfig(provider));
}

// --------------------------------------------------------------- tables

for (const id of rulesIds) {
  const file = getProviderRules(id);
  for (const table of Object.keys(file.finishReasons ?? {})) {
    const map = getFinishReasonMap(id, table);
    const raws = [
      ...Object.keys(map.map),
      "unknown",
      "STOP",
      "",
      null,
      undefined,
    ];
    for (const raw of raws) {
      for (const cap of [false, true]) {
        add(
          "finish",
          { id, table, raw: raw ?? null, cap },
          translateFinishReason(map, raw, cap),
        );
      }
    }
  }
  for (const table of Object.keys(file.toolChoices ?? {})) {
    const map = getToolChoiceMap(id, table);
    for (const mode of ["auto", "none", "required", "tool", "other", ""]) {
      add("toolChoice", { id, table, mode }, translateToolChoice(map, mode));
    }
    for (const tool of ["lookup", ""]) {
      add(
        "toolChoice",
        { id, table, tool },
        translateToolChoice(map, { type: "tool", toolName: tool }),
      );
    }
  }
  if (file.toolNames) {
    const names = compileToolNameRules(getToolNameRules(id));
    for (const name of [
      "a",
      "my.tool",
      "9lives",
      "",
      "a b/c",
      "é",
      "x😀y",
      "n".repeat(70),
      "-a",
      "_ok-1",
    ]) {
      const clean = names.sanitize(name);
      const taken = new Set([
        clean,
        `${clean.slice(0, getToolNameRules(id).maxLength - 2)}_2`,
      ]);
      add(
        "toolName",
        { id, name, maxLength: getToolNameRules(id).maxLength },
        {
          valid: names.isValid(name),
          sanitized: clean,
          unique: names.unique(clean, (n) => taken.has(n)),
        },
      );
    }
  }
  for (const [dialect] of Object.entries(file.usageDialects ?? {})) {
    const rules = getUsageDialect(id, dialect);
    const paths = [...rules.input, ...rules.output, ...rules.total];
    for (let i = 0; i < 40; i++) {
      const source: Record<string, unknown> = {};
      for (const path of paths) {
        const value = [undefined, 0, 3, 11, null, 3, 11, "3", true, -2][
          random(10)
        ];
        if (value === undefined) {
          continue;
        }
        const keys = path.split(".");
        let at = source;
        for (const key of keys.slice(0, -1)) {
          at = (at[key] ??= {}) as Record<string, unknown>;
        }
        at[keys[keys.length - 1]] = value;
      }
      const counts = readUsageCounts(rules, source);
      add("usageCounts", { id, dialect, source }, [
        counts.promptTokens,
        counts.completionTokens,
        counts.total,
      ]);
    }
  }
}

const usageRules = getProviderRules("usage");
const usagePaths = [
  ...new Set([
    ...Object.values(usageRules.usageFields ?? {}).flatMap((f) => f.paths),
    ...(usageRules.usageRebase?.whenAnyPresent ?? []),
    ...(usageRules.usageRebase?.unlessAnyPresent ?? []),
    usageRules.usageRebase?.uncachedInput ?? "",
    usageRules.usageRebase?.cacheWrite ?? "",
  ]),
].filter(Boolean);
for (let i = 0; i < 6000; i++) {
  const usage: Record<string, unknown> = {};
  const count = 1 + random(6);
  for (let n = 0; n < count; n++) {
    const keys = usagePaths[random(usagePaths.length)].split(".");
    let at = usage;
    for (const key of keys.slice(0, -1)) {
      at = (
        typeof at[key] === "object" && at[key] ? at[key] : (at[key] = {})
      ) as Record<string, unknown>;
    }
    at[keys[keys.length - 1]] = [0, 1, 5, 20, 100, -4][random(6)];
  }
  const source = i % 5 === 0 ? { usage } : usage;
  add("usage", { source }, extractTokenUsage(source));
}
add("usage", { source: null }, extractTokenUsage(null));

const models = [
  ...new Set([
    ...catalogJson.flatMap((e) => Object.keys(e.models.catalog)),
    ...Object.keys(MODEL_ALIASES),
    ...Object.values(MODEL_ALIASES),
    ...Object.values(
      getProviderRules("model-families").modelLists ?? {},
    ).flat(),
    "gpt-5",
    "gpt-5.4-mini",
    "o1",
    "o3-mini",
    "o4-mini",
    "gpt-4o",
    "gemini-3-pro",
    "gemini-3.5-flash",
    "gemini-2.5-pro",
    "gemini-2.5-flash-image",
    "claude-opus-5",
    "claude-opus-4-1",
    "claude-opus-4-7",
    "claude-sonnet-4-5",
    "claude-sonnet-5",
    "claude-fable-5",
    "claude-3-5-haiku",
    "claude-3-7-sonnet",
    "us.anthropic.claude-opus-4-6-v1:0",
    "anything",
    "",
  ]),
];
const families = Object.keys(
  getProviderRules("model-families").modelFamilies ?? {},
);
for (const model of models) {
  for (const name of [model, model.toUpperCase()]) {
    add(
      "sampling",
      { provider: "openai-compatible", model: name },
      resolveSamplingParams(
        "openai-compatible",
        name,
        { temperature: 0.5, topP: 0.9 },
        "parity",
      ),
    );
    add("restricted", { model: name }, hasRestrictedOutputLimit(name));
    add("claudeCeiling", { model: name }, resolveClaudeMaxTokens(name));
    add(
      "families",
      { model: name, families },
      families.filter((f) => inModelFamily(f, name)),
    );
  }
}

for (const id of [
  ...catalog.keys(),
  "open-ai",
  "aws",
  "google-ai-studio",
  "openai-compatible",
  "openrouter",
  "Groq",
  "nope",
]) {
  const entry = catalogJson.find((e) => e.id === id.toLowerCase());
  const listed = Object.keys(entry?.models.catalog ?? {});
  const tried = [
    ...listed,
    ...listed.map((m) => m.toUpperCase()),
    "unlisted",
    "gemini-3-pro",
  ];
  for (const model of [null, ...tried]) {
    for (const requested of [null, 1, 100000000]) {
      add(
        "safeMaxTokens",
        { provider: id, model, requested },
        getSafeMaxTokens(id, model ?? undefined, requested ?? undefined),
      );
    }
  }
  add(
    "catalogCeiling",
    { provider: id, models: listed },
    listed.map((m) => getCatalogOutputCeiling(id, m) ?? null),
  );
}

const limits = getProviderRules("limits").outputTokenLimits;
for (const provider of [
  ...Object.keys(limits?.providerTables ?? {}),
  "Open-AI",
  "vertex_ai",
  "nope",
]) {
  const table =
    limits?.tables[
      limits.providerTables[provider.toLowerCase().replace(/[-_]/g, "")]
    ];
  for (const model of [null, ...Object.keys(table ?? {}), "unlisted"]) {
    add(
      "providerTokenLimit",
      { provider, model },
      TokenUtils.getProviderTokenLimit(provider, model ?? undefined),
    );
  }
}

for (const [key, table] of Object.entries(MODEL_CONTEXT_WINDOWS)) {
  add("contextWindows", { key }, table);
}

// ------------------------------------------------------------- redaction

const pieces = [
  "http",
  "https",
  "redis",
  "c",
  "mailto",
  "://",
  ":/",
  ":\\/\\/",
  "user",
  "pa:ss",
  "@",
  "host.test",
  "localhost",
  "[::1]",
  ":80",
  ":${PORT}",
  "/",
  "?",
  "#",
  "&",
  ";",
  ",",
  "|",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  "<",
  ">",
  "'",
  '"',
  "`",
  "*",
  "](",
  " ",
  "\n",
  ".",
  ":",
  "=",
  "\\",
  "%",
  "é",
  "😀",
];
const texts = [
  "",
  "plain text",
  "http://u:p@host.test/a?b#c",
  "see (https://a.test/x?token=1), then",
  "[docs](https://u:p@a.test/(x)?y=1) end",
  "redis://:pa)ss@10.0.0.1:6379/0",
  '"url":"https:\\/\\/a:b@h.test\\/p?q"',
  "https://api.test:443/v1?key=abc&x=1.",
  "a@b.test:pw@host",
  "user:pass@host:80",
  "file:///tmp/a?x",
  "http://host.test,name=a@b",
  "http://[::1]:8080/p?q=1",
  "c://\\\\share@x",
];
for (let i = 0; i < 6000; i++) {
  let text = random(2) ? "http://" : "go to https://";
  const count = 1 + random(14);
  for (let n = 0; n < count; n++) {
    text += pieces[random(pieces.length)];
  }
  texts.push(text);
}
for (const [index, text] of texts.entries()) {
  const quoted =
    index % 2
      ? text
      : texts[(index + 7) % texts.length] +
        " " +
        text.slice(0, 30).toWellFormed();
  add(
    "redact",
    { text, quoted },
    {
      secrets: redactUrlSecrets(text),
      forError: redactUrlForError(text),
      quoted: redactQuotedUrlSecrets(text, quoted),
    },
  );
}

// -------------------------------------------------------------- patterns

const patterns = new Map<string, boolean>();
const note = (source: unknown, ignoreCase: boolean) => {
  if (typeof source === "string") {
    patterns.set(`${ignoreCase ? "i" : "-"}${source}`, ignoreCase);
  }
};
const walk = (value: unknown, key: string, ignoreCase: boolean) => {
  if (Array.isArray(value)) {
    value.forEach((item) => walk(item, key, ignoreCase));
  } else if (value && typeof value === "object") {
    const exact = (value as { caseSensitive?: boolean }).caseSensitive === true;
    for (const [name, item] of Object.entries(value)) {
      walk(item, name, ignoreCase && !exact);
    }
  } else if (
    ["pattern", "notPattern", "allPatterns", "patterns", "match"].includes(key)
  ) {
    note(value, ignoreCase);
  }
};
for (const id of [...rulesIds, "limits", "routing", "recovery"]) {
  const file = getProviderRules(id);
  walk(file.errors, "", true);
  walk(file.contextOverflowPatterns, "", true);
  walk(file.outputTokenCeilings, "", true);
  walk(file.imageModels, "", false);
  walk(file.imagePaths, "", false);
  walk(file.bedrockInferenceProfiles, "", false);
  walk(file.reasoning, "", true);
}
const familyFile = getProviderRules("model-families");
for (const [name, sources] of Object.entries(familyFile.modelFamilies ?? {})) {
  sources.forEach((s) =>
    note(s, !familyFile.caseSensitiveFamilies?.includes(name)),
  );
}
familyFile.modelFamilyLabels?.rules.forEach((r) => note(r.match, true));
Object.values(familyFile.modelProviderGuess ?? {})
  .flat()
  .forEach((s) => note(s, false));
Object.values(getProviderRules("structured-output").errorSignals ?? {})
  .flat()
  .forEach((s) => note(s, true));
const credentials = getProviderRules("credentials");
Object.values({ ...credentials.apiKeyFormats }).forEach((s) => note(s, false));
Object.values({ ...credentials.oauthTokenFormats }).forEach((s) =>
  note(s, false),
);
walk(
  catalogJson.map((e) => e.errorRules),
  "",
  true,
);

for (const [key, ignoreCase] of patterns) {
  const source = key.slice(1);
  const regex = new RegExp(source, ignoreCase ? "i" : "");
  const tried = inputs(source, 40);
  add(
    "pattern",
    { source, ignoreCase, inputs: tried },
    tried.map((t) => regex.test(t)),
  );
}

// ------------------------------------------------------------- edge inputs
// Inputs on which an independent comparison once found the crate answering
// differently, and fuzz around them.

const edge = (op: string, args: unknown, expected: unknown) => {
  add(op, args, expected);
  edges.push(cases[cases.length - 1]);
};

const EDGE_CREDS = { apiKey: KEY, baseURL: "http://127.0.0.1:9/v1" };
const edgeModel = (id: string) =>
  catalog.get(id)?.defaultModel ??
  findBuiltInDescriptor(id)?.defaultModel ??
  "served-model";
const failed = (error: unknown) => ({
  threw: error instanceof Error ? error.message : String(error),
});

// Request bodies through the public `stream()` and `generate()`, which apply
// their own limits, defaults and validation.
const callOptions: {
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  seed?: number;
  stopSequences?: string[];
}[] = [
  {},
  { maxTokens: 0 },
  { temperature: 0 },
  { temperature: 0, topP: 1 },
  { temperature: 2, topP: 0 },
  { temperature: 2.5 },
  { temperature: -0.1 },
  { maxTokens: 1 },
  { maxTokens: 123, temperature: 1, topP: 0.5 },
  { maxTokens: 100000 },
  { maxTokens: 128000 },
  { maxTokens: 128001 },
  { maxTokens: 900000 },
  { presencePenalty: 0, frequencyPenalty: -2, seed: 0 },
  { stopSequences: [""] },
];
const edgeBodyModels = (id: string) => [
  ...new Set([
    edgeModel(id),
    "o1",
    "openai/gpt-5-mini",
    "google/gemini-2.5-flash",
    "gemini-2.5-pro-preview-05-06",
    "claude-opus-4-7",
    "us.anthropic.claude-sonnet-5",
    "anthropic/claude-haiku-4-5-20251001",
    "models/gemini-3-pro",
    "mistral-small-2506",
    "qwen3-32b",
  ]),
];
const seenOptions = new Set<string>();
for (const id of chatIds) {
  useEnv(envFor(id));
  for (const [mi, model] of edgeBodyModels(id).entries()) {
    for (const [oi, options] of callOptions.entries()) {
      if (mi > 1 && oi % 4 !== 1 && oi !== 0) {
        continue;
      }
      for (const via of ["stream", "generate"] as const) {
        if (via === "generate" && (mi > 1 || oi % 2 === 0)) {
          continue;
        }
        reply = { status: 200, body: completion("stop", undefined) };
        seen = undefined;
        let thrown: unknown;
        try {
          const p = build(id, model, EDGE_CREDS);
          const asked = {
            input: { text: "hello" },
            disableTools: true,
            ...options,
          };
          if (via === "stream") {
            const streamed = await p.stream(asked);
            for await (const chunk of streamed.stream) {
              void chunk;
            }
          } else {
            await p.generate(asked);
          }
        } catch (error) {
          thrown = failed(error);
        }
        const body = (seen as Wire | undefined)?.body;
        const request = {
          model,
          messages: body?.messages ?? MESSAGES,
          maxTokens: options.maxTokens ?? null,
          temperature: options.temperature ?? null,
          topP: options.topP ?? null,
          presencePenalty: options.presencePenalty ?? null,
          frequencyPenalty: options.frequencyPenalty ?? null,
          seed: options.seed ?? null,
          stop: options.stopSequences ?? [],
          stream: body ? body.stream === true : via === "stream",
          wireSchemas: true,
        };
        // One of each option set for a few providers goes in the sample.
        const key = `${via} ${id} ${oi}`;
        const keep =
          ["openai", "litellm", "groq"].includes(id) && !seenOptions.has(key);
        seenOptions.add(key);
        (keep ? edge : add)(
          "body",
          { provider: id, request },
          body ?? thrown ?? { threw: "nothing sent" },
        );
      }
    }
  }
}

// Error bodies `serde_json` reads differently from `JSON.parse`.
const deep = `${"[".repeat(200)}${"]".repeat(200)}`;
const edgeBodies = [
  "",
  " ",
  "not json",
  "<html>502 Bad Gateway</html>",
  "null",
  "true",
  "0",
  "[]",
  `[{"error":{"message":"rate limit"}}]`,
  `"rate limit"`,
  "{}",
  `{"error":null}`,
  `{"error":"rate limit exceeded"}`,
  `{"error":{"error":{"message":"Invalid API key"}}}`,
  `{"error":{"message":""},"detail":"model not found"}`,
  `{"error":{"message":[{"msg":" a "},{"msg":""},{"msg":"rate limit"}]}}`,
  `{"error":{"message":[]}}`,
  `{"error":{"message":{"msg":"x"}}}`,
  `{"detail":[{"msg":"q"}]}`,
  `{"message":"rate limit at top"}`,
  `{"error":{"message":"x","type":"insufficient_quota","code":"429"}}`,
  `{"error":{"message":"rate limit","type":"insufficient_quota","n":1e400}}`,
  `{"error":{"type":"insufficient_quota","n":-1e400}}`,
  `{"error":{"message":"Invalid API key \\ud83d"}}`,
  `{"error":{"message":"Invalid API key \\udc00\\ud800 \\ud83d\\ude00"}}`,
  `{"error":{"message":"model not found","big":1e999}}`,
  `\ufeff{"error":{"message":"rate limit"}}`,
  `\ufeff\ufeff{"error":{"message":"rate limit"}}`,
  `{"error":{"message":"rate limit","type":"insufficient_quota"},"deep":${deep}}`,
  `{"error":{"message":"rate limit"},"deep":${"[".repeat(5000)}${"]".repeat(5000)}}`,
  `{"error":{"message":"rate limit"}} trailing`,
  `{"error":{"message":"a","message":"model_not_found"}}`,
  `{"error":{"message":"rate limit"},"error":{"message":"Invalid API key"}}`,
  `{"error":{"message":"rate limit","x":01}}`,
  `{"error":{"message":"rate limit","x":1.}}`,
  `{"error":{"message":"rate limit","x":+1}}`,
  `{"error":{"message":"rate limit","x":NaN}}`,
  `{"error":{"message":"rate limit",}}`,
  `{"error":{"message":"rate\tlimit"}}`,
  `{"error":{"message":"rate limit \\x"}}`,
  `{"error":{"message":"rate limit \\u12g4"}}`,
  `\u00a0{"error":{"message":"rate limit"}}`,
  ` \t\r\n{"error":{"message":"rate limit"}} \n`,
  `{"__proto__":{"error":{"message":"rate limit"}}}`,
  `{"error":{"code":"context_length_exceeded","message":"maximum context length is 10 tokens"}}`,
];
const edgeMessages = [
  "The model 'foo' does not exist or you do not have access to it",
  "Model 😀😀😀 does not exist",
  "insufficient_quota",
  "content_filter",
  "tool_use_failed",
  "API key not valid. Please pass a valid API key.",
  "unknown model gateway route",
  "status code: 404",
  "ＲＡＴＥ ＬＩＭＩＴ",
  "ſerver error",
  "server\u00a0error",
  "status\u2003code 503",
  `body {"url":"https:\\/\\/a.test\\/x?token=abc"}`,
  "go (https://a.test/p?x=1), then https://b:c)d@e.test/",
  "postgres://user:pa/ss@db:5432/x?sslmode=1 failed",
];
// Damaged copies of the bodies.
const PIECES = [
  "{",
  "}",
  "[",
  "]",
  ",",
  ":",
  '"',
  "\\",
  "\\ud800",
  "1e400",
  "-",
  "0",
  "e",
  ".",
  " ",
  "\n",
  "\ufeff",
  "\u0001",
  "null",
  "tru",
  '"message":',
  '"error":{',
];
for (let i = 0; i < 2500; i++) {
  let body = edgeBodies[random(edgeBodies.length)];
  if (body.length > 400) {
    continue;
  }
  for (let n = random(3); n >= 0; n--) {
    const at = random(body.length + 1);
    body =
      body.slice(0, at) +
      (random(3) ? PIECES[random(PIECES.length)] : "") +
      body.slice(at + random(3));
  }
  edgeBodies.push(body.toWellFormed());
}
const writtenBodies = 45;
const allBodies = [
  ...edgeBodies,
  ...edgeMessages.map((message) => JSON.stringify({ error: { message } })),
  JSON.stringify({ error: { message: `rate limit ${"x ".repeat(30000)}` } }),
];

const replyError = async (
  status: number,
  body: string,
  headers: [string, string][],
) =>
  buildAPIError(
    "http://127.0.0.1:9/v1/chat/completions",
    { model: "m", messages: [] },
    new Response(body, { status, headers }),
  );

const WIDE = [
  "openai",
  "groq",
  "openrouter",
  "litellm",
  "azure",
  "deepseek",
  "openai-compatible",
];
for (const id of chatIds) {
  useEnv(envFor(id));
  const connection = {
    provider: id,
    env: {},
    model: edgeModel(id),
    credentials: EDGE_CREDS,
  };
  let p: ConfiguredOpenAICompatProvider;
  try {
    p = build(id, connection.model, connection.credentials);
  } catch {
    continue;
  }
  for (const [bi, body] of allBodies.entries()) {
    const written = bi < writtenBodies || bi >= edgeBodies.length;
    if (!written && id !== "openai-compatible" && id !== "groq") {
      continue;
    }
    const statuses =
      written && WIDE.includes(id)
        ? [400, 404, 429, 500, 200, 401, 403]
        : [[404, 429, 500][bi % 3]];
    for (const status of statuses) {
      const raw = await replyError(status, body, []);
      (written && id === "openai-compatible" && status === 404 ? edge : add)(
        "classify",
        { connection, failure: { kind: "http", status, headers: [], body } },
        describe(call(p, "handleProviderError", raw)),
      );
    }
  }
}

// `error.message` arrays. TypeScript throws a `TypeError` on a null item and on
// a `msg` that is not text.
const arrayBodies = [
  "[null]",
  '[{"msg":"rate limit"},null]',
  "[5]",
  "[true]",
  '["rate limit"]',
  "[[]]",
  "[{}]",
  '[{"msg":null}]',
  '[{"msg":5}]',
  '[{"msg":false}]',
  '[{"msg":{}}]',
  '[{"msg":[]}]',
  '[{"msg":"a"},{"msg":0}]',
  '[{"msg":1e400}]',
  '[{"msg":-1e400}]',
  '[{"msg":"a"},{"msg":1e400}]',
  "[1e400]",
  '[-1e400,{"msg":"rate limit"}]',
  "1e400",
].map((items) => `{"error":{"message":${items}},"detail":"model not found"}`);
// A number too large for a double, wherever else the body is read.
arrayBodies.push(
  `{"error":{"message":""},"detail":1e400}`,
  `{"error":1e400,"detail":"model not found"}`,
  `{"error":{"message":"rate limit","type":1e400}}`,
  `{"detail":-1e400}`,
  `1e400`,
);
for (const id of ["openai-compatible", "groq", "openrouter"]) {
  useEnv(envFor(id));
  const connection = {
    provider: id,
    env: {},
    model: edgeModel(id),
    credentials: EDGE_CREDS,
  };
  const p = build(id, connection.model, connection.credentials);
  for (const body of arrayBodies) {
    for (const status of [400, 404, 429, 500]) {
      let expected: unknown;
      try {
        const raw = await replyError(status, body, []);
        expected = describe(call(p, "handleProviderError", raw));
      } catch (error) {
        expected = failed(error);
      }
      (id === "openai-compatible" && status === 400 ? edge : add)(
        "classify",
        { connection, failure: { kind: "http", status, headers: [], body } },
        expected,
      );
    }
  }
}

// A limit the caller says it computed, without one.
for (const id of ["openai", "litellm", "groq"]) {
  useEnv(envFor(id));
  const model = edgeModel(id);
  reply = { status: 200, body: completion("stop", undefined) };
  seen = undefined;
  const streamed = await build(id, model, EDGE_CREDS).stream({
    input: { text: "hello" },
    disableTools: true,
  });
  for await (const chunk of streamed.stream) {
    void chunk;
  }
  const body = (seen as Wire | undefined)?.body;
  edge(
    "body",
    {
      provider: id,
      request: {
        model,
        messages: body?.messages,
        stream: true,
        maxTokensResolved: true,
      },
    },
    body,
  );
}

// Headers as `fetch` hands them on: repeated ones joined.
const edgeHeaders: [string, string][][] = [
  [],
  [["retry-after", "5"]],
  [["retry-after", "-5"]],
  [["retry-after", "  7  "]],
  [["retry-after", "99999999999999999999"]],
  [["retry-after", ""]],
  [["retry-after", "soon"]],
  [
    ["retry-after", "1"],
    ["retry-after", "2"],
  ],
  [
    ["retry-after", "soon"],
    ["Retry-After", "later"],
  ],
  [
    ["Retry-After", "soon"],
    ["x-ratelimit-reset", "20"],
  ],
  [["x-ratelimit-remaining", "0"]],
  [
    ["x-ratelimit-remaining", "0"],
    ["x-ratelimit-remaining", "0"],
  ],
  [
    ["x-ratelimit-reset", "6s"],
    ["x-ratelimit-reset", "9s"],
  ],
  [
    ["retry-after", ""],
    ["retry-after", ""],
  ],
];
useEnv(envFor("openai"));
for (const headers of edgeHeaders) {
  for (const status of [200, 400, 429, 500, 503, 599]) {
    for (const body of [
      `{"error":{"message":"x"}}`,
      `{"error":{"type":"insufficient_quota"}}`,
      `{"error":{"type":"insufficient_quota","n":1e400}}`,
      `\ufeff{"error":{"type":"insufficient_quota"}}`,
      "nope",
    ]) {
      const raw = await replyError(status, body, headers);
      const waits: number[] = [];
      await withProviderRetry(
        async () => {
          throw raw;
        },
        undefined,
        "parity",
        async (ms) => {
          waits.push(ms);
        },
      ).catch(() => undefined);
      (status === 429 ? edge : add)("retry", { status, headers, body }, waits);
    }
  }
}

// Usage blocks with counts of other types.
const edgeUsages: unknown[] = [
  null,
  {},
  "str",
  5,
  { prompt_tokens: "12", completion_tokens: "3" },
  { prompt_tokens: 12, completion_tokens: "3" },
  { prompt_tokens: "12", completion_tokens: 3 },
  { prompt_tokens: null, completion_tokens: null, total_tokens: null },
  { prompt_tokens: 10, completion_tokens: -4 },
  { prompt_tokens: -10, completion_tokens: 5, total_tokens: -5 },
  { prompt_tokens: 10, completion_tokens: 5, total_tokens: "15" },
  { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: null },
  {
    prompt_tokens: 10,
    completion_tokens: 5,
    prompt_tokens_details: { cached_tokens: "4" },
  },
  {
    prompt_tokens: 10,
    completion_tokens: 5,
    completion_tokens_details: { reasoning_tokens: "2" },
  },
  {
    prompt_tokens: 10.5,
    completion_tokens: 5.25,
    prompt_tokens_details: { cached_tokens: 3.5 },
  },
  { input_tokens: 10, output_tokens: 5 },
  { prompt_tokens: 0, completion_tokens: 0, total_tokens: 7 },
  { prompt_tokens: true, completion_tokens: 3 },
  { prompt_tokens: [5], completion_tokens: 3 },
];
const ODD_COUNTS = [
  undefined,
  undefined,
  0,
  1,
  10,
  100,
  -1,
  -5,
  2.5,
  null,
  "3",
  "",
  true,
  [],
  {},
  [5],
];
const oddCount = () => ODD_COUNTS[random(ODD_COUNTS.length)];
const written1 = edgeUsages.length;
for (let i = 0; i < 1200; i++) {
  edgeUsages.push({
    prompt_tokens: oddCount(),
    completion_tokens: oddCount(),
    total_tokens: oddCount(),
    prompt_tokens_details: random(3)
      ? { cached_tokens: oddCount() }
      : oddCount(),
    completion_tokens_details: random(3)
      ? { reasoning_tokens: oddCount() }
      : oddCount(),
  });
}
for (const id of ["openai", "groq", "litellm", "deepseek"]) {
  useEnv(envFor(id));
  for (const [index, usage] of edgeUsages.entries()) {
    if (index >= written1 && id !== "openai") {
      continue;
    }
    reply = { status: 200, body: completion("stop", usage) };
    let expected: unknown;
    try {
      const p = build(id, edgeModel(id), EDGE_CREDS);
      const streamed = await p.stream({
        input: { text: "hello" },
        disableTools: true,
      });
      for await (const chunk of streamed.stream) {
        void chunk;
      }
      const analytics = (await streamed.analytics) as { tokenUsage: unknown };
      expected = { finish: "stop", usage: analytics.tokenUsage };
    } catch (error) {
      expected = failed(error);
    }
    (index < written1 && id === "openai" ? edge : add)(
      "reply",
      { usage: usage ?? null, finish: "stop" },
      expected,
    );
  }
}
for (const [index, usage] of edgeUsages.entries()) {
  for (const source of [usage, { usage }]) {
    (index < written1 ? edge : add)(
      "usage",
      { source },
      attempt(() => extractTokenUsage(source as never)),
    );
  }
}

// Names that find a property of `Object.prototype` in a TypeScript table.
for (const name of ["__proto__", "constructor", "toString", "Constructor"]) {
  for (const provider of ["openai", "groq", "litellm", "nope", name]) {
    for (const model of [name, "gpt-4o"]) {
      edge(
        "safeMaxTokens",
        { provider, model, requested: null },
        attempt(() => getSafeMaxTokens(provider, model) ?? null),
      );
      edge(
        "providerTokenLimit",
        { provider, model },
        attempt(() => TokenUtils.getProviderTokenLimit(provider, model)),
      );
    }
  }
  edge(
    "claudeCeiling",
    { model: name },
    attempt(() => resolveClaudeMaxTokens(name)),
  );
  edge(
    "restricted",
    { model: name },
    attempt(() => hasRestrictedOutputLimit(name)),
  );
  edge(
    "sampling",
    { provider: "groq", model: name },
    attempt(() =>
      resolveSamplingParams(
        "openai-compatible",
        name,
        { temperature: 0.5, topP: 0.9 },
        "parity",
      ),
    ),
  );
}

// ------------------------------------------------------------ model facts
// Aliases, factory default models and output token ceilings, built as
// `createProvider` builds a provider.

const modelFacts = getProviderRules("models");
const ceilings = getProviderRules("limits").providerMaxTokens;
const aliasNames = Object.keys(MODEL_ALIASES);
const modelIds = Object.values(modelFacts.modelAliases ?? {}).flatMap(
  Object.keys,
);
const providerNames = PROVIDER_DESCRIPTORS.map((d) => String(d.name));
const askedNames = [
  ...new Set([
    ...aliasNames,
    ...aliasNames.map((a) => a.toUpperCase()),
    ...modelIds,
    ...modelIds.map((m) => m.toUpperCase()),
    "unlisted",
    "default",
  ]),
];
for (const id of providerNames) {
  for (const model of askedNames) {
    add("alias", { provider: id, model }, resolveProviderModelAlias(id, model));
  }
  for (const model of [...aliasNames, ...modelIds]) {
    add(
      "sampling",
      { provider: id, model },
      resolveSamplingParams(
        id,
        model,
        { temperature: 0.5, topP: 0.9 },
        "parity",
      ),
    );
  }
}

// The model used when the caller names none: each model variable unset, set
// and empty, alone and together.
for (const id of chatIds) {
  const d = findBuiltInDescriptor(id);
  const names = [d?.envVars.model, ...(d?.envVars.modelFallbacks ?? [])].filter(
    (n): n is string => Boolean(n),
  );
  const base = envFor(id);
  const environments: Record<string, string>[] = [
    base,
    Object.fromEntries([...Object.entries(base), ...names.map((n) => [n, ""])]),
    Object.fromEntries([
      ...Object.entries(base),
      ...names.map((n, i) => [n, `from-env-${i}`]),
    ]),
    ...names.flatMap((name) =>
      ["from-env", "", "gpt4o", "local", "   "].map((value) => ({
        ...base,
        [name]: value,
      })),
    ),
    ...names.map((name, i) => ({
      ...base,
      ...Object.fromEntries(names.slice(0, i).map((n) => [n, ""])),
      [name]: "after-empty",
    })),
    // A variable the descriptor does not name is not read.
    { ...base, [`${id.toUpperCase().replace(/-/g, "_")}_MODEL`]: "other" },
  ];
  for (const env of environments) {
    for (const model of [null, ""]) {
      await register(env);
      (["openai", "ollama", "openrouter"].includes(id) ? edge : add)(
        "connect",
        { provider: id, env, model, credentials: {} },
        await connected(id, model ?? undefined),
      );
    }
  }
}

// The limit lookup of every provider with a row of its own.
const badLimits: [unknown, number | undefined][] = [
  [-5, -5],
  ["NaN", Number.NaN],
  ["100", "100" as unknown as number],
  [1.5, 1.5],
];
for (const id of [
  ...Object.keys(ceilings?.providers ?? {}),
  "default",
  "aws",
  "claude",
  "Mistral",
]) {
  const rows = Object.keys(ceilings?.providers[id]?.models ?? {});
  for (const model of [
    null,
    ...rows,
    ...rows.map((m) => m.toUpperCase()),
    ...aliasNames.filter((_, i) => i % 7 === 0),
    "us.amazon.nova-pro-v1:0",
    "unlisted",
    "default",
    "gemini-3-pro",
  ]) {
    for (const [requested, given] of [
      [null, undefined],
      [0, 0],
      [1, 1],
      [1000000000, 1000000000],
      ...badLimits,
    ] as [unknown, number | undefined][]) {
      (["openai", "bedrock"].includes(id) && model === rows[0] ? edge : add)(
        "safeMaxTokens",
        { provider: id, model, requested },
        attempt(() => getSafeMaxTokens(id, model ?? undefined, given) ?? null),
      );
    }
  }
}

// Bodies of a provider the factory built, through `stream()` and `generate()`.
const askFactory = async (
  id: string,
  named: string | undefined,
  options: Record<string, unknown>,
  via: "stream" | "generate",
) => {
  const credentialsKey = findBuiltInDescriptor(id)?.credentialsKey ?? id;
  reply = { status: 200, body: completion("stop", undefined) };
  seen = undefined;
  let thrown: unknown;
  let model = named;
  try {
    const p = await ProviderFactory.createProvider(
      id,
      named,
      undefined,
      undefined,
      { [credentialsKey]: EDGE_CREDS },
    );
    model ??= Reflect.get(p, "modelName") as string;
    const asked = {
      input: { text: "hello" },
      disableTools: true,
      ...options,
    };
    if (via === "stream") {
      const streamed = await p.stream(asked);
      for await (const chunk of streamed.stream) {
        void chunk;
      }
    } else {
      await p.generate(asked);
    }
  } catch (error) {
    thrown = failed(error);
  }
  const body = (seen as Wire | undefined)?.body;
  return {
    model,
    expected: body ?? thrown ?? { threw: "nothing sent" },
    request: {
      model: model ?? "",
      messages: body?.messages ?? MESSAGES,
      maxTokens: options.maxTokens ?? null,
      temperature: options.temperature ?? null,
      stream: body ? body.stream === true : via === "stream",
      wireSchemas: true,
      // The model the factory picked is not a name the caller gave.
      modelResolved: named === undefined,
    },
  };
};

const tokenOptions: [unknown, unknown][] = [
  [undefined, null],
  [1, 1],
  [1000000000, 1000000000],
  [128000, 128000],
  [128001, 128001],
  [0, 0],
  [-5, -5],
  [Number.NaN, "NaN"],
  ["100", "100"],
];
const sampled = new Set<string>();
for (const id of chatIds) {
  await register(envFor(id));
  // Every alias, named to this provider.
  for (const [index, alias] of aliasNames.entries()) {
    const rewritten = resolveProviderModelAlias(id, alias) !== null;
    for (const via of ["stream", "generate"] as const) {
      if (via === "generate" && !rewritten && index % 10 !== 0) {
        continue;
      }
      const asked = await askFactory(id, alias, { temperature: 0.5 }, via);
      const key = `${id} ${rewritten} ${via}`;
      (sampled.has(key) || !["openai", "ollama"].includes(id) ? add : edge)(
        "body",
        { provider: id, request: asked.request },
        asked.expected,
      );
      sampled.add(key);
    }
  }
  const rows = Object.keys(ceilings?.providers[id]?.models ?? {});
  for (const named of [undefined, ...rows, "unlisted"]) {
    for (const [given, written] of tokenOptions) {
      for (const via of ["stream", "generate"] as const) {
        const asked = await askFactory(
          id,
          named,
          given === undefined ? {} : { maxTokens: given },
          via,
        );
        const key = `${id} ${via} ${String(written)}`;
        (sampled.has(key) || !["openai", "litellm"].includes(id) ? add : edge)(
          "body",
          {
            provider: id,
            request: { ...asked.request, maxTokens: written },
          },
          asked.expected,
        );
        sampled.add(key);
      }
    }
  }
}

// Everyday chat: common models, with and without a limit and a temperature.
const everyday: [string, string][] = [
  ["openai", "gpt-4o"],
  ["openai", "gpt-4o-mini"],
  ["openai", "gpt-5"],
  ["azure", "gpt-4o"],
  ["mistral", "mistral-large-latest"],
  ["mistral", "mistral-small-latest"],
  ["ollama", "llama3.2:latest"],
  ["litellm", "openai/gpt-4o-mini"],
  ["nvidia-nim", "openai/gpt-oss-20b"],
  ["groq", "llama-3.3-70b-versatile"],
  ["openrouter", "anthropic/claude-sonnet-4.5"],
  ["deepseek", "deepseek-chat"],
  ["together-ai", "meta-llama/Llama-3.3-70B-Instruct-Turbo"],
  ["fireworks", "accounts/fireworks/models/llama-v3p3-70b-instruct"],
  ["perplexity", "sonar"],
  ["xai", "grok-3"],
  ["cerebras", "gpt-oss-120b"],
  ["cohere", "command-a-03-2025"],
  ["huggingface", "meta-llama/Llama-3.3-70B-Instruct"],
  ["lm-studio", "local-model"],
];
for (const [id, named] of everyday) {
  await register(envFor(id));
  for (const limit of [{}, { maxTokens: 512 }]) {
    for (const warmth of [{}, { temperature: 0.7 }]) {
      const options = { ...limit, ...warmth };
      const asked = await askFactory(id, named, options, "stream");
      add("body", { provider: id, request: asked.request }, asked.expected);
    }
  }
}

// Blank names: what `trim()` strips counts as no model, what it leaves does not.
const BLANKS = [
  " ",
  "\t",
  "\n",
  "\r\n  ",
  "\v\f",
  "\u00a0",
  "\ufeff",
  "\u3000",
  "\u2028\u2029",
  "\u1680\u2003\u202f\u205f",
];
const NOT_BLANKS = ["\u0085", "\u180e", "\u200b", " x "];
for (const id of chatIds) {
  const d = findBuiltInDescriptor(id);
  const variables = [
    d?.envVars.model,
    ...(d?.envVars.modelFallbacks ?? []),
  ].filter((n): n is string => Boolean(n));
  const keep = ["openai", "groq", "litellm", "lm-studio"].includes(id);
  for (const [index, name] of [...BLANKS, ...NOT_BLANKS].entries()) {
    const into = keep && index % 5 === 0 ? edge : add;
    await register(envFor(id));
    into(
      "connect",
      { provider: id, env: envFor(id), model: name, credentials: {} },
      await connected(id, name),
    );
    for (const variable of variables) {
      const env = { ...envFor(id), [variable]: name };
      await register(env);
      into(
        "connect",
        { provider: id, env, model: null, credentials: {} },
        await connected(id),
      );
    }
    into(
      "sampling",
      { provider: id, model: name },
      resolveSamplingParams(
        id,
        name,
        { temperature: 0.5, topP: 0.9 },
        "parity",
      ),
    );
    useEnv(envFor(id));
    reply = { status: 200, body: completion("stop", undefined) };
    seen = undefined;
    let thrown: unknown;
    try {
      const streamed = await build(id, name, EDGE_CREDS).stream({
        input: { text: "hello" },
        disableTools: true,
      });
      for await (const chunk of streamed.stream) {
        void chunk;
      }
    } catch (error) {
      thrown = failed(error);
    }
    const body = (seen as Wire | undefined)?.body;
    into(
      "body",
      {
        provider: id,
        request: {
          model: name,
          messages: body?.messages ?? MESSAGES,
          stream: true,
          wireSchemas: true,
        },
      },
      body ?? thrown ?? { threw: "nothing sent" },
    );
  }
}

// Models that take tools on Chat Completions only with reasoning off.
const REASONING_MODELS = [
  "gpt-5.6",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6.1-terra",
  "gpt-6-sol-2026-09-01",
  "openai/gpt-6-luna",
  "GPT-6-Sol",
  "gpt-6-sol-mini",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6.3-astra",
];
for (const id of chatIds) {
  useEnv(envFor(id));
  for (const model of REASONING_MODELS) {
    for (const tools of [undefined, [], [TOOL]]) {
      reply = { status: 200, body: completion("stop", undefined) };
      let thrown: unknown;
      seen = undefined;
      try {
        // TypeScript's own limit, as `generate()` passes it; the crate is
        // asked without one.
        const limit = getSafeMaxTokens(id, model);
        await askOnce(id, model, {
          ...(tools ? { tools } : {}),
          ...(limit === undefined ? {} : { maxOutputTokens: limit }),
        });
      } catch (error) {
        thrown = failed(error);
      }
      const body = (seen as Wire | undefined)?.body;
      (["openai", "azure", "groq"].includes(id) &&
        ["gpt-5.6-sol", "openai/gpt-6-luna", "gpt-5.5"].includes(model)
        ? edge
        : add)(
        "body",
        {
          provider: id,
          request: {
            model,
            messages: MESSAGES,
            tools: body?.tools ?? (tools?.length ? [{ type: "function" }] : []),
            toolChoice: body?.tool_choice ?? null,
            stream: body?.stream === true,
            wireSchemas: true,
          },
        },
        body ?? thrown ?? { threw: "nothing sent" },
      );
    }
  }
}

// Short Claude names, which TypeScript may read as aliases, at every provider.
const claudeNames = [
  ...new Set([
    ...Object.keys(MODEL_ALIASES),
    ...Object.values(MODEL_CONTEXT_WINDOWS).flatMap(Object.keys),
  ]),
].filter((name) => /claude|opus|sonnet|haiku/i.test(name));
for (const { name: id } of PROVIDER_DESCRIPTORS) {
  for (const model of claudeNames) {
    (["vertex", "anthropic", "bedrock", "litellm", "openrouter"].includes(id) &&
      model === "claude-opus-4"
      ? edge
      : add)(
      "sampling",
      { provider: id, model },
      resolveSamplingParams(
        id,
        model,
        { temperature: 0.5, topP: 0.9 },
        "parity",
      ),
    );
  }
}
for (const provider of ["default", "Default"]) {
  for (const model of [null, "gpt-4o", "default"]) {
    for (const requested of [null, 1, 1000000000]) {
      edge(
        "safeMaxTokens",
        { provider, model, requested },
        getSafeMaxTokens(
          provider,
          model ?? undefined,
          requested ?? undefined,
        ) ?? null,
      );
    }
  }
}

// A count just below a half percent, which adding 0.5 would round up.
for (const source of [
  { input: 199.00000000000003, cacheReadTokens: 1 },
  { input: 199, cacheReadTokens: 1 },
  { input: 1, cacheReadTokens: 1 },
]) {
  edge("usage", { source }, extractTokenUsage(source));
}

// The timeout a profile's variable sets.
const TIMEOUTS = [
  "30000",
  "30s",
  "1.5m",
  "2h",
  "500ms",
  " 7s\n",
  "\u00a07s",
  "0",
  "0s",
  "0.5",
  "1.0001s",
  "2147483647",
  "2147483648",
  "596.5h",
  "600h",
  "",
  " ",
  "-1",
  "+1",
  "1e3",
  ".5",
  "1.",
  "1.2.3",
  "5x",
  "5 s",
  "5S",
  "Infinity",
  "9".repeat(400),
  "\u0663",
];
for (const id of chatIds) {
  if (catalog.has(id)) {
    continue;
  }
  const profile = getChatProfile(id as Parameters<typeof getChatProfile>[0]);
  const name = profile.request?.timeoutEnv;
  for (const value of name ? TIMEOUTS : ["30s"]) {
    const env: Record<string, string> = { [name ?? "OPENAI_TIMEOUT"]: value };
    useEnv(env);
    edge("profileTimeout", { provider: id, env }, profileTimeout(name) ?? null);
  }
}

// Bedrock ids its token table does not list: an alias is reduced in code.
const bedrockAliases = [
  getProviderRules("models").modelAliases?.bedrock ?? {},
  getProviderRules("models").manifestAliases?.bedrock ?? {},
].flatMap((block) => Object.values(block).flat());
for (const provider of ["bedrock", "aws"]) {
  for (const model of [
    ...bedrockAliases,
    ...bedrockAliases.map((a) => a.toUpperCase()),
    "custom-model",
    "us.amazon.nova-pro-v1:0",
  ]) {
    (["bedrock-claude-flagship", "custom-model"].includes(model) ? edge : add)(
      "providerTokenLimit",
      { provider, model },
      TokenUtils.getProviderTokenLimit(provider, model),
    );
  }
}

// Every character the `i` flag equates with another, as a literal and in a
// class, and ranges over several scripts.
const canonical = (c: string) => {
  const upper = c.toUpperCase();
  return upper.length === 1 && !(c > "\x7f" && upper <= "\x7f") ? upper : c;
};
const caseClasses = new Map<string, string[]>();
for (let code = 0; code <= 0xffff; code++) {
  if (code >= 0xd800 && code <= 0xdfff) {
    continue;
  }
  const c = String.fromCharCode(code);
  const key = canonical(c);
  caseClasses.set(key, [...(caseClasses.get(key) ?? []), c]);
}
const patternCase = (
  into: typeof add,
  source: string,
  ignoreCase: boolean,
  inputs: string[],
) => {
  const regex = new RegExp(source, ignoreCase ? "i" : "");
  into(
    "pattern",
    { source, ignoreCase, inputs },
    inputs.map((input) => regex.test(input)),
  );
};
const everyCased: string[] = [];
let classNumber = 0;
for (const members of caseClasses.values()) {
  if (members.length < 2 || members[0] <= "\x7f") {
    continue;
  }
  everyCased.push(...members);
  const sampledClass = classNumber++ % 200 === 0;
  for (const [index, member] of members.entries()) {
    patternCase(sampledClass && index === 0 ? edge : add, member, true, [
      ...members,
      "1",
    ]);
  }
  patternCase(add, `^[^${members[0]}]$`, true, [...members, "1"]);
}
for (const source of [
  "\u03c3",
  "[\u00c0-\u00d6]",
  "[\u00d8-\u00fe]",
  "[\u03b1-\u03c9]",
  "[^\u00e0-\u00f6]",
  "[\u0100-\u017f]",
  "[\u0430-\u044f]",
  "[a-z]",
  "[\u2100-\u214f]",
]) {
  patternCase(edge, source, true, [...everyCased.slice(0, 700), "1", "k", "s"]);
}
// A character with no case partner in JavaScript equals only itself.
patternCase(
  add,
  `^[${[...caseClasses.values()]
    .filter((m) => m.length > 1)
    .flat()
    .join("")
    .replace(/[\\\]\[^-]/g, "")}]$`,
  true,
  [...caseClasses.values()]
    .filter((m) => m.length === 1)
    .flat()
    .concat("a"),
);
// Characters that widened text cannot keep apart are refused.
for (const source of [
  "\u{1f600}",
  "[\u{1f600}]",
  "a\u{1f600}b",
  "\ue000",
  "[\ud7ff-\uf900]",
]) {
  patternCase(edge, source, false, ["\u{1f600}", "a\u{1f600}b", "\ue000", "1"]);
}

// ------------------------------------------------------------- four kinds
// Text is cut and counted in UTF-16 units, numbers are IEEE doubles, checks run
// in TypeScript's order, and a closed set stays closed (load tests).

// (a) UTF-16 units.
for (const id of rulesIds.filter((i) => getProviderRules(i).toolNames)) {
  const rules = getToolNameRules(id);
  const names = compileToolNameRules(rules);
  const max = rules.maxLength;
  for (const base of [
    "\u{1f600}".repeat(max / 2),
    "\u{1f600}".repeat(max),
    `a${"\u{1f600}".repeat(max)}`,
    "\u00e9".repeat(max + 3),
    `${"n".repeat(max - 3)}\u{1f600}x`,
    `${"n".repeat(max - 4)}\u{1f600}x`,
    "a",
  ]) {
    edge(
      "uniqueName",
      { id, base, taken: [base] },
      names.unique(base, (n) => n === base),
    );
  }
}
const redactEdge = (text: string) =>
  edge(
    "redact",
    { text, quoted: text },
    {
      secrets: redactUrlSecrets(text),
      forError: redactUrlForError(text),
      quoted: redactQuotedUrlSecrets(text, text),
    },
  );
for (const lead of [190, 191, 192, 193]) {
  redactEdge(`x:${"a".repeat(lead)}\u{1f600}\u{1f600}@h.example`);
  redactEdge(`http://h.example/${"a".repeat(lead - 8)}\u{1f600}\u{1f600}tail`);
}
// Cut at 200 units, inside the pair.
redactEdge(`${"a".repeat(199)}\u{1f600}tail`);
for (const run of [100, 127, 128, 200, 254, 256]) {
  const name = "\u{1f600}".repeat(run);
  redactEdge(`http://${name},b@c.example/p?q=1`);
  redactEdge(`http://${"\u00e9".repeat(run)};key=v@c.example?q=1`);
  redactEdge(`http://u:p(${name}@h.example/x?y`);
  redactEdge(`http://u:pa)\u{1d400}b@h.example/x`);
}

// (b) IEEE doubles.
const roundingHints = [
  "0.016666527777777777h1ms",
  "0.008333472222222222m",
  "1.0000083333333334m",
  "0.0002777777777777778h",
];
for (let i = 0; i < 400; i++) {
  // Near a half millisecond, where the order of multiplication shows.
  const [unit, size] = random(2) ? ["h", 3_600_000] : ["m", 60_000];
  const value = (random(120_000) + 0.5) / Number(size);
  roundingHints.push(`${value.toFixed(12 + random(6))}${unit}${random(2)}ms`);
}
for (const [index, value] of roundingHints.entries()) {
  const headers = { "retry-after": value };
  (index < 4 ? edge : add)(
    "retryAfter",
    { headers },
    parseRetryAfterMs(headers),
  );
}
for (const source of [
  { input: 1333.3333333333337, cacheReadTokens: 666.6666666666666 },
  { input: 0.1, output: 0.2, cacheReadTokens: 0.3 },
  { input: 2 ** 53, output: 1, cacheReadTokens: 1 },
  { input: 2 ** 60, cachedInputTokens: 3, inputTokenDetails: {} },
  { input: 5, prompt_tokens_details: { cached_tokens: 0.7 } },
]) {
  edge("usage", { source }, extractTokenUsage(source));
}

// (c) The order of checks.
for (const headers of [
  { "Retry-After": "1", "retry-after": "2" },
  { "X-RateLimit-Remaining": "1", "x-ratelimit-remaining": "0" },
]) {
  edge("retryAfter", { headers }, parseRetryAfterMs(headers));
}
for (const message of [
  "Request was aborted",
  "x: This operation was aborted",
  "The user aborted a request.",
  "request was aborted",
]) {
  for (const status of [429, 500]) {
    const body = JSON.stringify({ error: { message } });
    const raw = await buildAPIError(
      "http://127.0.0.1:9",
      { model: "m", messages: [] },
      new Response(body, { status }),
    );
    const waits: number[] = [];
    await withProviderRetry(
      async () => {
        throw raw;
      },
      undefined,
      "parity",
      async (ms) => {
        waits.push(ms);
      },
    ).catch(() => undefined);
    edge("retry", { status, headers: {}, body }, waits);
  }
}
// An abort that only the name of its cause tells, on a status that is retried.
for (const causeName of ["AbortError", "Error"]) {
  const cause = Object.assign(new Error("stopped"), { name: causeName });
  const raw = Object.assign(new TypeError("fetch failed", { cause }), {
    statusCode: 500,
  });
  const waits: number[] = [];
  await withProviderRetry(
    async () => {
      throw raw;
    },
    undefined,
    "parity",
    async (ms) => {
      waits.push(ms);
    },
  ).catch(() => undefined);
  edge(
    "retry",
    {
      kind: "transport",
      status: raw.statusCode,
      message: raw.message,
      errorName: raw.name,
      causeMessage: cause.message,
      causeName,
    },
    waits,
  );
}
for (const source of [
  `a{${"0".repeat(31)}1}`,
  `^a{${"0".repeat(40)}2,${"0".repeat(40)}3}$`,
  `a{${"1".repeat(40)}x}`,
  "\u0277",
  "\u027c",
  "\uab4b",
  "\uab4c",
  "^[\u0270-\u027f]$",
]) {
  patternCase(edge, source, true, [
    "a",
    "aa",
    "aaaa",
    "1",
    "\u0277",
    "\ua7dd",
    "\u027c",
    "\ua7e2",
    "\uab4b",
    "\uab6c",
    "\uab4c",
    "\uab6d",
    `a{${"1".repeat(40)}x}`,
  ]);
}

/**
 * A few hundred of the cases, committed for `cargo test`: some of every
 * operation, and every provider at least once.
 */
function recorded() {
  type Case = (typeof cases)[number];
  const size = (c: Case) => JSON.stringify(c).length;
  const picked = new Set<Case>(edges);
  const byOp = new Map<string, Case[]>();
  for (const c of cases) {
    const list = byOp.get(c.op) ?? [];
    list.push(c);
    byOp.set(c.op, list);
  }
  for (const list of byOp.values()) {
    const small = list.filter((c) => size(c) < 4000);
    const from = small.length ? small : list;
    const step = Math.max(1, Math.floor(from.length / 12));
    for (let i = 0; i < from.length; i += step) {
      picked.add(from[i]);
    }
  }
  const nameOf = (c: Case) => {
    const args = c.args as {
      provider?: string;
      name?: string;
      connection?: { provider: string };
    };
    return args.provider ?? args.connection?.provider ?? args.name;
  };
  for (const op of ["provider", "connect", "body", "classify"]) {
    const seenNames = new Set<string>();
    for (const c of byOp.get(op) ?? []) {
      const name = nameOf(c);
      if (
        name &&
        !seenNames.has(name) &&
        !(c.expected as { threw?: string } | null)?.threw
      ) {
        seenNames.add(name);
        picked.add(c);
      }
    }
  }
  return cases
    .filter((c) => picked.has(c))
    .map((c) => {
      if (c.op !== "pattern") {
        return c;
      }
      const args = c.args as { inputs: string[] };
      return {
        ...c,
        args: { ...args, inputs: args.inputs.slice(0, 16) },
        expected: (c.expected as boolean[]).slice(0, 16),
      };
    });
}

// What is compared is what was answered. Where `JSON.stringify` would change a
// value without a word, as it turns NaN into null and a function into nothing,
// the value is written by name instead: no answer of the crate equals that, so
// the crate has to have refused.
function faithful(this: unknown, key: string, value: unknown): unknown {
  const raw = (this as Record<string, unknown>)[key];
  if (!key.isWellFormed() || (raw === undefined && Array.isArray(this))) {
    throw new Error(`JSON cannot hold ${key}`);
  }
  if (typeof raw === "number" && !Number.isFinite(raw)) {
    return { $number: String(raw) };
  }
  if (
    typeof raw === "function" ||
    typeof raw === "symbol" ||
    (raw !== null &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      Object.getPrototypeOf(raw) !== Object.prototype)
  ) {
    return { $object: Object.prototype.toString.call(raw) };
  }
  if (typeof value !== "string" || value.isWellFormed()) {
    return value;
  }
  // A string with half a surrogate pair is kept as its UTF-16 units, which the
  // comparison reads; `serde_json` refuses the escape.
  return {
    $utf16: Array.from({ length: value.length }, (_, i) => value.charCodeAt(i)),
  };
}

// An input has to reach the crate as TypeScript was given it.
const wellFormed = (key: string, value: unknown) => {
  if (
    !key.isWellFormed() ||
    (typeof value === "string" && !value.isWellFormed())
  ) {
    throw new Error(`an input holds half a surrogate pair: ${key}`);
  }
  return value;
};
const written = (all: typeof cases) => {
  for (const c of all) {
    JSON.stringify(c.args, wellFormed);
  }
  return JSON.stringify({ now: NOW, cases: all }, faithful);
};

writeFileSync(out, written(cases));
if (sampleOut) {
  writeFileSync(sampleOut, `${written(recorded())}\n`);
}
console.log(`${cases.length} cases, ${patterns.size} patterns -> ${out}`);
process.exit(0);
