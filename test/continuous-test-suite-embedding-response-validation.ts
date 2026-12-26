#!/usr/bin/env tsx
/**
 * Public provider embed/embedMany boundaries against an owned HTTP endpoint.
 * No source imports: malformed native responses, ordering and batch failures
 * are exercised through the package's built factory exports.
 */
import "./helpers/credentialFreeEnv.js";
import { deepStrictEqual } from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createH2Server } from "node:http2";
import type { ServerHttp2Session } from "node:http2";
import {
  NeuroLink,
  ProviderFactory,
  ProviderRegistry,
  ProviderError,
} from "../dist/index.js";
import type {
  NeurolinkCredentials,
  RunEmbedOptions,
  RunRequestEvent,
} from "../dist/index.js";
import { assert, assertEqual, defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh();
const { test, runSuite } = defineSuite("Embedding response validation", {
  offline: true,
});
const providers = ["cohere", "voyage", "jina"] as const;
const vector = [0, -1.25, 2.5];
let respond: (inputs: string[], requestNumber: number) => unknown;
let requests: string[][] = [];
let recording = false;
let malformed = false;
let wire: string[] = [];
// While set, the endpoints take the request and never reply, and count how
// many of those requests the client later cancelled.
let hang: { opened: number; closed: number; onOpen?: () => void } | undefined;

function holdRequest(res: { on(event: "close", cb: () => void): unknown }) {
  const state = hang;
  if (!state) {
    return false;
  }
  state.opened++;
  res.on("close", () => {
    state.closed++;
  });
  state.onOpen?.();
  return true;
}

function fixtureVector(text: string): number[] {
  return [text.charCodeAt(0) || 0, -1.25, text.length];
}

function recordedResponse(path: string, raw: string): unknown {
  wire.push(`${path.split("?")[0]} ${raw}`);
  const body = JSON.parse(raw) as {
    input?: string | string[];
    texts?: string[];
    inputText?: string;
    inputImage?: string;
    singleEmbeddingParams?: {
      text?: { value: string };
      image?: { source: { bytes: string } };
    };
    requests?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    instances?: Array<{ content: string }>;
  };
  const row = (text: string) => (malformed ? [] : fixtureVector(text));
  if (body.singleEmbeddingParams) {
    const params = body.singleEmbeddingParams;
    return {
      embeddings: [
        {
          embedding: row(
            params.text?.value ?? params.image?.source.bytes ?? "",
          ),
        },
      ],
    };
  }
  if (body.inputText !== undefined) {
    return { embedding: row(body.inputText || body.inputImage || "") };
  }
  if (path.includes(":batchEmbedContents")) {
    return {
      embeddings: (body.requests ?? []).map((request) => ({
        values: row(request.content?.parts?.[0]?.text ?? ""),
      })),
    };
  }
  if (path.includes(":predict")) {
    return {
      predictions: (body.instances ?? []).map(({ content }) => ({
        embeddings: { values: row(content) },
      })),
    };
  }
  const inputs =
    body.texts ??
    (typeof body.input === "string" ? [body.input] : (body.input ?? []));
  return responseFor(body.texts ? "cohere" : "openai", inputs.map(row));
}

const server = createServer(async (req, res) => {
  if (req.method === "GET") {
    // LiteLLM warms its model limits independently of the embedding request.
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  const parts: Buffer[] = [];
  for await (const part of req) {
    parts.push(Buffer.from(part));
  }
  const raw = Buffer.concat(parts).toString();
  if (holdRequest(res)) {
    return;
  }
  if (recording) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(recordedResponse(req.url ?? "", raw)));
    return;
  }
  const body = JSON.parse(raw) as {
    texts?: string[];
    input?: string[];
  };
  const inputs = body.texts ?? body.input ?? [];
  requests.push(inputs);
  res.writeHead(200, { "Content-Type": "application/json" });
  const response = respond(inputs, requests.length);
  res.end(typeof response === "string" ? response : JSON.stringify(response));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
if (address === null || typeof address !== "object") {
  throw new Error("owned embedding endpoint did not listen");
}
const baseURL = `http://127.0.0.1:${address.port}`;
process.env.NEUROLINK_SKIP_MCP = "true";
process.env.AWS_EC2_METADATA_DISABLED = "true";
await ProviderRegistry.registerAllProviders();

function responseFor(provider: string, vectors: unknown[]): unknown {
  return provider === "cohere"
    ? { embeddings: { float: vectors } }
    : { data: vectors.map((embedding, index) => ({ embedding, index })) };
}

async function expectRejection(
  provider: (typeof providers)[number],
  call: () => Promise<unknown>,
): Promise<void> {
  let caught: unknown;
  try {
    await call();
  } catch (error) {
    caught = error;
  }
  assert(
    requests.length > 0,
    "embedding call never reached the owned endpoint",
  );
  if (!(caught instanceof Error)) {
    throw new Error("malformed embedding response was accepted");
  }
  if (provider === "jina") {
    assertEqual(
      caught.constructor,
      Error,
      "Jina changed its validation error type",
    );
  } else {
    if (!(caught instanceof ProviderError)) {
      throw new Error("typed provider error was lost");
    }
    assertEqual(caught.provider, provider, "provider error identity changed");
  }
}

async function checkRunParity(
  sdk: NeuroLink,
  options: RunEmbedOptions,
  expected: number[][] | "reject" | "empty",
  expectedCalls?: number,
): Promise<void> {
  const provider = await ProviderFactory.createProvider(
    options.provider,
    options.model,
    undefined,
    undefined,
    options.credentials,
  );
  wire = [];
  let direct: number[][] | undefined;
  let failure: unknown;
  try {
    direct =
      options.texts !== undefined
        ? await provider.embedMany(options.texts, options.model)
        : [await provider.embed(options.input, options.model)];
  } catch (error) {
    failure = error;
  }
  const original = wire.slice();
  if (expectedCalls !== undefined) {
    assertEqual(original.length, expectedCalls, "native request count changed");
  }
  if (expected === "reject") {
    assert(failure instanceof Error, "native embedding unexpectedly succeeded");
  } else if (expected === "empty") {
    if (failure === undefined) {
      deepStrictEqual(direct, [], "empty batch produced vectors");
    }
  } else {
    deepStrictEqual(direct, expected, "native embedding values changed");
  }

  wire = [];
  const events: RunRequestEvent<"embed">[] = [];
  for await (const event of sdk.run({ kind: "embed", options })) {
    events.push(event);
  }
  // Concurrent Bedrock invocations may reach the endpoint in either order.
  const ordered = (calls: string[]) =>
    options.provider === "bedrock" ? [...calls].sort() : calls;
  deepStrictEqual(ordered(wire), ordered(original), "embedding wire changed");
  if (failure instanceof Error) {
    deepStrictEqual(
      events.map((event) => event.type),
      ["start", "error"],
      "failed embedding emitted partial results",
    );
    const terminal = events[1];
    if (terminal.type !== "error" || !(terminal.error instanceof Error)) {
      throw new Error("native embedding error was lost");
    }
    assertEqual(
      terminal.error.constructor,
      failure.constructor,
      "embedding error type changed",
    );
    assertEqual(terminal.message, failure.message, "embedding error changed");
    return;
  }
  deepStrictEqual(
    events.map((event) => event.type),
    ["start", "vectors", "finish"],
    "embedding lifecycle changed",
  );
  const payload = events[1];
  if (payload.type !== "vectors") {
    throw new Error("missing embedding vectors");
  }
  deepStrictEqual(payload.vectors, direct, "run changed embedding values");
}

// A request the endpoint never answers: the abort must end the run with the
// caller's own reason, well inside the provider's own timeout, and the
// provider must drop the connection instead of leaving the request open.
async function checkHungRunAborts(
  sdk: NeuroLink,
  options: RunEmbedOptions,
): Promise<void> {
  const controller = new AbortController();
  const reason = new Error("embedding deadline");
  const state = {
    opened: 0,
    closed: 0,
    onOpen: () => {
      setTimeout(() => controller.abort(reason), 50);
    },
  };
  hang = state;
  // Only frees a broken run; it must never be what ends a passing one.
  const rescue = setTimeout(() => controller.abort(new Error("rescue")), 5000);
  try {
    const started = Date.now();
    const events: RunRequestEvent<"embed">[] = [];
    for await (const event of sdk.run({
      kind: "embed",
      options: { ...options, abortSignal: controller.signal },
    })) {
      events.push(event);
    }
    deepStrictEqual(
      events.map((event) => event.type),
      ["start", "error"],
      "aborted embedding lifecycle changed",
    );
    const terminal = events[1];
    assert(
      terminal.type === "error" && terminal.error === reason,
      "the abort reason was replaced",
    );
    assert(Date.now() - started < 2000, "the abort waited for the endpoint");
    assert(state.opened >= 1, "the endpoint never saw a request");
    const deadline = Date.now() + 2000;
    while (state.closed < state.opened && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assertEqual(
      state.closed,
      state.opened,
      "the endpoint still holds an open request",
    );
  } finally {
    clearTimeout(rescue);
    hang = undefined;
  }
}

async function exerciseRunEmbeddings(): Promise<void> {
  const h2 = createH2Server();
  const sessions = new Set<ServerHttp2Session>();
  h2.on("session", (session) => {
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
  });
  h2.on("request", async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) {
      parts.push(Buffer.from(part));
    }
    const raw = Buffer.concat(parts).toString();
    if (holdRequest(res)) {
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(recordedResponse(req.url, raw)));
  });
  await new Promise<void>((resolve) => h2.listen(0, "127.0.0.1", resolve));
  const previousEndpoint = process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME;
  const previousGoogleKey = process.env.GOOGLE_API_KEY;
  try {
    const address = h2.address();
    if (!address || typeof address === "string") {
      throw new Error("Bedrock embedding endpoint did not listen");
    }
    process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME = `http://127.0.0.1:${address.port}`;
    recording = true;
    const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
    const local = { apiKey: "embedding-proof-fake-key", baseURL };
    const credentials: NeurolinkCredentials = {
      openai: local,
      ollama: local,
      litellm: local,
      googleAiStudio: local,
      vertex: local,
      cohere: local,
      jina: local,
      voyage: local,
      bedrock: {
        accessKeyId: "mock-access",
        secretAccessKey: "mock-secret",
        region: "us-east-1",
      },
    };
    for (const [provider, model] of [
      ["cohere", "embed-english-v3.0"],
      ["jina", "jina-embeddings-v3"],
      ["voyage", "voyage-3"],
      ["openai", "text-embedding-3-small"],
      ["ollama", "nomic-embed-text"],
      ["litellm", "text-embedding-3-small"],
      ["google-ai", "gemini-embedding-001"],
      ["vertex", "text-embedding-004"],
      ["bedrock", "amazon.titan-embed-text-v2:0"],
    ] as const) {
      const common = { provider, model, credentials };
      await test(`${provider}: run preserves a single embedding request`, async () => {
        await checkRunParity(
          sdk,
          { ...common, input: { text: "single" } },
          [fixtureVector("single")],
          1,
        );
      });
      await test(`${provider}: run preserves ordered batch requests`, async () => {
        const texts = ["zebra", "a", "middle", "a"];
        await checkRunParity(
          sdk,
          { ...common, texts },
          texts.map(fixtureVector),
          provider === "bedrock" ? texts.length : 1,
        );
      });
      await test(`${provider}: run preserves native empty batch behavior`, async () => {
        await checkRunParity(sdk, { ...common, texts: [] }, "empty");
      });
      await test(`${provider}: run preserves single and batch failures`, async () => {
        malformed = true;
        try {
          await checkRunParity(sdk, { ...common, input: "bad" }, "reject", 1);
          await checkRunParity(
            sdk,
            { ...common, texts: ["bad", "row"] },
            "reject",
            provider === "bedrock" ? 2 : 1,
          );
        } finally {
          malformed = false;
        }
      });
      await test(`${provider}: unsupported image input fails before transport`, async () => {
        await checkRunParity(
          sdk,
          {
            ...common,
            input: { image: Buffer.from("image"), mimeType: "image/png" },
          },
          "reject",
          0,
        );
      });
      await test(`${provider}: run aborts a single embedding the endpoint never answers`, async () => {
        await checkHungRunAborts(sdk, { ...common, input: "hang" });
      });
      await test(`${provider}: run aborts a batch embedding the endpoint never answers`, async () => {
        await checkHungRunAborts(sdk, { ...common, texts: ["hang", "too"] });
      });
      if (provider === "cohere" || provider === "voyage") {
        await test(`${provider}: run retains native batch boundaries`, async () => {
          const cap = provider === "cohere" ? 96 : 128;
          const texts = Array.from({ length: cap + 1 }, (_, i) => `row-${i}`);
          await checkRunParity(
            sdk,
            { ...common, texts },
            texts.map(fixtureVector),
            2,
          );
        });
      }
    }
    await test("google-ai: embedding-2 preserves per-text execution", async () => {
      const texts = Array.from({ length: 9 }, (_, i) => `${i}-row`);
      await checkRunParity(
        sdk,
        {
          provider: "google-ai",
          model: "gemini-embedding-2",
          credentials,
          texts,
        },
        texts.map(fixtureVector),
        texts.length,
      );
    });
    await test("bedrock: Titan preserves combined text and image bytes", async () => {
      const image = Buffer.from("image");
      await checkRunParity(
        sdk,
        {
          provider: "bedrock",
          model: "amazon.titan-embed-image-v1",
          credentials,
          input: { text: "caption", image, mimeType: "image/png" },
        },
        [fixtureVector("caption")],
        1,
      );
      assert(
        wire[0].endsWith(
          JSON.stringify({
            inputText: "caption",
            inputImage: image.toString("base64"),
          }),
        ),
        "Titan image body changed",
      );
    });
    await test("bedrock: Nova preserves image-only embedding and rejects mixed input", async () => {
      const image = Buffer.from("image").toString("base64");
      const common = {
        provider: "bedrock",
        model: "amazon.nova-2-multimodal-embeddings-v1:0",
        credentials,
      };
      await checkRunParity(
        sdk,
        { ...common, input: { image, mimeType: "image/png" } },
        [fixtureVector(image)],
        1,
      );
      assert(wire[0].includes(image), "Nova image bytes changed");
      await checkRunParity(
        sdk,
        { ...common, input: { image, text: "caption", mimeType: "image/png" } },
        "reject",
        0,
      );
    });
  } finally {
    recording = false;
    malformed = false;
    if (previousEndpoint === undefined) {
      delete process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME;
    } else {
      process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME = previousEndpoint;
    }
    if (previousGoogleKey === undefined) {
      delete process.env.GOOGLE_API_KEY;
    } else {
      process.env.GOOGLE_API_KEY = previousGoogleKey;
    }
    for (const session of sessions) {
      session.destroy();
    }
    await new Promise<void>((resolve) => h2.close(() => resolve()));
  }
}

try {
  for (const name of providers) {
    const provider = await ProviderFactory.createProvider(
      name,
      undefined,
      undefined,
      undefined,
      { [name]: { apiKey: "embedding-proof-fake-key", baseURL } },
    );
    assert(
      typeof provider.embed === "function" &&
        typeof provider.embedMany === "function",
      "provider lacks embedding exports",
    );

    await test(`${name}: empty input batch makes no request`, async () => {
      requests = [];
      const result = await provider.embedMany!([]);
      assertEqual(result.length, 0, "empty input batch returned vectors");
      assertEqual(
        requests.length,
        0,
        "empty input batch contacted the endpoint",
      );
    });
    await test(`${name}: valid single vector preserves every value`, async () => {
      requests = [];
      respond = () => responseFor(name, [vector]);
      const result = await provider.embed!("single");
      assertEqual(
        JSON.stringify(result),
        JSON.stringify(vector),
        "valid vector changed",
      );
      assertEqual(requests.length, 1, "single embed request count changed");
    });
    await test(`${name}: valid batch preserves input order`, async () => {
      requests = [];
      respond = (inputs) => {
        const result = responseFor(
          name,
          inputs.map((_, index) => [index + 1]),
        );
        if (name !== "cohere") {
          (result as { data: unknown[] }).data.reverse();
        }
        return result;
      };
      const result = await provider.embedMany!(["a", "b", "c"]);
      assertEqual(
        JSON.stringify(result),
        "[[1],[2],[3]]",
        "batch vector order changed",
      );
    });
    if (name === "cohere") {
      await test("cohere: legacy flat vector envelope remains supported", async () => {
        requests = [];
        respond = () => ({ embeddings: [vector] });
        const result = await provider.embed!("single");
        assertEqual(
          JSON.stringify(result),
          JSON.stringify(vector),
          "legacy envelope changed",
        );
      });
    }
    for (const invalid of [
      [],
      null,
      "invalid",
      ["invalid"],
      [null],
      [true],
      {},
    ]) {
      for (const operation of ["single", "batch"] as const) {
        await test(`${name}: rejects malformed vector ${JSON.stringify(invalid)} in ${operation}`, async () => {
          requests = [];
          respond = () =>
            responseFor(
              name,
              operation === "single" ? [invalid] : [vector, invalid],
            );
          await expectRejection(name, () =>
            operation === "single"
              ? provider.embed!("single")
              : provider.embedMany!(["a", "b"]),
          );
        });
      }
    }
    await test(`${name}: short response rejects the whole input batch`, async () => {
      requests = [];
      respond = () => responseFor(name, [vector]);
      await expectRejection(name, () => provider.embedMany!(["a", "b"]));
    });
    await test(`${name}: rejects a JSON number that overflows to infinity`, async () => {
      requests = [];
      respond = () =>
        name === "cohere"
          ? '{"embeddings":{"float":[[1e309]]}}'
          : '{"data":[{"index":0,"embedding":[1e309]}]}';
      await expectRejection(name, () => provider.embed!("overflow"));
    });
    if (name !== "cohere") {
      for (const indices of [
        [0, 0],
        [0, 2],
        [-1, 0],
        [0, 0.5],
      ]) {
        await test(`${name}: rejects invalid index coverage ${indices.join(",")}`, async () => {
          requests = [];
          respond = () => ({
            data: indices.map((index) => ({ index, embedding: vector })),
          });
          await expectRejection(name, () => provider.embedMany!(["a", "b"]));
        });
      }
    }
    if (name !== "jina") {
      const cap = name === "cohere" ? 96 : 128;
      const texts = Array.from(
        { length: cap + 1 },
        (_, index) => `text-${index}`,
      );
      await test(`${name}: preserves ordered vectors across the batch limit`, async () => {
        requests = [];
        respond = (inputs) =>
          responseFor(
            name,
            inputs.map((text) => [Number(text.slice(5))]),
          );
        const result = await provider.embedMany!(texts);
        assertEqual(
          JSON.stringify(result),
          JSON.stringify(texts.map((_, index) => [index])),
          "cross-batch vectors changed",
        );
        assertEqual(
          JSON.stringify(requests.map((batch) => batch.length)),
          JSON.stringify([cap, 1]),
          "provider batch boundary changed",
        );
      });
      await test(`${name}: malformed final batch rejects instead of returning partial vectors`, async () => {
        requests = [];
        respond = (inputs, number) =>
          responseFor(
            name,
            inputs.map(() => (number === 1 ? vector : [])),
          );
        await expectRejection(name, () => provider.embedMany!(texts));
        assertEqual(requests.length, 2, "final batch was never reached");
      });
    }
  }
  await exerciseRunEmbeddings();
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
await runSuite();
