#!/usr/bin/env tsx
import "./helpers/credentialFreeEnv.js";
import "./helpers/emptyWorkingDirectory.js";
import "dotenv/config";

/**
 * Continuous Test Suite — Amazon SageMaker streaming (Plan 08, Task 6).
 *
 * SageMaker's `executeStream` used to throw "SageMaker streaming not yet
 * fully implemented" unconditionally, while `SageMakerLanguageModel.doStream`
 * sat one property access away, complete and working. These cases pin that
 * streaming now works through the shipped surface, and that the stub error is
 * gone for good.
 *
 * Everything drives `new NeuroLink().stream()` from `../dist/index.js`, with
 * no imports out of `src/` and nothing stubbed — so no rule-15 exception is
 * needed. The provider's real AWS SDK client is redirected at a local server
 * through the public `credentials.sagemaker.endpoint` option, which
 * `NeurolinkCredentials` exposes (types/providers.ts) and
 * `SageMakerRuntimeClient` passes to the AWS SDK's own `endpoint` override
 * (providers/sagemaker/client.ts).
 *
 * Run: npx tsx test/continuous-test-suite-sagemaker-streaming.ts
 *      pnpm run test:sagemaker-streaming
 */

import { createServer, type Server } from "node:http";
import { crc32 } from "node:zlib";
import { z } from "zod";
import { assert, defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import { serveEmptyModelRegistry } from "./helpers/emptyModelRegistry.js";

assertDistFresh();

// Offline: the SageMaker client is redirected to a loopback server, never AWS.
const { test, runSuite } = defineSuite("SageMaker streaming", {
  offline: true,
});

// Building a provider reads the model registry; without this it fetches the
// public file from GitHub.
const modelRegistry = await serveEmptyModelRegistry();
process.env.MODEL_CONFIG_URL = modelRegistry.url;

const { NeuroLink, tool } = await import("../dist/index.js");

type StandIn = {
  requests: number;
  port: number;
  close: () => Promise<void>;
};

/** Local stand-in for the SageMaker runtime endpoint. */
async function startStandIn(
  respond: (
    requestIndex: number,
    requestBody: string,
  ) => { status: number; body: string },
): Promise<StandIn> {
  let requests = 0;
  const server: Server = createServer((req, res) => {
    const index = requests;
    requests++;
    let requestBody = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      requestBody += chunk;
    });
    req.on("end", () => {
      const { status, body } = respond(index, requestBody);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    get requests() {
      return requests;
    },
    port: typeof address === "object" && address ? address.port : 0,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  } as StandIn;
}

function credentialsFor(port: number) {
  return {
    sagemaker: {
      accessKeyId: "test-fake-key-id",
      secretAccessKey: "test-fake-secret",
      region: "us-east-1",
      endpoint: `http://127.0.0.1:${port}`,
    },
  };
}

/**
 * Run with no AWS credentials in the environment.
 *
 * This is deliberate, and it is what the whole suite hinges on: passing
 * `credentials.sagemaker` is supposed to be sufficient on its own. An earlier
 * version of these cases inherited AWS keys from a developer's `.env`, passed
 * locally, and failed in CI where no such keys exist — the ambient values were
 * hiding the fact that construction validated the environment before it ever
 * looked at the credentials it had been handed. Clearing them here means a
 * regression shows up on the machine that caused it.
 */
const AWS_ENV_KEYS = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "SAGEMAKER_ENDPOINT",
] as const;

function withoutAwsEnv(): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of AWS_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

await test("a SageMaker stream yields the endpoint's text instead of a not-implemented error", async () => {
  const server = await startStandIn(() => ({
    status: 200,
    body: JSON.stringify([{ generated_text: "hello from sagemaker" }]),
  }));
  const restoreEnv = withoutAwsEnv();
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "hi" },
      provider: "sagemaker",
      maxTokens: 32,
      credentials: credentialsFor(server.port),
    });
    let text = "";
    for await (const chunk of result.stream) {
      text += ("content" in chunk ? chunk.content : undefined) ?? "";
    }
    assert(
      !text.includes("not yet fully implemented"),
      "the stub error text still reaches the caller",
    );
    // Not merely non-empty: a provider emitting unrelated text would satisfy
    // that, and the point is that THIS endpoint's response reached the caller.
    assert(
      text.includes("hello from sagemaker"),
      "the stand-in's own text did not reach the caller",
    );
  } finally {
    restoreEnv();
    await server.close();
  }
});

await test("a stream the endpoint refuses falls back to one JSON request with the same inputs and budget", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const server = await startStandIn((index, requestBody) => {
    bodies.push(JSON.parse(requestBody) as Record<string, unknown>);
    return index === 0
      ? {
          status: 400,
          body: JSON.stringify({ message: "streaming is not supported" }),
        }
      : {
          status: 200,
          body: JSON.stringify([{ generated_text: "fallback answer" }]),
        };
  });
  const restoreEnv = withoutAwsEnv();
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "hi" },
      provider: "sagemaker",
      maxTokens: 32,
      disableTools: true,
      credentials: credentialsFor(server.port),
    });
    let text = "";
    for await (const chunk of result.stream) {
      text += ("content" in chunk ? chunk.content : undefined) ?? "";
    }
    assert(text.includes("fallback answer"), "the fallback text was lost");
    assert(bodies.length === 2, "expected one streaming and one JSON request");
    const [streamed, fallback] = bodies;
    const streamedParameters = streamed.parameters as Record<string, unknown>;
    const fallbackParameters = fallback.parameters as Record<string, unknown>;
    assert(
      streamedParameters.stream === true,
      "the first request did not ask to stream",
    );
    assert(
      fallbackParameters.stream === undefined,
      "the JSON fallback still asked to stream",
    );
    assert(
      streamed.inputs === fallback.inputs,
      "the fallback changed the prompt",
    );
    assert(
      streamedParameters.max_new_tokens === 32 &&
        fallbackParameters.max_new_tokens === 32,
      "the token budget changed between the two requests",
    );
  } finally {
    restoreEnv();
    await server.close();
  }
});

/** One AWS event-stream frame with a part of the endpoint's reply. */
function payloadPart(text: string): Buffer {
  const header = (name: string, value: string): Buffer => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(value.length);
    return Buffer.concat([
      Buffer.from([name.length]),
      Buffer.from(name),
      Buffer.from([7]),
      length,
      Buffer.from(value),
    ]);
  };
  const headers = Buffer.concat([
    header(":message-type", "event"),
    header(":event-type", "PayloadPart"),
    header(":content-type", "application/octet-stream"),
  ]);
  const body = Buffer.from(text, "utf8");
  const checksum = (bytes: Buffer): Buffer => {
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(bytes));
    return sum;
  };
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(16 + headers.length + body.length, 0);
  prelude.writeUInt32BE(headers.length, 4);
  const head = Buffer.concat([prelude, checksum(prelude), headers, body]);
  return Buffer.concat([head, checksum(head)]);
}

/** The streamed text and finish reason for a reply that came in these parts. */
async function streamedReply(
  parts: string[],
  { detected = "application/json", lost = false } = {},
  requests: string[] = [],
): Promise<{ text: string; finishReason?: string; output?: number }> {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests.push(req.url?.split("/").pop() ?? "");
      if (req.url?.endsWith("/invocations-response-stream")) {
        res.writeHead(200, {
          "content-type": "application/vnd.amazon.eventstream",
        });
        const frames = Buffer.concat(parts.map(payloadPart));
        if (lost) {
          res.write(frames, () => setTimeout(() => res.destroy(), 50));
        } else {
          res.end(frames);
        }
      } else {
        // The detector's plain requests: no hint of the streamed format.
        res.writeHead(200, { "content-type": detected });
        res.end('[{"generated_text":"probe"}]');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const restoreEnv = withoutAwsEnv();
  try {
    const { port } = server.address() as { port: number };
    const result = await new NeuroLink().stream({
      input: { text: "hi" },
      provider: "sagemaker",
      maxTokens: 32,
      disableTools: true,
      disableInternalFallback: true,
      credentials: credentialsFor(port),
    });
    let text = "";
    for await (const chunk of result.stream) {
      text += ("content" in chunk ? chunk.content : undefined) ?? "";
    }
    const output = (await result.analytics)?.tokenUsage?.output;
    // result.finishReason names only some reasons; metadata has the provider's.
    const reported = result.metadata?.finishReason;
    return { text, finishReason: reported as string | undefined, output };
  } finally {
    restoreEnv();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const TEXT = "Hello\n\n  world";
const dataLine = (body: unknown): string => `data:${JSON.stringify(body)}\n\n`;

await test("a JSON reply in AWS stream parts reaches the caller unchanged", async () => {
  const hugging = JSON.stringify([{ generated_text: TEXT }]);
  const chat = JSON.stringify({ choices: [{ message: { content: TEXT } }] });
  for (const [label, parts] of [
    ["one part", [hugging]],
    ["two parts", [hugging.slice(0, 25), hugging.slice(25)]],
    ["Chat Completions", [chat]],
    ["Completions", [JSON.stringify({ choices: [{ text: TEXT }] })]],
    ["a list of texts", [JSON.stringify([TEXT])]],
    ["generation", [JSON.stringify([{ generation: TEXT }])]],
    ["a list of outputs", [JSON.stringify({ outputs: [TEXT] })]],
    ["JSON lines", [`{"text":"Hello\\n\\n"}\n{"te`, `xt":"  world"}`]],
  ] as const) {
    const { text } = await streamedReply([...parts]);
    assert(text === TEXT, `${label}: the text differs`);
  }
});

await test("a reply in server-sent events reaches the caller unchanged", async () => {
  const tokens =
    dataLine({ token: { text: "Hello\n\n", special: false } }) +
    dataLine({ token: { text: "  world", special: false } }) +
    dataLine({
      token: { text: "</s>", special: true },
      generated_text: TEXT,
      details: { finish_reason: "length" },
    });
  const chat =
    dataLine({ choices: [{ index: 0, delta: { content: "Hello\n\n" } }] }) +
    dataLine({ choices: [{ index: 0, delta: { content: "  world" } }] }) +
    dataLine({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] }) +
    "data: [DONE]\n\n";
  for (const [label, reply] of [
    ["Hugging Face", tokens],
    ["with a space", tokens.replaceAll("data:", "data: ")],
    ["Chat Completions", chat],
    ["old line ends", chat.replaceAll("\n", "\r")],
    ["no empty lines", chat.replaceAll("\n\n", "\n")],
  ] as const) {
    // Cut in the middle of an event, and inside the first line's name.
    for (const parts of [
      [reply],
      [reply.slice(0, 3), reply.slice(3, 40), reply.slice(40)],
    ]) {
      const { text, finishReason } = await streamedReply(parts);
      assert(
        text === TEXT,
        `${label}, ${parts.length} parts: the text differs`,
      );
      assert(finishReason === "length", `${label}: wrong finish reason`);
    }
  }
});

await test("the end of a reply is the endpoint's own: reason, count, empty text", async () => {
  const hugging = { finish_reason: "stop_sequence", generated_tokens: 7 };
  const cases = [
    {
      parts: [dataLine({ generated_text: TEXT, details: hugging })],
      want: [TEXT, "stop", 7],
    },
    {
      parts: [JSON.stringify([{ generated_text: TEXT, details: hugging }])],
      want: [TEXT, "stop", 7],
    },
    {
      parts: [
        JSON.stringify({
          choices: [{ message: { content: TEXT }, finish_reason: "length" }],
          usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
        }),
      ],
      want: [TEXT, "length", 5],
    },
    {
      parts: [
        JSON.stringify([
          { generated_text: "", details: { ...hugging, generated_tokens: 0 } },
        ]),
      ],
      want: ["", "stop", 0],
    },
    {
      parts: [
        JSON.stringify({
          text: "",
          finish_reason: "max_tokens",
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        }),
      ],
      want: ["", "length", 1],
    },
    {
      parts: [
        JSON.stringify({
          choices: [
            { message: { content: null }, finish_reason: "content_filter" },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        }),
      ],
      want: ["", "content-filter", 1],
    },
    {
      parts: [
        `${JSON.stringify({ text: TEXT, usage: { output_tokens: 3 } })}\n`,
        JSON.stringify({ usage: { input_tokens: 12 } }),
      ],
      want: [TEXT, "unknown", 3],
    },
    {
      parts: [
        dataLine({
          choices: [{ index: 0, delta: { content: "[DONE]" } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
      ],
      want: ["[DONE]", "unknown", 2],
    },
    {
      parts: [
        dataLine({
          token: { text: TEXT },
          usage: { input_tokens: 2, output_tokens: 6 },
        }),
      ],
      want: [TEXT, "unknown", 6],
    },
    {
      parts: [
        dataLine({ token: { text: TEXT } }) +
          dataLine({
            token: { text: "</s>", special: true },
            generated_text: TEXT,
            details: null,
          }) +
          dataLine({ usage: { input_tokens: 2, output_tokens: 4 } }),
      ],
      want: [TEXT, "stop", 4],
    },
    {
      parts: [
        dataLine({
          token: { text: "</s>", special: true },
          details: { finish_reason: "eos_token", generated_tokens: 1 },
        }),
      ],
      want: ["", "stop", 1],
    },
    {
      parts: [
        dataLine({ token: { text: "<s>", special: true } }) +
          dataLine({
            token: { text: "</s>", special: true },
            details: { finish_reason: "eos_token", generated_tokens: 2 },
          }),
      ],
      want: ["", "stop", 2],
    },
  ];
  for (const [n, { parts, want }] of cases.entries()) {
    const { text, finishReason, output } = await streamedReply(parts);
    assert(
      JSON.stringify([text, finishReason, output]) === JSON.stringify(want),
      `case ${n}: text, finish reason or output count differs`,
    );
  }
});

await test("the reply's own format counts, not what a plain request returns", async () => {
  const chat = JSON.stringify({ choices: [{ message: { content: TEXT } }] });
  for (const detected of ["text/event-stream", "application/x-ndjson"]) {
    const requests: string[] = [];
    const { text } = await streamedReply([chat], { detected }, requests);
    assert(text === TEXT, `${detected}: the text differs`);
    assert(
      requests.join() === "invocations-response-stream",
      `${detected}: extra requests were sent`,
    );
  }
});

await test("a lost connection ends in an error, without a second request", async () => {
  // The second reply is complete as far as it came: only the loss is wrong.
  for (const part of ["dat", dataLine({ token: { text: TEXT } })]) {
    const requests: string[] = [];
    let failed = false;
    try {
      await streamedReply([part], { lost: true }, requests);
    } catch {
      failed = true;
    }
    assert(failed, "the lost connection was not reported");
    assert(
      requests.join() === "invocations-response-stream",
      "another request followed",
    );
  }
});

await test("an error event ends the stream with an error", async () => {
  const started = dataLine({ token: { text: "Hello" } });
  // The second form is DJL Serving's, sent after the first token.
  const failures = [
    ["scripted failure", { error: { message: "scripted failure" } }],
    [
      "stopped with an error",
      {
        token: { id: -1, text: "", special_token: true },
        generated_text: "",
        details: { finish_reason: "error", generated_tokens: null },
      },
    ],
    [
      "stopped with an error",
      { choices: [{ delta: { content: "x" }, finish_reason: "error" }] },
    ],
    ["stopped with an error", { text: "x", finish_reason: "error" }],
    ["no text in a known format", { unknown: 1 }],
  ] as const;
  for (const [expected, event] of failures) {
    const parts =
      "unknown" in event
        ? [dataLine(event), dataLine(event)]
        : [started, dataLine(event)];
    let message = "";
    try {
      await streamedReply(parts);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assert(message.includes(expected), `"${expected}" is not reported`);
  }
});

await test("the not-implemented stub is gone from the streaming path", async () => {
  // Pinned separately from the happy path because the stub used to throw
  // before any request was made. Reaching the endpoint at all is the proof
  // that the throw is gone, independent of what the endpoint answers.
  const server = await startStandIn(() => ({
    status: 200,
    body: JSON.stringify([{ generated_text: "reached" }]),
  }));
  const restoreEnv = withoutAwsEnv();
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "hi" },
      provider: "sagemaker",
      maxTokens: 32,
      credentials: credentialsFor(server.port),
    });
    for await (const chunk of result.stream) {
      void chunk;
    }
    assert(
      server.requests > 0,
      "no request reached the endpoint, so the turn never left the provider",
    );
  } finally {
    restoreEnv();
    await server.close();
  }
});

await test("analytics settles for a caller that never drains the stream", async () => {
  // The inherited default binds analytics to the turn rather than to the
  // stream iterator, so awaiting it without consuming the stream must not
  // hang. Pinned here too because SageMaker is the first provider to reach
  // that default in production.
  const server = await startStandIn(() => ({
    status: 200,
    body: JSON.stringify([{ generated_text: "ignored" }]),
  }));
  const restoreEnv = withoutAwsEnv();
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "hi" },
      provider: "sagemaker",
      maxTokens: 32,
      credentials: credentialsFor(server.port),
    });
    // All three, not analytics alone: finishReason and usage are settled by
    // the same detached pump, and awaiting only one would leave the others
    // free to hang while this still passed.
    let timer: NodeJS.Timeout | undefined;
    const pending = Promise.all([
      Promise.resolve(result.analytics),
      Promise.resolve(result.metadata?.finishReason),
      Promise.resolve(result.usage),
    ]).then(() => "SETTLED");
    const settled = await Promise.race([
      pending,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("TIMED_OUT"), 15_000);
      }),
    ]).finally(() => {
      if (timer) {
        clearTimeout(timer);
      }
    });
    assert(
      settled === "SETTLED",
      "analytics never settled without the stream being drained",
    );
    // Settling proves nothing on its own — it would also pass if analytics
    // resolved before the request was ever made. The pump has to have
    // actually reached the endpoint.
    assert(
      server.requests > 0,
      "analytics settled without the detached pump ever reaching the endpoint",
    );
  } finally {
    restoreEnv();
    await server.close();
  }
});

await test("an explicitly empty credential is rejected rather than falling back to ambient AWS keys", async () => {
  // Pins the end-to-end property: empty credentials must never result in a
  // request going out on the machine's ambient keys. It runs WITH ambient
  // keys set, since that is the only condition where the property has teeth.
  //
  // It does NOT discriminate the `||` -> `??` change in config.ts that ships
  // alongside it, and that was checked rather than assumed: mutating back to
  // `||` leaves this case green, because an earlier layer already rejects the
  // empty credential before the config default is ever consulted. The
  // operator change is defence in depth for the day that layer changes, not a
  // fix for a currently reachable hole. What this case guards is the property
  // itself, wherever it happens to be enforced.
  const server = await startStandIn(() => ({
    status: 200,
    body: JSON.stringify([{ generated_text: "should not be reached" }]),
  }));
  const restoreEnv = withoutAwsEnv();
  process.env.AWS_ACCESS_KEY_ID = "ambient-key-that-must-not-be-used";
  process.env.AWS_SECRET_ACCESS_KEY = "ambient-secret-that-must-not-be-used";
  try {
    const nl = new NeuroLink();
    let rejected = false;
    try {
      const result = await nl.stream({
        input: { text: "hi" },
        provider: "sagemaker",
        maxTokens: 32,
        credentials: {
          sagemaker: {
            accessKeyId: "",
            secretAccessKey: "",
            region: "us-east-1",
            endpoint: `http://127.0.0.1:${server.port}`,
          },
        },
      });
      for await (const chunk of result.stream) {
        void chunk;
      }
    } catch {
      rejected = true;
    }
    assert(
      rejected,
      "an explicitly empty credential was accepted instead of failing validation",
    );
    assert(
      server.requests === 0,
      "a request went out on ambient credentials despite the caller supplying empty ones",
    );
  } finally {
    restoreEnv();
    await server.close();
  }
});

await test("a call with no per-request credentials still uses the environment", async () => {
  // The cache check keys off whether any override field is set, not off
  // whether an object was passed — the provider always passes one, and it is
  // `{}` when the caller supplied nothing. Testing the object itself bypassed
  // the cache on every ordinary call and discarded file-loaded configuration
  // with it.
  //
  // Like the case above, this pins the behaviour rather than the fix: with
  // the cache bypassed the environment is simply re-read, so the config comes
  // out the same and only the file-loaded path and the wasted work differ.
  // Mutating the check back leaves this green.
  const server = await startStandIn(() => ({
    status: 200,
    body: JSON.stringify([{ generated_text: "from env credentials" }]),
  }));
  const restoreEnv = withoutAwsEnv();
  process.env.AWS_ACCESS_KEY_ID = "env-key";
  process.env.AWS_SECRET_ACCESS_KEY = "env-secret";
  process.env.SAGEMAKER_ENDPOINT = `http://127.0.0.1:${server.port}`;
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "hi" },
      provider: "sagemaker",
      maxTokens: 32,
    });
    let text = "";
    for await (const chunk of result.stream) {
      text += ("content" in chunk ? chunk.content : undefined) ?? "";
    }
    assert(
      server.requests > 0,
      "no request reached the endpoint using environment credentials",
    );
    assert(text.length > 0, "the env-credential path produced no content");
  } finally {
    restoreEnv();
    await server.close();
  }
});

/**
 * A stand-in that accepts the request and never answers, so the only thing
 * that can end the call is the caller's abort.
 */
async function startSilentStandIn(): Promise<StandIn> {
  let requests = 0;
  const sockets = new Set<{ destroy: () => void }>();
  const server: Server = createServer((req) => {
    requests++;
    req.resume();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    get requests() {
      return requests;
    },
    port: typeof address === "object" && address ? address.port : 0,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  } as StandIn;
}

await test("an aborted SageMaker turn ends promptly and still reads as an abort", async () => {
  // Two properties, and the suite needs both because fixing either alone still
  // leaves cancellation broken.
  //
  // Wiring the signal into the transport is what first lets client.send()
  // reject on abort. But SageMakerError's constructor overwrites `.name`, and
  // handleSageMakerError()'s generic fallback stamps `statusCode: 500` on
  // anything it does not recognise. The retry classifier duck-types that
  // status, reads 5xx as transient, and re-runs the turn twice more at the
  // 10s no-hint floor — each attempt rejecting instantly because the signal is
  // still aborted, without a request ever leaving the process.
  //
  // Measured before the fix: 21,996ms and `name` reading "Error". After: about
  // half a second and "AbortError". The bound below is deliberately far above
  // the observed figure and far below one retry cycle, so this fails on the
  // regression rather than on a slow machine.
  const server = await startSilentStandIn();
  const restoreEnv = withoutAwsEnv();
  // The MCP path resolves the provider differently and does not carry the
  // per-request credentials this suite relies on; skipping it keeps the case
  // about cancellation rather than about provider construction.
  const priorSkipMcp = process.env.NEUROLINK_SKIP_MCP;
  process.env.NEUROLINK_SKIP_MCP = "true";
  const controller = new AbortController();
  const startedAt = Date.now();
  let thrown: unknown;
  try {
    const nl = new NeuroLink();
    const timer = setTimeout(() => controller.abort(), 300);
    try {
      await nl.generate({
        input: { text: "hi" },
        provider: "sagemaker",
        maxTokens: 16,
        credentials: credentialsFor(server.port),
        abortSignal: controller.signal,
      });
    } catch (error) {
      thrown = error;
    } finally {
      clearTimeout(timer);
    }
    const elapsed = Date.now() - startedAt;

    // Precondition first: an assertion about the abort means nothing unless
    // the request actually went out and the signal actually fired.
    assert(
      server.requests > 0,
      "the endpoint was never reached, so the abort path was not exercised",
    );
    assert(
      controller.signal.aborted,
      "the signal never fired, so the turn ended for some other reason",
    );
    assert(thrown !== undefined, "the aborted turn ended without any error");

    // Shape only — never the payload. A message quoting provider-ish text is
    // reclassified as a skip by isExpectedProviderError() and would hide this.
    const name = thrown instanceof Error ? thrown.name : "";
    assert(
      name === "AbortError",
      "the cancellation lost its identity before reaching the caller",
    );
    assert(
      elapsed < 5_000,
      "the aborted turn was retried instead of ending, exceeding the bound",
    );
  } finally {
    if (priorSkipMcp === undefined) {
      delete process.env.NEUROLINK_SKIP_MCP;
    } else {
      process.env.NEUROLINK_SKIP_MCP = priorSkipMcp;
    }
    restoreEnv();
    await server.close();
  }
});

await test("generate preserves SageMaker text, endpoint usage and sampling options", async () => {
  let sent: Record<string, unknown> = {};
  const server = await startStandIn((_, raw) => {
    sent = JSON.parse(raw);
    return {
      status: 200,
      body: JSON.stringify({
        generated_text: "SAGEMAKER_TEXT",
        usage: { prompt_tokens: 17, completion_tokens: 9, total_tokens: 26 },
      }),
    };
  });
  const restoreEnv = withoutAwsEnv();
  const sdk = new NeuroLink();
  try {
    const result = await sdk.generate({
      input: { text: "hello" },
      provider: "sagemaker",
      model: "test-endpoint",
      disableTools: true,
      disableInternalFallback: true,
      maxTokens: 37,
      temperature: 0,
      credentials: credentialsFor(server.port),
    });
    assert(
      server.requests > 0,
      "precondition: request never reached SageMaker endpoint",
    );
    assert(
      result.content === "SAGEMAKER_TEXT",
      "SageMaker text did not survive the native loop",
    );
    assert(
      result.usage?.input === 17 && result.usage?.output === 9,
      "endpoint token counts did not survive the native loop",
    );
    const parameters = sent.parameters as Record<string, unknown>;
    assert(
      parameters.max_new_tokens === 37 && parameters.temperature === 0,
      "explicit sampling options did not reach endpoint",
    );
  } finally {
    await sdk.shutdown();
    restoreEnv();
    await server.close();
  }
});

await test("generate executes SageMaker tool calls and replays their result", async () => {
  let executed = 0;
  let replayed = false;
  let leakedEnvelope = false;
  const server = await startStandIn((i, raw) => {
    if (i === 0) {
      return {
        status: 200,
        body: JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "sagemaker_call",
                    type: "function",
                    function: { name: "lookup", arguments: '{"key":"item"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 7, completion_tokens: 3 },
        }),
      };
    }
    replayed =
      raw.includes("SAGEMAKER_TOOL_RESULT") && raw.includes("sagemaker_call");
    leakedEnvelope = raw.includes("choices");
    return {
      status: 200,
      body: JSON.stringify({
        generated_text: "SAGEMAKER_DONE",
        usage: { prompt_tokens: 11, completion_tokens: 5 },
      }),
    };
  });
  const restoreEnv = withoutAwsEnv();
  const sdk = new NeuroLink();
  try {
    const result = await sdk.generate({
      input: { text: "lookup item" },
      provider: "sagemaker",
      model: "test-endpoint",
      disableInternalFallback: true,
      maxSteps: 3,
      credentials: credentialsFor(server.port),
      tools: {
        lookup: tool({
          description: "Lookup item",
          inputSchema: z.object({ key: z.string() }),
          execute: async ({ key }) => {
            assert(key === "item", "tool arguments were corrupted");
            executed++;
            return "SAGEMAKER_TOOL_RESULT";
          },
        }),
      },
    });
    assert(server.requests > 0, "precondition: endpoint never ran");
    assert(
      executed === 1 && server.requests === 2,
      "SageMaker tool call was not executed exactly once",
    );
    assert(
      replayed,
      "SageMaker next request lost the tool result or call identity",
    );
    assert(
      !leakedEnvelope,
      "raw endpoint envelope leaked into the assistant replay",
    );
    assert(
      result.content === "SAGEMAKER_DONE",
      "tool loop final answer was lost",
    );
    assert(
      result.usage?.input === 18 && result.usage?.output === 8,
      "multi-step usage was not accumulated",
    );
  } finally {
    await sdk.shutdown();
    restoreEnv();
    await server.close();
  }
});

await test("generate raises tool:start and tool:end for a SageMaker tool, and for a call to a tool that does not exist", async () => {
  // The provider was built without the SDK instance, so nothing reached the
  // SDK's event emitter: a caller counting tool calls saw none.
  const server = await startStandIn((i) =>
    i === 0
      ? {
          status: 200,
          body: JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_real",
                      type: "function",
                      function: { name: "lookup", arguments: '{"key":"item"}' },
                    },
                    {
                      id: "call_ghost",
                      type: "function",
                      function: { name: "ghost_tool", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        }
      : { status: 200, body: JSON.stringify({ generated_text: "DONE" }) },
  );
  const restoreEnv = withoutAwsEnv();
  const sdk = new NeuroLink();
  const events: string[] = [];
  const emitter = sdk.getEventEmitter();
  const record =
    (kind: string) =>
    (...args: unknown[]) => {
      const payload = (args[0] ?? {}) as {
        toolName?: string;
        success?: boolean;
      };
      events.push(
        `${kind}:${payload.toolName}${kind === "end" ? `:${payload.success}` : ""}`,
      );
    };
  const onStart = record("start");
  const onEnd = record("end");
  emitter.on("tool:start", onStart);
  emitter.on("tool:end", onEnd);
  try {
    const result = await sdk.generate({
      input: { text: "lookup item" },
      provider: "sagemaker",
      model: "test-endpoint",
      disableInternalFallback: true,
      maxSteps: 3,
      credentials: credentialsFor(server.port),
      tools: {
        lookup: tool({
          description: "Lookup item",
          inputSchema: z.object({ key: z.string() }),
          execute: async () => "FOUND",
        }),
      },
    });
    assert(
      server.requests === 2 && result.content === "DONE",
      "precondition: the turn was not one tool step and one answer step",
    );
    const of = (name: string) =>
      events.filter((event) => event.split(":")[1] === name);
    assert(
      of("lookup").join(",") === "start:lookup,end:lookup:true",
      `the tool that ran raised ${of("lookup").length} events, not one start and one successful end`,
    );
    assert(
      of("ghost_tool").join(",") === "start:ghost_tool,end:ghost_tool:false",
      `the call to a missing tool raised ${of("ghost_tool").length} events, not one start and one failed end`,
    );
  } finally {
    emitter.off("tool:start", onStart);
    emitter.off("tool:end", onEnd);
    await sdk.shutdown();
    restoreEnv();
    await server.close();
  }
});

await test("generate forwards the SageMaker JSON schema and returns structured data", async () => {
  let format: unknown;
  const server = await startStandIn((_, raw) => {
    format = (JSON.parse(raw) as { response_format?: unknown }).response_format;
    return {
      status: 200,
      body: JSON.stringify({ generated_text: '{"answer":42}' }),
    };
  });
  const restoreEnv = withoutAwsEnv();
  const sdk = new NeuroLink();
  try {
    const schema = z.object({ answer: z.number() });
    const result = await sdk.generate({
      input: { text: "return JSON" },
      provider: "sagemaker",
      model: "test-endpoint",
      disableTools: true,
      disableInternalFallback: true,
      credentials: credentialsFor(server.port),
      schema,
    });
    assert(server.requests > 0, "precondition: endpoint never ran");
    assert(
      (format as { type?: string })?.type === "json_schema",
      "JSON schema was not sent to SageMaker",
    );
    assert(
      schema.safeParse(result.structuredData).success,
      "SageMaker structured result was lost",
    );
  } finally {
    await sdk.shutdown();
    restoreEnv();
    await server.close();
  }
});

await test("the model registry is read from the suite's own listener, not from the network", async () => {
  try {
    assert(
      modelRegistry.requests.includes("GET /api/v1/models"),
      "the suite's model registry was never read, so providers were built against another source",
    );
  } finally {
    await modelRegistry.close();
  }
});

await runSuite();
