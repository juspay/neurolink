#!/usr/bin/env tsx
/** Public factory characterization of local Chat Completions endpoints. */
import assert from "node:assert/strict";
import { defineSuite } from "./helpers/harness.js";
import "./helpers/requireFreshDist.js";
import { ProviderFactory, ProviderRegistry } from "../dist/index.js";
import fixture from "./fixtures/chat-local-requests.json" with { type: "json" };

const { test, runSuite } = defineSuite("Local chat request parity", {
  offline: true,
});

const environment = [
  ...["LM_STUDIO", "LLAMACPP", "OPENAI_COMPATIBLE", "OLLAMA"].flatMap(
    (prefix) =>
      ["API_KEY", "BASE_URL", "MODEL"].map((key) => `${prefix}_${key}`),
  ),
  "OLLAMA_API_BASE",
  "OLLAMA_TIMEOUT",
  "OLLAMA_EMBEDDING_MODEL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "SOCKS_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "socks_proxy",
];

async function create(
  id: string,
  credentials?: Parameters<typeof ProviderFactory.createProvider>[4],
  model?: string,
) {
  const provider = await ProviderFactory.createProvider(
    id,
    model,
    undefined,
    undefined,
    credentials,
  );
  // The concrete providers expose these public methods beyond AIProvider.
  return provider as typeof provider & {
    getConfiguration(): {
      provider: string;
      model: string;
      defaultModel: string;
      baseURL: string;
    };
    validateConfiguration(): Promise<boolean>;
    getAvailableModels(): Promise<string[]>;
    getTimeout(
      options: { timeout?: string },
      operation?: "generate" | "stream",
    ): number;
  };
}

function request(
  url: string,
  authorization: string | null,
  body: string | null = null,
) {
  return {
    url,
    method: body === null ? "GET" : "POST",
    authorization,
    contentType: "application/json",
    body,
  };
}

async function offline(
  check: (state: {
    calls: ReturnType<typeof request>[];
    models: string[];
    embeddings?: () => Response;
  }) => Promise<void>,
) {
  const previous = new Map(environment.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  const state: Parameters<typeof check>[0] = {
    calls: [],
    models: ["fixture-chat", "second-chat"],
  };
  try {
    for (const key of environment) {
      delete process.env[key];
    }
    process.env.OPENAI_COMPATIBLE_BASE_URL = "https://compatible.invalid/v1";
    process.env.OPENAI_COMPATIBLE_API_KEY = "fixture-compatible";
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const body = typeof init?.body === "string" ? init.body : null;
      state.calls.push({
        url,
        method:
          init?.method ?? (input instanceof Request ? input.method : "GET"),
        authorization: headers.get("authorization"),
        contentType: headers.get("content-type") ?? "",
        body,
      });
      if (url.endsWith("/models")) {
        return Response.json({ data: state.models.map((id) => ({ id })) });
      }
      if (url.endsWith("/embeddings")) {
        if (state.embeddings) {
          return state.embeddings();
        }
        const { input: texts } = JSON.parse(body ?? "{}") as {
          input: string | string[];
        };
        const count = Array.isArray(texts) ? texts.length : 1;
        return Response.json({
          data: Array.from({ length: count }, (_, index) => ({
            embedding: [index + 1, index + 2],
          })),
        });
      }
      if (!url.endsWith("/chat/completions")) {
        throw new Error("Unexpected offline request");
      }
      if (body?.includes('"stream":true')) {
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n' +
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
            "data: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return Response.json({
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "ok" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    };
    // Registration snapshots model environment overrides.
    ProviderRegistry.clearRegistrations();
    await ProviderRegistry.registerAllProviders();
    await check(state);
  } finally {
    globalThis.fetch = originalFetch;
    ProviderRegistry.clearRegistrations();
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

const options = { input: { text: "hi" }, maxTokens: 32, disableTools: true };

for (const row of fixture.providers) {
  await test(`${row.id} omitted model, validation, generation and stream`, () =>
    offline(async ({ calls }) => {
      const provider = await create(row.id);
      const configuration = {
        provider: row.id,
        baseURL: row.baseURL,
        defaultModel: row.defaultModel,
        model: row.initialModel,
      };
      assert.deepEqual(provider.getConfiguration(), configuration);
      assert.equal(await provider.validateConfiguration(), true);
      const expected: ReturnType<typeof request>[] = [];
      if (row.id !== "openai-compatible") {
        expected.push(request(`${row.baseURL}/models`, row.probeAuthorization));
      }
      assert.deepEqual(calls, expected);
      const result = await provider.generate(options);
      assert.equal(result?.content, "ok");
      assert.equal(result?.model, row.resolvedModel);
      if (!row.defaultModel) {
        expected.push(request(`${row.baseURL}/models`, row.authorization));
      }
      const url = `${row.baseURL}/chat/completions`;
      expected.push(request(url, row.authorization, row.generate));
      assert.deepEqual(calls, expected);
      assert.deepEqual(provider.getConfiguration(), {
        ...configuration,
        model: row.resolvedModel,
      });
      const streamed = await provider.stream(options);
      let content = "";
      for await (const chunk of streamed.stream) {
        if ("content" in chunk) {
          content += chunk.content;
        }
      }
      assert.equal(content, "ok");
      expected.push(request(url, row.authorization, row.stream));
      assert.deepEqual(calls, expected);
    }));

  await test(`${row.id} empty roster and ordered fallbacks`, () =>
    offline(async (state) => {
      state.models = [];
      const provider = await create(row.id);
      assert.equal(
        await provider.validateConfiguration(),
        row.id === "openai-compatible",
      );
      assert.deepEqual(await provider.getAvailableModels(), row.fallbacks);
      assert.deepEqual(
        state.calls.at(-1),
        request(`${row.baseURL}/models`, row.authorization),
      );
      if (row.id !== "openai-compatible") {
        state.models = ["   "];
        assert.equal(await provider.validateConfiguration(), false);
      }
    }));
}

await test("LM Studio preserves nullish overrides and omits placeholder probe auth", () =>
  offline(async ({ calls }) => {
    process.env.LM_STUDIO_API_KEY = "environment";
    process.env.LM_STUDIO_BASE_URL = "https://environment.invalid/v1";
    const empty = await create("lm-studio", {
      lmStudio: { apiKey: "", baseURL: "" },
    });
    assert.equal(empty.getConfiguration().baseURL, "");
    assert.equal(await empty.validateConfiguration(), true);
    assert.deepEqual(calls.pop(), request("/models", null));
    const instance = await create("lm-studio", {
      lmStudio: { apiKey: "instance", baseURL: "https://instance.invalid/v1/" },
    });
    assert.equal(await instance.validateConfiguration(), true);
    assert.deepEqual(
      calls.pop(),
      request("https://instance.invalid/v1/models", "Bearer instance"),
    );
    const inherited = await create("lm-studio");
    assert.equal(await inherited.validateConfiguration(), true);
    assert.deepEqual(
      calls.pop(),
      request("https://environment.invalid/v1/models", "Bearer environment"),
    );
    process.env.LM_STUDIO_API_KEY = "";
    process.env.LM_STUDIO_BASE_URL = "";
    const blank = await create("lm-studio");
    assert.equal(blank.getConfiguration().baseURL, "http://localhost:1234/v1");
    await blank.getAvailableModels();
    assert.deepEqual(
      calls.pop(),
      request("http://localhost:1234/v1/models", "Bearer"),
    );
  }));

await test("llama.cpp trims credentials and keeps nonempty environment values", () =>
  offline(async ({ calls }) => {
    process.env.LLAMACPP_API_KEY = "environment";
    process.env.LLAMACPP_BASE_URL = "https://environment.invalid/v1/";
    const inherited = await create("llamacpp", {
      llamacpp: { apiKey: "  ", baseURL: "  " },
    });
    assert.equal(await inherited.validateConfiguration(), true);
    assert.deepEqual(
      calls.pop(),
      request("https://environment.invalid/v1/models", "Bearer environment"),
    );
    const instance = await create("llamacpp", {
      llamacpp: {
        apiKey: " instance ",
        baseURL: " https://instance.invalid/v1 ",
      },
    });
    assert.equal(await instance.validateConfiguration(), true);
    assert.deepEqual(
      calls.pop(),
      request("https://instance.invalid/v1/models", "Bearer instance"),
    );
    process.env.LLAMACPP_BASE_URL = "  ";
    assert.equal((await create("llamacpp")).getConfiguration().baseURL, "  ");
  }));

await test("compatible credentials bypass or jointly validate the environment", () =>
  offline(async ({ calls }) => {
    delete process.env.OPENAI_COMPATIBLE_BASE_URL;
    delete process.env.OPENAI_COMPATIBLE_API_KEY;
    const baseURL = "https://instance.invalid/v1";
    const complete = await create("openai-compatible", {
      openaiCompatible: { apiKey: "instance", baseURL },
    });
    assert.equal(await complete.validateConfiguration(), true);
    assert.equal(calls.length, 0);
    await complete.getAvailableModels();
    assert.deepEqual(
      calls.pop(),
      request(`${baseURL}/models`, "Bearer instance"),
    );
    await assert.rejects(
      create("openai-compatible", { openaiCompatible: { baseURL } }),
      /OPENAI_COMPATIBLE_BASE_URL environment variable is required/,
    );
    process.env.OPENAI_COMPATIBLE_BASE_URL = "https://environment.invalid/v1";
    await assert.rejects(
      create("openai-compatible", { openaiCompatible: { apiKey: "instance" } }),
      /OPENAI_COMPATIBLE_API_KEY environment variable is required/,
    );
    process.env.OPENAI_COMPATIBLE_API_KEY = "environment";
    const partial = await create("openai-compatible", {
      openaiCompatible: { baseURL },
    });
    await partial.getAvailableModels();
    assert.deepEqual(
      calls.pop(),
      request(`${baseURL}/models`, "Bearer environment"),
    );
    const empty = await create("openai-compatible", {
      openaiCompatible: { apiKey: "", baseURL: "" },
    });
    assert.equal(empty.getConfiguration().baseURL, "");
    assert.equal(await empty.validateConfiguration(), false);
  }));

await test("Ollama normalizes roots, trims keys and respects timeout precedence", () =>
  offline(async ({ calls }) => {
    process.env.OLLAMA_BASE_URL = " https://environment.invalid/// ";
    process.env.OLLAMA_API_KEY = " environment ";
    const inherited = await create("ollama", {
      ollama: { apiKey: " ", baseURL: " " },
    });
    assert.equal(
      inherited.getConfiguration().baseURL,
      "https://environment.invalid/v1",
    );
    assert.equal(await inherited.validateConfiguration(), true);
    assert.deepEqual(
      calls.pop(),
      request("https://environment.invalid/v1/models", "Bearer environment"),
    );
    const instance = await create("ollama", {
      ollama: {
        apiKey: " instance ",
        baseURL: " https://instance.invalid/v1/// ",
      },
    });
    assert.equal(await instance.validateConfiguration(), true);
    assert.deepEqual(
      calls.pop(),
      request("https://instance.invalid/v1/models", "Bearer instance"),
    );
    assert.equal(instance.getTimeout({}), 300_000);
    process.env.OLLAMA_TIMEOUT = " 4m ";
    assert.equal(instance.getTimeout({}, "stream"), 240_000);
    assert.equal(instance.getTimeout({ timeout: "3s" }), 3_000);
    process.env.OLLAMA_TIMEOUT = "invalid";
    assert.equal(instance.getTimeout({}), 300_000);
    process.env.OLLAMA_TIMEOUT = "45000";
    assert.equal(instance.getTimeout({}), 45_000);
  }));

await test("Ollama tool support follows the configured model substrings", () =>
  offline(async () => {
    const configured = process.env.OLLAMA_TOOL_CAPABLE_MODELS;
    const names = configured
      ? configured
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean)
      : [
          "llama3.1",
          "llama3.2",
          "mistral",
          "hermes3",
          "qwen2.5",
          "codellama",
          "dolphin",
          "openchat",
          "solar",
        ];
    for (const model of [
      "fixture-plain",
      "fixture-LLAMA3.2:latest",
      ...names.slice(0, 1),
    ]) {
      const provider = await create("ollama", undefined, model);
      assert.equal(
        provider.supportsTools?.(),
        names.length === 0 ||
          names.some((name) =>
            model.toLowerCase().includes(name.toLowerCase()),
          ),
      );
    }
  }));

await test("Ollama embedding model precedence, scalar input and batch order", () =>
  offline(async ({ calls }) => {
    const provider = await create("ollama", {
      ollama: {
        baseURL: "https://embedding.invalid/",
        apiKey: " fixture-key ",
      },
    });
    assert.deepEqual(await provider.embed("one"), [1, 2]);
    process.env.OLLAMA_EMBEDDING_MODEL = "fixture-embedding";
    assert.deepEqual(await provider.embed({ text: "two" }), [1, 2]);
    assert.deepEqual(
      await provider.embedMany(["three", "four"], "explicit-embedding"),
      [
        [1, 2],
        [2, 3],
      ],
    );
    assert.deepEqual(await provider.embedMany(["five"]), [[1, 2]]);
    assert.deepEqual(await provider.embed({}), [1, 2]);
    await assert.rejects(
      provider.embed({ image: "fixture-image" }),
      /does not support image embeddings/,
    );
    assert.deepEqual(
      calls,
      fixture.embeddings.map((body) =>
        request(
          "https://embedding.invalid/v1/embeddings",
          "Bearer fixture-key",
          body,
        ),
      ),
    );
  }));

await test("Ollama rejects missing vectors and handles non-JSON gateway errors", () =>
  offline(async (state) => {
    const provider = await create("ollama");
    state.embeddings = () => Response.json({ data: [] });
    await assert.rejects(provider.embed("one"), /returned no embeddings/);
    state.embeddings = () => Response.json({ data: [{ embedding: [1] }] });
    await assert.rejects(
      provider.embedMany(["one", "two"]),
      /1 vectors for 2 texts/,
    );
    state.embeddings = () => Response.json({ data: [{ embedding: [] }] });
    await assert.rejects(
      provider.embed("one"),
      /index 0 came back without values/,
    );
    state.embeddings = () => new Response("gateway failure", { status: 502 });
    await assert.rejects(
      provider.embed("one"),
      (error: unknown) =>
        error instanceof Error && !(error instanceof SyntaxError),
    );
  }));

await runSuite();
