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
import type { AddressInfo, Socket } from "node:net";
import { connect, createServer as createTcpServer } from "node:net";
import { NeuroLink } from "../dist/index.js";
import {
  createClaudeProxyRoutes,
  createOpenAIProxyRoutes,
  HonoServerAdapter,
} from "../dist/server/index.js";
import { defineSuite } from "./helpers/harness.js";

type Json = Record<string, unknown>;
type Reply = { frames: Json[]; status?: number };
type Sent = {
  messages: Array<Json>;
  tools?: unknown;
  tool_choice?: unknown;
} & Json;

const MODEL = "fixture-model";
const received: Sent[] = [];
let reply: Reply = { frames: [] };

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
const gemini = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    geminiReceived.push(
      JSON.parse(Buffer.concat(chunks).toString("utf8")) as Sent,
    );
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

async function serve(neurolink: NeuroLink, provider: string) {
  const port = await freePort();
  const server = new HonoServerAdapter(neurolink, { port, host: "127.0.0.1" });
  server.registerRouteGroup(createOpenAIProxyRoutes(routeTo(provider), ""));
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
    assertUsage(chunks.at(-1)?.usage);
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

  await test("a target with no JSON output refuses response_format", async () => {
    const { status, body, sent } = await ask(
      { response_format: { type: "json_object" } },
      claudeTarget.url,
    );
    assert.equal(status, 400, "status");
    const { message } = body.error as { message: string };
    assert.ok(message.includes("response_format"), "field not named");
    assert.equal(sent.length, 0, "upstream requests");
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
      const { sent } = await ask({
        response_format: format,
        tools: [WEATHER_TOOL],
      });
      assert.equal(sent.length, 1, "upstream requests");
      assert.deepEqual(sent[0].response_format, format, "response_format");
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

  await test("fields that would be violated are refused by name", async () => {
    for (const [field, value] of Object.entries({
      n: 2,
      logprobs: true,
      top_logprobs: 3,
      tool_choice: { type: "allowed_tools" },
    })) {
      const { status, body, sent } = await ask({ [field]: value });
      assert.equal(status, 400, `${field} status`);
      assert.ok(
        (body.error as { message: string }).message.includes(field),
        `${field} not named in the error`,
      );
      assert.equal(sent.length, 0, `${field} upstream requests`);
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
    for (const body of [
      { tool_choice: "sometimes" },
      { tool_choice: { type: "auto" } },
      { response_format: { type: "yaml" } },
      { response_format: { type: "json_schema" } },
    ]) {
      reply = textReply("Hello.");
      const { status, sent } = await ask(body);
      assert.equal(status, 200, JSON.stringify(body));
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
    const both = await askGemini({
      response_format: { type: "json_object" },
      tools: [WEATHER_TOOL],
    });
    assert.equal(both.status, 400, "JSON with tools");
    assert.equal(both.sent.length, 0, "upstream requests");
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

  await openaiWire.server.stop();
  await otherWire.server.stop();
  await claudeTarget.server.stop();
  await visionWire.server.stop();
  gemini.closeAllConnections();
  gemini.close();
  upstream.closeAllConnections();
  upstream.close();
});
