#!/usr/bin/env tsx
/**
 * Continuous Test Suite: `POST /v1/chat/completions` behaves like the OpenAI
 * Chat Completions API.
 *
 * Every case drives the built route (`createOpenAIProxyRoutes` on a
 * `HonoServerAdapter`, both from `dist/`) over HTTP. The upstream is an
 * OpenAI-compatible stand-in on loopback that records every request body it
 * receives and answers with a scripted SSE reply; a second stand-in speaks the
 * Gemini wire for the google-ai target. Keys are fake and nothing leaves the
 * machine.
 *
 * The adapter wraps a non-streaming JSON body in `{ data, metadata }`, as it
 * does for every route; `ask()` reads `data`. `neurolink proxy` returns the
 * same object bare.
 *
 * Run: pnpm run test:openai-chat-route
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createHttp2Server } from "node:http2";
import type { AddressInfo, Socket } from "node:net";
import type { ChatMessage } from "../src/lib/types/index.js";
import { connect, createServer as createTcpServer } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { NeuroLink } from "../dist/index.js";
import {
  createClaudeProxyRoutes,
  createOpenAIProxyRoutes,
  HonoServerAdapter,
} from "../dist/server/index.js";
import { startLocalBedrock } from "./helpers/bedrockLocalEndpoint.js";
import { defineSuite } from "./helpers/harness.js";

type Json = Record<string, unknown>;
type Reply = {
  frames: Json[];
  status?: number;
  /**
   * Refuse a request that carries this field, or that the function matches;
   * `*` refuses every request.
   */
  refuses?: {
    field: string | ((sent: Sent) => boolean);
    status: number;
    message?: string;
  };
  /** Leave the request after a refused one unanswered. */
  thenHangs?: boolean;
};
type Sent = {
  messages: Array<Json>;
  tools?: unknown;
  tool_choice?: unknown;
} & Json;

const MODEL = "fixture-model";
const received: Sent[] = [];
let reply: Reply = { frames: [] };
/** Settles when the client drops a request the stand-in left unanswered. */
let dropped: (() => void) | undefined;

const frame = (
  delta: Json,
  finishReason: string | null = null,
  usage?: Json,
): Json => ({
  id: "chatcmpl-fixture",
  object: "chat.completion.chunk",
  created: 1,
  model: MODEL,
  choices: [{ index: 0, delta, finish_reason: finishReason }],
  ...(usage ? { usage } : {}),
});

const USAGE: Json = {
  prompt_tokens: 11,
  completion_tokens: 7,
  total_tokens: 18,
  prompt_tokens_details: { cached_tokens: 4 },
  completion_tokens_details: { reasoning_tokens: 3 },
};

const usageFrame: Json = {
  id: "chatcmpl-fixture",
  object: "chat.completion.chunk",
  created: 1,
  model: MODEL,
  choices: [],
  usage: USAGE,
};

const callFrames = (index: number, id: string, city: string): Json[] => [
  frame({
    tool_calls: [
      {
        index,
        id,
        type: "function",
        function: { name: "get_weather", arguments: "" },
      },
    ],
  }),
  frame({ tool_calls: [{ index, function: { arguments: '{"city":' } }] }),
  frame({ tool_calls: [{ index, function: { arguments: `"${city}"}` } }] }),
];

const textReply = (text: string, finishReason = "stop"): Reply => ({
  frames: [
    frame({ role: "assistant", content: text }),
    frame({}, finishReason),
    usageFrame,
  ],
});

const toolReply = (text: string, calls: Array<[string, string]>): Reply => ({
  frames: [
    frame({ role: "assistant", content: text }),
    ...calls.flatMap(([id, city], index) => callFrames(index, id, city)),
    frame({}, "tool_calls"),
    usageFrame,
  ],
});

/** The scripted frames as one non-streaming completion, text replies only. */
const completion = (frames: Json[]): Json => {
  const choices = frames.flatMap(
    (f) => f.choices as Array<{ delta: { content?: string } }>,
  );
  return {
    id: "chatcmpl-fixture",
    object: "chat.completion",
    created: 1,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: choices.map((c) => c.delta.content ?? "").join(""),
        },
        finish_reason: "stop",
      },
    ],
    usage: USAGE,
  };
};

const upstream = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Sent);
    const { refuses } = reply;
    const last = received.at(-1) as Sent;
    if (
      refuses &&
      (typeof refuses.field === "function"
        ? refuses.field(last)
        : refuses.field === "*" || refuses.field in last)
    ) {
      // The count tells the caller's error apart: it is the last refusal's.
      response.writeHead(refuses.status, {
        "content-type": "application/json",
      });
      response.end(
        JSON.stringify({
          error: {
            message: refuses.message ?? `refusal ${received.length}`,
          },
        }),
      );
      return;
    }
    if (reply.thenHangs && received.length > 1) {
      response.on("close", () => dropped?.());
      return;
    }
    if (reply.status) {
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "scripted failure" } }));
      return;
    }
    // A request that does not ask for a stream gets one JSON completion.
    if (received.at(-1)?.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(completion(reply.frames)));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const data of reply.frames) {
      response.write(`data: ${JSON.stringify(data)}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
});

const geminiReceived: Sent[] = [];
/** The status Gemini refuses its JSON output mode with, when set. */
let geminiRefusesJson: number | undefined;
/** Gemini refuses a request whose body matches this, when set. */
let geminiRefuses: RegExp | undefined;
const gemini = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const sent = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Sent;
    geminiReceived.push(sent);
    const config = sent.generationConfig as Json | undefined;
    if (geminiRefuses?.test(JSON.stringify(sent))) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ error: { code: 400, message: "scripted refusal" } }),
      );
      return;
    }
    if (geminiRefusesJson && config?.responseMimeType) {
      response.writeHead(geminiRefusesJson, {
        "content-type": "application/json",
      });
      response.end(
        JSON.stringify({
          error: { code: geminiRefusesJson, message: "scripted refusal" },
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({
        candidates: [
          {
            content: { role: "model", parts: [{ text: '{"city":"Pune"}' }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 5,
          candidatesTokenCount: 4,
          totalTokenCount: 9,
        },
      })}\n\n`,
    );
  });
});

const bedrockReceived: Array<{ messages?: Array<Json> }> = [];
/** Error types the next Bedrock replies use, one each; then the default. */
const bedrockRefusals: string[] = [];
/** SageMaker is sent the history flattened into `inputs`, a turn to a line. */
const sagemakerReceived: Array<{ inputs?: string }> = [];
const sagemaker = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    sagemakerReceived.push(
      JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        inputs?: string;
      },
    );
    response.writeHead(400, {
      "content-type": "application/json",
      "x-amzn-errortype": "ValidationException",
    });
    response.end(JSON.stringify({ message: "scripted failure" }));
  });
});

const anthropicReceived: Array<{ messages?: Array<Json> }> = [];
/** What the next Claude replies carry, one each; undefined is the refusal. */
const anthropicBlocks: Json[] = [];
/** One finished Claude turn, as one JSON message or as its events. */
const claudeTurn = (block: Json, stream: boolean): string => {
  const message = {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    model: "claude-fixture",
    content: [block],
    stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 1 },
  };
  if (!stream) {
    return JSON.stringify(message);
  }
  const isCall = block.type === "tool_use";
  return [
    { type: "message_start", message: { ...message, content: [] } },
    {
      type: "content_block_start",
      index: 0,
      content_block: isCall ? { ...block, input: {} } : { ...block, text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: isCall
        ? {
            type: "input_json_delta",
            partial_json: JSON.stringify(block.input),
          }
        : { type: "text_delta", text: block.text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
};
const anthropic = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    const asked = JSON.parse(
      Buffer.concat(chunks).toString("utf8") || "{}",
    ) as { messages?: Array<Json>; stream?: boolean };
    anthropicReceived.push(asked);
    const block = anthropicBlocks.shift();
    if (block) {
      response.writeHead(200, {
        "content-type": asked.stream ? "text/event-stream" : "application/json",
      });
      response.end(claudeTurn(block, asked.stream === true));
      return;
    }
    response.writeHead(400, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "scripted failure" },
      }),
    );
  });
});

/** The AWS client speaks HTTP/2. */
const bedrock = createHttp2Server((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    bedrockReceived.push(
      JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        messages?: Array<Json>;
      },
    );
    const refusal = bedrockRefusals.shift();
    response.writeHead(refusal ? 403 : 400, {
      "content-type": "application/json",
      "x-amzn-errortype": refusal ?? "ValidationException",
    });
    response.end(
      JSON.stringify({
        message: refusal
          ? "Team not allowed to access this model"
          : "scripted failure",
      }),
    );
  });
});

// Nothing here may leave the machine, a regression included.
const loopbackFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : input);
  if (hostname !== "127.0.0.1") {
    throw new Error("blocked: the suite only talks to loopback");
  }
  return loopbackFetch(input, init);
};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createTcpServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

async function listening(port: number): Promise<void> {
  const open = () =>
    new Promise<boolean>((resolve) => {
      const socket: Socket = connect(port, "127.0.0.1", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
  while (!(await open())) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const routeTo = (provider: string) => ({
  resolve: (model: string) => ({ provider, model }),
  getFallbackChain: () => [],
  isClaudeTarget: () => false,
});

/** Without a provider the SDK picks one; a named Claude target is bridged. */
async function serve(neurolink: NeuroLink, provider?: string) {
  const port = await freePort();
  const server = new HonoServerAdapter(neurolink, {
    port,
    host: "127.0.0.1",
    // The suite sends one server more than the default 100 requests.
    rateLimit: { enabled: false },
  });
  server.registerRouteGroup(
    createOpenAIProxyRoutes(provider ? routeTo(provider) : undefined, ""),
  );
  await server.initialize();
  await server.start();
  await listening(port);
  return { server, url: `http://127.0.0.1:${port}/v1/chat/completions` };
}

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Current weather for a city",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
};

const HELLO = [{ role: "user", content: "Say hello." }];

const { test, runSuite } = defineSuite("OpenAI chat completions route", {
  offline: true,
});

await runSuite(async () => {
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", () => resolve()),
  );
  await new Promise<void>((resolve) =>
    gemini.listen(0, "127.0.0.1", () => resolve()),
  );
  await new Promise<void>((resolve) =>
    sagemaker.listen(0, "127.0.0.1", () => resolve()),
  );
  await new Promise<void>((resolve) =>
    anthropic.listen(0, "127.0.0.1", () => resolve()),
  );
  await new Promise<void>((resolve) =>
    bedrock.listen(0, "127.0.0.1", () => resolve()),
  );
  const baseURL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  const neurolink = new NeuroLink({
    credentials: {
      deepinfra: { apiKey: "fake-key", baseURL },
      googleAiStudio: {
        apiKey: "fake-key",
        baseURL: `http://127.0.0.1:${(gemini.address() as AddressInfo).port}`,
      },
      openai: { apiKey: "fake-key", baseURL },
    },
  });
  const openaiWire = await serve(neurolink, "deepinfra");
  const otherWire = await serve(neurolink, "google-ai");
  const claudeTarget = await serve(neurolink, "anthropic");
  const visionWire = await serve(neurolink, "openai");
  const post = (url: string, body: Json) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages: HELLO, ...body }),
    });

  /** Non-streaming request: status, completion (or error) and what was sent. */
  const ask = async (body: Json, url = openaiWire.url) => {
    received.length = 0;
    const response = await post(url, body);
    const json = (await response.json()) as Json;
    return {
      status: response.status,
      body: (json.data ?? json) as Json,
      sent: [...received],
    };
  };

  /**
   * `/v1/messages` translated to the deepinfra target. The route handler is
   * called directly, as `neurolink proxy` serves its reply: unwrapped.
   */
  const messagesRoute = createClaudeProxyRoutes(
    routeTo("deepinfra"),
    "",
  ).routes.find((r) => r.path === "/v1/messages" && r.method === "POST");
  const askMessages = async (body: Json) => {
    assert.ok(messagesRoute, "no /v1/messages route");
    return messagesRoute.handler({
      requestId: `messages-${received.length}`,
      method: "POST",
      path: "/v1/messages",
      headers: { "content-type": "application/json" },
      query: {},
      params: {},
      body,
      neurolink,
      toolRegistry: neurolink.getToolRegistry(),
      timestamp: Date.now(),
      metadata: {},
    });
  };

  /** A request to the google-ai target: status, reply and what Gemini got. */
  const askGemini = async (body: Json) => {
    geminiReceived.length = 0;
    const answer = await ask(body, otherWire.url);
    return { ...answer, sent: [...geminiReceived] };
  };

  /** Streaming request: the parsed chunks and what was sent. */
  const askStream = async (body: Json) => {
    received.length = 0;
    const response = await post(openaiWire.url, { ...body, stream: true });
    const text = await response.text();
    assert.equal(response.status, 200, "stream status");
    const chunks = text
      .split("\n\n")
      .filter((f) => f.startsWith("data: ") && !f.endsWith("[DONE]"))
      .map((f) => JSON.parse(f.slice(6)) as Json);
    return { chunks, sent: [...received] };
  };

  const choice = (body: Json) =>
    (
      body.choices as Array<{
        finish_reason: string;
        message: {
          content: string | null;
          tool_calls?: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>
    )[0];

  const streamedCalls = (chunks: Json[]) => {
    const calls: Array<{ id: string; name: string; arguments: string }> = [];
    let finish: string | undefined;
    for (const chunk of chunks) {
      const [head] = chunk.choices as Array<{
        finish_reason: string | null;
        delta: {
          tool_calls?: Array<{
            index: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
      finish = head.finish_reason ?? finish;
      for (const call of head.delta.tool_calls ?? []) {
        calls[call.index] ??= { id: "", name: "", arguments: "" };
        calls[call.index].id ||= call.id ?? "";
        calls[call.index].name ||= call.function?.name ?? "";
        calls[call.index].arguments += call.function?.arguments ?? "";
      }
    }
    return { calls, finish };
  };

  const assertUsage = (usage: unknown) => {
    const seen = usage as {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      prompt_tokens_details?: { cached_tokens: number };
      completion_tokens_details?: { reasoning_tokens: number };
    };
    assert.equal(seen.prompt_tokens, 11, "prompt_tokens");
    assert.equal(seen.completion_tokens, 7, "completion_tokens");
    assert.equal(seen.total_tokens, 18, "total_tokens");
    assert.equal(seen.prompt_tokens_details?.cached_tokens, 4, "cached_tokens");
    assert.equal(
      seen.completion_tokens_details?.reasoning_tokens,
      3,
      "reasoning_tokens",
    );
  };

  await test("usage carries the upstream numbers", async () => {
    reply = textReply("Hello.");
    const { status, body } = await ask({});
    assert.equal(status, 200, "status");
    assertUsage(body.usage);
  });

  await test("the final stream chunk carries the upstream usage", async () => {
    reply = textReply("Hello.");
    const { chunks } = await askStream({
      stream_options: { include_usage: true },
    });
    const last = chunks.at(-1);
    assertUsage(last?.usage);
    assert.deepEqual(last?.choices, [], "the usage chunk has no choices");
    assert.equal(
      (chunks.at(-2)?.choices as Json[])[0]?.finish_reason,
      "stop",
      "the finish reason comes before the usage",
    );
    assert.ok(
      chunks.slice(0, -1).every((chunk) => chunk.usage === null),
      "every other chunk says that its usage is null",
    );
  });

  await test("a stream without upstream usage has no usage chunk", async () => {
    const { frames } = textReply("Hello.");
    reply = { frames: frames.filter((one) => one.usage === undefined) };
    const { chunks } = await askStream({
      stream_options: { include_usage: true },
    });
    const last = chunks.at(-1)?.choices as Json[];
    assert.equal(last[0]?.finish_reason, "stop", "the last chunk");
    assert.ok(
      chunks.every((chunk) => chunk.usage === null),
      "a usage was made up",
    );
    assert.ok(
      chunks.every((chunk) => (chunk.choices as Json[]).length === 1),
      "a chunk without choices was sent",
    );
  });

  await test("a stream sends no usage unless asked", async () => {
    reply = textReply("Hello.");
    for (const body of [{}, { stream_options: { include_usage: false } }]) {
      const { chunks } = await askStream(body);
      assert.ok(
        chunks.every((chunk) => chunk.usage === undefined),
        "usage was sent",
      );
    }
  });

  await test("a tool-only reply returns the tool call", async () => {
    reply = toolReply("", [["call_fixture_1", "Pune"]]);
    const { status, body, sent } = await ask({ tools: [WEATHER_TOOL] });
    assert.equal(status, 200, "status");
    assert.equal(sent.length, 1, "upstream requests");
    const { finish_reason, message } = choice(body);
    assert.equal(finish_reason, "tool_calls", "finish_reason");
    assert.equal(message.content, null, "content");
    assert.equal(message.tool_calls?.length, 1, "tool_calls count");
    const [call] = message.tool_calls ?? [];
    assert.equal(call.id, "call_fixture_1", "id");
    assert.equal(call.type, "function", "type");
    assert.equal(call.function.name, "get_weather", "name");
    assert.deepEqual(
      JSON.parse(call.function.arguments),
      { city: "Pune" },
      "arguments",
    );
  });

  await test("text and two tool calls both reach the caller", async () => {
    reply = toolReply("Checking.", [
      ["call_a", "Pune"],
      ["call_b", "Delhi"],
    ]);
    const { body } = await ask({ tools: [WEATHER_TOOL] });
    const { finish_reason, message } = choice(body);
    assert.equal(finish_reason, "tool_calls", "finish_reason");
    assert.equal(message.content, "Checking.", "content");
    assert.deepEqual(
      message.tool_calls?.map((c) => c.id),
      ["call_a", "call_b"],
      "ids",
    );
  });

  await test("a stream returns the tool calls", async () => {
    reply = toolReply("", [
      ["call_a", "Pune"],
      ["call_b", "Delhi"],
    ]);
    const { chunks } = await askStream({ tools: [WEATHER_TOOL] });
    const { calls, finish } = streamedCalls(chunks);
    assert.equal(finish, "tool_calls", "finish_reason");
    assert.deepEqual(
      calls.map((c) => [c.id, c.name, JSON.parse(c.arguments)]),
      [
        ["call_a", "get_weather", { city: "Pune" }],
        ["call_b", "get_weather", { city: "Delhi" }],
      ],
      "streamed calls",
    );
  });

  const toolTurn = [
    { role: "user", content: "Weather in Pune?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_fixture_1",
          type: "function",
          function: { name: "get_weather", arguments: '{"city":"Pune"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_fixture_1", content: "31 C" },
  ];

  const turnsOf = (sent: Sent) =>
    sent.messages.filter((m) => m.role !== "system");

  await test("a tool result turn reaches the upstream as sent", async () => {
    reply = textReply("It is 31 C.");
    const { status, sent } = await ask({
      messages: toolTurn,
      tools: [WEATHER_TOOL],
    });
    assert.equal(status, 200, "status");
    assert.deepEqual(turnsOf(sent[0]), toolTurn, "upstream messages");
  });

  await test("a tool result turn works when streaming", async () => {
    reply = textReply("It is 31 C.");
    const { sent } = await askStream({
      messages: toolTurn,
      tools: [WEATHER_TOOL],
    });
    assert.deepEqual(turnsOf(sent[0]), toolTurn, "upstream messages");
  });

  await test("history keeps tool turns before a later user turn", async () => {
    reply = textReply("Warm.");
    const messages = [
      ...toolTurn.slice(0, 1),
      { ...toolTurn[1], content: "Let me check." },
      toolTurn[2],
      { role: "assistant", content: "It is 31 C." },
      { role: "user", content: "Is that warm?" },
    ];
    const { sent } = await ask({ messages, tools: [WEATHER_TOOL] });
    const turns = turnsOf(sent[0]);
    assert.deepEqual(
      turns.map((m) => m.role),
      ["user", "assistant", "assistant", "tool", "assistant", "user"],
      "roles",
    );
    assert.equal(turns[1].content, "Let me check.", "assistant text");
    assert.deepEqual(turns[2].tool_calls, toolTurn[1].tool_calls, "tool_calls");
    assert.deepEqual(turns[3], toolTurn[2], "tool message");
  });

  await test("a user turn right after a tool result stays after it", async () => {
    reply = textReply("Warm.");
    const messages = [
      toolTurn[0],
      { ...toolTurn[1], content: "Let me check." },
      toolTurn[2],
      { role: "user", content: "Is that warm?" },
      { role: "assistant", content: "Yes." },
      { role: "user", content: "Sure?" },
    ];
    const { sent } = await ask({ messages });
    assert.deepEqual(
      turnsOf(sent[0]).map((m) => m.role),
      ["user", "assistant", "assistant", "tool", "user", "assistant", "user"],
      "roles",
    );
  });

  for (const role of ["system", "developer"]) {
    await test(`a ${role} message after a tool result keeps the turn`, async () => {
      reply = textReply("It is 31 C.");
      const { status, sent } = await ask({
        messages: [...toolTurn, { role, content: "Answer briefly." }],
        tools: [WEATHER_TOOL],
      });
      assert.equal(status, 200, "status");
      assert.deepEqual(turnsOf(sent[0]), toolTurn, "upstream messages");
    });
  }

  const call = (id: string, city: string): Json => ({
    id,
    type: "function",
    function: { name: "get_weather", arguments: JSON.stringify({ city }) },
  });
  const calls = (...list: Json[]): Json => ({
    role: "assistant",
    content: null,
    tool_calls: list,
  });
  const result = (id: string, content: string): Json => ({
    role: "tool",
    tool_call_id: id,
    content,
  });

  await test("parallel calls and their results reach the upstream", async () => {
    reply = textReply("Both warm.");
    const messages = [
      toolTurn[0],
      calls(call("call_a", "Pune"), call("call_b", "Delhi")),
      result("call_a", "31 C"),
      result("call_b", "35 C"),
    ];
    const { sent } = await ask({ messages, tools: [WEATHER_TOOL] });
    assert.deepEqual(turnsOf(sent[0]), messages, "upstream messages");
  });

  await test("two rounds of tool calls reach the upstream", async () => {
    reply = textReply("Both warm.");
    const messages = [
      toolTurn[0],
      calls(call("call_a", "Pune")),
      result("call_a", "31 C"),
      calls(call("call_b", "Delhi")),
      result("call_b", "35 C"),
    ];
    const { sent } = await ask({ messages, tools: [WEATHER_TOOL] });
    assert.deepEqual(turnsOf(sent[0]), messages, "upstream messages");
  });

  await test("tool turns that do not pair up are sent as text", async () => {
    for (const messages of [
      [...HELLO, result("call_nowhere", "31 C")],
      toolTurn.slice(0, 2),
      [toolTurn[0], toolTurn[1], { role: "user", content: "Never mind." }],
    ]) {
      reply = textReply("Hello.");
      const { status, sent } = await ask({ messages });
      assert.equal(status, 200, "status");
      assert.equal(sent.length, 1, "upstream requests");
      assert.ok(
        turnsOf(sent[0]).every((m) => m.role !== "tool" && !m.tool_calls),
        "sent as tool turns",
      );
    }
    const unanswered = await ask({ messages: toolTurn.slice(0, 2) });
    assert.deepEqual(
      turnsOf(unanswered.sent[0]),
      [
        toolTurn[0],
        {
          role: "user",
          content: '[tool_use:call_fixture_1:get_weather] {"city":"Pune"}',
        },
      ],
      "the unanswered call, as text, with the question once",
    );
    const { sent } = await ask({
      messages: [...HELLO, result("call_nowhere", "31 C")],
    });
    assert.ok(
      JSON.stringify(sent[0].messages).includes("31 C"),
      "the newest result was not sent",
    );
  });

  await test("an SDK history needs text unless its result is sent", async () => {
    const rows = (fromWire: boolean) =>
      [
        { id: "1", role: "user", content: "Weather in Pune?" },
        {
          id: "2",
          role: "tool_call",
          content: "",
          toolCallId: "call_fixture_1",
          tool: "get_weather",
          args: { city: "Pune" },
          ...(fromWire ? { metadata: { fromWire } } : {}),
        },
        {
          id: "3",
          role: "tool_result",
          content: "31 C",
          toolCallId: "call_fixture_1",
          tool: "get_weather",
          ...(fromWire ? { metadata: { fromWire } } : {}),
        },
      ] as const;
    const options = (history: ReturnType<typeof rows>) => ({
      input: { text: "" },
      provider: "deepinfra",
      model: MODEL,
      conversationMessages: [...history],
      disableTools: true,
    });
    for (const history of [
      options(rows(false)),
      { ...options(rows(false)), replayToolSteps: "full" as const },
      options(rows(true)),
    ]) {
      received.length = 0;
      await assert.rejects(neurolink.generate(history), /text/i, "generate");
      await assert.rejects(neurolink.stream(history), /text/i, "stream");
      assert.equal(received.length, 0, "upstream requests");
    }
    const replayed = {
      ...options(rows(true)),
      replayToolSteps: "full" as const,
    };
    for (const run of [
      async () => void (await neurolink.generate(replayed)),
      async () => {
        for await (const chunk of (await neurolink.stream(replayed)).stream) {
          void chunk;
        }
      },
    ]) {
      received.length = 0;
      reply = textReply("It is 31 C.");
      await run();
      assert.deepEqual(turnsOf(received[0]).at(-1), toolTurn[2], "result");
    }
  });

  await test("a tool result turn keeps the user's image", async () => {
    reply = textReply("A red dot.");
    const url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
    const image = { type: "image_url", image_url: { url } };
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "Weather here?" }, image],
      },
      toolTurn[1],
      toolTurn[2],
    ];
    const { status, sent } = await ask(
      { model: "gpt-4o", messages, tools: [WEATHER_TOOL] },
      visionWire.url,
    );
    assert.equal(status, 200, "status");
    const turns = turnsOf(sent[0]);
    assert.ok(
      JSON.stringify(turns).includes(url),
      "image missing from the upstream request",
    );
    assert.deepEqual(turns, messages, "upstream messages");
  });

  await test("an image-only tool turn keeps its place", async () => {
    reply = textReply("A red dot.");
    const url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
    const messages = [
      { role: "user", content: [{ type: "image_url", image_url: { url } }] },
      toolTurn[1],
      toolTurn[2],
    ];
    const { sent } = await ask(
      { model: "gpt-4o", messages, tools: [WEATHER_TOOL] },
      visionWire.url,
    );
    assert.deepEqual(turnsOf(sent[0]), messages, "upstream messages");
  });

  await test("tool results in any order go up in the order of their calls", async () => {
    const step = (ids: string[], order: number[]) => [
      {
        role: "assistant",
        content: null,
        tool_calls: ids.map((id) => ({
          id,
          type: "function",
          function: { name: "get_weather", arguments: `{"city":"${id}"}` },
        })),
      },
      ...order.map((at) => ({
        role: "tool",
        tool_call_id: ids[at],
        content: `result ${ids[at]}`,
      })),
    ];
    const asked = (first: number[], second: number[]) => [
      { role: "user", content: "Weather in all of them?" },
      ...step(["a", "b", "c"], first),
      ...step(["d", "e"], second),
    ];
    const inOrder = asked([0, 1, 2], [0, 1]);
    for (const first of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]) {
      for (const second of [
        [0, 1],
        [1, 0],
      ]) {
        reply = textReply("ok");
        const { sent } = await ask({
          messages: asked(first, second),
          tools: [WEATHER_TOOL],
        });
        assert.deepEqual(turnsOf(sent[0]), inOrder, `${first} then ${second}`);
      }
    }
  });

  await test("an image sent after a tool result stays after it", async () => {
    const url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
    const messages = [
      ...toolTurn,
      { role: "user", content: [{ type: "image_url", image_url: { url } }] },
    ];
    reply = textReply("A red dot.");
    const { sent } = await ask(
      { model: "gpt-4o", messages, tools: [WEATHER_TOOL] },
      visionWire.url,
    );
    const turns = turnsOf(sent[0]);
    assert.deepEqual(turns.slice(0, 3), toolTurn, "the earlier turns");
    assert.ok(JSON.stringify(turns.at(-1)).includes(url), "the newest turn");
    const gemini = await askGemini({ messages, tools: [WEATHER_TOOL] });
    const contents = gemini.sent[0].contents as Array<{ parts: Json[] }>;
    assert.deepEqual(
      contents.map((turn) => turn.parts.some((part) => part.inlineData)),
      [false, false, false, true],
      "Gemini turns with an image",
    );
  });

  await test("arguments that are not JSON reach the caller unchanged", async () => {
    reply = {
      frames: [
        frame({
          tool_calls: [
            {
              index: 0,
              id: "call_bad",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":' },
            },
          ],
        }),
        frame({}, "tool_calls"),
        usageFrame,
      ],
    };
    const { body } = await ask({ tools: [WEATHER_TOOL] });
    assert.equal(
      choice(body).message.tool_calls?.[0].function.arguments,
      '{"city":',
      "non-stream arguments",
    );
    const { chunks } = await askStream({ tools: [WEATHER_TOOL] });
    assert.equal(
      streamedCalls(chunks).calls[0].arguments,
      '{"city":',
      "stream arguments",
    );
  });

  await test("a target with no JSON output ignores response_format", async () => {
    const sent: string[] = [];
    const route = createOpenAIProxyRoutes(
      routeTo("anthropic"),
      "",
      1,
      undefined,
      async (request: Request) => {
        sent.push(await request.text());
        return Response.json({
          id: "msg_fixture",
          type: "message",
          role: "assistant",
          model: "claude",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    ).routes.find((r) => r.path === "/v1/chat/completions");
    assert.ok(route, "no chat route");
    for (const extra of [{}, { response_format: { type: "json_object" } }]) {
      const answer: unknown = await route.handler({
        requestId: `ignored-format-${sent.length}`,
        method: "POST",
        path: "/v1/chat/completions",
        headers: {},
        query: {},
        params: {},
        body: { model: MODEL, messages: HELLO, ...extra },
        neurolink,
        toolRegistry: neurolink.getToolRegistry(),
        timestamp: Date.now(),
        metadata: {},
      });
      // A bridged reply that is not a stream is returned as a plain object.
      assert.ok(!(answer instanceof Response), "refused");
    }
    assert.equal(sent.length, 2, "upstream requests");
    assert.equal(sent[1], sent[0], "Claude request");
  });

  await test("an upstream refusal of a tool turn keeps its status", async () => {
    reply = { frames: [], status: 401 };
    const { status } = await ask({
      messages: toolTurn,
      tools: [WEATHER_TOOL],
    });
    assert.equal(status, 401, "status");
  });

  const schemaFormat = {
    type: "json_schema",
    json_schema: {
      name: "city",
      strict: true,
      schema: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
        additionalProperties: false,
      },
    },
  };

  await test("response_format reaches the upstream unchanged", async () => {
    reply = textReply('{"city":"Pune"}');
    for (const format of [schemaFormat, { type: "json_object" }]) {
      for (const [url, extra] of [
        [openaiWire.url, {}],
        [visionWire.url, { tools: [WEATHER_TOOL] }],
      ] as const) {
        const { sent } = await ask({ response_format: format, ...extra }, url);
        assert.equal(sent.length, 1, "upstream requests");
        assert.deepEqual(sent[0].response_format, format, "response_format");
      }
    }
  });

  await test("a provider's rules decide what response_format it is sent", async () => {
    reply = textReply('{"city":"Pune"}');
    // deepinfra takes no response_format together with tools.
    const withTools = await ask({
      response_format: schemaFormat,
      tools: [WEATHER_TOOL],
    });
    assert.equal(withTools.sent.length, 1, "upstream requests");
    assert.equal(withTools.sent[0].response_format, undefined, "with tools");
    // deepseek takes JSON mode and no schema.
    const deepseek = await serve(
      new NeuroLink({
        credentials: { deepseek: { apiKey: "fake-key", baseURL } },
      }),
      "deepseek",
    );
    try {
      const { sent } = await ask(
        { response_format: schemaFormat },
        deepseek.url,
      );
      assert.deepEqual(
        sent[0].response_format,
        { type: "json_object" },
        "schema",
      );
    } finally {
      await deepseek.server.stop();
    }
  });

  const forwarded = {
    seed: 7,
    presence_penalty: 0.5,
    frequency_penalty: 0.25,
    logit_bias: { "50256": -100 },
    parallel_tool_calls: false,
  };

  await test("sampling fields reach the upstream", async () => {
    reply = textReply("Hello.");
    const { sent } = await ask({ ...forwarded, tools: [WEATHER_TOOL] });
    for (const [field, value] of Object.entries(forwarded)) {
      assert.deepEqual(sent[0][field], value, field);
    }
    assert.equal(sent[0].user, undefined, "user");
  });

  /** A request carrying each field an upstream or model may not take. */
  const optionalCases: Array<[string, Json]> = [
    ["seed", { seed: 7 }],
    ["presence_penalty", { presence_penalty: 0.5 }],
    ["frequency_penalty", { frequency_penalty: 0.25 }],
    ["logit_bias", { logit_bias: { "50256": -100 } }],
    [
      "parallel_tool_calls",
      { parallel_tool_calls: false, tools: [WEATHER_TOOL] },
    ],
    ["response_format", { response_format: { type: "json_object" } }],
    ["response_format", { response_format: schemaFormat }],
  ];

  await test("a refused field is left out of one repeat", async () => {
    for (const [index, [field, body]] of optionalCases.entries()) {
      for (const stream of [false, true]) {
        const label = `${field} #${index} stream=${stream}`;
        const status = index % 2 ? 422 : 400;
        reply = { ...textReply("Hello."), refuses: { field, status } };
        received.length = 0;
        const response = await post(openaiWire.url, { ...body, stream });
        const text = await response.text();
        assert.equal(response.status, 200, `${label}: status`);
        assert.ok(text.includes("Hello."), `${label}: answered`);
        assert.equal(received.length, 2, `${label}: upstream requests`);
        assert.ok(field in received[0], `${label}: sent the first time`);
        for (const name of [...Object.keys(forwarded), "response_format"]) {
          assert.ok(!(name in received[1]), `${label}: ${name} repeated`);
        }
        // The repeat is the request without the field: no added message.
        assert.deepEqual(received[1].messages, HELLO, `${label}: messages`);
        assert.deepEqual(
          received[1].tools,
          received[0].tools,
          `${label}: tools`,
        );
      }
    }
  });

  await test("a refusal for another cause is the caller's error", async () => {
    for (const stream of [false, true]) {
      for (const [body, calls] of [
        [{ seed: 7 }, 2],
        [{}, 1],
      ] as const) {
        const label = `stream=${stream} calls=${calls}`;
        reply = { frames: [], refuses: { field: "*", status: 400 } };
        received.length = 0;
        const response = await post(openaiWire.url, { ...body, stream });
        const text = await response.text();
        assert.equal(response.status, stream ? 200 : 400, `${label}: status`);
        assert.ok(text.includes('"error"'), `${label}: error`);
        assert.equal(received.length, calls, `${label}: upstream requests`);
      }
    }
    // Any other refusal is not repeated.
    reply = { frames: [], refuses: { field: "*", status: 401 } };
    const { status, sent } = await ask({ seed: 7 });
    assert.equal(status, 401, "status");
    assert.equal(sent.length, 1, "upstream requests");
  });

  await test("a fallback is not spent on a refused field", async () => {
    reply = {
      ...textReply("Hello."),
      refuses: { field: "seed", status: 400 },
    };
    const port = await freePort();
    const server = new HonoServerAdapter(neurolink, {
      port,
      host: "127.0.0.1",
    });
    server.registerRouteGroup(
      createOpenAIProxyRoutes(
        {
          ...routeTo("deepinfra"),
          getFallbackChain: () => [{ provider: "openai", model: "second" }],
        },
        "",
      ),
    );
    await server.initialize();
    await server.start();
    await listening(port);
    try {
      const { status, sent } = await ask(
        { seed: 7 },
        `http://127.0.0.1:${port}/v1/chat/completions`,
      );
      assert.equal(status, 200, "status");
      assert.deepEqual(
        sent.map((s) => s.model),
        [MODEL, MODEL],
        "both requests are the first target's",
      );
    } finally {
      await server.stop();
    }
  });

  await test("a caller that leaves ends the repeat too", async () => {
    reply = {
      frames: [],
      refuses: { field: "seed", status: 400 },
      thenHangs: true,
    };
    received.length = 0;
    const gone = new Promise<void>((resolve) => {
      dropped = resolve;
    });
    const caller = new AbortController();
    const request = fetch(openaiWire.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        messages: HELLO,
        seed: 7,
        stream: true,
      }),
      signal: caller.signal,
    })
      .then((response) => response.text())
      .catch(() => undefined);
    while (received.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    caller.abort();
    await Promise.all([gone, request]);
    assert.equal(received.length, 2, "upstream requests");
  });

  /** A history whose call an upstream may not take, ending in its result. */
  const toolTurns = [
    { role: "user", content: "Weather in Pune?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call.1",
          type: "function",
          function: { name: "get_weather", arguments: "{city: Pune" },
        },
      ],
    },
    { role: "tool", tool_call_id: "call.1", content: "31 degrees" },
  ];
  const toolCallsIn = (sent: Sent) =>
    sent.messages.flatMap(
      (m) => (m.tool_calls ?? []) as Array<{ function: { arguments: string } }>,
    );
  const toolRefusals: Array<[string, (sent: Sent) => boolean]> = [
    ["a tool message", (sent) => sent.messages.some((m) => m.role === "tool")],
    [
      "null content",
      (sent) =>
        sent.messages.some((m) => m.role === "assistant" && m.content === null),
    ],
    [
      "arguments that are not JSON",
      (sent) =>
        toolCallsIn(sent).some((c) => !c.function.arguments.endsWith("}")),
    ],
  ];

  /** The second request is the refused one in its plain form. */
  const assertPlain = (sent: Sent[], label: string) => {
    assert.equal(sent.length, 2, `${label}: upstream requests`);
    const [, plain] = sent;
    assert.equal(toolCallsIn(plain).length, 0, `${label}: tool calls`);
    assert.ok(
      plain.messages.every(
        (m) => m.role !== "tool" && typeof m.content === "string",
      ),
      `${label}: text turns`,
    );
    const said = JSON.stringify(plain.messages);
    assert.ok(said.includes("Weather in Pune?"), `${label}: question`);
    assert.ok(said.includes("31 degrees"), `${label}: result`);
  };

  await test("refused tool turns are repeated as text", async () => {
    for (const [name, matches] of toolRefusals) {
      for (const stream of [false, true]) {
        const label = `${name} stream=${stream}`;
        reply = {
          ...textReply("Warm."),
          refuses: { field: matches, status: stream ? 422 : 400 },
        };
        received.length = 0;
        const response = await post(openaiWire.url, {
          messages: toolTurns,
          tools: [WEATHER_TOOL],
          seed: 7,
          stream,
        });
        const text = await response.text();
        assert.equal(response.status, 200, `${label}: status`);
        assert.ok(text.includes("Warm."), `${label}: answered`);
        assertPlain(received, label);
        assert.equal(received[1].seed, undefined, `${label}: seed`);
      }
    }
  });

  await test("a ModelPool member is not cooled by a repeated refusal", async () => {
    const pooled = await serve(
      new NeuroLink({
        credentials: { deepinfra: { apiKey: "fake-key", baseURL } },
        modelPool: { members: [{ provider: "deepinfra", model: MODEL }] },
      }),
      "deepinfra",
    );
    try {
      for (const stream of [false, true]) {
        reply = {
          ...textReply("Warm."),
          refuses: { field: toolRefusals[0][1], status: 400 },
        };
        received.length = 0;
        const response = await post(pooled.url, {
          messages: toolTurns,
          tools: [WEATHER_TOOL],
          stream,
        });
        const text = await response.text();
        assert.equal(response.status, 200, `stream=${stream}: status`);
        assert.ok(text.includes("Warm."), `stream=${stream}: answered`);
        assertPlain(received, `stream=${stream}`);
      }
    } finally {
      await pooled.server.stop();
    }
  });

  await test("Gemini gets refused or unsigned tool turns as text", async () => {
    const carriesCalls = () =>
      geminiReceived.map((s) => JSON.stringify(s).includes('"functionCall"'));
    try {
      geminiRefuses = /"functionCall"/;
      for (const stream of [false, true]) {
        for (const [model, expected] of [
          [MODEL, [true, false]],
          // Gemini 3 needs a signature the caller cannot send back.
          ["gemini-3-flash-preview", [false]],
        ] as const) {
          const label = `${model} stream=${stream}`;
          geminiReceived.length = 0;
          const response = await post(otherWire.url, {
            model,
            messages: toolTurns,
            tools: [WEATHER_TOOL],
            stream,
          });
          const text = await response.text();
          assert.equal(response.status, 200, `${label}: status`);
          assert.ok(text.includes("Pune"), `${label}: answered`);
          assert.deepEqual(carriesCalls(), expected, `${label}: calls sent`);
        }
      }
    } finally {
      geminiRefuses = undefined;
    }
  });

  await test("Gemini is not asked again for what it was already sent", async () => {
    try {
      geminiRefuses = /./;
      for (const stream of [false, true]) {
        const calls = async (body: Json) => {
          geminiReceived.length = 0;
          await post(otherWire.url, { stream, ...body }).then((response) =>
            response.text(),
          );
          return geminiReceived.length;
        };
        const model = "gemini-3-flash-preview";
        const once = await calls({ model, tools: [WEATHER_TOOL] });
        assert.ok(once > 0, `stream=${stream}: not called`);
        for (const [label, body] of Object.entries({
          "tool turns": { model, messages: toolTurns, tools: [WEATHER_TOOL] },
          "a field it does not read": { model, seed: 7 },
        })) {
          assert.equal(await calls(body), once, `${label} stream=${stream}`);
        }
      }
    } finally {
      geminiRefuses = undefined;
    }
  });

  await test("an overflow costs no more requests than it did", async () => {
    // A plain request is sent twice when its budget can be re-fit, else once.
    for (const [used, expected] of [
      [9000, 2],
      [12000, 1],
    ]) {
      for (const stream of [false, true]) {
        const label = `used=${used} stream=${stream}`;
        reply = {
          frames: [],
          refuses: {
            field: "*",
            status: 400,
            message: `This model's maximum context length is 10000 tokens. However, your messages resulted in ${used} tokens.`,
          },
        };
        received.length = 0;
        const response = await post(openaiWire.url, {
          // The window the error states is remembered for the model.
          model: `overflow-${used}-${stream}`,
          messages: toolTurns,
          tools: [WEATHER_TOOL],
          max_tokens: 2000,
          seed: 7,
          stream,
        });
        const text = await response.text();
        assert.ok(text.includes('"error"'), `${label}: error`);
        assert.equal(received.length, expected, `${label}: upstream requests`);
      }
    }
  });

  await test("tool_choice reaches the upstream", async () => {
    reply = textReply("Hello.");
    const named = { type: "function", function: { name: "get_weather" } };
    for (const toolChoice of ["none", "required", named]) {
      const { sent } = await ask({
        tools: [WEATHER_TOOL],
        tool_choice: toolChoice,
      });
      assert.deepEqual(sent[0].tool_choice, toolChoice, "tool_choice");
    }
  });

  await test("fields this route does not carry are answered and not sent", async () => {
    reply = textReply("Hello.");
    const tools = [WEATHER_TOOL];
    const plain = await ask({ tools });
    for (const [index, extra] of [
      { n: 2 },
      { logprobs: true },
      { top_logprobs: 3 },
      { tool_choice: { type: "allowed_tools" } },
      { tool_choice: { type: "custom", custom: { name: "get_weather" } } },
    ].entries()) {
      const { status, sent } = await ask({ tools, ...extra });
      assert.equal(status, 200, `case ${index}: status`);
      assert.deepEqual(sent[0], plain.sent[0], `case ${index}: request`);
    }
  });

  await test("a client sending defaults is sent on as before", async () => {
    reply = textReply("Hello.");
    const plain = await ask({});
    const defaults = await ask({
      n: 1,
      logprobs: false,
      top_logprobs: 0,
      response_format: { type: "text" },
      presence_penalty: 0,
      frequency_penalty: 0,
      seed: null,
      logit_bias: {},
      parallel_tool_calls: true,
      user: "user-42",
      store: false,
      metadata: {},
    });
    assert.equal(defaults.status, 200, "status");
    assert.deepEqual(defaults.sent[0], plain.sent[0], "upstream body");
    const noTools = await ask({ parallel_tool_calls: false });
    assert.deepEqual(noTools.sent[0], plain.sent[0], "no tools declared");
  });

  await test("values that were ignored are still accepted", async () => {
    for (const [index, body] of [
      { tool_choice: "sometimes" },
      { tool_choice: { type: "auto" } },
      { response_format: { type: "yaml" } },
      { response_format: { type: "json_schema" } },
    ].entries()) {
      reply = textReply("Hello.");
      const { status, sent } = await ask(body);
      assert.equal(status, 200, `case ${index}: status`);
      assert.equal(sent[0].response_format, undefined, "response_format");
    }
  });

  await test("a target without tuning fields ignores them", async () => {
    const { status, sent } = await askGemini({
      seed: 0,
      presence_penalty: 0.5,
      frequency_penalty: 0.5,
      logit_bias: { "1": 1 },
      parallel_tool_calls: false,
      tools: [WEATHER_TOOL],
    });
    assert.equal(status, 200, "status");
    assert.equal(sent.length, 1, "upstream requests");
    assert.ok(
      !/"[^"]*(seed|penalty|logit_?bias|parallel)[^"]*":/i.test(
        JSON.stringify(sent[0]),
      ),
      "a tuning field was sent",
    );
  });

  await test("a Gemini target gets a long number in a result unchanged", async () => {
    const { status, sent } = await askGemini({
      messages: [
        { role: "user", content: "Which order?" },
        toolTurn[1],
        { ...toolTurn[2], content: "9007199254740993" },
      ],
      tools: [WEATHER_TOOL],
    });
    assert.equal(status, 200, "status");
    assert.ok(
      JSON.stringify(sent[0].contents).includes("9007199254740993"),
      "the number changed",
    );
  });

  await test("a Gemini target that refuses its JSON mode is asked without it", async () => {
    try {
      for (const status of [400, 422]) {
        for (const format of [schemaFormat, { type: "json_object" }]) {
          for (const stream of [false, true]) {
            const label = `${status} ${format.type} stream=${stream}`;
            geminiRefusesJson = status;
            geminiReceived.length = 0;
            const response = await post(otherWire.url, {
              response_format: format,
              stream,
            });
            await response.text();
            assert.equal(response.status, 200, `${label}: status`);
            assert.deepEqual(
              geminiReceived.map(
                (s) => !!(s.generationConfig as Json).responseMimeType,
              ),
              [true, false],
              `${label}: JSON mode asked`,
            );
          }
        }
      }
    } finally {
      geminiRefusesJson = undefined;
    }
  });

  await test("a reply made without the asked-for JSON mode is marked", async () => {
    const mark = { response_format_dropped: true };
    const json = { response_format: { type: "json_object" } };
    const refusesJson = { field: "response_format", status: 400 };
    try {
      for (const [label, url, body, refuses, marked] of [
        ["refused", openaiWire.url, json, refusesJson, true],
        [
          "refused, a schema",
          openaiWire.url,
          { response_format: schemaFormat },
          refusesJson,
          true,
        ],
        ["Gemini, refused", otherWire.url, json, undefined, true],
        ["taken", openaiWire.url, json, undefined, false],
        [
          "another field refused, no JSON asked",
          openaiWire.url,
          { seed: 7 },
          { field: "seed", status: 400 },
          false,
        ],
      ] as const) {
        reply = { ...textReply("Hello."), ...(refuses && { refuses }) };
        geminiRefusesJson = url === otherWire.url ? 400 : undefined;
        const whole = await ask(body, url);
        assert.equal(whole.status, 200, `${label}: status`);
        assert.deepEqual(
          whole.body.neurolink,
          marked ? mark : undefined,
          `${label}: the completion`,
        );
        for (const include_usage of [false, true]) {
          const response = await post(url, {
            ...body,
            stream: true,
            stream_options: { include_usage },
          });
          const chunks = (await response.text())
            .split("\n\n")
            .filter((f) => f.startsWith("data: ") && !f.endsWith("[DONE]"))
            .map((f) => JSON.parse(f.slice(6)) as Json);
          const finishes = (chunk: Json) =>
            (chunk.choices as Array<{ finish_reason: string | null }>).some(
              ({ finish_reason }) => finish_reason === "stop",
            );
          assert.equal(chunks.filter(finishes).length, 1, `${label}: finish`);
          for (const chunk of chunks) {
            assert.deepEqual(
              chunk.neurolink,
              marked && finishes(chunk) ? mark : undefined,
              `${label}: a chunk, include_usage=${include_usage}`,
            );
          }
        }
      }
      // Any repeated request that asked for JSON is marked, tools or not.
      geminiRefusesJson = undefined;
      geminiRefuses = /"function(Call|Response)"/;
      const tools = await askGemini({
        ...json,
        messages: toolTurn,
        tools: [WEATHER_TOOL],
      });
      assert.equal(tools.status, 200, "Gemini, tools: status");
      assert.equal(tools.sent.length, 2, "Gemini, tools: asked twice");
      assert.deepEqual(tools.body.neurolink, mark, "Gemini, tools: the mark");
    } finally {
      geminiRefusesJson = undefined;
      geminiRefuses = undefined;
    }
  });

  await test("a Gemini target gets JSON through its own output mode", async () => {
    for (const format of [schemaFormat, { type: "json_object" }]) {
      const { status, body, sent } = await askGemini({
        response_format: format,
      });
      assert.equal(status, 200, "status");
      assert.equal(choice(body).message.content, '{"city":"Pune"}', "content");
      const config = sent[0].generationConfig as {
        responseMimeType?: string;
        responseSchema?: { properties?: Json };
      };
      assert.equal(config.responseMimeType, "application/json", "mime type");
      assert.equal(
        !!config.responseSchema?.properties?.city,
        format.type === "json_schema",
        "schema",
      );
    }
    const plain = await askGemini({ tools: [WEATHER_TOOL] });
    const both = await askGemini({
      response_format: { type: "json_object" },
      tools: [WEATHER_TOOL],
    });
    assert.equal(both.status, 200, "JSON with tools");
    assert.deepEqual(
      both.sent[0].generationConfig,
      plain.sent[0].generationConfig,
      "generation config",
    );
    for (const [index, schema] of [5, "x", []].entries()) {
      const odd = await askGemini({
        response_format: { type: "json_schema", json_schema: { schema } },
      });
      assert.equal(odd.status, 200, `schema ${index}: status`);
    }
  });

  await test("a Gemini target receives the tool result", async () => {
    const { status, sent } = await askGemini({
      messages: toolTurn,
      tools: [WEATHER_TOOL],
    });
    assert.equal(status, 200, "status");
    const wire = JSON.stringify(sent[0].contents);
    assert.ok(wire.includes("functionResponse"), "no function response");
    assert.ok(wire.includes("31 C"), "result missing");
  });

  await test("Gemini gets each result with its call, step by step, and no empty turn", async () => {
    const call = (id: string, city: string) => ({
      id,
      type: "function",
      function: { name: "get_weather", arguments: JSON.stringify({ city }) },
    });
    const calls = (...tool_calls: Json[]) => ({
      role: "assistant",
      content: null,
      tool_calls,
    });
    const result = (tool_call_id: string, content: string) => ({
      role: "tool",
      tool_call_id,
      content,
    });
    const { status, sent } = await askGemini({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Weather here, then in Goa?" },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
            },
          ],
        },
        calls(call("a", "Pune"), call("b", "Delhi")),
        result("b", "in Delhi"),
        result("a", "in Pune"),
        calls(call("c", "Goa")),
        result("c", "in Goa"),
      ],
      tools: [WEATHER_TOOL],
    });
    assert.equal(status, 200, "status");
    assert.equal(sent.length, 1, "requests sent");
    const turns = sent[0].contents as Array<{ parts: Json[] }>;
    const shape = turns.map((turn) =>
      turn.parts.map((part) => {
        if (part.functionCall) {
          return (part.functionCall as { args: Json }).args.city;
        }
        if (part.functionResponse) {
          return (part.functionResponse as { response: Json }).response.result;
        }
        return part.inlineData ? "image" : part.text;
      }),
    );
    assert.ok(
      isDeepStrictEqual(shape, [
        ["Weather here, then in Goa?", "image"],
        ["Pune", "Delhi"],
        ["in Pune", "in Delhi"],
        ["Goa"],
        ["in Goa"],
      ]),
      "the turns are not as the caller sent them",
    );
  });

  await test("Gemini keeps an image with its question when the text is blank", async () => {
    const { status, sent } = await askGemini({
      messages: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi" },
        {
          role: "user",
          content: [
            { type: "text", text: "  " },
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
            },
          ],
        },
        toolTurn[1],
        toolTurn[2],
      ],
      tools: [WEATHER_TOOL],
    });
    assert.equal(status, 200, "status");
    const turns = sent[0].contents as Array<{ parts: Json[] }>;
    assert.ok(
      isDeepStrictEqual(
        turns.map((turn) => turn.parts.some((part) => part.inlineData)),
        [false, false, true, false, false],
      ),
      "the image is not on the question it came with",
    );
  });

  await test("a result that looks like a stored failure is sent as written", async () => {
    reply = textReply("ok");
    const content = '{"isError":true}';
    const { sent } = await ask({
      messages: [toolTurn[0], toolTurn[1], { ...toolTurn[2], content }],
      tools: [WEATHER_TOOL],
    });
    const got = turnsOf(sent[0]).find((m) => m.role === "tool");
    assert.ok(got?.content === content, "the result was changed");
  });

  await test("the SDK sends a caller's tool turns to Gemini 3 as text too", async () => {
    geminiReceived.length = 0;
    await neurolink.generate({
      input: { text: "And tomorrow?" },
      provider: "google-ai",
      model: "gemini-3-flash-preview",
      disableTools: true,
      replayToolSteps: "full",
      conversationMessages: [
        { id: "1", role: "user", content: "Weather in Pune?" },
        {
          id: "2",
          role: "tool_call",
          content: "",
          tool: "get_weather",
          toolCallId: "a",
          args: { city: "Pune" },
          metadata: { fromWire: true },
        },
        {
          id: "3",
          role: "tool_result",
          content: "31 C",
          tool: "get_weather",
          toolCallId: "a",
          metadata: { fromWire: true },
        },
      ],
    });
    assert.ok(geminiReceived.length > 0, "nothing was sent");
    const wire = JSON.stringify(geminiReceived);
    assert.ok(wire.includes("31 C"), "the result is missing");
    assert.ok(!wire.includes('"functionCall"'), "an unsigned call was sent");
  });

  await test("a result without its call does not stand in for a question", async () => {
    await assert.rejects(
      neurolink.generate({
        input: { text: "" },
        provider: "google-ai",
        model: MODEL,
        disableTools: true,
        replayToolSteps: "full",
        conversationMessages: [
          { id: "1", role: "user", content: "Weather in Pune?" },
          {
            id: "2",
            role: "tool_result",
            content: "31 C",
            toolCallId: "a",
            metadata: { fromWire: true },
          },
        ],
      }),
      /Input (text|content) is required/,
      "accepted",
    );
  });

  await test("/v1/messages returns an upstream tool call as tool_use", async () => {
    const body = {
      model: MODEL,
      max_tokens: 64,
      messages: HELLO,
      tools: [
        {
          name: "get_weather",
          input_schema: WEATHER_TOOL.function.parameters,
        },
      ],
    };
    reply = toolReply("", [["call_fixture_1", "Pune"]]);
    const message = (await askMessages(body)) as {
      stop_reason: string;
      content: Array<Json>;
      usage: Json;
    };
    assert.equal(message.stop_reason, "tool_use", "stop_reason");
    const use = message.content.find((part) => part.type === "tool_use");
    assert.deepEqual(use?.input, { city: "Pune" }, "input");
    assert.equal(message.usage.output_tokens, 7, "output_tokens");

    reply = toolReply("", [["call_fixture_1", "Pune"]]);
    const streamed = await (
      (await askMessages({ ...body, stream: true })) as Response
    ).text();
    assert.ok(streamed.includes('"type":"tool_use"'), "no tool_use block");
    assert.ok(streamed.includes('"stop_reason":"tool_use"'), "stop_reason");
  });

  await test("content_filter is kept", async () => {
    for (const text of ["Part of", ""]) {
      reply = textReply(text, "content_filter");
      const { status, body } = await ask({});
      assert.equal(status, 200, "status");
      assert.equal(choice(body).finish_reason, "content_filter", "non-stream");
      const { chunks } = await askStream({});
      assert.equal(streamedCalls(chunks).finish, "content_filter", "stream");
    }
  });

  const wireRows = (args = '{"city":"Pune"}') => [
    { id: "1", role: "user" as const, content: "Weather in Pune?" },
    {
      id: "2",
      role: "tool_call" as const,
      content: "",
      toolCallId: "call_fixture_1",
      tool: "get_weather",
      args: JSON.parse(args) as Record<string, unknown>,
      metadata: { fromWire: true },
    },
    {
      id: "3",
      role: "tool_result" as const,
      content: "31 C",
      toolCallId: "call_fixture_1",
      tool: "get_weather",
      metadata: { fromWire: true },
    },
  ];
  const continuation = () => ({
    input: { text: "" },
    provider: "deepinfra",
    model: MODEL,
    conversationMessages: wireRows(),
    disableTools: true,
  });
  const drain = async (result: { stream: AsyncIterable<unknown> }) => {
    for await (const chunk of result.stream) {
      void chunk;
    }
  };

  await test("an empty tool result is sent empty", async () => {
    reply = textReply("Done.");
    const messages = [toolTurn[0], toolTurn[1], result("call_fixture_1", "")];
    const { sent } = await ask({ messages, tools: [WEATHER_TOOL] });
    assert.deepEqual(turnsOf(sent[0]), messages, "upstream messages");
  });

  await test("a call without arguments is sent an empty object", async () => {
    for (const [index, args] of ["", " "].entries()) {
      reply = textReply("Done.");
      const { sent } = await ask({
        messages: [
          toolTurn[0],
          calls({
            id: "call_fixture_1",
            type: "function",
            function: { name: "get_weather", arguments: args },
          }),
          toolTurn[2],
        ],
        tools: [WEATHER_TOOL],
      });
      assert.deepEqual(
        toolCallsIn(sent[0]).map((call) => call.function.arguments),
        ["{}"],
        `arguments ${index}`,
      );
    }
  });

  await test("tool arguments reach the upstream as written", async () => {
    for (const [index, args] of [
      '{"n":9007199254740993}',
      '{"city":',
      '{ "city": "P" }',
    ].entries()) {
      reply = textReply("Done.");
      const messages = [
        toolTurn[0],
        calls({
          id: "call_fixture_1",
          type: "function",
          function: { name: "get_weather", arguments: args },
        }),
        toolTurn[2],
      ];
      const { sent } = await ask({ messages, tools: [WEATHER_TOOL] });
      assert.deepEqual(turnsOf(sent[0]), messages, `arguments ${index}`);
    }
  });

  await test("two calls with one id are sent as text", async () => {
    reply = textReply("Done.");
    const { status, sent } = await ask({
      messages: [
        toolTurn[0],
        calls(call("call_a", "Pune"), call("call_a", "Delhi")),
        result("call_a", "31 C"),
      ],
      tools: [WEATHER_TOOL],
    });
    assert.equal(status, 200, "status");
    const wire = JSON.stringify(sent[0].messages);
    assert.ok(wire.includes("Delhi"), "the second call was dropped");
    assert.ok(
      turnsOf(sent[0]).every((m) => m.role !== "tool" && !m.tool_calls),
      "sent as tool turns",
    );
  });

  const bedrockOnly = () =>
    new NeuroLink({
      strictCredentials: true,
      credentials: {
        bedrock: {
          accessKeyId: "fake-id",
          secretAccessKey: "fake-secret",
          region: "us-east-1",
        },
      },
    });

  /** Each way a request can come to be served by Bedrock. */
  const toBedrock = {
    "named bedrock": routeTo("bedrock"),
    "named Bedrock": routeTo("Bedrock"),
    "a router that says auto": routeTo("auto"),
    "a router that names no provider": {
      ...routeTo("auto"),
      resolve: (model: string) => ({ provider: null, model }),
    },
    "no router": undefined,
  };
  for (const [label, router] of Object.entries(toBedrock)) {
    await test(`a tool turn sent to Bedrock keeps the question: ${label}`, async () => {
      const previous = process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME;
      process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME = `http://127.0.0.1:${(bedrock.address() as AddressInfo).port}`;
      const port = await freePort();
      const server = new HonoServerAdapter(bedrockOnly(), {
        port,
        host: "127.0.0.1",
      });
      server.registerRouteGroup(createOpenAIProxyRoutes(router, ""));
      await server.initialize();
      await server.start();
      await listening(port);
      try {
        for (const stream of [false, true]) {
          bedrockReceived.length = 0;
          await post(`http://127.0.0.1:${port}/v1/chat/completions`, {
            messages: toolTurn,
            tools: [WEATHER_TOOL],
            stream,
          }).then((response) => response.text());
          assert.ok(bedrockReceived.length > 0, "Bedrock was not called");
          assert.ok(
            JSON.stringify(bedrockReceived[0].messages).includes(
              "Weather in Pune?",
            ),
            `the question was not sent, stream ${stream}`,
          );
        }
      } finally {
        await server.stop();
        if (previous === undefined) {
          delete process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME;
        } else {
          process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME = previous;
        }
      }
    });
  }

  /** Providers that cannot take tool turns, and what each last received. */
  const textOnly = {
    bedrock: {
      model: "anthropic.claude-3-haiku-20240307-v1:0",
      received: bedrockReceived,
    },
    sagemaker: { model: "fixture-endpoint", received: sagemakerReceived },
  };
  const textOnlyCredentials = () => ({
    bedrock: {
      accessKeyId: "fake-id",
      secretAccessKey: "fake-secret",
      region: "us-east-1",
    },
    sagemaker: {
      accessKeyId: "fake-id",
      secretAccessKey: "fake-secret",
      region: "us-east-1",
      endpoint: `http://127.0.0.1:${(sagemaker.address() as AddressInfo).port}`,
    },
  });

  async function onLoopbackBedrock(run: () => Promise<void>): Promise<void> {
    const previous = process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME;
    process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME = `http://127.0.0.1:${(bedrock.address() as AddressInfo).port}`;
    try {
      await run();
    } finally {
      if (previous === undefined) {
        delete process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME;
      } else {
        process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME = previous;
      }
    }
  }

  /** The question is the newest message and no tool turn went with it. */
  /** Everything the provider got, and the role and text of its newest turn. */
  const readUpstream = (sent: {
    messages?: Array<Json>;
    inputs?: string;
  }): { all: string; role: string; newest: string } => {
    if (sent.messages) {
      const last = sent.messages.at(-1) ?? {};
      const content = last.content as Array<{ text?: string }>;
      return {
        all: sent.messages
          .flatMap((m) => m.content as Array<{ text?: string }>)
          .map((part) => part.text ?? "")
          .join("\n"),
        role: String(last.role),
        newest: content.map((part) => part.text ?? "").join("\n"),
      };
    }
    const inputs = sent.inputs ?? "";
    const turn = [...inputs.matchAll(/(?:^|\n)(system|user|assistant): /g)].at(
      -1,
    );
    return {
      all: inputs.replace(/^system: [\s\S]*?(?=\n(?:user|assistant): )/, ""),
      role: turn?.[1] ?? "",
      newest: inputs.slice(turn?.index ?? 0),
    };
  };

  const assertAsksTheQuestion = (
    sent: { messages?: Array<Json>; inputs?: string } | undefined,
    label: string,
    question = "Weather in Pune?",
  ) => {
    assert.ok(sent?.messages ?? sent?.inputs, `${label}: nothing was sent`);
    assert.ok(
      readUpstream(sent ?? {}).newest.includes(question),
      `${label}: no question`,
    );
    assert.ok(
      !/"(toolUse|toolResult|tool_calls|tool-call|tool-result)\\?"/.test(
        JSON.stringify(sent),
      ),
      `${label}: tool turns were sent`,
    );
  };

  async function throughRoute(
    sdk: NeuroLink,
    provider: string | undefined,
    run: (url: string) => Promise<void>,
  ): Promise<void> {
    const target = await serve(sdk, provider);
    try {
      await onLoopbackBedrock(() => run(target.url));
    } finally {
      await target.server.stop();
    }
  }

  const sendToolTurn = (url: string, stream: boolean) =>
    post(url, { messages: toolTurn, tools: [WEATHER_TOOL], stream }).then(
      (response) => response.text(),
    );

  for (const [name, target] of Object.entries(textOnly)) {
    const to = { provider: name, model: target.model };

    await test(`a model pool that picks ${name} sends the question`, async () => {
      // One instance each: a member that failed is cooled down.
      for (const stream of [false, true]) {
        const pooled = new NeuroLink({
          credentials: {
            ...textOnlyCredentials(),
            deepinfra: { apiKey: "fake-key", baseURL },
          },
          modelPool: { members: [to] },
        });
        await throughRoute(pooled, "deepinfra", async (url) => {
          target.received.length = 0;
          await sendToolTurn(url, stream);
          assertAsksTheQuestion(target.received[0], `stream ${stream}`);
        });
      }
    });

    await test(`a provider fallback to ${name} sends the question`, async () => {
      const falling = new NeuroLink({
        strictCredentials: true,
        credentials: textOnlyCredentials(),
        providerFallback: async () => to,
      });
      await throughRoute(falling, "mistral", async (url) => {
        for (const stream of [false, true]) {
          target.received.length = 0;
          await sendToolTurn(url, stream);
          assertAsksTheQuestion(target.received[0], `stream ${stream}`);
        }
      });
    });

    await test(`SDK calls with a wire tool result ask ${name} the question`, async () => {
      const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
      const options = () => ({
        ...continuation(),
        ...to,
        replayToolSteps: "full" as const,
      });
      await onLoopbackBedrock(async () => {
        for (const [label, run] of Object.entries({
          generate: async (): Promise<unknown> => sdk.generate(options()),
          stream: async () => drain(await sdk.stream(options())),
        })) {
          target.received.length = 0;
          await run().catch(() => undefined);
          assertAsksTheQuestion(target.received[0], label);
        }
      });
    });

    await test(`a later question after a tool turn reaches ${name} as text`, async () => {
      const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
      const later = [
        ...toolTurn,
        { role: "assistant", content: "31 C." },
        { role: "user", content: "And Delhi?" },
      ];
      const options = () => ({
        ...continuation(),
        ...to,
        input: { text: "And Delhi?" },
        replayToolSteps: "full" as const,
      });
      await throughRoute(sdk, name, async (url) => {
        for (const [label, run] of Object.entries({
          route: () => post(url, { messages: later, tools: [WEATHER_TOOL] }),
          "route stream": () =>
            post(url, {
              messages: later,
              tools: [WEATHER_TOOL],
              stream: true,
            }).then((response) => response.text()),
          generate: () => sdk.generate(options()),
          stream: async () => drain(await sdk.stream(options())),
        })) {
          target.received.length = 0;
          await run().catch(() => undefined);
          assertAsksTheQuestion(target.received[0], label, "And Delhi?");
        }
      });
    });

    await test(`a fallback from ${name} keeps the whole history`, async () => {
      const falling = new NeuroLink({
        credentials: {
          ...textOnlyCredentials(),
          deepinfra: { apiKey: "fake-key", baseURL },
        },
        providerFallback: async () => ({
          provider: "deepinfra",
          model: MODEL,
        }),
      });
      await throughRoute(falling, name, async (url) => {
        for (const stream of [false, true]) {
          received.length = 0;
          target.received.length = 0;
          reply = textReply("It is 31 C.");
          await sendToolTurn(url, stream);
          assert.ok(target.received.length > 0, `${name} was not called`);
          assert.deepEqual(turnsOf(received[0]), toolTurn, `stream ${stream}`);
        }
      });
    });
  }

  /** Wire rows for the SDK, from Chat Completions messages. */
  const rowsFrom = (messages: Json[]): ChatMessage[] =>
    messages.flatMap((message, index): ChatMessage[] => {
      const wire = { fromWire: true };
      if (message.role === "tool") {
        return [
          {
            id: `r${index}`,
            role: "tool_result" as const,
            content: message.content as string,
            toolCallId: message.tool_call_id as string,
            tool: "get_weather",
            metadata: wire,
          },
        ];
      }
      const toolCalls = message.tool_calls as
        | Array<{ id: string; function: { arguments: string } }>
        | undefined;
      if (toolCalls) {
        return toolCalls.map((item) => ({
          id: `c${item.id}`,
          role: "tool_call" as const,
          content: "",
          toolCallId: item.id,
          tool: "get_weather",
          args: JSON.parse(item.function.arguments) as Record<string, unknown>,
          metadata: wire,
        }));
      }
      return [
        {
          id: `m${index}`,
          role: message.role as "user" | "assistant",
          content: message.content as string,
        },
      ];
    });

  const question = { role: "user", content: "Weather in Pune?" };
  /** Each way a request can end in tool results: what it says, and its ids. */
  const endings: Record<string, Array<[string, string]>> = {
    "one result": [["call_a", "RESULT-A"]],
    "two parallel results": [
      ["call_a", "RESULT-A"],
      ["call_b", "RESULT-B"],
    ],
    "several rounds": [
      ["call_a", "RESULT-A"],
      ["call_b", "RESULT-B"],
      ["call_c", "RESULT-C"],
    ],
    "an empty result": [["call_a", ""]],
  };
  const conversationFor = (label: string): Json[] => {
    const results = endings[label];
    const rounds =
      label === "several rounds" ? results.map((one) => [one]) : [results];
    return [
      question,
      ...rounds.flatMap((round) => [
        calls(...round.map(([id]) => call(id, "Pune"))),
        ...round.map(([id, content]) => result(id, content)),
      ]),
    ];
  };

  const occurrences = (text: string, part: string) =>
    text.split(part).length - 1;

  for (const [name, target] of Object.entries(textOnly)) {
    const to = { provider: name, model: target.model };
    for (const ending of Object.keys(endings)) {
      await test(`${name} gets every result and the question: ${ending}`, async () => {
        const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
        const options = () => ({
          ...to,
          input: { text: "" },
          conversationMessages: rowsFrom(conversationFor(ending)),
          replayToolSteps: "full" as const,
          disableTools: true,
        });
        await throughRoute(sdk, name, async (url) => {
          const body = {
            messages: conversationFor(ending),
            tools: [WEATHER_TOOL],
          };
          for (const [label, run] of Object.entries({
            route: () => post(url, body).then((response) => response.text()),
            generate: () => sdk.generate(options()),
            stream: async () => drain(await sdk.stream(options())),
          })) {
            target.received.length = 0;
            await run().catch(() => undefined);
            assert.ok(target.received[0], `${label}: not called`);
            const got = readUpstream(target.received[0]);
            assert.equal(got.role, "user", `${label}: newest turn's role`);
            assert.equal(
              occurrences(got.all, "Weather in Pune?"),
              1,
              `${label}: times the question was sent`,
            );
            assert.ok(
              got.newest.includes("Weather in Pune?"),
              `${label}: the question left the newest turn`,
            );
            for (const [id, content] of endings[ending]) {
              assert.equal(
                occurrences(
                  got.newest,
                  `[tool_result:${id}] Recorded output of the tool:\n${content}\n[end of tool_result:${id}]`,
                ),
                1,
                `${label}: times a result was sent`,
              );
              assert.equal(
                occurrences(got.all, `[tool_result:${id}]`),
                1,
                `${label}: a result was repeated`,
              );
            }
          }
        });
      });
    }

    await test(`text between calls is labelled in the turn ${name} is asked`, async () => {
      const [first, ...rest] = conversationFor("one result");
      const spoken = [
        first,
        { ...rest[0], content: "Checking the weather." },
        ...rest.slice(1),
      ];
      const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
      const rows = rowsFrom(spoken);
      rows.splice(
        1,
        0,
        { id: "said", role: "assistant", content: "Checking the weather." },
        { id: "noted", role: "system", content: "Answer in Celsius." },
      );
      await throughRoute(sdk, name, async (url) => {
        for (const [label, run, lines] of [
          [
            "route",
            () => post(url, { messages: spoken, tools: [WEATHER_TOOL] }),
            ["[assistant] Checking the weather."],
          ],
          [
            "stream",
            async () =>
              drain(
                await sdk.stream({
                  ...to,
                  input: { text: "" },
                  conversationMessages: rows,
                  replayToolSteps: "full" as const,
                  disableTools: true,
                }),
              ),
            [
              "[assistant] Checking the weather.",
              "[system] Answer in Celsius.",
            ],
          ],
        ] as const) {
          target.received.length = 0;
          await run().catch(() => undefined);
          const { newest } = readUpstream(target.received[0] ?? {});
          for (const line of lines) {
            assert.ok(newest.includes(line), `${label}: a line has no label`);
          }
          assert.ok(
            /(^|\n|: )Weather in Pune\?/.test(newest),
            `${label}: the question is labelled`,
          );
        }
      });
    });

    /** Ways the SDK itself can bring a call to this provider. */
    const paths: Record<string, () => Promise<void>> = {
      modelChain: async () => {
        const sdk = new NeuroLink({
          credentials: textOnlyCredentials(),
          modelChain: ["anthropic.claude-3-sonnet-20240229-v1:0"],
        });
        bedrockRefusals.push("AccessDeniedException");
        await sdk.generate({
          ...continuation(),
          ...to,
          replayToolSteps: "full" as const,
        });
      },
      orchestration: async () => {
        const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
        await drain(
          await sdk.stream({
            input: { text: "" },
            conversationMessages: wireRows(),
            replayToolSteps: "full" as const,
            disableTools: true,
            context: { __orchestratedPreferredProvider: name },
          }),
        );
      },
      "an empty-stream fallback": async () => {
        const sdk = new NeuroLink({
          credentials: {
            ...textOnlyCredentials(),
            deepinfra: { apiKey: "fake-key", baseURL },
          },
        });
        reply = { frames: [frame({}, "stop"), usageFrame] };
        await drain(
          await sdk.stream({
            ...continuation(),
            replayToolSteps: "full" as const,
            fallbackProvider: name,
            fallbackModel: target.model,
          }),
        );
      },
      "a stream-error retry": async () => {
        const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
        await drain(
          await sdk.stream({
            ...continuation(),
            ...to,
            replayToolSteps: "full" as const,
            executionControl: { requestTimeoutMs: 0 },
          }),
        );
      },
    };
    for (const [path, run] of Object.entries(paths)) {
      // Only Bedrock's refusal can be scripted to move a model chain on.
      if (path === "modelChain" && name !== "bedrock") {
        continue;
      }
      await test(`${path} reaches ${name} with the result and the question`, async () => {
        await onLoopbackBedrock(async () => {
          target.received.length = 0;
          await run().catch(() => undefined);
          const sent = target.received.at(-1);
          assert.ok(sent, "not called");
          const got = readUpstream(sent);
          assert.ok(got.newest.includes("Weather in Pune?"), "no question");
          assert.ok(got.newest.includes("31 C"), "no result");
          if (path === "modelChain") {
            assert.equal(target.received.length, 2, "attempts");
          }
        });
      });
    }

    await test(`a new message after a result reaches ${name} with the earlier turns`, async () => {
      const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
      await throughRoute(sdk, name, async (url) => {
        target.received.length = 0;
        await post(url, {
          messages: [
            ...conversationFor("one result"),
            { role: "user", content: "And Delhi?" },
          ],
          tools: [WEATHER_TOOL],
        }).then((response) => response.text());
        const got = readUpstream(target.received[0] ?? {});
        assert.equal(got.role, "user", "newest turn's role");
        assert.ok(got.newest.includes("And Delhi?"), "no new message");
        // Bedrock's roles alternate, so the result shares the newest turn there.
        const inOrder = [
          "Weather in Pune?",
          "[tool_use:call_a:get_weather]",
          "[tool_result:call_a]",
          "RESULT-A",
          "And Delhi?",
        ];
        for (const part of inOrder) {
          assert.equal(occurrences(got.all, part), 1, `times sent: ${part}`);
        }
        const places = inOrder.map((part) => got.all.indexOf(part));
        assert.deepEqual(
          places,
          [...places].sort((a, b) => a - b),
          "the turns are out of order",
        );
      });
    });
  }

  await test("an image stays with the question a result answers", async () => {
    const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
    const png =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
    await throughRoute(sdk, "bedrock", async (url) => {
      bedrockReceived.length = 0;
      const [, ...after] = conversationFor("one result");
      await post(url, {
        model: textOnly.bedrock.model,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Weather in Pune?" },
              { type: "image_url", image_url: { url: png } },
            ],
          },
          ...after,
        ],
        tools: [WEATHER_TOOL],
      }).then((response) => response.text());
      const newest = bedrockReceived[0]?.messages?.at(-1);
      assert.equal(newest?.role, "user", "newest turn's role");
      const content = JSON.stringify(newest?.content);
      assert.ok(content.includes('"image"'), "no image");
      assert.ok(content.includes("RESULT-A"), "no result");
    });
  });

  await test("Bedrock ignores response_format", async () => {
    const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
    await throughRoute(sdk, "bedrock", async (url) => {
      const received: unknown[] = [];
      for (const extra of [{}, { response_format: { type: "json_object" } }]) {
        bedrockReceived.length = 0;
        await post(url, {
          model: textOnly.bedrock.model,
          ...extra,
        }).then((response) => response.text());
        assert.ok(bedrockReceived[0], "Bedrock was not called");
        received.push(bedrockReceived[0].messages);
      }
      assert.deepEqual(received[1], received[0], "Bedrock request");
    });
  });

  /** The status; a stream is read to its end, and one that fails is a 502. */
  const statusOf = async (answer: unknown): Promise<number> => {
    if (!(answer instanceof Response)) {
      return 200;
    }
    if (!answer.headers.get("content-type")?.includes("event-stream")) {
      return answer.status;
    }
    const text = await answer.text();
    return text.includes('"error":') || !text.trim().endsWith("[DONE]")
      ? 502
      : answer.status;
  };

  // The expected status of each body is what release 403fd2dc06 answered, run
  // on its build: a body it answered is still answered, and what it refused or
  // failed on with a server error is a 400.
  await test("a body is refused only where the release before this could not answer it", async () => {
    const user = { role: "user", content: "hi" };
    const asked = (extra: Json) => ({
      model: MODEL,
      messages: [user],
      ...extra,
    });
    const said = (message: unknown) => ({ model: MODEL, messages: [message] });
    const after = (message: unknown) => ({
      model: MODEL,
      messages: [user, message],
    });
    const before = (message: unknown) => ({
      model: MODEL,
      messages: [message, user],
    });
    const fn = { name: "f", arguments: "{}" };
    const asst = (toolCall: unknown) => ({
      role: "assistant",
      content: null,
      tool_calls: [toolCall],
    });
    const turn = (toolCall: unknown) => ({
      model: MODEL,
      messages: [
        user,
        asst(toolCall),
        {
          role: "tool",
          tool_call_id: (toolCall as { id?: unknown } | null)?.id ?? "a",
          content: "r",
        },
      ],
    });
    const results = (content: unknown) => ({
      model: MODEL,
      messages: [
        user,
        asst({ id: "a", function: fn }),
        { role: "tool", tool_call_id: "a", content },
      ],
    });
    const weather = {
      type: "function",
      function: { name: "f", parameters: { type: "object" } },
    };
    const bodies: Record<string, unknown> = {
      "no body": undefined,
      "a null body": null,
      "a string body": "hello",
      "a number body": 7,
      "a list body": [user],
      "no model": { messages: [user] },
      "a number model": asked({ model: 7 }),
      "a model without text form": asked({ model: { toString: null } }),
      "no messages": { model: MODEL },
      "null messages": asked({ messages: null }),
      "string messages": asked({ messages: "x" }),
      "number messages": asked({ messages: 3 }),
      "object messages": asked({ messages: { length: 1 } }),
      "empty messages": asked({ messages: [] }),
      "a null message": said(null),
      "a null message before a question": before(null),
      "a string message": said("hi"),
      "a string message before a question": before("hi"),
      "a number message before": before(5),
      "no role": said({ content: "hi" }),
      "no role before": before({ content: "hi" }),
      "a number role": before({ role: 1, content: "hi" }),
      "number content": said({ role: "user", content: 5 }),
      "number content after a question": after({ role: "user", content: 5 }),
      "object content": said({ role: "user", content: {} }),
      "object content before": before({ role: "user", content: {} }),
      "a null part": said({ role: "user", content: [null] }),
      "a null part before": before({ role: "user", content: [null] }),
      "a string part": said({ role: "user", content: ["hi"] }),
      "a part without a type": before({ role: "user", content: [{}] }),
      "a number text part": said({
        role: "user",
        content: [{ type: "text", text: 1 }],
      }),
      "a null text part": before({
        role: "user",
        content: [{ type: "text", text: null }],
      }),
      "a null text part asked": said({
        role: "user",
        content: [
          { type: "text", text: "q" },
          { type: "text", text: null },
        ],
      }),
      "an image part without a url": said({
        role: "user",
        content: [{ type: "image_url" }],
      }),
      "an old image part without a url": before({
        role: "user",
        content: [{ type: "image_url" }],
      }),
      "an image part with an empty object": said({
        role: "user",
        content: [
          { type: "text", text: "q" },
          { type: "image_url", image_url: {} },
        ],
      }),
      "an image url that is a number": said({
        role: "user",
        content: [
          { type: "text", text: "q" },
          { type: "image_url", image_url: { url: 1 } },
        ],
      }),
      "number system content": before({ role: "system", content: 5 }),
      "object system content": before({ role: "system", content: { a: 1 } }),
      "number assistant content": before({ role: "assistant", content: 5 }),
      "object assistant content": before({
        role: "assistant",
        content: { a: 1 },
      }),
      "number developer content": before({ role: "developer", content: 5 }),
      "string tool_calls": before({ role: "assistant", tool_calls: "x" }),
      "empty string tool_calls": before({
        role: "assistant",
        content: "a",
        tool_calls: "",
      }),
      "number tool_calls": before({
        role: "assistant",
        content: "a",
        tool_calls: 5,
      }),
      "object tool_calls": before({
        role: "assistant",
        content: "a",
        tool_calls: {},
      }),
      "a null tool call": before(asst(null)),
      "a tool call without a function": before(asst({ id: "a" })),
      "a number tool call id": turn({ id: 1, function: fn }),
      "no tool call id": turn({ function: fn }),
      "a number function name": turn({
        id: "a",
        function: { name: 1, arguments: "{}" },
      }),
      "no function name": turn({ id: "a", function: { arguments: "{}" } }),
      "object arguments": turn({
        id: "a",
        function: { name: "f", arguments: { x: 1 } },
      }),
      "number arguments": turn({
        id: "a",
        function: { name: "f", arguments: 5 },
      }),
      "no arguments": turn({ id: "a", function: { name: "f" } }),
      "a number tool_call_id": after({
        role: "tool",
        tool_call_id: 1,
        content: "x",
      }),
      "no tool_call_id": after({ role: "tool", content: "x" }),
      "object tool content": results({ a: 1 }),
      "number tool content": results(5),
      "null tool content": results(null),
      "boolean tool content": results(true),
      "a null tool content part": results([null]),
      "string tools": asked({ tools: "x" }),
      "empty string tools": asked({ tools: "" }),
      "object tools": asked({ tools: {} }),
      "number tools": asked({ tools: 5 }),
      "false tools": asked({ tools: false }),
      "a null tool": asked({ tools: [null] }),
      "a tool without a function": asked({ tools: [{ type: "function" }] }),
      "a tool without a name": asked({ tools: [{ function: {} }] }),
      "a number tool name": asked({ tools: [{ function: { name: 5 } }] }),
      "string parameters": asked({
        tools: [{ function: { name: "f", parameters: "x" } }],
      }),
      "number parameters": asked({
        tools: [{ function: { name: "f", parameters: 5 } }],
      }),
      "list parameters": asked({
        tools: [{ function: { name: "f", parameters: [] } }],
      }),
      "a number description": asked({
        tools: [{ function: { name: "f", description: 1 } }],
      }),
      "a number tool_choice": asked({ tool_choice: 1 }),
      "a number tool_choice with tools": asked({
        tools: [weather],
        tool_choice: 1,
      }),
      "a function choice without a name": asked({
        tool_choice: { type: "function" },
      }),
      "a function choice without a function name": asked({
        tools: [weather],
        tool_choice: { type: "function", function: {} },
      }),
      "number stop": asked({ stop: 1 }),
      "a number stop entry": asked({ stop: [1] }),
      "a null stop entry": asked({ stop: [null] }),
      "object stop": asked({ stop: {} }),
      "string temperature": asked({ temperature: "hot" }),
      "numeric string temperature": asked({ temperature: "0.5" }),
      "string top_p": asked({ top_p: "0.5" }),
      "word top_p": asked({ top_p: "x" }),
      "string max_tokens": asked({ max_tokens: "9" }),
      "word max_tokens": asked({ max_tokens: "x" }),
      "zero max_tokens": asked({ max_tokens: 0 }),
      "string max_completion_tokens": asked({ max_completion_tokens: "9" }),
      "string presence_penalty": asked({ presence_penalty: "0" }),
      "string frequency_penalty": asked({ frequency_penalty: "1" }),
      "string seed": asked({ seed: "1" }),
      "object seed": asked({ seed: {} }),
      "string false stream": asked({ stream: "false" }),
      "zero stream": asked({ stream: 0 }),
      "one stream": asked({ stream: 1 }),
      "string stream": asked({ stream: "yes" }),
      "string parallel_tool_calls": asked({ parallel_tool_calls: "true" }),
      "string false parallel_tool_calls": asked({
        tools: [weather],
        parallel_tool_calls: "false",
      }),
      "text response_format": asked({ response_format: "text" }),
      "word response_format": asked({ response_format: "json_object" }),
      "a response_format without a type": asked({ response_format: {} }),
      "number response_format": asked({ response_format: 1 }),
      "false stream_options": asked({ stream_options: false }),
      "string stream_options": asked({ stream_options: "x" }),
      "string include_usage": asked({
        stream_options: { include_usage: "true" },
      }),
      "list logit_bias": asked({ logit_bias: [] }),
      "number list logit_bias": asked({ logit_bias: [1] }),
      "string bias": asked({ logit_bias: { 1: "2" } }),
      "string logit_bias": asked({ logit_bias: "x" }),
      "a null json_schema": asked({
        response_format: { type: "json_schema", json_schema: null },
      }),
      "a list json_schema": asked({
        response_format: { type: "json_schema", json_schema: [] },
      }),
      "zero tool_calls": before({
        role: "assistant",
        content: "a",
        tool_calls: 0,
      }),
      "false tool_calls": before({
        role: "assistant",
        content: "a",
        tool_calls: false,
      }),
      "a tool function that is text": asked({
        tools: [{ type: "function", function: "x" }],
      }),
      "a call function that is text": turn({ id: "a", function: "x" }),
      "number user": asked({ user: 5 }),
      "object user": asked({ user: { id: 1 } }),
    };
    // What release refused, or failed on with a server error.
    const refused = new Set([
      "no body",
      "a null body",
      "a string body",
      "a number body",
      "a list body",
      "no model",
      "a number model",
      "a model without text form",
      "no messages",
      "null messages",
      "string messages",
      "number messages",
      "object messages",
      "empty messages",
      "a null message",
      "a null message before a question",
      "a null part",
      "a null part before",
      "an image part without a url",
      "an image part with an empty object",
      "an image url that is a number",
      "string tool_calls",
      "number tool_calls",
      "object tool_calls",
      "a null tool call",
      "a tool call without a function",
      "string tools",
      "object tools",
      "number tools",
      "a null tool",
      "a tool without a function",
      "a function choice without a name",
      "string max_tokens",
      "word max_tokens",
      "zero max_tokens",
      "string max_completion_tokens",
    ]);
    const failed = new Set([
      "a string message",
      "no role",
      "number content",
      "object content",
      "a string part",
      "string temperature",
      "numeric string temperature",
    ]);
    const route = createOpenAIProxyRoutes(routeTo("deepinfra"), "").routes.find(
      (r) => r.path === "/v1/chat/completions",
    );
    assert.ok(route, "no chat route");
    const wrong: string[] = [];
    for (const [label, body] of Object.entries(bodies)) {
      received.length = 0;
      reply = textReply("ok");
      const answer: unknown = await route.handler({
        requestId: `body-${label}`,
        method: "POST",
        path: "/v1/chat/completions",
        headers: {},
        query: {},
        params: {},
        body,
        neurolink,
        toolRegistry: neurolink.getToolRegistry(),
        timestamp: Date.now(),
        metadata: {},
      });
      const status = await statusOf(answer);
      const expected = refused.has(label) ? 400 : failed.has(label) ? 502 : 200;
      if (status !== expected) {
        wrong.push(`${label}: ${status}, not ${expected}`);
        continue;
      }
      if (expected === 502) {
        continue;
      }
      if (expected === 400) {
        const { error } = (await (answer as Response).json()) as {
          error?: Json;
        };
        if (error?.type !== "invalid_request_error" || received.length) {
          wrong.push(`${label}: not a refusal in the OpenAI shape`);
        }
        continue;
      }
      // A loosely typed field this route forwards is left out, not passed on.
      const forwarded = [
        "seed",
        "presence_penalty",
        "frequency_penalty",
        "logit_bias",
        "parallel_tool_calls",
        "response_format",
      ].filter((field) => received.some((sent) => field in sent));
      if (forwarded.length) {
        wrong.push(`${label}: forwarded ${forwarded.join()}`);
      }
    }
    assert.deepEqual(wrong, [], "bodies answered otherwise");
  });

  await test("an object as arguments or as a tool result goes up as JSON text", async () => {
    const asked = { role: "user", content: "Weather in Pune?" };
    const withObjects = [
      asked,
      calls({
        id: "call_fixture_1",
        type: "function",
        function: {
          name: "get_weather",
          arguments: { city: "Pune" } as unknown as string,
        },
      }),
      { role: "tool", tool_call_id: "call_fixture_1", content: { c: 31 } },
    ];
    reply = textReply("31 C.");
    const { sent } = await ask({
      messages: withObjects,
      tools: [WEATHER_TOOL],
    });
    assert.deepEqual(
      turnsOf(sent[0]).slice(1),
      [
        calls(call("call_fixture_1", "Pune")),
        result("call_fixture_1", '{"c":31}'),
      ],
      "upstream messages",
    );
    let wire = "";
    const claude = createOpenAIProxyRoutes(
      routeTo("anthropic"),
      "",
      1,
      undefined,
      async (request: Request) => {
        wire = await request.text();
        return Response.json({ content: [], usage: {} });
      },
    ).routes.find((r) => r.path === "/v1/chat/completions");
    assert.ok(claude, "no chat route");
    await claude.handler({
      requestId: "object-values",
      method: "POST",
      path: "/v1/chat/completions",
      headers: {},
      query: {},
      params: {},
      body: { model: MODEL, messages: withObjects },
      neurolink,
      toolRegistry: neurolink.getToolRegistry(),
      timestamp: Date.now(),
      metadata: {},
    });
    assert.ok(wire.includes('"input":{"city":"Pune"}'), "Claude: arguments");
    assert.ok(wire.includes(JSON.stringify('{"c":31}')), "Claude: result");
  });

  // Each field of a tool turn replaced in turn. The labels listed are those
  // release 403fd2dc06, run on its build, did not answer with a 200.
  await test("no field of a tool turn is refused where release answered it", async () => {
    const paths = [
      "messages.0.role",
      "messages.0.content",
      "messages.1.content",
      "messages.1.tool_calls",
      "messages.1.tool_calls.0",
      "messages.1.tool_calls.0.id",
      "messages.1.tool_calls.0.function",
      "messages.1.tool_calls.0.function.name",
      "messages.1.tool_calls.0.function.arguments",
      "messages.2.tool_call_id",
      "messages.2.content",
      "tools",
      "tools.0",
      "tools.0.function",
      "tools.0.function.name",
      "tools.0.function.parameters",
      "tool_choice",
      "stop",
      "temperature",
      "max_tokens",
      "stream",
      "response_format",
      "stream_options",
      "logit_bias",
    ];
    const values = [null, 0, false, true, "x", "0.7", [], {}];
    const unanswered = new Set([
      "messages.0.role=null",
      "messages.0.role=0",
      "messages.0.role=false",
      "messages.0.role=true",
      'messages.0.role="x"',
      'messages.0.role="0.7"',
      "messages.0.role=[]",
      "messages.0.role={}",
      "messages.0.content=null",
      "messages.0.content=0",
      "messages.0.content=false",
      "messages.0.content=true",
      "messages.0.content=[]",
      "messages.0.content={}",
      "messages.1.tool_calls=true",
      'messages.1.tool_calls="x"',
      'messages.1.tool_calls="0.7"',
      "messages.1.tool_calls={}",
      "messages.1.tool_calls.0=null",
      "messages.1.tool_calls.0=0",
      "messages.1.tool_calls.0=false",
      "messages.1.tool_calls.0=true",
      'messages.1.tool_calls.0="x"',
      'messages.1.tool_calls.0="0.7"',
      "messages.1.tool_calls.0=[]",
      "messages.1.tool_calls.0={}",
      "messages.1.tool_calls.0.function=null",
      "tools=true",
      'tools="x"',
      'tools="0.7"',
      "tools={}",
      "tools.0=null",
      "tools.0=0",
      "tools.0=false",
      "tools.0=true",
      'tools.0="x"',
      'tools.0="0.7"',
      "tools.0=[]",
      "tools.0={}",
      "tools.0.function=null",
      "temperature=false",
      "temperature=true",
      'temperature="x"',
      'temperature="0.7"',
      "temperature=[]",
      "temperature={}",
      "max_tokens=0",
      "max_tokens=false",
      "max_tokens=true",
      'max_tokens="x"',
      'max_tokens="0.7"',
      "max_tokens=[]",
      "max_tokens={}",
    ]);
    const route = createOpenAIProxyRoutes(routeTo("deepinfra"), "").routes.find(
      (r) => r.path === "/v1/chat/completions",
    );
    assert.ok(route, "no chat route");
    const wrong: string[] = [];
    for (const path of paths) {
      for (const value of values) {
        const body = {
          model: MODEL,
          messages: [
            { role: "user", content: "hi" },
            {
              role: "assistant",
              content: "a",
              tool_calls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name: "f", arguments: "{}" },
                },
              ],
            },
            { role: "tool", tool_call_id: "c1", content: "r" },
          ],
          tools: [
            {
              type: "function",
              function: { name: "f", parameters: { type: "object" } },
            },
          ],
        };
        const keys = path.split(".");
        let at = body as unknown as Json;
        for (const key of keys.slice(0, -1)) {
          at = at[key] as Json;
        }
        at[keys.at(-1) as string] = value;
        const label = `${path}=${JSON.stringify(value)}`;
        reply = textReply("ok");
        const answer: unknown = await route.handler({
          requestId: `field-${label}`,
          method: "POST",
          path: "/v1/chat/completions",
          headers: {},
          query: {},
          params: {},
          body,
          neurolink,
          toolRegistry: neurolink.getToolRegistry(),
          timestamp: Date.now(),
          metadata: {},
        });
        const status = await statusOf(answer);
        // Where release did not answer, the route may, but never with a 500.
        if (unanswered.has(label) ? status === 500 : status !== 200) {
          wrong.push(`${label}: ${status}`);
        }
      }
    }
    assert.deepEqual(wrong, [], "bodies answered otherwise");
  });

  // These targets get tool turns as text from the start, so a refused request
  // has no other form to be asked in.
  await test("a target that is sent text anyway is not asked again", async () => {
    const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
    for (const [name, target] of Object.entries(textOnly)) {
      await throughRoute(sdk, name, async (url) => {
        for (const stream of [false, true]) {
          const calls = async (body: Json) => {
            target.received.length = 0;
            await post(url, { model: target.model, stream, ...body }).then(
              (response) => response.text(),
            );
            return target.received.length;
          };
          const label = `${name} stream=${stream}`;
          // A question with tools: how often it is asked is the provider's.
          const once = await calls({ tools: [WEATHER_TOOL] });
          assert.ok(once > 0, `${label}: not called`);
          for (const extra of [{}, { seed: 7 }]) {
            assert.equal(
              await calls({
                messages: toolTurn,
                tools: [WEATHER_TOOL],
                ...extra,
              }),
              once,
              `${label}: calls for tool turns`,
            );
          }
        }
      });
    }
  });

  await test("a router that cannot say its fallbacks is a server error", async () => {
    const port = await freePort();
    const server = new HonoServerAdapter(neurolink, {
      port,
      host: "127.0.0.1",
    });
    server.registerRouteGroup(
      createOpenAIProxyRoutes(
        {
          ...routeTo("deepinfra"),
          getFallbackChain: () => {
            throw new Error("fixture router failure");
          },
        },
        "",
      ),
    );
    await server.initialize();
    await server.start();
    await listening(port);
    try {
      for (const stream of [false, true]) {
        const response = await post(
          `http://127.0.0.1:${port}/v1/chat/completions`,
          { stream },
        );
        const text = await response.text();
        assert.equal(response.status, 500, `stream=${stream}: status`);
        assert.ok(text.includes('"error"'), `stream=${stream}: shape`);
        assert.ok(!text.includes("fixture router"), `stream=${stream}: text`);
      }
    } finally {
      await server.stop();
    }
  });

  await test("the replay mode decides what a text-only target reads", async () => {
    const { model, received: got } = textOnly.sagemaker;
    const withDefault = new NeuroLink({
      credentials: textOnlyCredentials(),
      conversationMemory: { enabled: true, replayToolSteps: "full" },
    });
    const plain = new NeuroLink({ credentials: textOnlyCredentials() });
    for (const [label, sdk, mode, readsResult] of [
      ["off", plain, "off", false],
      ["marker", plain, "marker", false],
      ["none set", plain, undefined, false],
      ["full", plain, "full", true],
      ["full on the instance", withDefault, undefined, true],
    ] as const) {
      const options = () => ({
        input: { text: "And tomorrow?" },
        provider: "sagemaker",
        model,
        conversationMessages: wireRows(),
        disableTools: true,
        ...(mode && { replayToolSteps: mode }),
      });
      for (const [kind, run] of Object.entries({
        generate: async (): Promise<void> =>
          void (await sdk.generate(options())),
        stream: async (): Promise<void> => drain(await sdk.stream(options())),
      })) {
        got.length = 0;
        await run().catch(() => undefined);
        const inputs = String(got[0]?.inputs);
        assert.ok(inputs.includes("And tomorrow?"), `${label} ${kind}: asked`);
        assert.equal(
          inputs.includes("31 C"),
          readsResult,
          `${label} ${kind}: result`,
        );
      }
    }
  });

  await test("the SDK's own tool steps keep the replay mode beside a caller's", async () => {
    const { model, received: got } = textOnly.sagemaker;
    const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
    const ownRows = wireRows().map((row) => ({
      ...row,
      id: `own-${row.id}`,
      content: row.role === "tool_result" ? "77 percent" : row.content,
      metadata: { stepIndex: 0 },
      ...("toolCallId" in row && { toolCallId: "call_own" }),
    }));
    const options = () => ({
      input: { text: "And tomorrow?" },
      provider: "sagemaker",
      model,
      conversationMessages: [
        ...ownRows,
        { id: "own-4", role: "assistant" as const, content: "It is humid." },
        ...wireRows(),
      ],
      // Without a declared tool, "full" only names earlier steps.
      tools: {
        get_weather: {
          description: "Current weather for a city",
          inputSchema: z.object({ city: z.string() }),
          execute: async () => "unused",
        },
      },
      replayToolSteps: "full" as const,
    });
    for (const [kind, run] of Object.entries({
      generate: async (): Promise<void> => void (await sdk.generate(options())),
      stream: async (): Promise<void> => drain(await sdk.stream(options())),
    })) {
      got.length = 0;
      await run().catch(() => undefined);
      const inputs = String(got[0]?.inputs);
      assert.ok(inputs.includes("31 C"), `${kind}: the caller's result`);
      assert.ok(inputs.includes("77 percent"), `${kind}: the SDK's result`);
    }
  });

  // Release answered these on Bedrock, whatever other targets made of them.
  await test("a loosely typed temperature still reaches Bedrock", async () => {
    const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
    await throughRoute(sdk, "bedrock", async (url) => {
      for (const temperature of ["0.7", true, []]) {
        bedrockReceived.length = 0;
        await post(url, { model: textOnly.bedrock.model, temperature }).then(
          (response) => response.text(),
        );
        assert.ok(bedrockReceived.length > 0, "Bedrock was not called");
      }
    });
  });

  await test("a Claude stream that breaks ends with an OpenAI error", async () => {
    const route = createOpenAIProxyRoutes(
      routeTo("anthropic"),
      "",
      1,
      undefined,
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error("connection reset"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ).routes.find((r) => r.path === "/v1/chat/completions");
    assert.ok(route, "no chat route");
    const answer = (await route.handler({
      requestId: "broken-claude",
      method: "POST",
      path: "/v1/chat/completions",
      headers: {},
      query: {},
      params: {},
      body: { model: MODEL, messages: HELLO, stream: true },
      neurolink,
      toolRegistry: neurolink.getToolRegistry(),
      timestamp: Date.now(),
      metadata: {},
    })) as Response;
    const text = await answer.text();
    assert.ok(text.includes('"type":"server_error"'), "no error frame");
  });

  await test("a model pool that leaves Bedrock keeps the whole history", async () => {
    const pooled = new NeuroLink({
      credentials: { deepinfra: { apiKey: "fake-key", baseURL } },
      modelPool: { members: [{ provider: "deepinfra", model: MODEL }] },
    });
    await throughRoute(pooled, "bedrock", async (url) => {
      for (const stream of [false, true]) {
        received.length = 0;
        reply = textReply("It is 31 C.");
        await sendToolTurn(url, stream);
        assert.deepEqual(turnsOf(received[0]), toolTurn, `stream ${stream}`);
      }
    });
  });

  /** What a caller reads from a reply, plain or streamed. */
  const readReply = async (response: Response, stream: boolean) => {
    const text = await response.text();
    assert.equal(response.status, 200, `status, stream ${stream}`);
    if (!stream) {
      const json = JSON.parse(text) as Json;
      const { message, finish_reason } = choice((json.data ?? json) as Json);
      const calls = (message.tool_calls ?? []).map((c) => c.function);
      return { text: message.content ?? "", calls, finish: finish_reason };
    }
    const chunks = text
      .split("\n\n")
      .filter((f) => f.startsWith("data: ") && !f.endsWith("[DONE]"))
      .map((f) => JSON.parse(f.slice(6)) as Json);
    const { calls, finish } = streamedCalls(chunks);
    return {
      text: chunks
        .flatMap((c) => c.choices as Array<{ delta: { content?: string } }>)
        .map((c) => c.delta.content ?? "")
        .join(""),
      calls: calls.map(({ name, arguments: args }) => ({
        name,
        arguments: args,
      })),
      finish,
    };
  };
  const SAID = { text: "It is 31 C.", calls: [], finish: "stop" };
  const CALLED = {
    text: "",
    calls: [{ name: "get_weather", arguments: '{"city":"Delhi"}' }],
    finish: "tool_calls",
  };
  const afterToolTurn = (url: string, stream: boolean, model?: string) =>
    post(url, {
      ...(model && { model }),
      messages: toolTurn,
      tools: [WEATHER_TOOL],
      stream,
    }).then((response) => readReply(response, stream));

  await test("Bedrock's answer to a tool turn reaches the caller", async () => {
    const sdk = new NeuroLink({ credentials: textOnlyCredentials() });
    const target = await serve(sdk, "bedrock");
    const previous = process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME;
    try {
      for (const stream of [false, true]) {
        const answering = await startLocalBedrock(SAID.text);
        process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME = answering.endpoint;
        try {
          assert.deepEqual(
            await afterToolTurn(target.url, stream, textOnly.bedrock.model),
            SAID,
            `stream ${stream}`,
          );
          assert.equal(answering.requests.length, 1, "asked once");
        } finally {
          await answering.close();
        }
      }
    } finally {
      if (previous === undefined) {
        delete process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME;
      } else {
        process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME = previous;
      }
      await target.server.stop();
    }
  });

  await test("Claude's answer to a tool turn reaches the caller", async () => {
    const claude = new NeuroLink({
      strictCredentials: true,
      credentials: {
        anthropic: {
          apiKey: "fake-key",
          baseURL: `http://127.0.0.1:${(anthropic.address() as AddressInfo).port}`,
        },
      },
    });
    await throughRoute(claude, undefined, async (url) => {
      for (const stream of [false, true]) {
        for (const [expected, block] of [
          [SAID, { type: "text", text: SAID.text }],
          [
            CALLED,
            {
              type: "tool_use",
              id: "toolu_fixture",
              name: "get_weather",
              input: { city: "Delhi" },
            },
          ],
        ] as const) {
          anthropicBlocks.push(block);
          try {
            assert.deepEqual(
              await afterToolTurn(url, stream),
              expected,
              `stream ${stream}`,
            );
          } finally {
            anthropicBlocks.length = 0;
          }
        }
        // Tool turns without declared tools go as text at once.
        anthropicBlocks.push({ type: "text", text: SAID.text });
        anthropicReceived.length = 0;
        try {
          const response = await post(url, { messages: toolTurn, stream });
          assert.deepEqual(
            await readReply(response, stream),
            SAID,
            `no tools declared, stream ${stream}`,
          );
          assert.equal(anthropicReceived.length, 1, "requests sent");
          const sent = JSON.stringify(anthropicReceived[0].messages);
          assert.ok(
            !/"tool_(use|result)"/.test(sent),
            "tool blocks sent without declared tools",
          );
          assert.ok(sent.includes("Weather in Pune?"), "no question");
        } finally {
          anthropicBlocks.length = 0;
        }
      }
    });
  });

  await test("Claude gets the tool turns as text when no tools are declared", async () => {
    const claude = new NeuroLink({
      strictCredentials: true,
      credentials: {
        anthropic: {
          apiKey: "fake-key",
          baseURL: `http://127.0.0.1:${(anthropic.address() as AddressInfo).port}`,
        },
      },
    });
    const options = () => ({
      ...continuation(),
      provider: "anthropic",
      model: undefined,
      replayToolSteps: "full" as const,
    });
    for (const [label, run] of Object.entries({
      generate: async (): Promise<unknown> => claude.generate(options()),
      stream: async () => drain(await claude.stream(options())),
    })) {
      anthropicReceived.length = 0;
      anthropicBlocks.push({ type: "text", text: "It is 31 C." });
      await run();
      anthropicBlocks.length = 0;
      assertAsksTheQuestion(anthropicReceived[0], label);
      const sent = JSON.stringify(anthropicReceived[0]);
      assert.ok(!/"type":"tool_(use|result)"/.test(sent), `${label}: blocks`);
    }
  });

  await test("a Claude target gets the tool turn as tool blocks", async () => {
    const claude = new NeuroLink({
      strictCredentials: true,
      credentials: {
        anthropic: {
          apiKey: "fake-key",
          baseURL: `http://127.0.0.1:${(anthropic.address() as AddressInfo).port}`,
        },
      },
    });
    const port = await freePort();
    const server = new HonoServerAdapter(claude, { port, host: "127.0.0.1" });
    server.registerRouteGroup(createOpenAIProxyRoutes(undefined, ""));
    await server.initialize();
    await server.start();
    await listening(port);
    try {
      for (const stream of [false, true]) {
        anthropicReceived.length = 0;
        await sendToolTurn(
          `http://127.0.0.1:${port}/v1/chat/completions`,
          stream,
        );
        const sent = JSON.stringify(anthropicReceived[0]?.messages);
        for (const part of ["Weather in Pune?", "tool_use", "tool_result"]) {
          assert.ok(sent?.includes(part), `${part} missing, stream ${stream}`);
        }
      }
    } finally {
      await server.stop();
    }
  });

  await test("no usable provider is an OpenAI-shaped error", async () => {
    const bare = new NeuroLink({ strictCredentials: true });
    const port = await freePort();
    const server = new HonoServerAdapter(bare, { port, host: "127.0.0.1" });
    server.registerRouteGroup(createOpenAIProxyRoutes(undefined, ""));
    await server.initialize();
    await server.start();
    await listening(port);
    try {
      const response = await post(
        `http://127.0.0.1:${port}/v1/chat/completions`,
        { response_format: { type: "json_object" } },
      );
      assert.equal(response.status, 502, "status");
      const body = (await response.json()) as Json;
      assert.deepEqual(Object.keys(body), ["error"], "keys");
      const error = body.error as Json;
      assert.deepEqual(
        Object.keys(error).sort(),
        ["code", "message", "type"],
        "error",
      );
    } finally {
      await server.stop();
    }
  });

  await test("a provider name in capitals still gets response_format", async () => {
    const capitals = await serve(neurolink, "DeepInfra");
    try {
      reply = textReply('{"city":"Pune"}');
      const { status, sent } = await ask(
        { response_format: { type: "json_object" } },
        capitals.url,
      );
      assert.equal(status, 200, "status");
      assert.deepEqual(sent[0].response_format, { type: "json_object" });
    } finally {
      await capitals.server.stop();
    }
  });

  await test("auto routing with response_format uses a supplied provider", async () => {
    const strict = new NeuroLink({
      strictCredentials: true,
      credentials: { deepinfra: { apiKey: "fake-key", baseURL } },
    });
    const port = await freePort();
    const server = new HonoServerAdapter(strict, { port, host: "127.0.0.1" });
    server.registerRouteGroup(createOpenAIProxyRoutes(undefined, ""));
    await server.initialize();
    await server.start();
    await listening(port);
    try {
      reply = textReply('{"city":"Pune"}');
      const { status, sent } = await ask(
        { response_format: { type: "json_object" } },
        `http://127.0.0.1:${port}/v1/chat/completions`,
      );
      assert.equal(status, 200, "status");
      assert.deepEqual(sent[0].response_format, { type: "json_object" });
    } finally {
      await server.stop();
    }
  });

  await test("a workflow cannot continue from a tool result", async () => {
    const options = {
      ...continuation(),
      replayToolSteps: "full" as const,
      workflowConfig: {
        id: "one",
        name: "one",
        type: "ensemble" as const,
        models: [{ provider: "deepinfra", model: MODEL }],
      },
    };
    received.length = 0;
    await assert.rejects(neurolink.generate(options), /text/i, "generate");
    await assert.rejects(neurolink.stream(options), /text/i, "stream");
    assert.equal(received.length, 0, "upstream requests");
  });

  await test("the instance's replay default accepts a tool result", async () => {
    const configured = new NeuroLink({
      credentials: { deepinfra: { apiKey: "fake-key", baseURL } },
      conversationMemory: { enabled: true, replayToolSteps: "full" },
    });
    for (const run of [
      async () => void (await configured.generate(continuation())),
      async () => drain(await configured.stream(continuation())),
    ]) {
      received.length = 0;
      reply = textReply("It is 31 C.");
      await run();
      assert.deepEqual(turnsOf(received[0]).at(-1), toolTurn[2], "result");
    }
  });

  await test("memory adds no user turn after a tool result", async () => {
    const stored: string[] = [];
    const remembering = new NeuroLink({
      credentials: { deepinfra: { apiKey: "fake-key", baseURL } },
      conversationMemory: {
        enabled: true,
        memory: {
          enabled: true,
          client: {
            get: async () => "Prefers Celsius.",
            add: async (_userId: string, content: string) => {
              stored.push(content);
              return "Prefers Celsius.";
            },
            delete: async () => undefined,
            close: async () => undefined,
          },
        },
      },
    });
    const options = () => ({
      ...continuation(),
      replayToolSteps: "full" as const,
      context: { userId: "user-1" },
    });
    for (const run of [
      async () => void (await remembering.generate(options())),
      async () => drain(await remembering.stream(options())),
    ]) {
      received.length = 0;
      reply = textReply("It is 31 C.");
      await run();
      assert.deepEqual(turnsOf(received[0]).at(-1), toolTurn[2], "result");
      assert.ok(
        JSON.stringify(received[0].messages).includes("Prefers Celsius."),
        "the memory was lost",
      );
    }
    for (let i = 0; i < 200 && stored.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(stored.length, 2, "turns stored");
    for (const turn of stored) {
      assert.ok(turn.includes("Weather in Pune?"), "the question was not kept");
    }
  });

  // A request timeout of 0 fails the primary before it dispatches, and the
  // fallback does not carry it.
  const primaryFails = { executionControl: { requestTimeoutMs: 0 } };
  const timesIn = (sent: Sent, text: string) =>
    JSON.stringify(sent.messages).split(text).length - 1;
  const recalling = (extra: Json = {}) =>
    new NeuroLink({
      credentials: { deepinfra: { apiKey: "fake-key", baseURL } },
      conversationMemory: {
        enabled: true,
        memory: {
          enabled: true,
          client: {
            get: async () => "Prefers Celsius.",
            add: async () => "Prefers Celsius.",
            delete: async () => undefined,
            close: async () => undefined,
          },
        },
      },
      ...extra,
    });

  await test("a stream fallback keeps what memory holds", async () => {
    for (const [label, turn] of [
      [
        "after a tool result",
        { ...continuation(), replayToolSteps: "full" as const },
      ],
      [
        "with a question",
        {
          input: { text: "Weather in Pune?" },
          provider: "deepinfra",
          model: MODEL,
          disableTools: true,
        },
      ],
    ] as const) {
      received.length = 0;
      reply = textReply("It is 31 C.");
      await drain(
        await recalling().stream({
          ...turn,
          ...primaryFails,
          context: { userId: "user-1" },
        }),
      );
      assert.equal(received.length, 1, `${label}: upstream requests`);
      assert.equal(
        timesIn(received[0], "Prefers Celsius."),
        1,
        `${label}: memory`,
      );
      if (label === "with a question") {
        assert.ok(
          JSON.stringify(turnsOf(received[0]).at(-1)).includes(
            "Prefers Celsius.",
          ),
          `${label}: memory left the question`,
        );
      }
    }
  });

  await test("a stream fallback keeps the system prompt, once", async () => {
    const skills = {
      enabled: true,
      discovery: "system-prompt",
      storage: {
        type: "memory",
        skills: [
          {
            id: "skill-units",
            name: "unit_rules",
            displayName: "Unit Rules",
            description: "Which units to answer in.",
            instructions: "Use Celsius.",
          },
        ],
      },
    };
    const tools = {
      get_weather: {
        description: "Weather for a city",
        inputSchema: z.object({ city: z.string() }),
        execute: async () => ({ temp: 31 }),
      },
    };
    const schema = z.object({ temp: z.number() });
    for (const [label, sdk, extra] of [
      ["plain", neurolink, { disableTools: true }],
      ["tools", neurolink, { tools }],
      ["skills", recalling({ skills }), {}],
      [
        "structured output",
        neurolink,
        { schema, output: { format: "json" as const }, disableTools: true },
      ],
      [
        "tools and structured output",
        neurolink,
        { tools, schema, output: { format: "json" as const } },
      ],
    ] as const) {
      const structured = label.includes("structured");
      received.length = 0;
      reply = textReply(structured ? '{"temp":31}' : "It is 31 C.");
      await drain(
        await sdk.stream({
          input: { text: "Weather in Pune?" },
          provider: "deepinfra",
          model: MODEL,
          systemPrompt: "Answer like a pirate.",
          ...extra,
          ...primaryFails,
        }),
      );
      assert.equal(received.length, 1, `${label}: upstream requests`);
      assert.equal(
        timesIn(received[0], "Answer like a pirate."),
        1,
        `${label}: system prompt`,
      );
      if (label === "skills") {
        assert.equal(timesIn(received[0], "unit_rules"), 1, "skill listing");
      }
    }
  });

  // These two answer the first request with an error before any text, which is
  // what starts the replacement; an OpenAI-compatible provider repeats a 500
  // itself. Read from what the upstream received.
  for (const [name, target] of Object.entries(textOnly)) {
    await test(`a stream ${name} refused is replaced with prompt and memory`, async () => {
      const sdk = recalling({ credentials: textOnlyCredentials() });
      for (const [label, turn] of [
        [
          "after a tool result",
          { ...continuation(), replayToolSteps: "full" as const },
        ],
        [
          "with a question",
          { input: { text: "Weather in Pune?" }, disableTools: true },
        ],
      ] as const) {
        target.received.length = 0;
        await onLoopbackBedrock(async () => {
          await sdk
            .stream({
              ...turn,
              provider: name,
              model: target.model,
              systemPrompt: "Answer like a pirate.",
              context: { userId: "user-1" },
            })
            .then(drain)
            .catch(() => undefined);
        });
        const { received: got } = target;
        assert.ok(got.length > 1, `${label}: no replacement was sent`);
        for (const text of ["Answer like a pirate.", "Prefers Celsius."]) {
          assert.deepEqual(
            got.map((sent) => JSON.stringify(sent).split(text).length - 1),
            got.map(() => 1),
            `${label}: ${text}`,
          );
        }
      }
    });
  }

  await test("a stream fallback keeps the replay mode", async () => {
    received.length = 0;
    reply = textReply("It is 31 C.");
    await drain(
      await neurolink.stream({
        ...continuation(),
        replayToolSteps: "full" as const,
        ...primaryFails,
      }),
    );
    assert.equal(received.length, 1, "upstream requests");
    assert.deepEqual(turnsOf(received[0]).at(-1), toolTurn[2], "result");
  });

  await test("a new SDK prompt stays after the tool result", async () => {
    received.length = 0;
    reply = textReply("Redder.");
    const url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
    await neurolink.generate({
      input: { text: "Now compare", images: [url] },
      provider: "openai",
      model: "gpt-4o",
      conversationMessages: wireRows(),
      replayToolSteps: "full",
      disableTools: true,
    });
    const turns = turnsOf(received[0]);
    assert.deepEqual(
      turns.map((m) => m.role),
      ["user", "assistant", "tool", "user"],
      "roles",
    );
    assert.ok(
      JSON.stringify(turns.at(-1)).includes("Now compare"),
      "the prompt moved",
    );
  });

  await openaiWire.server.stop();
  await otherWire.server.stop();
  await claudeTarget.server.stop();
  await visionWire.server.stop();
  gemini.closeAllConnections();
  gemini.close();
  bedrock.close();
  sagemaker.close();
  anthropic.close();
  upstream.closeAllConnections();
  upstream.close();
});
