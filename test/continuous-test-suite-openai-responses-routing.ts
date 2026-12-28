#!/usr/bin/env tsx
/**
 * Continuous Test Suite — OpenAI Responses API routing
 * Run: pnpm run build && npx tsx test/continuous-test-suite-openai-responses-routing.ts
 *
 * DETERMINISM EXCEPTION (rule 15): the suite answers from a stand-in HTTP
 * server on 127.0.0.1. It asserts the bytes each request carries (which path,
 * which items in which order) and failures a live model cannot be made to
 * produce on demand (a cut-off reply, a 400, a stream that never ends). The
 * route applies only to api.openai.com, so `fetch` is replaced with one that
 * sends that host and `gateway.invalid` to the stand-in and refuses anything
 * else: no request leaves the machine. Everything is imported from dist/.
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { assert, defineSuite, HardFail } from "./helpers/harness.js";

for (const name of Object.keys(process.env)) {
  if (/proxy/i.test(name)) {
    delete process.env[name];
  }
}
Object.assign(process.env, {
  OPENAI_API_KEY: "sk-fake-responses-routing-00000000000000",
  OPENAI_BASE_URL: "https://api.openai.com/v1",
  OPENAI_COMPATIBLE_API_KEY: "fake-compatible-key",
  OPENAI_COMPATIBLE_BASE_URL: "https://gateway.invalid/v1",
});

type Sent = { host: string; path: string; body: Record<string, unknown> };
type Reply =
  | { status?: number; json: unknown }
  | { events: unknown[]; hold?: boolean };

const sent: Sent[] = [];
const script: Reply[] = [];
let heldClosed = 0;

const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const body = JSON.parse(raw || "{}") as Record<string, unknown>;
    const path = req.url ?? "";
    sent.push({ host: String(req.headers["x-stand-in-host"]), path, body });
    const reply = script.shift() ?? defaultReply(path, body);
    if ("json" in reply) {
      res.writeHead(reply.status ?? 200, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(reply.json));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of reply.events) {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    if (reply.hold) {
      res.on("close", () => (heldClosed += 1));
      return;
    }
    res.end();
  });
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const port = (server.address() as AddressInfo).port;

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!["api.openai.com", "gateway.invalid"].includes(url.hostname)) {
    return Promise.reject(new Error(`blocked in this suite: ${url.hostname}`));
  }
  const headers = new Headers(init?.headers);
  headers.set("x-stand-in-host", url.hostname);
  return realFetch(`http://127.0.0.1:${port}${url.pathname}`, {
    ...init,
    headers,
  });
};

const { NeuroLink, AIProviderFactory } = await import("../dist/index.js");
const { createOpenAIProxyRoutes } = await import("../dist/server/index.js");
const { logger } = await import("../dist/utils/logger.js");
const { estimateWireTokens } =
  await import("../dist/providers/openaiChatCompletionsClient.js");
const { withResponsesTurn } =
  await import("../dist/providers/openaiResponsesTranslator.js");
const {
  registerRuntimeContextWindow,
  clearRuntimeContextWindow,
  getContextWindowSize,
} = await import("../dist/constants/contextWindows.js");

const { test, runSuite, section } = defineSuite("OpenAI Responses routing", {
  offline: true,
});

const ROUTED = [
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.3-astra",
];

const USAGE = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 40 },
  output_tokens: 30,
  output_tokens_details: { reasoning_tokens: 20 },
  total_tokens: 130,
};

const reasoning = (encrypted: string) => ({
  type: "reasoning",
  id: "rs_1",
  summary: [],
  encrypted_content: encrypted,
});
const message = (text: string, phase?: string) => ({
  type: "message",
  id: "msg_1",
  role: "assistant",
  status: "completed",
  ...(phase ? { phase } : {}),
  content: [{ type: "output_text", text, annotations: [] }],
});
const call = (id: string, args = '{"city":"Pune"}') => ({
  type: "function_call",
  id: `fc_${id}`,
  call_id: id,
  name: "lookupWeather",
  arguments: args,
  status: "completed",
});
const response = (output: unknown[], extra: Record<string, unknown> = {}) => ({
  id: "resp_1",
  object: "response",
  model: "gpt-6.2-sol",
  status: "completed",
  output,
  usage: USAGE,
  ...extra,
});

/** The events OpenAI sends for a reply with these output items. */
function events(output: unknown[], extra: Record<string, unknown> = {}) {
  const final = response(output, extra);
  const list: unknown[] = [
    {
      type: "response.created",
      response: { ...final, status: "in_progress", output: [] },
    },
  ];
  output.forEach((item, output_index) => {
    const typed = item as {
      type: string;
      content?: Array<{ text: string }>;
    };
    list.push({ type: "response.output_item.added", output_index, item });
    if (typed.type === "message") {
      list.push({
        type: "response.output_text.delta",
        output_index,
        content_index: 0,
        delta: typed.content?.[0]?.text ?? "",
      });
    }
    list.push({ type: "response.output_item.done", output_index, item });
  });
  list.push({
    type:
      final.status === "incomplete"
        ? "response.incomplete"
        : "response.completed",
    response: final,
  });
  return list;
}

/** A reply to `output` in the wire form the request asked for. */
const answer = (
  stream: boolean,
  output: unknown[],
  extra: Record<string, unknown> = {},
): Reply =>
  stream
    ? { events: events(output, extra) }
    : { json: response(output, extra) };

function defaultReply(path: string, body: Record<string, unknown>): Reply {
  if (path.endsWith("/responses")) {
    return answer(Boolean(body.stream), [message("done")]);
  }
  const chat = { id: "chat_1", model: body.model };
  if (body.stream) {
    return {
      events: [
        {
          ...chat,
          choices: [
            { index: 0, delta: { content: "done" }, finish_reason: "stop" },
          ],
        },
      ],
    };
  }
  return {
    json: {
      ...chat,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "done" },
          finish_reason: "stop",
        },
      ],
    },
  };
}

let toolRuns = 0;
const tools = {
  lookupWeather: {
    description: "Weather for a city",
    inputSchema: z.object({ city: z.string() }),
    execute: async () => {
      toolRuns += 1;
      return { celsius: 21 };
    },
  },
};

const base = (model = "gpt-6.2-sol") => ({
  provider: "openai",
  model,
  input: { text: "Weather in Pune?" },
  tools,
  maxTokens: 64,
  disableInternalFallback: true,
});

type Turn = {
  text: string;
  finishReason: string | undefined;
  usage: Record<string, unknown>;
  structuredData: unknown;
};

async function run(
  mode: "generate" | "stream",
  options: Record<string, unknown>,
): Promise<Turn> {
  const nl = new NeuroLink({ conversationMemory: { enabled: false } });
  if (mode === "generate") {
    const result = await nl.generate(options as never);
    return {
      text: result.content,
      finishReason: result.finishReason,
      usage: { ...result.usage },
      structuredData: result.structuredData,
    };
  }
  const result = await nl.stream(options as never);
  let text = "";
  for await (const chunk of result.stream) {
    if ("content" in chunk) {
      text += chunk.content;
    }
  }
  const analytics = await result.analytics;
  return {
    text,
    finishReason: result.finishReason,
    usage: { ...analytics?.tokenUsage },
    structuredData: (result.metadata as { structuredData?: unknown })
      ?.structuredData,
  };
}

function reset(...replies: Reply[]): void {
  sent.length = 0;
  script.length = 0;
  script.push(...replies);
  toolRuns = 0;
}

/** The values go to the log; the message names only what differs. */
function same(actual: unknown, expected: unknown, what: string): void {
  const equal = isDeepStrictEqual(actual, expected);
  if (!equal) {
    console.log(
      `    ${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
    );
  }
  assert(equal, `${what} is not as expected`);
}

/** What a route handler answered, as the text a client would read. */
async function textOfReply(reply: unknown): Promise<string> {
  if (reply instanceof Response) {
    return reply.text();
  }
  if (reply && typeof reply === "object" && Symbol.asyncIterator in reply) {
    let text = "";
    for await (const chunk of reply as AsyncIterable<unknown>) {
      text += typeof chunk === "string" ? chunk : JSON.stringify(chunk);
    }
    return text;
  }
  return JSON.stringify(reply);
}

const input = (request: Sent | undefined): Array<Record<string, unknown>> => {
  if (!request || !Array.isArray(request.body.input)) {
    throw new HardFail("no Responses request was recorded");
  }
  return request.body.input as Array<Record<string, unknown>>;
};

for (const mode of ["generate", "stream"] as const) {
  const streaming = mode === "stream";

  section(`${mode}(): routing and the tool loop`);

  await test(`${mode}(): each routed model sends tools to /v1/responses`, async () => {
    for (const model of ROUTED) {
      reset();
      const turn = await run(mode, base(model));
      same(sent[0]?.path, "/v1/responses", `${model} path`);
      same(sent[0]?.body.model, model, `${model} model`);
      same(turn.text, "done", `${model} text`);
      const [first] = sent;
      const declared = (first?.body.tools ?? []) as Array<
        Record<string, unknown>
      >;
      assert(
        declared.some(
          (t) => t.name === "lookupWeather" && t.type === "function",
        ),
        `${model}: the tool was not declared in Responses form`,
      );
      same(first?.body.store, false, "store");
      same(first?.body.include, ["reasoning.encrypted_content"], "include");
      same(first?.body.max_output_tokens, 64, "max_output_tokens");
      same(first?.body.messages, undefined, "messages");
    }
  });

  await test(`${mode}(): a tool loop replays reasoning, phase and calls in output order`, async () => {
    reset(
      answer(streaming, [
        reasoning("sealed-1"),
        message("Checking.", "commentary"),
        call("call_1"),
      ]),
      answer(streaming, [message("21 degrees.", "final_answer")]),
    );
    const turn = await run(mode, base());
    same(toolRuns, 1, "tool runs");
    assert(
      turn.text.endsWith("21 degrees."),
      "the text does not end with the tool's answer",
    );
    same(sent.length, 2, "requests");
    same(sent[1]?.path, "/v1/responses", "second path");
    const items = input(sent[1]);
    const at = items.findIndex((item) => item.type === "reasoning");
    same(items[at], reasoning("sealed-1"), "reasoning item");
    same(
      items[at + 1],
      { role: "assistant", content: "Checking.", phase: "commentary" },
      "message item",
    );
    same(
      items[at + 2],
      {
        type: "function_call",
        call_id: "call_1",
        name: "lookupWeather",
        arguments: '{"city":"Pune"}',
      },
      "call item",
    );
    same(items[at + 3]?.type, "function_call_output", "result type");
    same(items[at + 3]?.call_id, "call_1", "result call id");
    assert(
      String(items[at + 3]?.output).includes("21"),
      "the tool result was not sent back",
    );
    same(items.length, at + 4, "no further items");
  });

  await test(`${mode}(): usage is reported under NeuroLink's names`, async () => {
    reset(answer(streaming, [message("done")]));
    const { usage } = await run(mode, base());
    same(
      [usage.input, usage.output, usage.total],
      [60, 30, 130],
      "input, output, total",
    );
    same(usage.cacheReadTokens, 40, "cached tokens");
    same(usage.reasoning, 20, "reasoning tokens");
  });

  await test(`${mode}(): a reply cut off by the output budget finishes "length"`, async () => {
    reset(
      answer(streaming, [message("Part")], {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      }),
    );
    const turn = await run(mode, base());
    same(turn.text, "Part", "text");
    same(turn.finishReason, "length", "finishReason");
  });

  await test(`${mode}(): a schema travels as text.format beside the tools`, async () => {
    reset(answer(streaming, [message('{"celsius":21}')]));
    const turn = await run(mode, {
      ...base(),
      schema: z.object({ celsius: z.number() }),
      output: { format: "json" },
    });
    same(sent[0]?.path, "/v1/responses", "path");
    const format = (sent[0]?.body.text as { format?: { type?: string } })
      ?.format;
    same(format?.type, "json_schema", "text.format");
    same(sent[0]?.body.response_format, undefined, "response_format");
    same(turn.structuredData, { celsius: 21 }, "structuredData");
  });

  await test(`${mode}(): a 400 reaches the caller`, async () => {
    const rejection: Reply = {
      status: 400,
      json: {
        error: {
          message: "Unknown parameter: 'input[0].bogus'.",
          type: "invalid_request_error",
          code: "unknown_parameter",
        },
      },
    };
    reset(rejection, rejection, rejection, rejection);
    let failure = "";
    try {
      await run(mode, base());
    } catch (error) {
      failure = String(error);
    }
    assert(
      failure.includes("Unknown parameter"),
      "the failure does not carry the upstream's message",
    );
    assert(
      sent.every((request) => request.path === "/v1/responses"),
      "a retry left the Responses API",
    );
  });

  await test(`${mode}(): stop sequences are left out with one warning`, async () => {
    // A model and fields warn once a process, so each mode takes its own.
    const model = streaming ? "gpt-6.1-sol" : "gpt-6-astra";
    reset(
      answer(streaming, [call("call_1")]),
      answer(streaming, [message("done")]),
    );
    process.env.NEUROLINK_DEBUG = "true";
    logger.setLogLevel("warn");
    logger.clearLogs();
    try {
      await run(mode, { ...base(model), stopSequences: ["END"] });
    } finally {
      delete process.env.NEUROLINK_DEBUG;
    }
    const warnings = logger.getLogs("warn").map((entry) => entry.message);
    same(sent.length, 2, "requests");
    same(sent[0]?.body.stop, undefined, "stop");
    same(
      warnings.filter((line) => /Responses API.*\bstop\b/.test(line)).length,
      1,
      "warnings naming the dropped field",
    );
  });

  await test(`${mode}(): abort ends a reply that never finishes`, async () => {
    const before = heldClosed;
    reset(
      streaming
        ? { events: events([message("Part")]).slice(0, 3), hold: true }
        : { events: [], hold: true },
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 400);
    let turn: Turn | undefined;
    try {
      turn = await run(mode, { ...base(), abortSignal: controller.signal });
    } catch {
      // generate() and stream() may both reject on abort
    } finally {
      clearTimeout(timer);
    }
    assert(turn?.text !== "done", "the aborted call completed");
    await new Promise((done) => setTimeout(done, 100));
    same(sent[0]?.path, "/v1/responses", "path");
    same(heldClosed, before + 1, "the connection was closed");
  });

  section(`${mode}(): requests that stay on Chat Completions`);

  await test(`${mode}(): no tools, other models and other hosts are not routed`, async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["no tools", { ...base(), tools: undefined, disableTools: true }],
      ["gpt-5.5", base("gpt-5.5")],
      [
        "openai at another host",
        {
          ...base(),
          credentials: {
            openai: {
              apiKey: "sk-fake-gateway-000000000000000000",
              baseURL: "https://gateway.invalid/v1",
            },
          },
        },
      ],
      ["openai-compatible", { ...base(), provider: "openai-compatible" }],
    ];
    for (const [name, options] of cases) {
      reset();
      await run(mode, options).catch(() => undefined);
      assert(sent.length > 0, `${name}: nothing was sent`);
      same(sent[0]?.path, "/v1/chat/completions", `${name} path`);
      same(sent[0]?.body.input, undefined, `${name} input`);
    }
  });

  await test(`${mode}(): gpt-6.3-astra keeps its tools off at another host`, async () => {
    // Chat Completions rejects tools on this model, and before the Responses
    // route NeuroLink left them out: a caller behind a gateway still gets an
    // answer.
    reset();
    await run(mode, {
      ...base("gpt-6.3-astra"),
      credentials: {
        openai: {
          apiKey: "sk-fake-gateway-000000000000000000",
          baseURL: "https://gateway.invalid/v1",
        },
      },
    }).catch(() => undefined);
    assert(sent.length > 0, "nothing was sent");
    same(sent[0]?.path, "/v1/chat/completions", "path");
    same(sent[0]?.body.tools, undefined, "tools");
    same(toolRuns, 0, "tool runs");
  });
}

section("streamed replies");

await test("the final event's output is what the turn replays", async () => {
  const streamed = events([reasoning("partial"), call("call_1", "")]);
  streamed[streamed.length - 1] = {
    type: "response.completed",
    response: response([reasoning("sealed-final"), call("call_1")]),
  };
  reset({ events: streamed }, answer(true, [message("done")]));
  await run("stream", base());
  same(toolRuns, 1, "tool runs");
  const items = input(sent[1]);
  same(
    items.find((item) => item.type === "reasoning"),
    reasoning("sealed-final"),
    "reasoning item",
  );
  same(
    items.find((item) => item.type === "function_call")?.arguments,
    '{"city":"Pune"}',
    "arguments",
  );
});

section("the single-request model (doGenerate)");

await test("doGenerate sends tools to /v1/responses and reads the reply", async () => {
  reset({ json: response([reasoning("sealed"), call("call_9")]) });
  const provider = await AIProviderFactory.createProvider(
    "openai",
    "gpt-6.2-sol",
  );
  const model = await (
    Reflect.get(provider, "getAISDKModel") as () => Promise<{
      doGenerate: (options: unknown) => Promise<{
        content: Array<Record<string, unknown>>;
        finishReason: { unified: string };
      }>;
    }>
  ).call(provider);
  const reply = await model.doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: "Weather?" }] }],
    tools: [
      {
        type: "function",
        name: "lookupWeather",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  });
  same(sent[0]?.path, "/v1/responses", "path");
  same(reply.finishReason.unified, "tool-calls", "finishReason");
  same(
    reply.content.find((part) => part.type === "tool-call")?.toolCallId,
    "call_9",
    "tool call",
  );
});

type SingleRequestReply = {
  request: { body: Record<string, unknown> };
};

/** One doGenerate call with a tool, on the model generate() drives. */
async function singleRequest(
  modelId: string,
  maxOutputTokens: number,
): Promise<SingleRequestReply> {
  const provider = await AIProviderFactory.createProvider("openai", modelId);
  const model = await (
    Reflect.get(provider, "getAISDKModel") as () => Promise<{
      doGenerate: (options: unknown) => Promise<SingleRequestReply>;
    }>
  ).call(provider);
  return model.doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: "Weather?" }] }],
    maxOutputTokens,
    tools: [
      {
        type: "function",
        name: "lookupWeather",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  });
}

await test("doGenerate reports the body a 400 retry sent", async () => {
  const overflow: Reply = {
    status: 400,
    json: {
      error: {
        message:
          "This model's maximum context length is 100000 tokens. However, your messages resulted in 98000 tokens.",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    },
  };
  for (const [modelId, budgetField] of [
    ["gpt-6.2-sol", "max_output_tokens"],
    ["gpt-5.5", "max_completion_tokens"],
  ] as const) {
    // Control: with no retry the one body sent is reported.
    reset();
    const first = await singleRequest(modelId, 4000);
    same(sent.length, 1, `${modelId} control requests`);
    same(first.request.body, sent[0]?.body, `${modelId} control body`);
    same(first.request.body[budgetField], 4000, `${modelId} control budget`);

    reset(overflow);
    try {
      const retried = await singleRequest(modelId, 4000);
      same(sent.length, 2, `${modelId} requests`);
      assert(
        Number(sent[1]?.body[budgetField]) < 4000,
        `${modelId}: the retry did not lower the budget`,
      );
      same(retried.request.body, sent[1]?.body, `${modelId} reported body`);
    } finally {
      // The error's window is remembered for the model.
      clearRuntimeContextWindow("openai", modelId);
    }
  }
});

await test("a budget below 16 is raised for /responses with one warning", async () => {
  const raised = () =>
    logger
      .getLogs("warn")
      .filter((entry) => /output budget below 16/.test(entry.message));
  process.env.NEUROLINK_DEBUG = "true";
  logger.setLogLevel("warn");
  logger.clearLogs();
  try {
    // Controls: the smallest accepted budget, and a Chat Completions request.
    reset();
    await singleRequest("gpt-6.2-astra", 16);
    await singleRequest("gpt-5.5", 5);
    same(sent[0]?.body.max_output_tokens, 16, "accepted budget");
    same(sent[1]?.body.max_completion_tokens, 5, "chat budget");
    same(raised().length, 0, "warnings without a raise");

    reset();
    await singleRequest("gpt-6.2-astra", 5);
    await singleRequest("gpt-6.2-astra", 7);
    same(
      sent.map((request) => request.body.max_output_tokens),
      [16, 16],
      "raised budgets",
    );
    same(raised().length, 1, "warnings for one model");
    assert(
      raised()[0]?.message.startsWith("openai/gpt-6.2-astra:") === true,
      "the warning does not name the provider and model",
    );
  } finally {
    delete process.env.NEUROLINK_DEBUG;
  }
});

section("context windows");

await test("the routed models have their context window listed", () => {
  for (const model of ROUTED) {
    same(getContextWindowSize("openai", model), 1_050_000, `${model} window`);
  }
});

section("context estimate");

await test("replayed reasoning items count towards the context estimate", () => {
  const plain = { role: "assistant" as const, content: "ok" };
  const carried = withResponsesTurn(plain, {
    items: [
      {
        type: "reasoning",
        item: {
          type: "reasoning",
          id: "rs_1",
          summary: [],
          encrypted_content: "x".repeat(4000),
        },
      },
    ],
  });
  const added = (replays?: boolean) =>
    estimateWireTokens([carried], undefined, "openai", replays) -
    estimateWireTokens([plain], undefined, "openai", replays);
  assert(added(true) > 500, `only ${added(true)} tokens were added`);
  same(added(), 0, "tokens added to a request that does not replay them");
});

// A window small enough that one large reasoning item decides what fits.
const WINDOW_MODEL = "gpt-6.2-astra";
const WINDOW = 20_000;
const MAX_TOKENS = 4_000;

/** A reply calling the tool, in the Chat Completions form asked for. */
function chatCall(stream: boolean, id: string): Reply {
  const toolCall = {
    id,
    type: "function",
    function: { name: "lookupWeather", arguments: '{"city":"Pune"}' },
  };
  const chat = { id: "chat_1", model: WINDOW_MODEL };
  return stream
    ? {
        events: [
          {
            ...chat,
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, ...toolCall }] },
                finish_reason: "tool_calls",
              },
            ],
          },
        ],
      }
    : {
        json: {
          ...chat,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [toolCall],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      };
}

/** Takes the tools off every request from the `from`th on. */
function toolsOffFrom(from: number) {
  let requests = 0;
  return {
    metadata: {
      id: "tools-off",
      name: "tools off",
      // stream() sends a tool edit only from a layer that opted in.
      schemaResend: "replay-transform" as const,
    },
    transformParams: async ({ params }: { params: object }) => {
      requests += 1;
      return requests >= from ? { ...params, tools: [] } : params;
    },
  };
}

const isReasoning = (part: { type: string }) =>
  part.type.startsWith("reasoning");

/** Removes the model's reasoning from a reply, streamed or whole. */
const dropReasoning = {
  metadata: { id: "drop-reasoning", name: "drop reasoning" },
  wrapGenerate: async ({
    doGenerate,
  }: {
    doGenerate: () => PromiseLike<{ content: Array<{ type: string }> }>;
  }) => {
    const reply = await doGenerate();
    return {
      ...reply,
      content: reply.content.filter((part) => !isReasoning(part)),
    };
  },
  wrapStream: async ({
    doStream,
  }: {
    doStream: () => PromiseLike<{ stream: ReadableStream<{ type: string }> }>;
  }) => {
    const reply = await doStream();
    return {
      ...reply,
      stream: reply.stream.pipeThrough(
        new TransformStream<{ type: string }, { type: string }>({
          transform(part, controller) {
            if (!isReasoning(part)) {
              controller.enqueue(part);
            }
          },
        }),
      ),
    };
  },
};

/** Passes the model's reasoning through `edit`, streamed or whole. */
const editReasoning = (id: string, edit: (text: string) => string) => ({
  metadata: { id, name: id },
  wrapGenerate: async ({
    doGenerate,
  }: {
    doGenerate: () => PromiseLike<{
      content: Array<{ type: string; text?: string }>;
    }>;
  }) => {
    const reply = await doGenerate();
    return {
      ...reply,
      content: reply.content.map((part) =>
        part.type === "reasoning"
          ? { ...part, text: edit(part.text ?? "") }
          : part,
      ),
    };
  },
  wrapStream: async ({
    doStream,
  }: {
    doStream: () => PromiseLike<{
      stream: ReadableStream<{ type: string; delta?: string }>;
    }>;
  }) => {
    const reply = await doStream();
    return {
      ...reply,
      stream: reply.stream.pipeThrough(
        new TransformStream<
          { type: string; delta?: string },
          { type: string; delta?: string }
        >({
          transform(part, controller) {
            controller.enqueue(
              part.type === "reasoning-delta"
                ? { ...part, delta: edit(part.delta ?? "") }
                : part,
            );
          },
        }),
      ),
    };
  },
});

async function runInWindow(
  mode: "generate" | "stream",
  extra: Record<string, unknown> = {},
): Promise<void> {
  registerRuntimeContextWindow("openai", WINDOW_MODEL, WINDOW);
  try {
    await run(mode, {
      ...base(WINDOW_MODEL),
      maxTokens: MAX_TOKENS,
      maxSteps: 6,
      ...extra,
    });
  } finally {
    clearRuntimeContextWindow("openai", WINDOW_MODEL);
  }
}

const BIG_REASONING = reasoning("x".repeat(56_000));

for (const mode of ["generate", "stream"] as const) {
  const streaming = mode === "stream";
  section(`${mode}(): what the context estimate charges for reasoning`);

  await test(`${mode}(): a Chat Completions request is not charged for carried reasoning`, async () => {
    reset(
      answer(streaming, [call("call_1")]),
      answer(streaming, [BIG_REASONING, call("call_2")]),
      chatCall(streaming, "call_3"),
    );
    await runInWindow(mode, {
      middleware: {
        middleware: [toolsOffFrom(3)],
        middlewareConfig: { "tools-off": { enabled: true } },
      },
    });
    same(
      sent.map((request) => request.path),
      [
        "/v1/responses",
        "/v1/responses",
        "/v1/chat/completions",
        "/v1/chat/completions",
      ],
      "paths",
    );
    for (const request of sent.slice(2)) {
      same(request.body.max_completion_tokens, MAX_TOKENS, "output budget");
    }
    const messages = sent[3]?.body.messages as Array<Record<string, unknown>>;
    same(
      messages
        .filter((entry) => entry.role === "tool")
        .map((entry) => entry.tool_call_id),
      ["call_1", "call_2", "call_3"],
      "tool results kept",
    );
  });

  await test(`${mode}(): a Responses request is charged for carried reasoning`, async () => {
    reset(
      answer(streaming, [call("call_1")]),
      answer(streaming, [BIG_REASONING, call("call_2")]),
      answer(streaming, [call("call_3")]),
    );
    await runInWindow(mode);
    same(sent.length, 4, "requests");
    const clamped = Number(sent[2]?.body.max_output_tokens);
    assert(clamped < MAX_TOKENS, `output budget not refitted: ${clamped}`);
    same(
      input(sent[3])
        .filter((item) => item.type === "function_call_output")
        .map((item) => item.call_id),
      ["call_2", "call_3"],
      "tool results kept",
    );
  });

  await test(`${mode}(): reasoning a middleware removed is not replayed`, async () => {
    const thought = {
      ...reasoning("sealed-removed"),
      summary: [{ type: "summary_text", text: "thinking" }],
    };
    const first = events([thought, call("call_1")]);
    first.splice(1, 0, {
      type: "response.reasoning_summary_text.delta",
      output_index: 0,
      summary_index: 0,
      delta: "thinking",
    });
    reset(
      streaming
        ? { events: first }
        : { json: response([thought, call("call_1")]) },
      answer(streaming, [message("done")]),
    );
    await run(mode, {
      ...base(),
      middleware: {
        middleware: [dropReasoning],
        middlewareConfig: { "drop-reasoning": { enabled: true } },
      },
    });
    same(toolRuns, 1, "tool runs");
    const items = input(sent[1]);
    same(
      items.filter((item) => item.type === "reasoning"),
      [],
      "reasoning items",
    );
    assert(
      items.some((item) => item.type === "function_call"),
      "the call was not replayed",
    );
  });

  if (mode === "generate") {
    await test("generate(): middleware is shown the body that was sent", async () => {
      const seen: Array<Record<string, unknown> | undefined> = [];
      const recordRequest = {
        metadata: { id: "record-request", name: "record request" },
        wrapGenerate: async ({
          doGenerate,
        }: {
          doGenerate: () => PromiseLike<{
            request?: { body?: Record<string, unknown> };
          }>;
        }) => {
          const reply = await doGenerate();
          seen.push(reply.request?.body);
          return reply;
        },
      };
      reset(
        { json: response([call("call_1")]) },
        answer(false, [message("done")]),
      );
      await run(mode, {
        ...base(),
        middleware: {
          middleware: [recordRequest],
          middlewareConfig: { "record-request": { enabled: true } },
        },
      });
      same(seen.length, 2, "requests the middleware saw");
      for (const body of seen) {
        same(Array.isArray(body?.input), true, "an input list");
        same(body?.messages, undefined, "messages");
        same(body?.max_completion_tokens, undefined, "the chat budget field");
      }
    });
  }

  for (const [name, edit, kept] of [
    ["rewrote is not replayed", () => "[redacted]", 0],
    ["left unchanged is replayed", (text: string) => text, 1],
  ] as const) {
    await test(`${mode}(): reasoning a middleware ${name}`, async () => {
      const thought = {
        ...reasoning("sealed-edited"),
        summary: [{ type: "summary_text", text: "thinking" }],
      };
      const first = events([thought, call("call_1")]);
      first.splice(1, 0, {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        summary_index: 0,
        delta: "thinking",
      });
      reset(
        streaming
          ? { events: first }
          : { json: response([thought, call("call_1")]) },
        answer(streaming, [message("done")]),
      );
      await run(mode, {
        ...base(),
        middleware: {
          middleware: [editReasoning("edit-reasoning", edit)],
          middlewareConfig: { "edit-reasoning": { enabled: true } },
        },
      });
      same(toolRuns, 1, "tool runs");
      const items = input(sent[1]);
      same(
        items.filter((item) => item.type === "reasoning").length,
        kept,
        "reasoning items",
      );
      assert(
        items.some((item) => item.type === "function_call"),
        "the call was not replayed",
      );
    });
  }
}

section("through the OpenAI route");

for (const stream of [false, true]) {
  await test(`a client's tool turn goes to /v1/responses and its call comes back, stream ${stream}`, async () => {
    const route = createOpenAIProxyRoutes(
      {
        resolve: (model: string) => ({ provider: "openai", model }),
        getFallbackChain: () => [],
        isClaudeTarget: () => false,
      } as never,
      "",
    ).routes.find((entry) => entry.path === "/v1/chat/completions");
    if (!route) {
      throw new HardFail("the chat route is missing");
    }
    // Spacing the SDK's own JSON would not reproduce.
    const earlier = '{ "city": "Pune" }';
    const next = '{ "city":"Goa" }';
    // The route streams from the upstream for both kinds of reply.
    reset(answer(true, [reasoning("sealed"), call("call_2", next)]));
    const nl = new NeuroLink({ conversationMemory: { enabled: false } });
    const reply: unknown = await route.handler({
      requestId: "responses-route",
      method: "POST",
      path: "/v1/chat/completions",
      headers: {},
      query: {},
      params: {},
      body: {
        model: "gpt-6.2-sol",
        stream,
        tool_choice: "required",
        messages: [
          { role: "user", content: "Weather in Pune, then Goa?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "lookupWeather", arguments: earlier },
              },
            ],
          },
          { role: "tool", tool_call_id: "call_1", content: "31 C" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "lookupWeather",
              parameters: {
                type: "object",
                properties: { city: { type: "string" } },
              },
            },
          },
        ],
      },
      neurolink: nl,
      toolRegistry: nl.getToolRegistry(),
      timestamp: Date.now(),
      metadata: {},
    } as never);
    const text = await textOfReply(reply);
    same(sent.length, 1, "requests sent");
    same(sent[0]?.path, "/v1/responses", "path");
    same(sent[0]?.body.stream, true, "upstream stream");
    same(sent[0]?.body.tool_choice, "required", "tool choice");
    same(
      input(sent[0])
        .filter((item) => "call_id" in item)
        .map((item) => [
          item.type,
          item.call_id,
          item.arguments ?? item.output,
        ]),
      [
        ["function_call", "call_1", earlier],
        ["function_call_output", "call_1", "31 C"],
      ],
      "replayed tool turn",
    );
    assert(text.includes("call_2"), "the call's id did not reach the client");
    assert(
      text.includes(JSON.stringify(next).slice(1, -1)),
      "the call's arguments did not reach the client as written",
    );
    assert(text.includes('"tool_calls"'), "the reply is not a tool call");
  });
}

await runSuite();
globalThis.fetch = realFetch;
server.closeAllConnections();
server.close();
