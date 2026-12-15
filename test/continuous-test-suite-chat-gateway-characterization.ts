#!/usr/bin/env tsx
/**
 * Offline gateway characterization through the shipped factory and SDK.
 * Keep the discovery cases in order because the gateway caches are shared.
 */
import "./helpers/requireFreshDist.js";
import { readFileSync } from "node:fs";
import { z } from "zod";
import {
  AIProviderFactory,
  NeuroLink,
  ProviderError,
  ProviderRegistry,
} from "../dist/index.js";
import { assert, defineSuite } from "./helpers/harness.js";

const { test, runSuite } = defineSuite("Chat gateway characterization", {
  offline: true,
});

const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/chat-gateway-requests.json", import.meta.url),
    "utf8",
  ),
);
const recovery = JSON.parse(
  readFileSync(
    new URL("./fixtures/provider-recovery-requests.json", import.meta.url),
    "utf8",
  ),
).requests["openai-compatible:mock-model"] as string[];

const origin = "http://127.0.0.1:48193";
const lite = { apiKey: "gateway-lite-test", baseURL: `${origin}/lite/v1/` };
const router = {
  apiKey: "gateway-router-test",
  baseURL: `${origin}/router/api/v1/`,
};
const common = {
  input: { text: "hi" },
  disableTools: true,
  disableInternalFallback: true,
};
const rejection = "This model does not support the response_format parameter";
const envNames = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "SOCKS_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "socks_proxy",
  "LITELLM_API_KEY",
  "LITELLM_BASE_URL",
  "LITELLM_MODEL",
  "LITELLM_FALLBACK_MODELS",
  "LITELLM_EMBEDDING_MODEL",
  "NEUROLINK_LITELLM_SSE_GENERATE",
  "OPENROUTER_API_KEY",
  "OPENROUTER_BASE_URL",
  "OPENROUTER_MODEL",
  "OPENROUTER_REFERER",
  "OPENROUTER_APP_NAME",
];

function same(actual: unknown, expected: unknown, description: string): void {
  assert(JSON.stringify(actual) === JSON.stringify(expected), description);
}

function event(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function sse(content: string, failure = false): Response {
  const delta = content
    ? event({ choices: [{ delta: { content }, finish_reason: null }] })
    : "";
  const tail = failure
    ? event({ error: { message: rejection } })
    : event({
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
      }) + "data: [DONE]\n\n";
  return new Response(delta + tail, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function completion(content: string): Response {
  return Response.json({
    id: "gateway-reply",
    object: "chat.completion",
    model: "mock-model",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  });
}

function schemaRequests(): string[] {
  return recovery.map((body) => {
    const fields = fixture.lite.streamFields as string;
    return body.includes(',"response_format":')
      ? body.replace(',"response_format":', `,${fields},"response_format":`)
      : `${body.slice(0, -1)},${fields}}`;
  });
}

function newClient() {
  return new NeuroLink({
    conversationMemory: { enabled: false },
    credentials: { litellm: lite, openrouter: router },
  });
}

async function liteProvider(model = "mock-model", baseURL = lite.baseURL) {
  const provider = await AIProviderFactory.createProvider(
    "litellm",
    model,
    false,
    undefined,
    undefined,
    { litellm: { ...lite, baseURL } },
  );
  if (
    !("getAvailableModels" in provider) ||
    typeof provider.getAvailableModels !== "function" ||
    typeof provider.ensureModelLimits !== "function"
  ) {
    throw new Error("LiteLLM discovery methods are unavailable");
  }
  return {
    provider,
    models: provider.getAvailableModels.bind(provider) as () => Promise<
      string[]
    >,
    limits: provider.ensureModelLimits.bind(provider),
  };
}

async function routerProvider(model: string) {
  const provider = await AIProviderFactory.createProvider(
    "openrouter",
    model,
    false,
    undefined,
    undefined,
    { openrouter: router },
  );
  if (
    !("getAvailableModels" in provider) ||
    typeof provider.getAvailableModels !== "function" ||
    !("cacheModelCapabilities" in provider) ||
    typeof provider.cacheModelCapabilities !== "function" ||
    typeof provider.supportsTools !== "function"
  ) {
    throw new Error("OpenRouter discovery methods are unavailable");
  }
  return {
    models: provider.getAvailableModels.bind(provider) as () => Promise<
      string[]
    >,
    capabilities: provider.cacheModelCapabilities.bind(
      provider,
    ) as () => Promise<void>,
    tools: provider.supportsTools.bind(provider),
  };
}

await runSuite(async () => {
  const originalFetch = globalThis.fetch;
  const saved = new Map(envNames.map((name) => [name, process.env[name]]));
  const requests: Array<{ route: string; body: string; headers: Headers }> = [];
  const replies: Array<() => Response | Promise<Response>> = [];
  const routes = () => requests.map((request) => request.route);
  const bodies = () => requests.map((request) => request.body);
  const reset = () => {
    requests.length = 0;
    replies.length = 0;
  };
  const checkAuth = (apiKey: string) => {
    assert(
      requests.every(
        ({ headers }) =>
          headers.get("authorization") === `Bearer ${apiKey}` &&
          headers.get("content-type") === "application/json",
      ),
      "gateway authentication or content type changed",
    );
  };
  const checkAttribution = () => {
    for (const [name, value] of Object.entries(fixture.router.headers)) {
      assert(
        requests.every(({ headers }) => headers.get(name) === value),
        `gateway attribution changed for ${name}`,
      );
    }
  };
  try {
    for (const name of envNames) {
      delete process.env[name];
    }
    Object.assign(process.env, {
      LITELLM_API_KEY: lite.apiKey,
      LITELLM_BASE_URL: lite.baseURL,
      OPENROUTER_API_KEY: router.apiKey,
      OPENROUTER_BASE_URL: router.baseURL,
      OPENROUTER_REFERER: `  ${fixture.router.headers["http-referer"]}  `,
      OPENROUTER_APP_NAME: `  ${fixture.router.headers["x-title"]}  `,
    });
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin !== origin) {
        throw new Error("Unexpected destination in offline gateway suite");
      }
      requests.push({
        route: `${request.method} ${url.pathname}${url.search}`,
        body: await request.text(),
        headers: request.headers,
      });
      const reply = replies.shift();
      if (!reply) {
        throw new Error("Unexpected gateway request");
      }
      return reply();
    };
    await ProviderRegistry.registerAllProviders();

    await test("LiteLLM warms limits once and keeps fallback rosters uncached", async () => {
      reset();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      replies.push(async () => {
        await gate;
        return Response.json({ data: [] });
      });
      const first = await liteProvider();
      const second = await liteProvider(
        "other-model",
        lite.baseURL.slice(0, -1),
      );
      const pending = Promise.all([first.limits(), second.limits()]);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        same(routes(), ["GET /lite/v1/model/info"], "warmup was not shared");
      } finally {
        release();
      }
      await pending;
      await first.limits();
      replies.push(
        () => Response.json({}, { status: 404 }),
        () => Response.json({ data: [] }),
        () => Response.json({ data: [{ id: "z" }, { id: "" }, { id: "a" }] }),
      );
      process.env.LITELLM_FALLBACK_MODELS = " first, ,second, first ";
      same(
        await first.models(),
        ["first", "second", "first"],
        "fallback order changed",
      );
      process.env.LITELLM_FALLBACK_MODELS = "";
      same(await first.models(), [], "empty fallback override was ignored");
      delete process.env.LITELLM_FALLBACK_MODELS;
      same(await first.models(), ["a", "z"], "model roster changed");
      same(await second.models(), ["a", "z"], "roster cache was not shared");
      same(
        routes(),
        fixture.lite.discovery,
        "LiteLLM discovery sequence changed",
      );
      checkAuth(lite.apiKey);
    });

    await test("LiteLLM awaits discovery and merges per-model ceilings across gateways", async () => {
      reset();
      const model = "gateway-limit-probe";
      const row = (limit: number) => ({
        model_name: model,
        model_info: { max_input_tokens: 8192, max_output_tokens: limit },
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      replies.push(
        async () => {
          await gate;
          return Response.json({ data: [row(71), row(37), row(-1)] });
        },
        () => sse("ok"),
      );
      const first = await liteProvider(model, `${origin}/limits-a`);
      const generation = first.provider.generate({
        prompt: "hi",
        disableTools: true,
        disableInternalFallback: true,
        maxTokens: 99,
      });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        same(
          routes(),
          ["GET /limits-a/model/info"],
          "generation raced discovery",
        );
      } finally {
        release();
      }
      await generation;
      same(
        bodies()[1],
        fixture.lite.limited,
        "first request missed the discovered ceiling",
      );
      replies.push(
        () => Response.json({ data: [row(83)] }),
        () => sse("ok"),
      );
      const second = await liteProvider(model, `${origin}/limits-b`);
      await second.provider.generate({
        prompt: "hi",
        disableTools: true,
        disableInternalFallback: true,
        maxTokens: 99,
      });
      same(bodies()[3], fixture.lite.limited, "cross-gateway minimum was lost");
      same(
        routes(),
        [
          "GET /limits-a/model/info",
          "POST /limits-a/chat/completions",
          "GET /limits-b/model/info",
          "POST /limits-b/chat/completions",
        ],
        "model limit request order changed",
      );
    });

    await test("failed model-info discovery remains retryable", async () => {
      reset();
      replies.push(
        () => Response.json({}, { status: 404 }),
        () => Response.json({ data: [] }),
      );
      const client = await liteProvider("retry-probe", `${origin}/retry`);
      await client.limits();
      await client.limits();
      await client.limits();
      same(
        routes(),
        ["GET /retry/model/info", "GET /retry/model/info"],
        "failed discovery was cached or successful discovery repeated",
      );
    });

    await test("LiteLLM generate defaults to SSE and only literal false opts out", async () => {
      reset();
      const client = newClient();
      const options = { ...common, provider: "litellm", model: "mock-model" };
      replies.push(
        () => sse("first"),
        () => sse("second"),
        () => completion("third"),
      );
      try {
        const first = await client.generate(options);
        process.env.NEUROLINK_LITELLM_SSE_GENERATE = "False";
        const second = await client.generate(options);
        process.env.NEUROLINK_LITELLM_SSE_GENERATE = "false";
        const third = await client.generate(options);
        same(
          [first.content, second.content, third.content],
          ["first", "second", "third"],
          "wire selection changed collected content",
        );
        same(
          bodies(),
          [fixture.lite.sse, fixture.lite.sse, fixture.lite.json],
          "LiteLLM generate bytes changed",
        );
        same(
          routes(),
          Array(3).fill("POST /lite/v1/chat/completions"),
          "generate issued extra requests",
        );
        checkAuth(lite.apiKey);
      } finally {
        delete process.env.NEUROLINK_LITELLM_SSE_GENERATE;
      }
    });

    await test("LiteLLM omits max_tokens for prefixed Gemini 2.5 models", async () => {
      reset();
      replies.push(() => sse("ok"));
      await newClient().generate({
        ...common,
        provider: "litellm",
        model: "google/gemini-2.5-flash",
        maxTokens: 53,
      });
      same(bodies(), [fixture.lite.gemini], "Gemini token omission changed");
    });

    for (const prefix of ["", "discarded prefix"]) {
      await test(`LiteLLM retries schema rejection ${prefix ? "after buffered text" : "before text"}`, async () => {
        reset();
        replies.push(
          () => sse(prefix, true),
          () => sse('{"city":"Paris"}'),
        );
        const result = await newClient().generate({
          ...common,
          provider: "litellm",
          model: "mock-model",
          schema: z.object({ city: z.string() }),
          output: { format: "json" },
        });
        same(routes(), fixture.lite.recovery, "expected one schema resend");
        same(
          bodies(),
          schemaRequests(),
          "schema recovery request bytes changed",
        );
        same(
          result.content,
          '{"city":"Paris"}',
          "rejected text reached the caller",
        );
        same(
          result.structuredData,
          { city: "Paris" },
          "recovered object changed",
        );
        same(result.usage?.input, 1, "rejected request usage was counted");
      });
    }

    await test("LiteLLM stream never resends after forwarding text", async () => {
      reset();
      replies.push(
        () => sse("visible prefix", true),
        () => sse('{"city":"Paris"}'),
      );
      const client = await liteProvider();
      let text = "";
      let failed = false;
      try {
        const result = await client.provider.stream({
          ...common,
          schema: z.object({ city: z.string() }),
        });
        for await (const chunk of result.stream) {
          if ("content" in chunk && typeof chunk.content === "string") {
            text += chunk.content;
          }
        }
      } catch {
        failed = true;
      }
      assert(failed, "late stream rejection did not propagate");
      same(text, "visible prefix", "forwarded stream content changed");
      same(routes(), fixture.lite.visibleFailure, "visible output was retried");
      const sent = JSON.parse(bodies()[0]);
      assert(
        sent.stream === true && !!sent.response_format,
        "stream did not send a schema",
      );
    });

    await test("LiteLLM embedding requests preserve scalar and batch inputs", async () => {
      reset();
      const client = await liteProvider();
      replies.push(
        () => Response.json({ data: [{ embedding: [1, 2] }] }),
        () => Response.json({ data: [{ embedding: [3, 4] }] }),
        () => Response.json({ data: [{ embedding: [1] }, { embedding: [2] }] }),
      );
      try {
        same(
          await client.provider.embed("one"),
          [1, 2],
          "single embedding changed",
        );
        process.env.LITELLM_EMBEDDING_MODEL = "env-embedding";
        same(
          await client.provider.embedMany(["two"]),
          [[3, 4]],
          "single-item batch changed",
        );
        same(
          await client.provider.embedMany(["one", "two"], "explicit-embedding"),
          [[1], [2]],
          "batch order changed",
        );
        same(
          bodies(),
          fixture.lite.embeddings,
          "embedding request bytes changed",
        );
        same(
          routes(),
          Array(3).fill("POST /lite/v1/embeddings"),
          "embedding URL changed",
        );
        checkAuth(lite.apiKey);
      } finally {
        delete process.env.LITELLM_EMBEDDING_MODEL;
      }
    });

    await test("LiteLLM rejects missing vectors and preserves access-denied identity", async () => {
      reset();
      const client = await liteProvider();
      replies.push(
        () => Response.json({ data: [{ embedding: [1] }] }),
        () => Response.json({ data: [{ embedding: [] }] }),
        () =>
          Response.json(
            {
              error: {
                message:
                  "team not allowed to access model. This team can only access models=['a', 'b']",
              },
            },
            { status: 403 },
          ),
      );
      for (const call of [
        () => client.provider.embedMany(["one", "two"]),
        () => client.provider.embed("one"),
      ]) {
        const error: unknown = await call().catch((reason: unknown) => reason);
        assert(
          error instanceof ProviderError,
          "invalid embedding rows were accepted",
        );
      }
      const denied: unknown = await client.provider
        .embed("denied")
        .catch((error: unknown) => error);
      assert(
        denied instanceof ProviderError &&
          denied.name === "ModelAccessDeniedError" &&
          denied.provider === "litellm" &&
          "requestedModel" in denied &&
          denied.requestedModel === "mock-model" &&
          "allowedModels" in denied &&
          JSON.stringify(denied.allowedModels) === '["a","b"]',
        "access-denied metadata or error identity changed",
      );
      same(
        routes(),
        Array(3).fill("POST /lite/v1/embeddings"),
        "embedding errors retried unexpectedly",
      );
    });

    await test("LiteLLM rejects embedding vectors that hold non-numeric values", async () => {
      reset();
      const client = await liteProvider();
      replies.push(
        () => Response.json({ data: [{ embedding: [null] }] }),
        () => Response.json({ data: [{ embedding: [1, "2"] }] }),
        () =>
          Response.json({ data: [{ embedding: [1] }, { embedding: [{}] }] }),
      );
      for (const call of [
        () => client.provider.embed("one"),
        () => client.provider.embed("two"),
        () => client.provider.embedMany(["one", "two"]),
      ]) {
        const error: unknown = await call().catch((reason: unknown) => reason);
        assert(
          error instanceof ProviderError,
          "a vector with a non-numeric value was accepted",
        );
      }
      same(
        routes(),
        Array(3).fill("POST /lite/v1/embeddings"),
        "embedding validation retried unexpectedly",
      );
    });

    await test("OpenRouter roster and capability caches remain independent", async () => {
      reset();
      const known = await routerProvider("openai/gpt-4o");
      const mixed = await routerProvider("vendor/OPENAI/GPT-4-custom");
      const unknown = await routerProvider("vendor/tool-probe");
      assert(
        known.tools() && mixed.tools() && !unknown.tools(),
        "fallback matching changed",
      );
      replies.push(
        () => Response.json({}, { status: 404 }),
        () =>
          Response.json({
            data: [
              { id: "vendor/tool-probe", supported_parameters: ["tools"] },
              { id: "openai/gpt-4o", supported_parameters: [] },
            ],
          }),
        () => Response.json({ invalid: true }),
        () =>
          Response.json({
            data: [
              { id: "vendor/tool-probe", supported_parameters: ["tools"] },
              { id: "openai/gpt-4o", supported_parameters: [] },
            ],
          }),
      );
      same(
        await known.models(),
        fixture.router.fallbacks,
        "discovery fallback list changed",
      );
      const roster = ["openai/gpt-4o", "vendor/tool-probe"];
      same(await known.models(), roster, "router roster ordering changed");
      same(
        await unknown.models(),
        roster,
        "router roster cache was not shared",
      );
      assert(
        known.tools() && !unknown.tools(),
        "roster lookup populated capabilities",
      );
      await known.capabilities();
      assert(
        known.tools() && !unknown.tools(),
        "failed capability lookup changed matching",
      );
      await unknown.capabilities();
      await known.capabilities();
      assert(
        !known.tools() && !mixed.tools() && unknown.tools(),
        "cached capabilities were not authoritative",
      );
      same(
        routes(),
        fixture.router.discovery,
        "router discovery sequence changed",
      );
      checkAuth(router.apiKey);
      checkAttribution();
    });

    await test("OpenRouter chat carries attribution and omits whitespace-only values", async () => {
      reset();
      replies.push(() => completion("ok"));
      await newClient().generate({
        ...common,
        provider: "openrouter",
        model: "openai/gpt-4o",
      });
      same(
        routes(),
        ["POST /router/api/v1/chat/completions"],
        "router endpoint changed",
      );
      same(bodies(), [fixture.router.chat], "router chat bytes changed");
      checkAuth(router.apiKey);
      checkAttribution();
      reset();
      process.env.OPENROUTER_REFERER = "   ";
      process.env.OPENROUTER_APP_NAME = "  ";
      replies.push(() => completion("ok"));
      const client = await AIProviderFactory.createProvider(
        "openrouter",
        "vendor/blank-attribution",
        false,
        undefined,
        undefined,
        {
          openrouter: {
            apiKey: ` ${router.apiKey} `,
            baseURL: ` ${router.baseURL} `,
          },
        },
      );
      await client.generate({
        prompt: "hi",
        disableTools: true,
        disableInternalFallback: true,
      });
      same(
        routes(),
        ["POST /router/api/v1/chat/completions"],
        "trimmed router URL changed",
      );
      checkAuth(router.apiKey);
      assert(
        !requests[0].headers.has("http-referer") &&
          !requests[0].headers.has("x-title"),
        "blank attribution was sent",
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});
