#!/usr/bin/env tsx
/** Public factory characterization, run against the built SDK before and after cutover. */
import { z } from "zod";
import { AIProviderFactory, tool } from "../dist/index.js";
import fixture from "./fixtures/chat-vendor-requests.json" with { type: "json" };
import { assert, defineSuite } from "./helpers/harness.js";

const { test, runSuite } = defineSuite("Chat vendor wire contracts", {
  offline: true,
});

const key = "local-fixture-key";
const savedEnv = new Map<string, string | undefined>();
const originalFetch = globalThis.fetch;
const calls: Array<{
  url: string;
  method: string;
  headers: Headers;
  body: string;
}> = [];
let reply: (index: number, body: string) => Response;

function setEnv(name: string, value?: string): void {
  if (!savedEnv.has(name)) {
    savedEnv.set(name, process.env[name]);
  }
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function chatReply(content = "ok"): Response {
  return json({
    id: "chatcmpl-fixture",
    object: "chat.completion",
    created: 1,
    model: "fixture",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
  });
}

function reset(): void {
  calls.length = 0;
  reply = () => chatReply();
  for (const name of [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
    "SOCKS_PROXY",
    "socks_proxy",
    "OPENAI_EMBEDDING_MODEL",
    "AZURE_API_VERSION",
    "AZURE_OPENAI_USE_MAX_COMPLETION_TOKENS",
    "AZURE_MODEL",
    "AZURE_OPENAI_MODEL",
    "AZURE_OPENAI_DEPLOYMENT",
    "AZURE_OPENAI_DEPLOYMENT_ID",
    "NVIDIA_NIM_TOP_K",
    "NVIDIA_NIM_MIN_P",
    "NVIDIA_NIM_REPETITION_PENALTY",
    "NVIDIA_NIM_MIN_TOKENS",
    "NVIDIA_NIM_CHAT_TEMPLATE",
  ]) {
    setEnv(name);
  }
  setEnv("OPENAI_API_KEY", key);
  setEnv("AZURE_OPENAI_API_KEY", key);
  setEnv("COHERE_API_KEY", key);
  setEnv("NVIDIA_NIM_API_KEY", key);
  setEnv("OPENAI_BASE_URL", "https://openai.example.test/proxy/");
  setEnv("AZURE_OPENAI_ENDPOINT", "resource.openai.azure.com");
  setEnv(
    "COHERE_BASE_URL",
    "https://cohere.example.test/prefix/compatibility/v1/",
  );
  setEnv("NVIDIA_NIM_BASE_URL", "https://nim.example.test/v1");
}

function checkCall(
  index: number,
  url: string,
  body: string,
  azure = false,
): void {
  const call = calls[index];
  assert(!!call, `missing request ${index}`);
  assert(call.url === url, `request ${index} URL changed`);
  assert(call.method === "POST", `request ${index} method changed`);
  assert(call.body === body, `request ${index} serialized body changed`);
  assert(
    call.headers.get("content-type")?.includes("application/json") === true,
    `request ${index} content type changed`,
  );
  assert(
    call.headers.get("authorization") === (azure ? null : `Bearer ${key}`),
    `request ${index} bearer authentication changed`,
  );
  assert(
    call.headers.get("api-key") === (azure ? key : null),
    `request ${index} API-key authentication changed`,
  );
}

function checkChat(
  expected: { url: string; body: string },
  azure = false,
): void {
  assert(calls.length === 1, "expected exactly one chat request");
  checkCall(0, expected.url, expected.body, azure);
}

function nimEnvironment(): void {
  setEnv("NVIDIA_NIM_CHAT_TEMPLATE", "{{ messages }}");
  setEnv("NVIDIA_NIM_TOP_K", "5");
  setEnv("NVIDIA_NIM_MIN_P", "0.2");
  setEnv("NVIDIA_NIM_REPETITION_PENALTY", "1.1");
  setEnv("NVIDIA_NIM_MIN_TOKENS", "2");
}

const chatOptions = { prompt: "hi", maxTokens: 64, disableTools: true };
const nimModel = "meta/llama-3.1-8b-instruct";

reset();
// A machine with Langfuse configured would export traces through the fetch
// stub below and add calls the cases count. Turn tracing off for the suite;
// the `finally` puts the ambient values back.
for (const name of [
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_BASE_URL",
]) {
  setEnv(name);
}
setEnv("LANGFUSE_ENABLED", "false");
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const body = await request.text();
  const index = calls.length;
  calls.push({
    url: request.url,
    method: request.method,
    headers: request.headers,
    body,
  });
  return reply(index, body);
};

try {
  await test("OpenAI canonical host and ordinary budget", async () => {
    reset();
    setEnv("OPENAI_BASE_URL", "  https://api.openai.com/  ");
    const provider = await AIProviderFactory.createProvider(
      "openai",
      "gpt-4o-mini",
      false,
    );
    const result = await provider.generate({ ...chatOptions });
    assert(result?.content === "ok", "chat result changed");
    checkChat(fixture.chat.openaiClassic);
  });

  await test("OpenAI custom path and completion budget", async () => {
    reset();
    const provider = await AIProviderFactory.createProvider(
      "openai",
      "gpt-5-mini",
      false,
      undefined,
      undefined,
      {
        openai: {
          apiKey: `  ${key}  `,
          baseURL: "  https://openai.example.test/proxy/  ",
        },
      },
    );
    await provider.generate({ ...chatOptions });
    checkChat(fixture.chat.openaiReasoning);
  });

  await test("Azure classic host discards the supplied path", async () => {
    reset();
    setEnv("AZURE_OPENAI_ENDPOINT", "resource.openai.azure.com/ignored/");
    const provider = await AIProviderFactory.createProvider(
      "azure",
      "gpt-5",
      false,
    );
    await provider.generate({ ...chatOptions });
    checkChat(fixture.chat.azureClassic, true);
  });

  await test("Azure Foundry preserves a versioned gateway path", async () => {
    reset();
    setEnv(
      "AZURE_OPENAI_ENDPOINT",
      "https://company.services.ai.azure.com/gateway/openai/v1///",
    );
    setEnv("AZURE_API_VERSION", "2025-01-01-preview");
    setEnv("AZURE_OPENAI_USE_MAX_COMPLETION_TOKENS", "false");
    const provider = await AIProviderFactory.createProvider(
      "azure",
      "chat-prod",
      false,
      undefined,
      undefined,
      {
        azure: {
          apiVersion: "2024-10-21",
          useMaxCompletionTokens: true,
          deploymentName: "stored-deployment",
        },
      },
    );
    await provider.generate({ ...chatOptions });
    checkChat(fixture.chat.azureFoundry, true);
  });

  await test("Azure explicit false overrides both environment and family", async () => {
    reset();
    setEnv(
      "AZURE_OPENAI_ENDPOINT",
      "https://company.services.ai.azure.com/gateway/",
    );
    setEnv("AZURE_API_VERSION", "2025-01-01-preview");
    setEnv("AZURE_OPENAI_USE_MAX_COMPLETION_TOKENS", "yes");
    const provider = await AIProviderFactory.createProvider(
      "azure",
      "gpt-5",
      false,
      undefined,
      undefined,
      { azure: { useMaxCompletionTokens: false } },
    );
    await provider.generate({ ...chatOptions });
    checkChat(fixture.chat.azureExplicitFalse, true);
  });

  await test("Azure Cognitive Services accepts an environment override", async () => {
    reset();
    setEnv(
      "AZURE_OPENAI_ENDPOINT",
      "https://resource.cognitiveservices.azure.com/ignored",
    );
    setEnv("AZURE_OPENAI_USE_MAX_COMPLETION_TOKENS", "YeS");
    const provider = await AIProviderFactory.createProvider(
      "azure",
      "chat-prod",
      false,
    );
    await provider.generate({ ...chatOptions });
    checkChat(fixture.chat.azureCognitive, true);
  });

  await test("Cohere chat retains its compatibility suffix", async () => {
    reset();
    const provider = await AIProviderFactory.createProvider(
      "cohere",
      "command-r-plus-08-2024",
      false,
      undefined,
      undefined,
      { cohere: { apiKey: "   ", baseURL: " " } },
    );
    await provider.generate({ ...chatOptions });
    checkChat(fixture.chat.cohere);
  });

  for (const providerName of ["openai", "azure"] as const) {
    await test(`${providerName} retains JSON schema alongside tools`, async () => {
      reset();
      reply = () => chatReply('{"city":"Pune"}');
      const provider = await AIProviderFactory.createProvider(
        providerName,
        "gpt-4o-mini",
        false,
      );
      await provider.generate({
        prompt: "Return the city as JSON",
        schema: z.object({ city: z.string() }),
        tools: {
          city: tool({
            description: "Look up a city",
            inputSchema: z.object({}),
            execute: async () => "Pune",
          }),
        },
      });
      assert(calls.length === 1, "schema request unexpectedly retried");
      const sent = JSON.parse(calls[0].body) as {
        tools?: unknown[];
        response_format?: { type?: string };
      };
      assert(!!sent.tools?.length, "tool declaration missing");
      assert(
        sent.response_format?.type === "json_schema",
        "schema was suppressed with tools",
      );
    });
  }

  for (const image of fixture.images) {
    await test(`OpenAI ${image.model} image payload and result`, async () => {
      reset();
      reply = () =>
        json({
          data: [
            { b64_json: "a2l0ZQ==", revised_prompt: "a blue kite" },
            { b64_json: "b3RoZXI=" },
          ],
        });
      const provider = await AIProviderFactory.createProvider(
        "openai",
        image.model,
        false,
      );
      const { body, ...extras } = image;
      const options = { ...extras, prompt: "draw a kite", disableTools: true };
      const result = await provider.generate(options);
      assert(calls.length === 1, "unexpected image request count");
      checkCall(
        0,
        "https://openai.example.test/proxy/images/generations",
        body,
      );
      assert(result?.content === "a blue kite", "revised prompt changed");
      assert(result?.imageOutput?.base64 === "a2l0ZQ==", "image changed");
      assert(result?.model === image.model, "image model changed");
    });
  }

  await test("OpenAI embedding scalar, batch and environment precedence", async () => {
    reset();
    const expected = fixture.openaiEmbeddings;
    reply = (index) =>
      json({
        data:
          index === 2
            ? [{ embedding: [1, 2] }, { embedding: [3, 4] }]
            : [{ embedding: [1, 2] }],
      });
    const provider = await AIProviderFactory.createProvider(
      "openai",
      "gpt-4o-mini",
      false,
    );
    const first = await provider.embed({ text: "alpha" });
    setEnv("OPENAI_EMBEDDING_MODEL", "fixture-embedding");
    const single = await provider.embedMany(["alpha"], "");
    const batch = await provider.embedMany(["alpha", "beta"], "override-model");
    assert(calls.length === 3, "unexpected embedding request count");
    checkCall(0, expected.url, expected.single);
    checkCall(1, expected.url, expected.singleBatch);
    checkCall(2, expected.url, expected.batch);
    assert(JSON.stringify(first) === "[1,2]", "single vector changed");
    assert(JSON.stringify(single) === "[[1,2]]", "single batch changed");
    assert(JSON.stringify(batch) === "[[1,2],[3,4]]", "batch order changed");
  });

  await test("OpenAI empty batch still reaches the embedding endpoint", async () => {
    reset();
    reply = () => json({ data: [] });
    const provider = await AIProviderFactory.createProvider(
      "openai",
      "gpt-4o-mini",
      false,
    );
    let rejected = false;
    try {
      await provider.embedMany([]);
    } catch {
      rejected = true;
    }
    assert(rejected, "empty embedding response was accepted");
    assert(calls.length === 1, "empty OpenAI batch was short-circuited");
    checkCall(0, fixture.openaiEmbeddings.url, fixture.openaiEmbeddings.empty);
  });

  await test("Cohere native embedding URL, response shapes and model fallback", async () => {
    reset();
    const expected = fixture.cohereEmbeddings;
    reply = (index) =>
      index === 1
        ? json({
            embeddings: [
              [1, 2],
              [3, 4],
            ],
          })
        : json({ embeddings: { float: [[1, 2]] } });
    const provider = await AIProviderFactory.createProvider(
      "cohere",
      "command-r-plus-08-2024",
      false,
    );
    const empty = await provider.embedMany([]);
    assert(empty.length === 0 && calls.length === 0, "empty batch sent");
    const single = await provider.embed({ text: "alpha" });
    const batch = await provider.embedMany(
      ["alpha", "beta"],
      "embed-multilingual-v3.0",
    );
    await provider.embed("alpha", "");
    checkCall(0, expected.url, expected.single);
    checkCall(1, expected.url, expected.batch);
    checkCall(2, expected.url, expected.emptyModel);
    assert(JSON.stringify(single) === "[1,2]", "float envelope changed");
    assert(JSON.stringify(batch) === "[[1,2],[3,4]]", "array envelope changed");
  });

  await test("Cohere chunks at 96 and preserves input order", async () => {
    reset();
    const texts = Array.from({ length: 97 }, (_, index) => `row-${index}`);
    reply = (_index, body) => {
      const sent = JSON.parse(body) as { texts: string[] };
      return json({
        embeddings: {
          float: sent.texts.map((text) => [Number(text.slice(4))]),
        },
      });
    };
    const provider = await AIProviderFactory.createProvider(
      "cohere",
      "command-r-plus-08-2024",
      false,
    );
    const result = await provider.embedMany(texts);
    assert(calls.length === 2, "batch boundary changed");
    for (const [index, batch] of [
      texts.slice(0, 96),
      texts.slice(96),
    ].entries()) {
      checkCall(
        index,
        fixture.cohereEmbeddings.url,
        JSON.stringify({
          model: "embed-english-v3.0",
          texts: batch,
          input_type: "search_document",
          embedding_types: ["float"],
        }),
      );
    }
    assert(
      result.length === 97 && result.every((row, index) => row[0] === index),
      "chunked vectors changed order",
    );
  });

  await test("Cohere rejects a malformed second chunk", async () => {
    reset();
    reply = (index) =>
      json({
        embeddings: {
          float: index === 0 ? Array.from({ length: 96 }, () => [1]) : [[]],
        },
      });
    const provider = await AIProviderFactory.createProvider(
      "cohere",
      "command-r-plus-08-2024",
      false,
    );
    let rejected = false;
    try {
      await provider.embedMany(Array.from({ length: 97 }, () => "alpha"));
    } catch (error) {
      rejected = error instanceof Error && error.message.includes("index 0");
    }
    assert(rejected, "invalid second chunk returned a partial batch");
    assert(calls.length === 2, "unexpected chunk retry");
  });

  await test("NIM removes a rejected template exactly once", async () => {
    reset();
    setEnv("NVIDIA_NIM_CHAT_TEMPLATE", "{{ messages }}");
    setEnv("NVIDIA_NIM_TOP_K", "-1");
    setEnv("NVIDIA_NIM_MIN_P", "0");
    setEnv("NVIDIA_NIM_REPETITION_PENALTY", "1");
    setEnv("NVIDIA_NIM_MIN_TOKENS", "0");
    reply = (index) =>
      index === 0
        ? json(
            { error: { message: "Unsupported argument: chat_template" } },
            400,
          )
        : chatReply();
    const provider = await AIProviderFactory.createProvider(
      "nvidia-nim",
      nimModel,
      false,
    );
    await provider.generate({
      prompt: "hi",
      disableTools: true,
      thinkingLevel: "minimal",
    });
    assert(calls.length === 2, "template retry count changed");
    checkCall(0, fixture.nim.url, fixture.nim.template[0]);
    checkCall(1, fixture.nim.url, fixture.nim.template[1]);
  });

  for (const both of [false, true]) {
    await test(`NIM strips ${both ? "both fields" : "only the budget"}`, async () => {
      reset();
      nimEnvironment();
      const message = both
        ? "Unsupported argument: CHAT_TEMPLATE and reasoning_budget"
        : "Invalid parameter: reasoning_budget";
      reply = (index) =>
        index === 0 ? json({ error: { message } }, 400) : chatReply();
      const provider = await AIProviderFactory.createProvider(
        "nvidia-nim",
        nimModel,
        false,
      );
      await provider.generate({
        ...chatOptions,
        thinkingConfig: { thinkingLevel: "high" },
      });
      assert(calls.length === 2, "reasoning retry count changed");
      checkCall(0, fixture.nim.url, fixture.nim.reasoning[0]);
      checkCall(
        1,
        fixture.nim.url,
        both ? fixture.nim.bothRemoved : fixture.nim.reasoning[1],
      );
    });
  }

  await test("NIM does not retry a distant mention of the field", async () => {
    reset();
    setEnv("NVIDIA_NIM_CHAT_TEMPLATE", "{{ messages }}");
    reply = () =>
      json(
        {
          error: {
            message: `chat_template ${"x".repeat(100)} invalid argument: other`,
          },
        },
        400,
      );
    const provider = await AIProviderFactory.createProvider(
      "nvidia-nim",
      nimModel,
      false,
    );
    let rejected = false;
    try {
      await provider.generate({ prompt: "hi", disableTools: true });
    } catch {
      rejected = true;
    }
    assert(rejected, "unrelated rejection was swallowed");
    assert(calls.length === 1, "unrelated rejection was retried");
    checkCall(0, fixture.nim.url, fixture.nim.template[0]);
  });

  await test("NIM does not start a second recovery after the retry fails", async () => {
    reset();
    nimEnvironment();
    reply = (index) =>
      json(
        {
          error: {
            message:
              index === 0
                ? "Unsupported argument: reasoning_budget"
                : "Unsupported argument: chat_template",
          },
        },
        400,
      );
    const provider = await AIProviderFactory.createProvider(
      "nvidia-nim",
      nimModel,
      false,
    );
    let rejected = false;
    try {
      await provider.generate({ ...chatOptions, thinkingLevel: "high" });
    } catch {
      rejected = true;
    }
    assert(rejected, "second rejection was swallowed");
    assert(calls.length === 2, "recovery ran more than once");
    checkCall(0, fixture.nim.url, fixture.nim.reasoning[0]);
    checkCall(1, fixture.nim.url, fixture.nim.reasoning[1]);
  });
} finally {
  globalThis.fetch = originalFetch;
  for (const [name, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

await runSuite();
