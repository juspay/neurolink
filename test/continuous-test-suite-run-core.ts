/**
 * The single core, step 1: `NeuroLink.run()` events, and `generate()` built by
 * collecting them behind the `runCore` switch.
 *
 * Every case drives the public `dist` SDK against a local scripted
 * chat-completions server through the `openai-compatible` provider. The same
 * script answers both paths (plain JSON for the generate path, server-sent
 * events for the stream path), so a case compares what each path makes of the
 * same reply, never what a live model happened to say.
 *
 * Run: pnpm run test:run-core
 */

import { assert, defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  chatCompletion,
  startScriptedChatServer,
  startScriptedStreamingChatServer,
  type ScriptedChatServer,
  type ScriptedReply,
} from "./helpers/mockChatServer.js";
import { NeuroLink, tool } from "../dist/index.js";
import type { GenerateResult, RunEvent } from "../dist/index.js";
import { z } from "zod";

assertDistFresh();

const { test, runSuite } = defineSuite("Run core (step 1)", {
  offline: true,
  perTestTimeoutMs: 60_000,
});

const MODEL = "scripted-model";

const add = tool({
  description: "Add two integers.",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  execute: async ({ a, b }: { a: number; b: number }) => ({ sum: a + b }),
});

const TOOL_SCRIPT: ScriptedReply[] = [
  chatCompletion({
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "add", arguments: '{"a":2,"b":3}' },
      },
    ],
  }),
  chatCompletion({ content: "5" }),
];

/** The fields both paths must agree on; timings are left out on purpose. */
function comparable(result: GenerateResult): string {
  return JSON.stringify({
    content: result.content,
    provider: result.provider,
    model: result.model,
    finishReason: result.finishReason,
    rawFinishReason: result.rawFinishReason,
    stopReason: result.stopReason,
    stepsUsed: result.stepsUsed,
    usage: result.usage,
    toolCalls: result.toolCalls,
    toolsUsed: result.toolsUsed,
    structuredData: result.structuredData,
    jsonRepaired: result.jsonRepaired,
    jsonTruncated: result.jsonTruncated,
    enhancedWithTools: result.enhancedWithTools,
    reasoning: result.reasoning,
    reasoningTokens: result.reasoningTokens,
    availableTools: (result.availableTools ?? []).map((t) => t.name),
    toolExecutions: (result.toolExecutions ?? []).map((record) => ({
      toolName: record.toolName,
      params: record.params,
      resultText: record.resultText,
      isError: record.isError,
    })),
  });
}

/**
 * Which path answered. The generate path's result literal always lists its
 * media fields (ppt, audio, video …) even when they are empty; the collect
 * path's does not.
 */
const tookGeneratePath = (result: GenerateResult): boolean => "ppt" in result;

/**
 * One generate() against a fresh server running `script`. `streamingServer`
 * swaps in the server that frames reasoning as stream deltas for the stream
 * path (the collect side); the generate path is always answered as JSON.
 */
async function generateWith(
  runCore: boolean,
  script: ReadonlyArray<ScriptedReply>,
  options: Record<string, unknown>,
  streamingServer = false,
): Promise<GenerateResult> {
  const server: ScriptedChatServer =
    runCore && streamingServer
      ? await startScriptedStreamingChatServer(script)
      : await startScriptedChatServer(script);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore,
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    return await neurolink.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      ...options,
    });
  } finally {
    await server.close();
  }
}

/** The same request through both paths must give the same fields. */
async function assertSameBothWays(
  script: ReadonlyArray<ScriptedReply>,
  options: Record<string, unknown>,
  streamingServer = false,
): Promise<GenerateResult> {
  const today = await generateWith(false, script, options);
  const collected = await generateWith(true, script, options, streamingServer);
  assert(
    comparable(today) === comparable(collected),
    "generate() with runCore on differs from the generate path",
  );
  return collected;
}

await test("text: collect gives the generate path's result", async () => {
  const result = await assertSameBothWays(
    [chatCompletion({ content: "pong" })],
    {
      input: { text: "ping" },
      disableTools: true,
    },
  );
  assert(result.content === "pong", "collected text is not the reply");
  assert(!tookGeneratePath(result), "the switch did not take the collect path");
});

await test("tool call: same calls, executions, steps and stop reason", async () => {
  const result = await assertSameBothWays(TOOL_SCRIPT, {
    input: { text: "add 2 and 3" },
    tools: { add },
  });
  assert(result.toolCalls?.[0]?.toolCallId === "call_1", "call id lost");
  assert(result.stepsUsed === 2, "a tool turn takes two model calls");
  assert(result.stopReason === "completed", "turn did not complete");
  const startedAt = result.toolExecutions?.[0]?.startedAt ?? 0;
  assert(startedAt > 0, "tool execution start time lost");
});

await test("structured output: keeps today's path, same object", async () => {
  // A schema request is not covered yet (the generate path's response_format
  // retry and re-ask content replacement have no stream-path equivalent).
  const result = await assertSameBothWays(
    [chatCompletion({ content: '{"city":"Paris"}' })],
    {
      input: { text: "capital of France" },
      disableTools: true,
      schema: z.object({ city: z.string() }),
    },
  );
  assert(tookGeneratePath(result), "a schema request left today's path");
  const data = result.structuredData as { city?: string } | undefined;
  assert(data?.city === "Paris", "structuredData was not parsed");
});

await test("stop sequence: same text and finish reason", async () => {
  await assertSameBothWays([chatCompletion({ content: "1 2 3" })], {
    input: { text: "count" },
    disableTools: true,
    stopSequences: ["4"],
  });
});

await test("token limit: finishReason length and usage agree", async () => {
  const result = await assertSameBothWays(
    [chatCompletion({ content: "abc", finishReason: "length" })],
    { input: { text: "write a lot" }, disableTools: true, maxTokens: 5 },
  );
  assert(result.finishReason === "length", "length finish not reported");
  assert(result.usage?.total === 2, "usage not carried");
});

await test("tool step that also speaks: content is the final answer only", async () => {
  // The first step says something AND calls the tool. generate() returns
  // only the last step's text; collect must too, though run()'s text events
  // carry both steps, as stream() does.
  const result = await assertSameBothWays(
    [
      chatCompletion({
        content: "Checking.",
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "add", arguments: '{"a":2,"b":3}' },
          },
        ],
      }),
      chatCompletion({ content: "5" }),
    ],
    { input: { text: "add 2 and 3" }, tools: { add } },
  );
  assert(result.content === "5", "earlier step text leaked into content");
});

await test("tool id reused across steps: each result keeps its own call's input", async () => {
  // Some servers number calls per step, so "call_0" appears in both steps.
  const call = (a: number, b: number) =>
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "call_0",
          type: "function",
          function: { name: "add", arguments: JSON.stringify({ a, b }) },
        },
      ],
    });
  const result = await assertSameBothWays(
    [call(2, 3), call(10, 20), chatCompletion({ content: "35" })],
    { input: { text: "add twice" }, tools: { add } },
  );
  const params = (result.toolExecutions ?? []).map((record) => record.params);
  assert(
    JSON.stringify(params) ===
      JSON.stringify([
        { a: 2, b: 3 },
        { a: 10, b: 20 },
      ]),
    "a result was paired with another step's call",
  );
});

await test("switch on, timeout set: generate keeps today's path", async () => {
  // Only the generate path caps each model call at three times the timeout.
  const result = await generateWith(
    true,
    [chatCompletion({ content: "pong" })],
    {
      input: { text: "ping" },
      disableTools: true,
      timeout: 30_000,
    },
  );
  assert(tookGeneratePath(result), "a timeout request left today's path");
});

await test("reasoning: same reasoning text and token count on both paths", async () => {
  // The generate path used to drop completion_tokens_details.reasoning_tokens
  // for Chat Completions; it now reports them as the stream path does, so the
  // whole result must match.
  const reply = {
    ...chatCompletion({ content: "42" }),
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "42",
          reasoning_content: "six times seven",
        },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: 3,
      completion_tokens: 5,
      total_tokens: 8,
      completion_tokens_details: { reasoning_tokens: 4 },
    },
  };
  const options = { input: { text: "6 x 7" }, disableTools: true };
  const today = await generateWith(false, [reply], options);
  const collected = await generateWith(true, [reply], options, true);
  assert(
    comparable(today) === comparable(collected),
    "generate() with runCore on differs from the generate path",
  );
  assert(
    today.usage?.reasoning === 4,
    "generate path lost the reasoning tokens",
  );
  assert(collected.reasoning === "six times seven", "reasoning not carried");
});

await test("reasoning count above the output count is clamped the same way on both paths", async () => {
  // A gateway can report more reasoning tokens than completion tokens; both
  // paths cap the count at completion_tokens.
  const reply = {
    ...chatCompletion({ content: "42" }),
    usage: {
      prompt_tokens: 3,
      completion_tokens: 5,
      total_tokens: 8,
      completion_tokens_details: { reasoning_tokens: 9 },
    },
  };
  const options = { input: { text: "6 x 7" }, disableTools: true };
  const today = await generateWith(false, [reply], options);
  const collected = await generateWith(true, [reply], options, true);
  assert(today.usage?.reasoning === 5, "generate path did not clamp");
  assert(
    comparable(today) === comparable(collected),
    "generate() with runCore on differs from the generate path",
  );
});

await test("reasoning counts over a multi-response tool turn add up the same on both paths", async () => {
  // Each response's reasoning is capped at its own completion count before
  // the turn total is summed: 5/9 then 5/1 is 5 + 1 = 6 on both paths.
  const withUsage = (
    reply: Record<string, unknown>,
    completion: number,
    reasoning: number,
  ): Record<string, unknown> => ({
    ...reply,
    usage: {
      prompt_tokens: 3,
      completion_tokens: completion,
      total_tokens: 3 + completion,
      completion_tokens_details: { reasoning_tokens: reasoning },
    },
  });
  const script = [
    withUsage(TOOL_SCRIPT[0] as Record<string, unknown>, 5, 9),
    withUsage(TOOL_SCRIPT[1] as Record<string, unknown>, 5, 1),
  ];
  const options = { input: { text: "add 2 and 3" }, tools: { add } };
  const today = await generateWith(false, script, options);
  const collected = await generateWith(true, script, options, true);
  assert(today.usage?.reasoning === 6, "generate path total is not 6");
  assert(collected.usage?.reasoning === 6, "collect path total is not 6");
});

await test("one request: generate and stream send the same body for a tool turn", async () => {
  // Bodies of the first request each path sends for the same tool request,
  // minus the fields that only say how the reply is framed.
  // Key order is not meaningful, so every object's keys are sorted, at every
  // depth; nothing below the root is dropped.
  const sortedDeep = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sortedDeep)
      : value !== null && typeof value === "object"
        ? Object.fromEntries(
            Object.keys(value as Record<string, unknown>)
              .sort()
              .map((key) => [
                key,
                sortedDeep((value as Record<string, unknown>)[key]),
              ]),
          )
        : value;
  const unframed = (body: string | undefined): string => {
    const parsed = JSON.parse(body ?? "{}") as Record<string, unknown>;
    delete parsed.stream;
    delete parsed.stream_options;
    return JSON.stringify(sortedDeep(parsed));
  };
  const options = {
    input: { text: "add 2 and 3" },
    tools: { add },
    maxSteps: 3,
  };
  const generateServer = await startScriptedChatServer(TOOL_SCRIPT);
  let generateBody: string | undefined;
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: generateServer.baseURL },
      },
    });
    await neurolink.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      ...options,
    });
    generateBody = generateServer.getAllRequestBodies()[0];
  } finally {
    await generateServer.close();
  }
  const streamServer = await startScriptedStreamingChatServer(TOOL_SCRIPT);
  let streamBody: string | undefined;
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: streamServer.baseURL },
      },
    });
    const result = await neurolink.stream({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      ...options,
    });
    for await (const _chunk of result.stream) {
      // drain
    }
    streamBody = streamServer.getAllRequestBodies()[0];
  } finally {
    await streamServer.close();
  }
  const generateParsed = JSON.parse(generateBody ?? "{}") as Record<
    string,
    unknown
  >;
  assert(
    generateParsed.tool_choice === "auto",
    "generate() does not send tool_choice auto with tools declared",
  );
  if (unframed(generateBody) !== unframed(streamBody)) {
    console.log("generate body:", unframed(generateBody));
    console.log("stream body:  ", unframed(streamBody));
  }
  assert(
    unframed(generateBody) === unframed(streamBody),
    "generate() and stream() sent different request bodies",
  );
});

await test("switch on, provider given as a callback: generate keeps today's path", async () => {
  // The callback is resolved inside generate(); the collect check must not
  // try to look it up as a provider name first.
  const server = await startScriptedChatServer([
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore: true,
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await neurolink.generate({
      provider: async () => "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
    } as Parameters<typeof neurolink.generate>[0]);
    assert(result.content === "pong", "wrong content");
    assert(tookGeneratePath(result), "a callback provider left today's path");
  } finally {
    await server.close();
  }
});

await test("the collect path covers every provider on the openai-chat wire", async () => {
  // OpenAI and a catalog provider (deepseek) both run on the Chat
  // Completions base; their descriptors say so (wire: "openai-chat"), and
  // that, not a list in code, is what lets runCore answer them.
  for (const [provider, credentials] of [
    [
      "openai",
      (url: string) => ({ openai: { apiKey: "sk-mock", baseURL: url } }),
    ],
    [
      "deepseek",
      (url: string) => ({ deepseek: { apiKey: "mock", baseURL: url } }),
    ],
  ] as const) {
    const server = await startScriptedStreamingChatServer([
      chatCompletion({ content: "pong" }),
    ]);
    try {
      const neurolink = new NeuroLink({
        conversationMemory: { enabled: false },
        runCore: true,
        credentials: credentials(server.baseURL),
      });
      const result = await neurolink.generate({
        provider,
        model: MODEL,
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "ping" },
      });
      assert(result.content === "pong", `${provider}: wrong content`);
      assert(!tookGeneratePath(result), `${provider}: left the collect path`);
    } finally {
      await server.close();
    }
  }
});

await test("run(): a schema re-ask yields the object and counts its tokens", async () => {
  // First reply is prose the schema rejects; the stream path re-asks once.
  const server = await startScriptedChatServer([
    chatCompletion({ content: "It is Paris." }),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const events: RunEvent[] = [];
    for await (const event of neurolink.run({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "capital of France" },
      disableTools: true,
      schema: z.object({ city: z.string() }),
    })) {
      events.push(event);
    }
    const object = events.find((event) => event.type === "object");
    const usage = events.find((event) => event.type === "usage");
    assert(
      object?.type === "object" &&
        (object.value as { city?: string }).city === "Paris",
      "no object event from the re-ask",
    );
    assert(
      usage?.type === "usage" && usage.usage.total === 4,
      "re-ask tokens missing from usage",
    );
  } finally {
    await server.close();
  }
});

await test("switch on, middleware configured: generate keeps today's path", async () => {
  // A multi-step answer is taken from the loop, before middleware would
  // filter it, so an instance with middleware never takes the collect path.
  const server = await startScriptedChatServer([
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore: true,
      middleware: { preset: "default" },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await neurolink.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "ping" },
      disableTools: true,
    });
    assert(tookGeneratePath(result), "a middleware instance left today's path");
  } finally {
    await server.close();
  }
});

await test("switch on, conversation memory: generate keeps today's path", async () => {
  // The stream path would store every step's text as the assistant turn;
  // the generate path stores only the final answer.
  const server = await startScriptedChatServer([
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: true },
      runCore: true,
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await neurolink.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "ping" },
      disableTools: true,
      context: { sessionId: "run-core-memory", userId: "run-core" },
    });
    assert(tookGeneratePath(result), "a memory instance left today's path");
  } finally {
    await server.close();
  }
});

await test("switch on, providerFallback configured: generate keeps today's path", async () => {
  // Only the generate path consults the fallback callback on a failure.
  const server = await startScriptedChatServer([
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore: true,
      providerFallback: async () => null,
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await neurolink.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "ping" },
      disableTools: true,
    });
    assert(tookGeneratePath(result), "a fallback instance left today's path");
  } finally {
    await server.close();
  }
});

await test("switch on, model pool configured: generate keeps today's path", async () => {
  // The generate path fails over between pool members; the stream path
  // rethrows a mid-stream failure. Which path ran is read off the wire:
  // only the collect path sends a streaming request.
  const server = await startScriptedChatServer([
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore: true,
      modelPool: {
        members: [{ provider: "openai-compatible", model: MODEL }],
      },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    await neurolink.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "ping" },
      disableTools: true,
    });
    assert(server.wasCalled(), "no request reached the server");
    const sent = JSON.parse(server.getLastRequestBody() ?? "{}") as {
      stream?: boolean;
    };
    assert(sent.stream !== true, "a pool instance left today's path");
  } finally {
    await server.close();
  }
});

await test("switch on, prompt over the context budget: today's path windows it", async () => {
  // About 1.6M characters is far over any default context window. The
  // generate path windows the prompt; the collect path would send it whole.
  const huge = "lorem ipsum ".repeat(140_000);
  const server = await startScriptedChatServer([
    chatCompletion({ content: "ok" }),
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore: true,
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await neurolink.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: huge },
      disableTools: true,
    });
    assert(tookGeneratePath(result), "an oversized prompt left today's path");
    assert(server.wasCalled(), "no request reached the server");
    const sent = server.getLastRequestBody() ?? "";
    assert(sent.length < huge.length, "the prompt was not windowed");
  } finally {
    await server.close();
  }
});

await test("run(): events arrive in order and close with finish", async () => {
  const server = await startScriptedChatServer(TOOL_SCRIPT);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const events: RunEvent[] = [];
    for await (const event of neurolink.run({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add },
    })) {
      events.push(event);
    }
    const types = events.map((event) => event.type);
    assert(types[0] === "start", "first event is not start");
    assert(types.at(-1) === "finish", "last event is not finish");
    assert(types.includes("text"), "no text event");
    const callAt = types.indexOf("tool-call");
    const resultAt = types.indexOf("tool-result");
    assert(callAt >= 0 && resultAt >= 0, "a tool event is missing");
    assert(callAt < resultAt, "tool result before its call");
    assert(types.includes("usage"), "no usage event");
    const finish = events.at(-1);
    assert(
      finish?.type === "finish" && finish.stepsUsed === 2,
      "finish event lacks the step count",
    );
  } finally {
    await server.close();
  }
});

await test("run(): a failed call ends with an error event, not a throw", async () => {
  const server = await startScriptedChatServer([
    { status: 400, body: { error: { message: "bad request" } } },
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const types: string[] = [];
    for await (const event of neurolink.run({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "hi" },
      disableTools: true,
    })) {
      types.push(event.type);
    }
    assert(types.includes("error"), "no error event for a failed call");
    assert(!types.includes("finish"), "a failed run also reported finish");
  } finally {
    await server.close();
  }
});

await test("switch on, unsupported option: generate keeps today's path", async () => {
  // enableAnalytics is outside the options the collect path covers, so the
  // request must take the generate path, which returns analytics.
  const result = await generateWith(
    true,
    [chatCompletion({ content: "pong" })],
    {
      input: { text: "ping" },
      disableTools: true,
      enableAnalytics: true,
    },
  );
  assert(result.analytics !== undefined, "request left today's path");
});

await runSuite();
