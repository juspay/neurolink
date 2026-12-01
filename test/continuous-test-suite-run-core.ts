/**
 * The single core: `NeuroLink.run()` events, and `generate()` on the Chat
 * Completions providers built by collecting their stream engine's events.
 * Comparisons with the native generate loop read its recorded answers (see
 * nativeOracle below).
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
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AIProviderFactory, NeuroLink, logger, tool } from "../dist/index.js";
import type { GenerateResult, RunEvent } from "../dist/index.js";
import { z } from "zod";

assertDistFresh();

const suite = defineSuite("Run core (step 1)", {
  offline: true,
  perTestTimeoutMs: 60_000,
});
const { runSuite } = suite;

/**
 * The native generate loop's answers, recorded.
 *
 * Every case below used to run the same request twice, through the native
 * generate loop and through the stream engine, and require the same result
 * and the same requests. The Chat Completions providers no longer have a
 * native generate loop, so the native side of each comparison is read from
 * a recording of that loop, made on the commit that still had it. Comparing
 * the engine against itself would pass whatever it did.
 *
 * `RUN_CORE_GOLDEN=record` re-records, and only makes sense on a build that
 * still has the native loop: on any later build it would record the engine
 * and turn every comparison into a tautology.
 */
const GOLDEN_PATH = fileURLToPath(
  new URL("./fixtures/run-core-native-golden.json", import.meta.url),
);
const RECORDING = process.env.RUN_CORE_GOLDEN === "record";
const golden: Record<string, unknown> = RECORDING
  ? {}
  : (JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>);
// Each test's oracle key: its name and call order, held in the test's own
// async scope. A test the harness timed out can keep running after the next
// test starts; a shared "current test" would then file its lookups under the
// next test's name.
const oracleScope = new AsyncLocalStorage<{ name: string; calls: number }>();
// Set when a record-mode native answer was in fact the stream engine's: on a
// build without the native loop, recording would store the engine's own
// answers as the native side and the comparisons would test nothing.
let recordedFromStreamEngine = false;

/**
 * The native side of one comparison: run and recorded in record mode, read
 * back otherwise. Keyed by test name and call order within the test.
 */
async function nativeOracle<T>(run: () => Promise<T>): Promise<T> {
  const scope = oracleScope.getStore();
  if (scope === undefined) {
    throw new Error("a native answer was asked for outside a test");
  }
  const index = scope.calls++;
  const key = `${scope.name}#${index}`;
  if (RECORDING) {
    const value = await run();
    if (
      value !== null &&
      typeof value === "object" &&
      answeredByStreamEngine.get(value) === true
    ) {
      recordedFromStreamEngine = true;
    }
    golden[key] = JSON.parse(JSON.stringify(value)) as unknown;
    return value;
  }
  assert(key in golden, `no recorded native answer for ${key}`);
  return structuredClone(golden[key]) as T;
}

const test = (
  name: string,
  fn: Parameters<typeof suite.test>[1],
): Promise<void> =>
  suite.test(name, () => oracleScope.run({ name, calls: 0 }, () => fn()));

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

/**
 * The names of the top-level fields that differ between two comparable()
 * strings. Names only: a value in an assertion message can read as a
 * provider error and turn the failure into a skip (test/CLAUDE.md).
 */
function diffFields(a: string, b: string): string {
  const left = JSON.parse(a) as Record<string, unknown>;
  const right = JSON.parse(b) as Record<string, unknown>;
  return Object.keys({ ...left, ...right })
    .filter((k) => JSON.stringify(left[k]) !== JSON.stringify(right[k]))
    .join(", ");
}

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
 * Which engine answered a generate() call. Both run inside the same generate
 * pipeline now, so the result itself is the same shape either way; the
 * provider logs one debug line when its stream engine answers, and every
 * generate() call here records whether that line was logged inside its own
 * async context (so calls run side by side cannot see each other's).
 */
const engineScope = new AsyncLocalStorage<{ streamEngine: boolean }>();
const answeredByStreamEngine = new WeakMap<object, boolean>();
{
  const debug = logger.debug.bind(logger);
  logger.debug = ((message: string, ...rest: unknown[]) => {
    if (
      typeof message === "string" &&
      message.includes("generate() answered by the stream engine")
    ) {
      const scope = engineScope.getStore();
      if (scope) {
        scope.streamEngine = true;
      }
    }
    return debug(message, ...(rest as []));
  }) as typeof logger.debug;
  const generate = NeuroLink.prototype.generate;
  NeuroLink.prototype.generate = async function (
    this: NeuroLink,
    ...args: Parameters<NeuroLink["generate"]>
  ) {
    const scope = { streamEngine: false };
    const result = await engineScope.run(scope, () =>
      generate.apply(this, args),
    );
    if (result && typeof result === "object") {
      answeredByStreamEngine.set(result, scope.streamEngine);
    }
    return result;
  } as NeuroLink["generate"];
}
const tookGeneratePath = (result: GenerateResult): boolean =>
  answeredByStreamEngine.get(result) !== true;

/**
 * Whether the stream engine answered: the head's switch routing. Recording
 * runs on the merge base, whose routing differs (it left some options, such
 * as a schema, on the native path, and never logs the engine line), so a
 * recording run does not check routing at all; the native answers it records
 * are what the comparisons need.
 */
const answeredByEngine = (result: GenerateResult): boolean =>
  RECORDING || answeredByStreamEngine.get(result) === true;

/**
 * One generate() against a fresh server running `script`. `streamingServer`
 * swaps in the server that answers every request as SSE; generate() sends
 * non-streaming requests on both paths, so its cases use the JSON server.
 */
async function generateWith(
  runCore: boolean,
  script: ReadonlyArray<ScriptedReply>,
  options: Record<string, unknown>,
  streamingServer = false,
): Promise<GenerateResult> {
  return runCore
    ? generateOnce(true, script, options, streamingServer)
    : nativeOracle(() => generateOnce(false, script, options));
}

async function generateOnce(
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
  assert(answeredByEngine(result), "the switch did not take the collect path");
});

await test("default: the stream engine answers generate() with no switch, and runCore: false is ignored", async () => {
  // A head-only assertion: a build that can record the native loop honours
  // runCore: false, so recording skips it rather than fail the recording.
  if (RECORDING) {
    return;
  }
  const previous = process.env.NEUROLINK_RUN_CORE;
  process.env.NEUROLINK_RUN_CORE = "0";
  try {
    for (const config of [{}, { runCore: false }]) {
      const server = await startScriptedChatServer(TOOL_SCRIPT);
      try {
        const neurolink = new NeuroLink({
          conversationMemory: { enabled: false },
          credentials: {
            openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
          },
          ...config,
        });
        const result = await neurolink.generate({
          provider: "openai-compatible",
          model: MODEL,
          disableInternalFallback: true,
          input: { text: "add 2 and 3" },
          tools: { add },
        });
        assert(
          answeredByEngine(result),
          "generate() did not go through the stream engine",
        );
        assert(result.content === "5", "the tool turn did not answer");
        assert(server.getAllRequestBodies().length === 2, "not two requests");
      } finally {
        await server.close();
      }
    }
  } finally {
    if (previous === undefined) {
      delete process.env.NEUROLINK_RUN_CORE;
    } else {
      process.env.NEUROLINK_RUN_CORE = previous;
    }
  }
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

/**
 * A schema request through both paths: the same result fields and the same
 * requests, in order, with the switch on answered by collecting run().
 * Bodies are compared without the fields that only say how a reply is
 * framed, keys sorted at every depth.
 */
async function schemaBothWays(
  script: ReadonlyArray<ScriptedReply>,
  options: Record<string, unknown>,
  /**
   * Intentional departures from the native recording: request index → the
   * fields the native loop sent that the stream engine deliberately leaves
   * out. The native side keeps its recording; each listed field must be in it
   * and is then compared as absent.
   */
  nativeFieldsDropped: Record<number, string[]> = {},
): Promise<{
  today: GenerateResult;
  collected: GenerateResult;
  requests: number;
}> {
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
  const unframed = (body: string): string => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    delete parsed.stream;
    delete parsed.stream_options;
    return JSON.stringify(sortedDeep(parsed));
  };
  const once = async (
    runCore: boolean,
  ): Promise<{ result: GenerateResult; bodies: string[] }> => {
    const server = await startScriptedChatServer(script);
    try {
      const neurolink = new NeuroLink({
        conversationMemory: { enabled: false },
        runCore,
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
          openai: { apiKey: "mock", baseURL: server.baseURL },
        },
      });
      const result = await neurolink.generate({
        provider: "openai-compatible",
        model: MODEL,
        disableInternalFallback: true,
        ...options,
      });
      return { result, bodies: server.getAllRequestBodies().map(unframed) };
    } finally {
      await server.close();
    }
  };
  const today = await nativeOracle(() => once(false));
  const collected = await once(true);
  assert(tookGeneratePath(today.result), "runCore off left the generate path");
  assert(
    answeredByEngine(collected.result),
    "the switch did not take the collect path for a schema request",
  );
  const differing = diffFields(
    comparable(today.result),
    comparable(collected.result),
  );
  assert(
    differing === "",
    `generate() with runCore on differs from the generate path in: ${differing}`,
  );
  assert(
    today.bodies.length === collected.bodies.length,
    "the two paths sent a different number of requests",
  );
  const expectedBodies = today.bodies.map((body, index) => {
    const dropped = nativeFieldsDropped[index];
    if (!dropped) {
      return body;
    }
    const parsed = JSON.parse(body) as Record<string, unknown>;
    for (const field of dropped) {
      assert(
        field in parsed,
        `the native recording's request ${index} has no ${field} to drop`,
      );
      delete parsed[field];
    }
    return JSON.stringify(sortedDeep(parsed));
  });
  assert(
    JSON.stringify(expectedBodies) === JSON.stringify(collected.bodies),
    "the two paths sent different requests",
  );
  return {
    today: today.result,
    collected: collected.result,
    requests: collected.bodies.length,
  };
}

const CITY = z.object({ city: z.string() });
const CITY_COUNTRY = z.object({ city: z.string(), country: z.string() });

await test("schema: a valid answer gives the same object on both paths", async () => {
  const { collected, requests } = await schemaBothWays(
    [chatCompletion({ content: '{"city":"Paris"}' })],
    { input: { text: "capital of France" }, disableTools: true, schema: CITY },
  );
  assert(requests === 1, "a valid answer sent more than one request");
  const data = collected.structuredData as { city?: string } | undefined;
  assert(data?.city === "Paris", "structuredData was not parsed");
  assert(
    collected.jsonRepaired === undefined &&
      collected.jsonTruncated === undefined,
    "a clean answer was flagged as repaired or truncated",
  );
});

await test("schema: prose around the JSON is normalized to the JSON on both paths", async () => {
  const { collected, requests } = await schemaBothWays(
    [chatCompletion({ content: 'Sure! {"city":"Paris"} Hope that helps.' })],
    { input: { text: "capital of France" }, disableTools: true, schema: CITY },
  );
  assert(requests === 1, "a recoverable answer was re-asked");
  assert(
    collected.content === '{"city":"Paris"}',
    "content was not normalized to the recovered JSON",
  );
});

await test("schema: a truncated answer yields the partial object and both flags on both paths", async () => {
  const { collected, requests } = await schemaBothWays(
    [chatCompletion({ content: '{"city":"Par', finishReason: "length" })],
    {
      input: { text: "capital of France" },
      disableTools: true,
      schema: CITY,
      maxTokens: 8,
    },
  );
  assert(requests === 1, "a schema-valid partial object was re-asked");
  assert(
    collected.jsonRepaired === true && collected.jsonTruncated === true,
    "a truncated answer was not flagged as repaired and truncated",
  );
  assert(
    (collected.structuredData as { city?: string } | undefined)?.city === "Par",
    "the partial object was not recovered",
  );
  assert(collected.finishReason === "length", "finish reason was not length");
});

await test("schema: a truncated answer missing a field is retried with the schema in the prompt on both paths", async () => {
  const { collected, requests } = await schemaBothWays(
    [
      chatCompletion({
        content: '{"city":"Paris","coun',
        finishReason: "length",
      }),
    ],
    {
      input: { text: "capital of France" },
      disableTools: true,
      schema: CITY_COUNTRY,
      maxTokens: 8,
    },
  );
  assert(requests === 2, "the off-schema answer was not retried once");
  assert(
    collected.jsonTruncated === true,
    "the truncated retry was not flagged as truncated",
  );
  assert(collected.usage?.total === 4, "the retry's tokens were not counted");
});

await test("schema: a scalar root under an object schema leaves structuredData unset on both paths", async () => {
  const { collected, requests } = await schemaBothWays(
    [chatCompletion({ content: '"Paris"' })],
    { input: { text: "capital of France" }, disableTools: true, schema: CITY },
  );
  assert(requests === 2, "the scalar answer was not retried once");
  assert(
    collected.structuredData === undefined,
    "a scalar the schema rejects was published as structuredData",
  );
  assert(collected.content === '"Paris"', "the raw answer was not kept");
});

await test("stream(): a null answer the schema accepts is published without a second request", async () => {
  const server = await startScriptedStreamingChatServer([
    chatCompletion({ content: "null" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-null-root",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "answer with null" },
      schema: z.null(),
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    for await (const _chunk of result.stream) {
      // drain
    }
    const data = (result.metadata as Record<string, unknown> | undefined)
      ?.structuredData;
    assert(data === null, "a null answer the schema accepts was dropped");
    assert(
      server.requestCount() === 1,
      "a schema-accepted null answer was asked for again",
    );
  } finally {
    await server.close();
  }
});

await test("schema: prose without tools is replaced by the retry's answer on both paths", async () => {
  const { collected, requests } = await schemaBothWays(
    [
      chatCompletion({ content: "It is Paris." }),
      chatCompletion({ content: '{"city":"Paris"}' }),
    ],
    { input: { text: "capital of France" }, disableTools: true, schema: CITY },
  );
  assert(requests === 2, "the prose answer was not retried once");
  assert(
    collected.content === '{"city":"Paris"}',
    "the retry's answer did not replace the prose",
  );
  assert(collected.usage?.total === 4, "the retry's tokens were not counted");
});

await test("schema: a tool turn's prose answer is replaced by the tool-free re-ask on both paths", async () => {
  const { collected, requests } = await schemaBothWays(
    [
      TOOL_SCRIPT[0],
      chatCompletion({ content: "The city is Paris." }),
      chatCompletion({ content: '{"city":"Paris"}' }),
    ],
    {
      input: { text: "add 2 and 3, then name the city" },
      tools: { add },
      schema: CITY,
    },
  );
  assert(requests === 3, "the tool turn was not re-asked once");
  assert(
    collected.content === '{"city":"Paris"}',
    "the re-ask's answer did not replace the prose",
  );
  assert(collected.stepsUsed === 2, "the re-ask was counted as a tool step");
  assert(collected.usage?.total === 6, "the re-ask's tokens were not counted");
});

await test("schema: a re-ask that stays off-schema keeps the tool turn's answer on both paths", async () => {
  const { collected, requests } = await schemaBothWays(
    [
      TOOL_SCRIPT[0],
      chatCompletion({ content: "The city is Paris." }),
      chatCompletion({ content: "Paris, again in words." }),
    ],
    {
      input: { text: "add 2 and 3, then name the city" },
      tools: { add },
      schema: CITY,
    },
  );
  // The native re-ask, then the one with the schema spelled into the prompt.
  assert(requests === 4, "the off-schema re-ask was not retried in the prompt");
  assert(
    collected.content === "The city is Paris.",
    "a failed re-ask replaced the tool turn's answer",
  );
  assert(collected.usage?.total === 8, "the re-asks' tokens were not counted");
});

await test("schema: with tools and response_format both sent (OpenAI), an off-schema answer reruns the turn with the schema in the prompt on both paths", async () => {
  const { collected, requests } = await schemaBothWays(
    [
      TOOL_SCRIPT[0],
      chatCompletion({ content: "The city is Paris." }),
      chatCompletion({ content: '{"city":"Paris"}' }),
    ],
    {
      provider: "openai",
      input: { text: "add 2 and 3, then name the city" },
      tools: { add },
      schema: CITY,
    },
    // The native loop reran the turn with its tools; the engine reruns it
    // without them, so the tool that already ran cannot run again.
    { 2: ["tools", "tool_choice"] },
  );
  assert(requests === 3, "the off-schema answer was not rerun once");
  assert(
    collected.content === '{"city":"Paris"}',
    "the rerun's answer did not replace the prose",
  );
  assert(
    (collected.toolsUsed ?? []).includes("add"),
    "the tool the first run called is missing from toolsUsed",
  );
});

await test("run(): a schema turn's object event carries the parsed answer", async () => {
  // run() answers on the stream wire: the object is parsed from the streamed
  // answer, repaired the same way, with no repaired / truncated flags (those
  // are generate() result fields), and the streamed text is not replaced.
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"city":"Par', finishReason: "length" }),
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    let text = "";
    let object: unknown;
    for await (const event of neurolink.run({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "capital of France" },
      disableTools: true,
      schema: CITY,
      maxTokens: 8,
    })) {
      if (event.type === "text") {
        text += event.delta;
      }
      if (event.type === "object") {
        object = event.value;
      }
    }
    assert(text === '{"city":"Par', "run() replaced the streamed text");
    assert(
      (object as { city?: string } | undefined)?.city === "Par",
      "run()'s object event did not carry the repaired partial object",
    );
  } finally {
    await server.close();
  }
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
  const collected = await generateWith(true, [reply], options);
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
  const collected = await generateWith(true, [reply], options);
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
  const collected = await generateWith(true, script, options);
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
    // generate() keeps its non-streaming wire on the collect path too.
    const server = await startScriptedChatServer([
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
      assert(answeredByEngine(result), `${provider}: left the collect path`);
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
    assert(
      types.indexOf("finish") === types.length - 1,
      "an event follows the first finish",
    );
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
    // The first error ends the run: nothing (text included) follows it, and
    // no second error is reported after more events.
    assert(
      types.indexOf("error") === types.length - 1,
      "an event followed the first error",
    );
    assert(!types.includes("finish"), "a failed run also reported finish");
  } finally {
    await server.close();
  }
});

/**
 * Whether generate() failed on an upstream error body. The engine's error is
 * classified as every provider failure on generate() is (a ProviderError),
 * so the reading is its message, here or on the pipeline error's cause.
 */
function rejectedAsErrorBody(error: unknown): boolean {
  const said = (value: unknown): boolean =>
    value instanceof Error &&
    value.message.includes("Upstream answered with an error body");
  return said(error) || said((error as { cause?: unknown } | undefined)?.cause);
}

/**
 * Stage E: the switch is read inside the provider's own generate(), so the
 * whole generate pipeline runs around the stream engine. Each case runs the
 * same turns with the switch off and on against servers scripted alike, and
 * requires the same results, the same requests, and the stream engine
 * answering every call with the switch on.
 */
async function pipelineBothWays(args: {
  script: ReadonlyArray<ScriptedReply>;
  config?: Record<string, unknown>;
  turns: ReadonlyArray<Record<string, unknown>>;
}): Promise<{
  today: { results: GenerateResult[]; bodies: string[] };
  collected: { results: GenerateResult[]; bodies: string[] };
}> {
  const once = async (
    runCore: boolean,
  ): Promise<{ results: GenerateResult[]; bodies: string[] }> => {
    const server = await startScriptedChatServer(args.script);
    try {
      const neurolink = new NeuroLink({
        conversationMemory: { enabled: false },
        runCore,
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
        ...args.config,
      });
      const results: GenerateResult[] = [];
      for (const turn of args.turns) {
        results.push(
          await neurolink.generate({
            provider: "openai-compatible",
            model: MODEL,
            disableInternalFallback: true,
            ...turn,
          } as Parameters<typeof neurolink.generate>[0]),
        );
      }
      const unframed = (body: string): string => {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        delete parsed.stream;
        delete parsed.stream_options;
        return JSON.stringify(parsed);
      };
      return {
        results,
        bodies: server.getAllRequestBodies().map(unframed),
      };
    } finally {
      await server.close();
    }
  };
  const today = await nativeOracle(() => once(false));
  const collected = await once(true);
  for (const [index, result] of today.results.entries()) {
    assert(
      tookGeneratePath(result),
      `turn ${index}: switch off left the native loop`,
    );
    const other = collected.results[index];
    assert(other !== undefined, `turn ${index}: missing with the switch on`);
    assert(
      answeredByEngine(other),
      `turn ${index}: the stream engine did not answer with the switch on`,
    );
    const differing = diffFields(comparable(result), comparable(other));
    assert(
      differing === "",
      `turn ${index}: the switch changed the result in: ${differing}`,
    );
  }
  assert(
    today.bodies.length === collected.bodies.length,
    "the switch changed the number of requests",
  );
  assert(
    JSON.stringify(today.bodies) === JSON.stringify(collected.bodies),
    "the switch changed what was sent",
  );
  return { today, collected };
}

await test("switch on, per-call timeout: the stream engine answers inside the pipeline", async () => {
  await pipelineBothWays({
    script: [chatCompletion({ content: "pong" })],
    turns: [{ input: { text: "ping" }, disableTools: true, timeout: 30_000 }],
  });
});

await test("switch on, provider given as a callback: the stream engine answers", async () => {
  // The callback is resolved by the pipeline before the provider runs.
  const { collected } = await pipelineBothWays({
    script: [chatCompletion({ content: "pong" })],
    turns: [
      {
        provider: async () => "openai-compatible",
        input: { text: "ping" },
        disableTools: true,
      },
    ],
  });
  assert(collected.results[0]?.content === "pong", "wrong content");
});

await test("switch on, middleware preset: the same middleware runs on both engines", async () => {
  await pipelineBothWays({
    script: TOOL_SCRIPT,
    config: { middleware: { preset: "default" } },
    turns: [{ input: { text: "add 2 and 3" }, tools: { add } }],
  });
});

await test("switch on, conversation memory: the second turn sees the first on both engines", async () => {
  const { collected } = await pipelineBothWays({
    script: [
      chatCompletion({ content: "My name is Ada." }),
      chatCompletion({ content: "You are Ada." }),
    ],
    config: { conversationMemory: { enabled: true } },
    turns: [
      {
        input: { text: "Call me Ada." },
        disableTools: true,
        context: { sessionId: "run-core-memory", userId: "run-core" },
      },
      {
        input: { text: "Who am I?" },
        disableTools: true,
        context: { sessionId: "run-core-memory", userId: "run-core" },
      },
    ],
  });
  assert(
    collected.bodies[1]?.includes("My name is Ada.") === true,
    "the second turn did not carry the first turn's answer",
  );
});

await test("switch on, conversation memory with a tool turn: tool steps are stored once", async () => {
  const { today, collected } = await pipelineBothWays({
    script: [...TOOL_SCRIPT, chatCompletion({ content: "It was 5." })],
    config: { conversationMemory: { enabled: true } },
    turns: [
      {
        input: { text: "add 2 and 3" },
        tools: { add },
        context: { sessionId: "run-core-tools", userId: "run-core" },
      },
      {
        input: { text: "what was it?" },
        tools: { add },
        context: { sessionId: "run-core-tools", userId: "run-core" },
      },
    ],
  });
  // Turn 2 replays turn 1's tool step exactly once. Memory stores a tool
  // step as one assistant summary ("[called add → ok]"), not as tool_calls:
  // a step stored twice would replay it twice, one never stored not at all.
  const replayedSteps = (body: string | undefined): number => {
    const messages =
      (
        JSON.parse(body ?? "{}") as {
          messages?: Array<{ role: string; content?: unknown }>;
        }
      ).messages ?? [];
    return messages.filter(
      (m) =>
        m.role === "assistant" &&
        typeof m.content === "string" &&
        m.content.includes("[called add"),
    ).length;
  };
  for (const [name, side] of [
    ["the native loop", today],
    ["the stream engine", collected],
  ] as const) {
    assert(
      replayedSteps(side.bodies.at(-1)) === 1,
      `${name} did not replay the tool step exactly once`,
    );
  }
});

await test("switch on, providerFallback: consulted on a failure, on both engines", async () => {
  // The first request is refused as an unknown model; the callback moves the
  // turn to the scripted model, and the second request answers.
  const calls: string[] = [];
  const { collected } = await pipelineBothWays({
    script: [
      {
        status: 404,
        body: {
          error: {
            message: "The model `missing-model` does not exist",
            type: "invalid_request_error",
            code: "model_not_found",
          },
        },
      },
      chatCompletion({ content: "pong" }),
    ],
    config: {
      providerFallback: async () => {
        calls.push("fallback");
        return { model: MODEL };
      },
    },
    turns: [
      { model: "missing-model", input: { text: "ping" }, disableTools: true },
    ],
  });
  // Once per run: the recorded native run calls it too when recording.
  assert(
    calls.length === (RECORDING ? 2 : 1),
    "the callback ran a different number of times",
  );
  assert(
    collected.results[0]?.content === "pong",
    "the fallback did not answer",
  );
});

await test("switch on, modelChain: the chain moves to its next model on both engines", async () => {
  const fallbacks: string[] = [];
  const { collected } = await pipelineBothWays({
    script: [
      {
        status: 404,
        body: {
          error: {
            message: "The model `missing-model` does not exist",
            type: "invalid_request_error",
            code: "model_not_found",
          },
        },
      },
      chatCompletion({ content: "pong" }),
    ],
    config: { modelChain: ["missing-model", MODEL] },
    turns: [
      { model: "missing-model", input: { text: "ping" }, disableTools: true },
    ],
  });
  void fallbacks;
  assert(collected.results[0]?.content === "pong", "the chain did not answer");
  assert(
    collected.results[0]?.model === MODEL,
    "the chain's next model did not answer",
  );
});

await test("switch on, model pool: the next member answers on both engines", async () => {
  const { collected } = await pipelineBothWays({
    script: [
      {
        status: 404,
        body: {
          error: {
            message: "The model `missing-model` does not exist",
            type: "invalid_request_error",
            code: "model_not_found",
          },
        },
      },
      chatCompletion({ content: "pong" }),
    ],
    config: {
      modelPool: {
        members: [
          { provider: "openai-compatible", model: "missing-model" },
          { provider: "openai-compatible", model: MODEL },
        ],
      },
    },
    turns: [{ input: { text: "ping" }, disableTools: true }],
  });
  assert(collected.results[0]?.content === "pong", "the pool did not answer");
});

await test("switch on, prompt over the context budget: windowed the same on both engines", async () => {
  // About 1.6M characters is far over any default context window; the
  // pipeline windows it before either engine sends it.
  const huge = "lorem ipsum ".repeat(140_000);
  const { collected } = await pipelineBothWays({
    script: [chatCompletion({ content: "ok" })],
    turns: [{ input: { text: huge }, disableTools: true }],
  });
  assert(
    (collected.bodies[0]?.length ?? Infinity) < huge.length,
    "the prompt was not windowed",
  );
});

await test("switch on, enableAnalytics: analytics on both engines", async () => {
  const { today, collected } = await pipelineBothWays({
    script: [chatCompletion({ content: "pong" })],
    turns: [
      { input: { text: "ping" }, disableTools: true, enableAnalytics: true },
    ],
  });
  assert(today.results[0]?.analytics !== undefined, "switch off: no analytics");
  assert(
    collected.results[0]?.analytics !== undefined,
    "switch on: no analytics",
  );
});

/**
 * Runs one request through generate() and through stream() against fresh
 * servers scripted alike, and returns every request body each path sent
 * (minus the stream framing fields, keys sorted) with what each path returned.
 */
async function bothPaths(
  script: ScriptedReply[],
  options: Record<string, unknown>,
): Promise<{
  generateBodies: string[];
  /** When generate() resolved, before its server was closed. */
  generatedAt: number;
  /** When stream() finished draining, before its server was closed. */
  streamedAt: number;
  streamBodies: string[];
  generated: GenerateResult;
  streamedText: string;
  streamedExecutions: unknown[];
  streamedToolsUsed: string[];
  structuredData: unknown;
}> {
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
  const unframed = (body: string): string => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    delete parsed.stream;
    delete parsed.stream_options;
    return JSON.stringify(sortedDeep(parsed));
  };
  const client = (baseURL: string) =>
    new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openaiCompatible: { apiKey: "mock", baseURL } },
    });
  const request = {
    provider: "openai-compatible",
    model: MODEL,
    disableInternalFallback: true,
    ...options,
  };
  const generateServer = await startScriptedChatServer(script);
  let generated: GenerateResult;
  let generateBodies: string[];
  let generatedAt: number;
  try {
    generated = (await client(generateServer.baseURL).generate(
      request as Parameters<NeuroLink["generate"]>[0],
    )) as GenerateResult;
    generatedAt = Date.now();
    generateBodies = generateServer.getAllRequestBodies().map(unframed);
  } finally {
    await generateServer.close();
  }
  const streamServer = await startScriptedChatServer(script);
  let streamedText = "";
  let streamedExecutions: unknown[];
  let streamedToolsUsed: string[];
  let structuredData: unknown;
  let streamBodies: string[];
  let streamedAt: number;
  try {
    const result = await client(streamServer.baseURL).stream(
      request as Parameters<NeuroLink["stream"]>[0],
    );
    for await (const chunk of result.stream) {
      if (
        chunk &&
        typeof chunk === "object" &&
        "content" in chunk &&
        typeof chunk.content === "string"
      ) {
        streamedText += chunk.content;
      }
    }
    streamedAt = Date.now();
    streamedExecutions = (result.toolExecutions ?? []) as unknown[];
    streamedToolsUsed = [...(result.toolsUsed ?? [])];
    structuredData = (result.metadata as Record<string, unknown> | undefined)
      ?.structuredData;
    streamBodies = streamServer.getAllRequestBodies().map(unframed);
  } finally {
    await streamServer.close();
  }
  return {
    generateBodies,
    generatedAt,
    streamedAt,
    streamBodies,
    generated,
    streamedText,
    streamedExecutions,
    streamedToolsUsed,
    structuredData,
  };
}

await test("stream(): toolTimeoutMs caps a wedged tool, as on generate()", async () => {
  // When each surface's call to the tool began: generate() runs first, then
  // stream(), so each surface's wait is measured on its own.
  const toolStarts: number[] = [];
  const slow = tool({
    description: "Never returns in time.",
    inputSchema: z.object({ x: z.string() }),
    execute: async () => {
      toolStarts.push(Date.now());
      return new Promise((resolve) =>
        setTimeout(() => resolve({ late: true }), 3000),
      );
    },
  });
  const run = await bothPaths(
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "slow", arguments: '{"x":"y"}' },
          },
        ],
      }),
      chatCompletion({ content: "timed out" }),
    ],
    { input: { text: "run slow" }, tools: { slow }, toolTimeoutMs: 300 },
  );
  assert(toolStarts.length === 2, "the tool did not run once per surface");
  // Each surface is bounded on its own, well below the tool's 3 s and with
  // margin above the 300 ms deadline: generate() from its tool call to the
  // moment it resolved, stream() from its tool call to the moment it
  // drained, each before its fixture server was closed.
  assert(
    run.generatedAt - toolStarts[0] < 2000,
    "generate() waited for the wedged tool",
  );
  assert(
    run.streamedAt - toolStarts[1] < 2000,
    "stream() waited for the wedged tool",
  );
  const execution = run.streamedExecutions[0] as
    | { output?: { error?: string } }
    | undefined;
  assert(
    typeof execution?.output?.error === "string" &&
      execution.output.error.includes("timed out"),
    "stream() did not record the tool as timed out",
  );
  assert(
    JSON.stringify(run.generateBodies) === JSON.stringify(run.streamBodies),
    "generate() and stream() sent different requests around a timed-out tool",
  );
});

await test("stream(): an empty tool_calls finish is re-asked with tool_choice none, as on generate()", async () => {
  const run = await bothPaths(
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [],
      }),
      chatCompletion({ content: "answer" }),
    ],
    { input: { text: "answer me" }, tools: { add } },
  );
  assert(
    run.generated.content === "answer",
    "generate() lost the re-ask answer",
  );
  assert(
    run.streamedText === "answer",
    "stream() did not re-ask the empty finish",
  );
  assert(
    run.streamBodies.length === 2 &&
      (JSON.parse(run.streamBodies[1]) as Record<string, unknown>)
        .tool_choice === "none",
    "stream()'s re-ask is not a tool_choice none request",
  );
  assert(
    JSON.stringify(run.generateBodies) === JSON.stringify(run.streamBodies),
    "generate() and stream() sent different re-ask requests",
  );
});

await test("stream(): an empty tool_calls finish whose middleware supplied an answer is not re-asked", async () => {
  // The provider ends on tool_calls with neither a call nor text, but the
  // step's wrapStream hands the caller its own answer before the finish. The
  // caller already has an answer, so no tools-off re-ask goes out.
  let supplied = false;
  const answering = {
    specificationVersion: "v3" as const,
    metadata: { id: "answer-empty", name: "Answer empty" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      const inner = await doStream();
      return {
        ...inner,
        stream: inner.stream.pipeThrough(
          new TransformStream<unknown, unknown>({
            transform(part, controller) {
              if ((part as { type?: unknown }).type === "finish") {
                supplied = true;
                controller.enqueue({ type: "text-start", id: "m" });
                controller.enqueue({
                  type: "text-delta",
                  id: "m",
                  delta: "I cannot complete that request.",
                });
                controller.enqueue({ type: "text-end", id: "m" });
              }
              controller.enqueue(part);
            },
          }),
        ),
      };
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [],
    }),
    chatCompletion({ content: "a second answer" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-answer-empty",
      disableInternalFallback: true,
      input: { text: "answer me" },
      tools: { add },
      middleware: {
        middleware: [answering],
        enabledMiddleware: ["answer-empty"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    let text = "";
    for await (const chunk of result.stream) {
      if (chunk && typeof chunk === "object" && "content" in chunk) {
        text += String(chunk.content ?? "");
      }
    }
    assert(supplied, "the middleware never supplied its answer");
    assert(
      text === "I cannot complete that request.",
      "the caller did not get exactly the middleware's answer",
    );
    assert(
      server.getAllRequestBodies().length === 1,
      "a re-ask went out after the middleware supplied an answer",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a rejected response_format falls back to the schema in the system prompt, as on generate()", async () => {
  const run = await bothPaths(
    [
      {
        status: 400,
        body: {
          error: {
            message:
              "This model does not support the response_format parameter",
            type: "invalid_request_error",
          },
        },
      },
      chatCompletion({ content: '{"city":"Paris"}' }),
    ],
    {
      input: { text: "capital of France" },
      schema: z.object({ city: z.string() }),
      disableTools: true,
    },
  );
  assert(
    (run.structuredData as { city?: string } | undefined)?.city === "Paris",
    "stream() did not recover the object after the rejection",
  );
  // The rejection is only meaningful if the first request really carried the
  // format: the fixture rejects whatever it is sent.
  const first = JSON.parse(run.streamBodies[0] ?? "{}") as {
    response_format?: { type?: string };
  };
  assert(
    first.response_format?.type === "json_schema" ||
      first.response_format?.type === "json_object",
    "stream()'s first request did not send response_format",
  );
  const retry = JSON.parse(run.streamBodies[1] ?? "{}") as Record<
    string,
    unknown
  >;
  assert(
    retry.response_format === undefined,
    "stream()'s retry still sent response_format",
  );
  const retrySystem = (
    (retry.messages ?? []) as Array<{ role?: string; content?: unknown }>
  )
    .filter((m) => m.role === "system")
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");
  assert(
    retrySystem.includes('"city"') && retrySystem.includes('"string"'),
    "stream()'s retry did not spell the schema into a system message",
  );
  assert(
    JSON.stringify(run.generateBodies) === JSON.stringify(run.streamBodies),
    "generate() and stream() sent different fallback requests",
  );
});

await test("toolsUsed counts every attempted call, with one rejection message, on both paths", async () => {
  const run = await bothPaths(
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "nosuch", arguments: "{}" },
          },
        ],
      }),
      chatCompletion({ content: "no such tool" }),
    ],
    { input: { text: "call it" }, tools: { add } },
  );
  assert(
    JSON.stringify(run.generated.toolsUsed) === JSON.stringify(["nosuch"]),
    "generate() did not count the rejected call",
  );
  assert(
    JSON.stringify(run.streamedToolsUsed) === JSON.stringify(["nosuch"]),
    "stream() did not count the rejected call",
  );
  assert(
    run.generated.enhancedWithTools !== true,
    "generate() reported a tool as run when none was",
  );
  assert(
    JSON.stringify(run.generateBodies) === JSON.stringify(run.streamBodies),
    "generate() and stream() sent different rejection results to the model",
  );
  // Exactly one tool message answers call_1, and it carries the rejection.
  const second = JSON.parse(run.streamBodies[1] ?? "{}") as {
    messages?: Array<{
      role: string;
      tool_call_id?: string;
      content?: unknown;
    }>;
  };
  const toolMessages = (second.messages ?? []).filter((m) => m.role === "tool");
  assert(
    toolMessages.length === 1 && toolMessages[0]?.tool_call_id === "call_1",
    "the rejection is not one tool message answering call_1",
  );
  assert(
    typeof toolMessages[0]?.content === "string" &&
      toolMessages[0].content.includes("Tool 'nosuch' is not registered."),
    "the rejection message is not the shared text",
  );
});

/**
 * generate() answered through the stream engine (runCore on) keeps the wire
 * generate() has always sent: non-streaming JSON per step, with the same
 * one-shot recoveries the delegating model's JSON step applies. Each case
 * runs both paths against one script and requires identical request bodies
 * and results. Placed before the oversized-output case, which teaches MODEL a
 * 4,000-token window in the process-wide registry.
 */
await test("generate() on the stream engine sends non-streaming requests with the same 400 recoveries", async () => {
  const cases: Array<{
    name: string;
    script: ScriptedReply[];
    options: Record<string, unknown>;
  }> = [
    {
      name: "text",
      script: [chatCompletion({ content: "pong" })],
      options: { input: { text: "ping" }, disableTools: true },
    },
    {
      name: "tool",
      script: TOOL_SCRIPT,
      options: { input: { text: "add 2 and 3" }, tools: { add } },
    },
    {
      name: "overflow refit",
      script: [
        {
          status: 400,
          body: {
            error: {
              message:
                "This model's maximum context length is 8192 tokens. However, your messages resulted in 1100 tokens. Please reduce the length of the messages.",
              code: "context_length_exceeded",
            },
          },
        },
        chatCompletion({ content: "pong" }),
      ],
      options: { input: { text: "ping" }, disableTools: true, maxTokens: 7000 },
    },
  ];
  for (const c of cases) {
    const run = async (runCore: boolean) => {
      const server = await startScriptedChatServer(c.script);
      try {
        const neurolink = new NeuroLink({
          conversationMemory: { enabled: false },
          runCore,
          credentials: {
            openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
          },
        });
        const result = await neurolink.generate({
          provider: "openai-compatible",
          model: MODEL,
          disableInternalFallback: true,
          ...c.options,
        });
        return { result, bodies: server.getAllRequestBodies() };
      } finally {
        await server.close();
      }
    };
    const today = await nativeOracle(() => run(false));
    // Recording captures the native answers only: the engine checks below
    // describe this build, not the one being recorded.
    if (RECORDING) {
      continue;
    }
    const collected = await run(true);
    assert(
      answeredByEngine(collected.result),
      `${c.name}: runCore did not answer`,
    );
    for (const body of collected.bodies) {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      assert(
        !("stream" in parsed) && !("stream_options" in parsed),
        `${c.name}: runCore sent a streaming request`,
      );
    }
    assert(
      JSON.stringify(collected.bodies) === JSON.stringify(today.bodies),
      `${c.name}: request bodies differ between the paths`,
    );
    assert(
      comparable(collected.result) === comparable(today.result),
      `${c.name}: results differ between the paths: ${diffFields(comparable(today.result), comparable(collected.result))}`,
    );
    if (c.name === "overflow refit") {
      const budgets = collected.bodies.map(
        (b) => (JSON.parse(b) as { max_tokens?: number }).max_tokens,
      );
      assert(
        budgets.length === 2 &&
          budgets[0] === 7000 &&
          typeof budgets[1] === "number" &&
          budgets[1] < 7000,
        "overflow refit: expected two requests, the first at max_tokens 7000 and the retry below it",
      );
    }
  }
});

await test("an oversized newest tool output is previewed on both paths and the turn completes", async () => {
  // About 72 KB of tool output against a 4,000-token window. Before, the
  // guard never touched the newest entries: stream() threw
  // ContextBudgetExceededError and generate() silently restarted the turn
  // without the tool exchange (toolsUsed: []). Now both paths send a
  // 2 KB / 60-line preview of it and finish the turn.
  const big = tool({
    description: "Returns a huge payload.",
    inputSchema: z.object({ x: z.string() }),
    // A marker near the start: a preview keeps it, a placeholder would not.
    execute: async () => ({
      blob: `PREVIEW_MARKER ${"lorem ipsum ".repeat(6000)}`,
    }),
  });
  // Teach the provider a 4,000-token window the way a real backend does: a
  // context-overflow 400 that states the window registers it for the model.
  const teach = await startScriptedChatServer([
    {
      status: 400,
      body: {
        error: {
          message:
            "This model's maximum context length is 4000 tokens. However, your messages resulted in 9000 tokens.",
          type: "invalid_request_error",
          code: "context_length_exceeded",
        },
      },
    },
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: teach.baseURL },
      },
    })
      .generate({
        provider: "openai-compatible",
        model: MODEL,
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "hi" },
      })
      .catch(() => undefined);
  } finally {
    await teach.close();
  }
  // Precondition: the 4,000-token window was learned. A 5,000-token output
  // budget fits the 8,192-token window an earlier case teaches, but not a
  // learned 4,000-token one, which refuses it before sending anything.
  const probe = await startScriptedChatServer([
    chatCompletion({ content: "ok" }),
  ]);
  try {
    let refused = false;
    try {
      await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: probe.baseURL },
        },
      }).generate({
        provider: "openai-compatible",
        model: MODEL,
        disableInternalFallback: true,
        disableTools: true,
        maxTokens: 5000,
        input: { text: "hi" },
      });
    } catch {
      refused = true;
    }
    assert(
      refused && probe.requestCount() === 0,
      "the 4,000-token window was not learned from the overflow error",
    );
  } finally {
    await probe.close();
  }
  {
    const both = await bothPaths(
      [
        chatCompletion({
          content: null,
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "c1",
              type: "function",
              function: { name: "big", arguments: '{"x":"y"}' },
            },
          ],
        }),
        chatCompletion({ content: "summarised" }),
      ],
      { input: { text: "fetch big" }, tools: { big }, maxTokens: 50 },
    );
    assert(both.generated.content === "summarised", "generate did not finish");
    assert(both.streamedText === "summarised", "stream did not finish");
    assert(
      (both.generated.toolsUsed ?? []).includes("big"),
      "generate dropped the tool exchange",
    );
    assert(
      both.generateBodies.length === 2,
      `generate sent ${both.generateBodies.length} requests, expected 2 (no restart)`,
    );
    const toolMessage = (
      JSON.parse(both.generateBodies[1]) as {
        messages: Array<{
          role: string;
          content: unknown;
          tool_call_id?: string;
        }>;
      }
    ).messages.find((m) => m.role === "tool" && m.tool_call_id === "c1");
    assert(
      typeof toolMessage?.content === "string" &&
        toolMessage.content.length > 0,
      "generate sent no tool result for c1",
    );
    const sent =
      typeof toolMessage?.content === "string" ? toolMessage.content : "";
    assert(
      sent.length > 0 && sent.length <= 2048,
      `tool output sent at ${sent.length} chars, expected a preview of at most 2048`,
    );
    assert(
      sent.includes("PREVIEW_MARKER"),
      "the bounded result is a placeholder, not a preview of the output",
    );
    // This instance registers no retrieve_context, so the omission notice
    // must not point the model at it.
    assert(
      sent.includes("bytes omitted") && !sent.includes("retrieve_context"),
      "the preview's omission notice names a tool this request does not declare",
    );
    assert(
      JSON.stringify(both.generateBodies) === JSON.stringify(both.streamBodies),
      "generate and stream sent different requests",
    );
  }
  {
    // Control: a request that declares retrieve_context keeps the default
    // notice, which names it.
    const retrieveContext = tool({
      description: "Reads back an omitted tool output.",
      inputSchema: z.object({ id: z.string() }),
      execute: async () => ({ text: "" }),
    });
    const both = await bothPaths(
      [
        chatCompletion({
          content: null,
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "c1",
              type: "function",
              function: { name: "big", arguments: '{"x":"y"}' },
            },
          ],
        }),
        chatCompletion({ content: "summarised" }),
      ],
      {
        input: { text: "fetch big" },
        tools: { big, retrieve_context: retrieveContext },
        maxTokens: 50,
      },
    );
    const toolMessage = (
      JSON.parse(both.generateBodies[1]) as {
        messages: Array<{
          role: string;
          content: unknown;
          tool_call_id?: string;
        }>;
      }
    ).messages.find((m) => m.role === "tool" && m.tool_call_id === "c1");
    const sent =
      typeof toolMessage?.content === "string" ? toolMessage.content : "";
    assert(
      sent.includes("PREVIEW_MARKER") && sent.includes("retrieve_context"),
      "a request that declares retrieve_context lost the default notice",
    );
  }
});

await test("generate() middleware: a tool output the context guard previewed stays a preview when the middleware edits the prompt", async () => {
  // Runs after the oversized-output case, which teaches MODEL a 4,000-token
  // window, so the ~72 KB tool output below is always previewed. An
  // append-only middleware edit makes the adapter rebuild the request from
  // the middleware's prompt: that prompt must carry the preview the guard
  // put in place, not the full output it reclaimed.
  const big = tool({
    description: "Returns a huge payload.",
    inputSchema: z.object({ x: z.string() }),
    execute: async () => ({
      blob: `PREVIEW_MARKER ${"lorem ipsum ".repeat(6000)}`,
    }),
  });
  const appending = {
    specificationVersion: "v3" as const,
    metadata: { id: "append-system", name: "Append system" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => ({
      ...params,
      prompt: [
        ...params.prompt,
        { role: "system", content: "Answer briefly." },
      ],
    }),
  };
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "c1",
          type: "function",
          function: { name: "big", arguments: '{"x":"y"}' },
        },
      ],
    }),
    chatCompletion({ content: "summarised" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "fetch big" },
      tools: { big },
      maxTokens: 50,
      middleware: {
        middleware: [appending],
        enabledMiddleware: ["append-system"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(result.content === "summarised", "generate did not finish");
    const bodies = server.getAllRequestBodies();
    assert(bodies.length === 2, "expected one request per step");
    const second = JSON.parse(bodies[1]) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    assert(
      second.messages.some(
        (m) => m.role === "system" && m.content === "Answer briefly.",
      ),
      "precondition: the middleware's edit did not reach the request",
    );
    const toolMessage = second.messages.find((m) => m.role === "tool");
    const sent =
      typeof toolMessage?.content === "string" ? toolMessage.content : "";
    assert(
      sent.includes("PREVIEW_MARKER"),
      "the tool result was not sent at all",
    );
    assert(
      sent.length <= 2048,
      "the reclaimed tool output went back in full, not as its preview",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a middleware sees the response format and can clear or keep it", async () => {
  // As on the native generate path, transformParams sees the step's
  // responseFormat and the request is built from what it returns.
  const sendWith = async (clear: boolean) => {
    const seen: string[] = [];
    const middleware = {
      specificationVersion: "v3" as const,
      metadata: { id: "format-probe", name: "Format probe" },
      transformParams: async ({
        params,
      }: {
        params: { responseFormat?: { type: string } };
      }) => {
        seen.push(params.responseFormat?.type ?? "none");
        if (clear) {
          const { responseFormat: _dropped, ...rest } = params;
          return rest;
        }
        return params;
      },
    };
    const server = await startScriptedChatServer([
      chatCompletion({ content: '{"city":"Paris"}' }),
    ]);
    try {
      const sdk = new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      });
      const result = await sdk.generate({
        provider: "openai-compatible",
        model: "scripted-model-format",
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "capital of France as JSON" },
        schema: z.object({ city: z.string() }),
        middleware: {
          middleware: [middleware],
          enabledMiddleware: ["format-probe"],
        },
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
      const bodies = server
        .getAllRequestBodies()
        .map((b) => JSON.parse(b) as Record<string, unknown>);
      return { seen, bodies, result };
    } finally {
      await server.close();
    }
  };
  const kept = await sendWith(false);
  assert(kept.seen[0] === "json", "the middleware was not shown the format");
  assert(
    kept.bodies.length === 1 && kept.bodies[0]?.response_format !== undefined,
    "an untouched format was not sent",
  );
  assert(
    (kept.result.structuredData as { city?: string } | undefined)?.city ===
      "Paris",
    "the answer was not parsed",
  );
  const cleared = await sendWith(true);
  assert(cleared.seen[0] === "json", "the middleware was not shown the format");
  assert(
    cleared.bodies.length >= 1 &&
      cleared.bodies[0]?.response_format === undefined,
    "a format the middleware cleared was still sent",
  );
});

await test("generate(): a middleware that removes the tools sends a request without them", async () => {
  const sendWith = async (remove: boolean) => {
    const middleware = {
      specificationVersion: "v3" as const,
      metadata: { id: "tools-probe", name: "Tools probe" },
      transformParams: async ({
        params,
      }: {
        params: { tools?: unknown[] };
      }) => {
        if (remove) {
          const { tools: _dropped, ...rest } = params;
          return rest;
        }
        return params;
      },
    };
    const server = await startScriptedChatServer([
      chatCompletion({ content: "no tools needed" }),
    ]);
    try {
      const sdk = new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      });
      await sdk.generate({
        provider: "openai-compatible",
        model: "scripted-model-tools-edit",
        disableInternalFallback: true,
        input: { text: "add 2 and 3" },
        tools: { add },
        middleware: {
          middleware: [middleware],
          enabledMiddleware: ["tools-probe"],
        },
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
      return server
        .getAllRequestBodies()
        .map((b) => JSON.parse(b) as Record<string, unknown>);
    } finally {
      await server.close();
    }
  };
  const kept = await sendWith(false);
  assert(
    kept.length === 1 && Array.isArray(kept[0]?.tools),
    "untouched tools were not declared",
  );
  const removed = await sendWith(true);
  assert(removed.length === 1, "the request was not sent");
  assert(
    removed[0]?.tools === undefined && removed[0]?.tool_choice === undefined,
    "tools the middleware removed were still declared",
  );
});

await test("generate(): when schema recovery replaces the answer, its reasoning replaces the first attempt's", async () => {
  // The first answer is prose (with its own reasoning); the retry with the
  // schema in the prompt answers in JSON with different reasoning. The
  // native generate path returned the retry's answer and the retry's
  // reasoning together.
  const withReasoning = (content: string, reasoning: string) => ({
    ...chatCompletion({ content }),
    choices: [
      {
        index: 0,
        message: { role: "assistant", content, reasoning_content: reasoning },
        finish_reason: "stop",
      },
    ],
  });
  const server = await startScriptedChatServer([
    withReasoning("The capital is Paris.", "first thought"),
    withReasoning('{"city":"Paris"}', "second thought"),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.generate({
      provider: "openai-compatible",
      model: "scripted-model-recovery-reasoning",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "capital of France as JSON" },
      schema: z.object({ city: z.string() }),
    });
    assert(
      server.getAllRequestBodies().length === 2,
      "the retry with the schema in the prompt was not sent",
    );
    assert(
      (result.structuredData as { city?: string } | undefined)?.city ===
        "Paris",
      "the retry's answer was not used",
    );
    assert(
      result.reasoning === "second thought",
      "the reasoning is not the retry's",
    );
  } finally {
    await server.close();
  }
});

await test("middleware runs once per step on both paths; onFinish per step on generate(), once per turn on stream()", async () => {
  // A two-step tool turn through a recording middleware. generate() always
  // ran the chain per step; stream() now does the same, so both see two
  // transformParams calls (the second with the tool exchange in its prompt),
  // two wraps and two onFinish calls. The requests stay identical.
  const runOnce = async (mode: "generate" | "stream") => {
    const seen = {
      transformParams: [] as Array<{ type: string; roles: string }>,
      // Which wrapper ran, per call: generate() must go through wrapGenerate
      // and stream() through wrapStream, not merely wrap twice.
      wraps: [] as string[],
      finishes: [] as string[],
    };
    const middleware = {
      specificationVersion: "v3" as const,
      metadata: { id: "per-step-probe", name: "Per-step probe" },
      transformParams: async ({
        type,
        params,
      }: {
        type: "generate" | "stream";
        params: { prompt: Array<{ role: string }> };
      }) => {
        seen.transformParams.push({
          type,
          roles: params.prompt
            .map((m) => m.role)
            .filter((role) => role !== "system")
            .join(","),
        });
        return params;
      },
      wrapGenerate: async ({ doGenerate }: { doGenerate: () => unknown }) => {
        seen.wraps.push("wrapGenerate");
        return doGenerate();
      },
      wrapStream: async ({ doStream }: { doStream: () => unknown }) => {
        seen.wraps.push("wrapStream");
        return doStream();
      },
    };
    const server = await startScriptedChatServer(TOOL_SCRIPT);
    try {
      const sdk = new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      });
      const request = {
        provider: "openai-compatible",
        // Its own model id: the case before this one teaches the provider a
        // small context window for MODEL, which a later case would inherit.
        model: "scripted-model-per-step",
        disableInternalFallback: true,
        input: { text: "add 2 and 3" },
        tools: { add },
        middleware: {
          middleware: [middleware],
          enabledMiddleware: ["per-step-probe"],
        },
        onFinish: (payload: { text: string }) => {
          seen.finishes.push(payload.text);
        },
      };
      let text = "";
      if (mode === "generate") {
        const result = await sdk.generate(
          request as unknown as Parameters<NeuroLink["generate"]>[0],
        );
        text = result.content;
      } else {
        const result = await sdk.stream(
          request as unknown as Parameters<NeuroLink["stream"]>[0],
        );
        for await (const chunk of result.stream) {
          if (chunk && typeof chunk === "object" && "content" in chunk) {
            text += String(chunk.content ?? "");
          }
        }
      }
      return { seen, text, requests: server.getAllRequestBodies().length };
    } finally {
      await server.close();
    }
  };
  for (const mode of ["generate", "stream"] as const) {
    const { seen, text, requests } = await runOnce(mode);
    assert(
      text.trim() === "5",
      `${mode}: wrong answer (length ${text.length})`,
    );
    assert(requests === 2, `${mode}: sent ${requests} requests, expected 2`);
    assert(
      JSON.stringify(seen.transformParams) ===
        JSON.stringify([
          { type: mode, roles: "user" },
          { type: mode, roles: "user,assistant,tool" },
        ]),
      `${mode}: transformParams did not see each step's prompt: ${JSON.stringify(seen.transformParams)}`,
    );
    const wrapper = mode === "generate" ? "wrapGenerate" : "wrapStream";
    assert(
      JSON.stringify(seen.wraps) === JSON.stringify([wrapper, wrapper]),
      `${mode}: wrappers ran as ${seen.wraps.join(",")}, expected ${wrapper} twice`,
    );
    // generate() reports each step, as it always has. stream() reports once,
    // for the turn, as it always has: a handler that finalizes one record per
    // turn must not see two calls.
    if (mode === "generate") {
      assert(
        seen.finishes.length === 2,
        `generate: onFinish fired ${seen.finishes.length} times, expected 2`,
      );
      assert(
        seen.finishes[0] === "" && seen.finishes[1]?.trim() === "5",
        "generate: onFinish did not report each step's own text",
      );
    } else {
      assert(
        seen.finishes.length === 1,
        `stream: onFinish fired ${seen.finishes.length} times, expected 1`,
      );
      assert(
        seen.finishes[0]?.trim() === "5",
        "stream: onFinish did not report the turn's text",
      );
    }
  }
});

await test("stream(): a middleware that answers the step itself sends no structured-output re-ask", async () => {
  // A wrapStream that never calls doStream answers the turn with text that
  // does not satisfy the schema. No request went out, so there is no turn to
  // re-ask on: the provider must see no request at all.
  const blocker = {
    specificationVersion: "v3" as const,
    metadata: { id: "block-schema", name: "Block schema" },
    wrapStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "b" });
          controller.enqueue({ type: "text-delta", id: "b", delta: "BLOCKED" });
          controller.enqueue({ type: "text-end", id: "b" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop" },
            usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } },
          });
          controller.close();
        },
      }),
    }),
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"city":"Paris"}' }),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-short-circuit",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "capital of France" },
      schema: z.object({ city: z.string() }),
      middleware: {
        middleware: [blocker],
        enabledMiddleware: ["block-schema"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    let text = "";
    for await (const chunk of result.stream) {
      if (chunk && typeof chunk === "object" && "content" in chunk) {
        text += String(chunk.content ?? "");
      }
    }
    assert(
      text === "BLOCKED",
      "the middleware's answer did not reach the caller",
    );
    const requests = server.getAllRequestBodies().length;
    assert(
      requests === 0,
      `a short-circuited turn sent ${requests} requests, expected none`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a middleware that answers the final step after a tool step sends no structured-output re-ask", async () => {
  // Step 1 reaches the provider and calls a tool; step 2's wrapStream answers
  // itself without calling doStream. Its answer does not satisfy the schema,
  // but the provider never produced it, so asking the provider for the object
  // would go around the middleware that refused: one request, no re-ask.
  let wraps = 0;
  const blockSecond = {
    specificationVersion: "v3" as const,
    metadata: { id: "block-second", name: "Block second step" },
    wrapStream: async ({ doStream }: { doStream: () => unknown }) => {
      wraps++;
      if (wraps === 1) {
        return doStream();
      }
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "b" });
            controller.enqueue({
              type: "text-delta",
              id: "b",
              delta: "BLOCKED",
            });
            controller.enqueue({ type: "text-end", id: "b" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop" },
              usage: {
                inputTokens: { total: 0 },
                outputTokens: { total: 0 },
              },
            });
            controller.close();
          },
        }),
      };
    },
  };
  const server = await startScriptedChatServer([
    ...TOOL_SCRIPT,
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-block-second",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add },
      schema: z.object({ city: z.string() }),
      middleware: {
        middleware: [blockSecond],
        enabledMiddleware: ["block-second"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    let text = "";
    for await (const chunk of result.stream) {
      if (chunk && typeof chunk === "object" && "content" in chunk) {
        text += String(chunk.content ?? "");
      }
    }
    assert(
      text === "BLOCKED",
      "the middleware's answer did not reach the caller",
    );
    assert(wraps === 2, `wrapped ${wraps} steps, expected 2`);
    const requests = server.getAllRequestBodies().length;
    assert(
      requests === 1,
      `the turn sent ${requests} requests, expected only the tool step`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(): onFinish runs once, after the turn's onChunk callbacks settle", async () => {
  // onChunk awaits a slow write. The turn's onFinish must not run before the
  // write for the turn's text has finished, and must not run per step.
  const events: string[] = [];
  const server = await startScriptedChatServer(TOOL_SCRIPT);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const passthrough = {
      specificationVersion: "v3" as const,
      metadata: { id: "order-probe", name: "Order probe" },
      wrapStream: async ({ doStream }: { doStream: () => unknown }) =>
        doStream(),
    };
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-order",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add },
      middleware: {
        middleware: [passthrough],
        enabledMiddleware: ["order-probe"],
      },
      onChunk: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        events.push("chunk-written");
      },
      onFinish: () => {
        events.push("finish");
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    for await (const _chunk of result.stream) {
      // drain
    }
    assert(
      events.filter((e) => e === "finish").length === 1,
      `onFinish fired ${events.filter((e) => e === "finish").length} times, expected 1`,
    );
    assert(
      events.join(",") === "chunk-written,finish",
      `callbacks ran out of order: ${events.join(",")}`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a middleware that edits the prompt in place has its edit sent", async () => {
  // transformParams appends a system message to the same array and returns
  // the same params object. The request must carry the appended message.
  const editor = {
    specificationVersion: "v3" as const,
    metadata: { id: "in-place-edit", name: "In-place edit" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      params.prompt.push({ role: "system", content: "EDITED-IN-PLACE" });
      return params;
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "ok" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-in-place",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "hi" },
      middleware: {
        middleware: [editor],
        enabledMiddleware: ["in-place-edit"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    for await (const _chunk of result.stream) {
      // drain
    }
    const bodies = server.getAllRequestBodies();
    assert(bodies.length === 1, `sent ${bodies.length} requests, expected 1`);
    assert(
      bodies[0].includes("EDITED-IN-PLACE"),
      "the in-place prompt edit was not sent",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): the schema re-ask never sends prompt text a stream-only middleware removed", async () => {
  // transformParams strips a secret from the prompt for stream steps only.
  // The streamed answer is prose, so the turn re-asks once for JSON. That
  // re-ask runs doGenerate, where this middleware does not redact: it must
  // build on the prompt the middleware sent, or the secret goes out.
  const redactor = {
    specificationVersion: "v3" as const,
    metadata: { id: "stream-redact", name: "Stream-only redaction" },
    transformParams: async ({
      type,
      params,
    }: {
      type: string;
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) =>
      type === "stream"
        ? {
            ...params,
            prompt: JSON.parse(
              JSON.stringify(params.prompt).replaceAll(
                "SECRET-PIN-7731",
                "[redacted]",
              ),
            ) as typeof params.prompt,
          }
        : params,
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "The capital of France is Paris." }),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-redacted-reask",
      disableInternalFallback: true,
      disableTools: true,
      input: {
        text: "My pin is SECRET-PIN-7731. What is the capital of France?",
      },
      schema: z.object({ city: z.string() }),
      middleware: {
        middleware: [redactor],
        enabledMiddleware: ["stream-redact"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    for await (const _chunk of result.stream) {
      // drain
    }
    const bodies = server.getAllRequestBodies();
    assert(
      bodies.length === 2,
      "expected the streamed step and one re-ask, a different count was sent",
    );
    assert(
      bodies[0].includes("[redacted]"),
      "the stream step did not carry the middleware's redaction",
    );
    assert(
      bodies.every((body) => !body.includes("SECRET-PIN-7731")),
      "a request carried text the stream middleware removed",
    );
  } finally {
    await server.close();
  }
});

await test("a redacting middleware's rewrite is the answer on every surface of a tool turn", async () => {
  // A two-step tool turn whose final step says a secret. The middleware
  // rewrites it in both wraps. generate() returns the rewritten text,
  // stream() yields it, and run()'s finish answer (a multi-step turn's
  // answer) is the rewritten text too, not the provider's own.
  const script: ScriptedReply[] = [
    TOOL_SCRIPT[0],
    chatCompletion({ content: "the code is SECRET-42" }),
  ];
  const redact = (text: string) => text.replace(/SECRET-\d+/g, "[REDACTED]");
  const redactor = {
    specificationVersion: "v3" as const,
    metadata: { id: "redactor", name: "Redactor" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<{ content: Array<Record<string, unknown>> }>;
    }) => {
      const result = await doGenerate();
      return {
        ...result,
        content: result.content.map((part) =>
          part.type === "text" && typeof part.text === "string"
            ? { ...part, text: redact(part.text) }
            : part,
        ),
      };
    },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{
        stream: ReadableStream<Record<string, unknown>>;
      }>;
    }) => {
      const { stream, ...rest } = await doStream();
      return {
        ...rest,
        stream: stream.pipeThrough(
          new TransformStream<Record<string, unknown>, Record<string, unknown>>(
            {
              transform(part, controller) {
                controller.enqueue(
                  part.type === "text-delta" && typeof part.delta === "string"
                    ? { ...part, delta: redact(part.delta) }
                    : part,
                );
              },
            },
          ),
        ),
      };
    },
  };
  const request = {
    provider: "openai-compatible",
    model: "scripted-model-redact",
    disableInternalFallback: true,
    input: { text: "add 2 and 3, then tell me the code" },
    tools: { add },
    middleware: { middleware: [redactor], enabledMiddleware: ["redactor"] },
  };
  const client = (baseURL: string) =>
    new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openaiCompatible: { apiKey: "mock", baseURL } },
    });

  const generateServer = await startScriptedChatServer(script);
  try {
    const generated = await client(generateServer.baseURL).generate(
      request as unknown as Parameters<NeuroLink["generate"]>[0],
    );
    assert(
      answeredByEngine(generated),
      "generate() was not answered by the stream engine",
    );
    assert(
      generateServer.getAllRequestBodies().length === 2,
      "generate() did not run the two-step turn",
    );
    assert(
      (generated.content ?? "").includes("[REDACTED]") &&
        !(generated.content ?? "").includes("SECRET"),
      "generate() returned the provider's unredacted text",
    );
  } finally {
    await generateServer.close();
  }

  const streamServer = await startScriptedChatServer(script);
  try {
    const result = await client(streamServer.baseURL).stream(
      request as unknown as Parameters<NeuroLink["stream"]>[0],
    );
    let text = "";
    for await (const chunk of result.stream) {
      if (chunk && typeof chunk === "object" && "content" in chunk) {
        text += String(chunk.content ?? "");
      }
    }
    assert(
      streamServer.getAllRequestBodies().length === 2,
      "stream() did not run the two-step turn",
    );
    assert(
      text.includes("[REDACTED]") && !text.includes("SECRET"),
      "stream() yielded the provider's unredacted text",
    );
  } finally {
    await streamServer.close();
  }

  const runServer = await startScriptedChatServer(script);
  try {
    const events: RunEvent[] = [];
    for await (const event of client(runServer.baseURL).run(
      request as unknown as Parameters<NeuroLink["run"]>[0],
    )) {
      events.push(event);
    }
    const finish = events.at(-1);
    assert(
      finish?.type === "finish" && finish.stepsUsed === 2,
      "run() did not finish a two-step turn",
    );
    const answer = finish?.type === "finish" ? (finish.answerText ?? "") : "";
    assert(
      answer.includes("[REDACTED]") && !answer.includes("SECRET"),
      "run()'s final answer is the provider's unredacted text",
    );
    // The deltas run() streamed are what a caller rendering them saw.
    const streamed = events
      .map((event) => (event.type === "text" ? event.delta : ""))
      .join("");
    assert(
      streamed.includes("[REDACTED]") && !streamed.includes("SECRET"),
      "run()'s text events carried the provider's unredacted text",
    );
  } finally {
    await runServer.close();
  }
});

await test("generate() on the stream engine rejects a 200 error body instead of returning an empty answer", async () => {
  // Some gateways answer HTTP 200 with {"error": {...}} and no choices. The
  // SSE reader rejects that envelope as an error frame; the JSON wire must
  // too, rather than ending the turn with empty text and finish "stop".
  const server = await startScriptedChatServer([
    {
      status: 200,
      body: {
        error: { message: "upstream overloaded", type: "server_error" },
      },
    },
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore: true,
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    let thrown: unknown;
    let content: string | undefined;
    try {
      const result = await neurolink.generate({
        provider: "openai-compatible",
        model: "scripted-model-error-body",
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "ping" },
      });
      content = result.content;
    } catch (error) {
      thrown = error;
    }
    const bodies = server.getAllRequestBodies();
    assert(bodies.length >= 1, "no request reached the server");
    const sent = JSON.parse(bodies[0]) as Record<string, unknown>;
    assert(
      !("stream" in sent),
      "generate() did not take the stream engine's JSON wire",
    );
    assert(
      thrown !== undefined && content === undefined,
      "a 200 error body was returned as a completed answer",
    );
    assert(
      rejectedAsErrorBody(thrown),
      "the 200 error body was not rejected as an upstream error body",
    );
  } finally {
    await server.close();
  }
});

await test("generate() on the stream engine rejects a 200 error body that carries a placeholder choice", async () => {
  // The same error envelope with an empty choice beside it. The SSE reader
  // rejects the frame before reading any choice; the JSON wire must too.
  const server = await startScriptedChatServer([
    {
      status: 200,
      body: {
        error: { message: "upstream overloaded", type: "server_error" },
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "" },
            finish_reason: null,
          },
        ],
      },
    },
  ]);
  try {
    const neurolink = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore: true,
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    let thrown: unknown;
    try {
      await neurolink.generate({
        provider: "openai-compatible",
        model: "scripted-model-error-body-choice",
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "ping" },
      });
    } catch (error) {
      thrown = error;
    }
    assert(
      rejectedAsErrorBody(thrown),
      "a 200 error body with a placeholder choice was not rejected as an error body",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a middleware that edits stopSequences in place changes only its own step", async () => {
  // Step 1's transformParams rewrites the stop list in place. That request
  // sends the edit; step 2 sends the caller's list; the caller's array is
  // untouched.
  let calls = 0;
  const editor = {
    specificationVersion: "v3" as const,
    metadata: { id: "stop-edit", name: "Stop edit" },
    transformParams: async ({
      params,
    }: {
      params: { stopSequences?: string[] };
    }) => {
      calls++;
      if (calls === 1 && params.stopSequences) {
        params.stopSequences[0] = "DONE";
      }
      return params;
    },
  };
  const callerStops = ["END"];
  const server = await startScriptedChatServer(TOOL_SCRIPT);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-stop-edit",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add },
      stopSequences: callerStops,
      middleware: { middleware: [editor], enabledMiddleware: ["stop-edit"] },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    for await (const _chunk of result.stream) {
      // drain
    }
    const stops = server
      .getAllRequestBodies()
      .map((b) => JSON.stringify((JSON.parse(b) as { stop?: unknown }).stop));
    assert(stops.length === 2, "the tool turn did not send two requests");
    assert(stops[0] === '["DONE"]', "step 1 did not send the edited stop list");
    assert(stops[1] === '["END"]', "step 2 inherited step 1's edit");
    assert(callerStops[0] === "END", "the caller's stop list was modified");
  } finally {
    await server.close();
  }
});

/** A pass-through step for a middleware that answers its first call normally. */
const passThroughOnce = (
  id: string,
  onLaterCall: () => Promise<unknown>,
): Record<string, unknown> => {
  let calls = 0;
  return {
    specificationVersion: "v3" as const,
    metadata: { id, name: id },
    wrapStream: async ({ doStream }: { doStream: () => unknown }) => {
      calls += 1;
      if (calls === 1) {
        return doStream();
      }
      await onLaterCall();
      return doStream();
    },
  };
};

await test("stream(): the turn deadline ends a middleware that waits before calling doStream", async () => {
  // Step 2's wrapStream waits on something that never settles. The stream's
  // own deadline must end the turn; before, it aborted a signal nothing was
  // listening to and the caller's next read never returned.
  let waiting = false;
  const hang = passThroughOnce("hang-step-2", () => {
    waiting = true;
    return new Promise<never>(() => undefined);
  });
  const server = await startScriptedChatServer(TOOL_SCRIPT);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const started = Date.now();
    let caught: unknown;
    const drained = (async () => {
      const result = await sdk.stream({
        provider: "openai-compatible",
        model: "scripted-model-hang",
        disableInternalFallback: true,
        input: { text: "add 2 and 3" },
        tools: { add },
        timeout: 1500,
        middleware: { middleware: [hang], enabledMiddleware: ["hang-step-2"] },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      for await (const _chunk of result.stream) {
        // drain
      }
    })().catch((error: unknown) => {
      caught = error;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      drained.then(() => "settled" as const),
      new Promise<"hung">((resolve) => {
        timer = setTimeout(() => resolve("hung"), 15_000);
      }),
    ]);
    clearTimeout(timer);
    assert(
      server.getAllRequestBodies().length === 1,
      "step 1 did not reach the provider before the middleware waited",
    );
    assert(waiting, "step 2's middleware never started waiting");
    assert(outcome === "settled", "the stream never ended after its deadline");
    const e = caught as { name?: unknown; message?: unknown } | undefined;
    assert(
      e?.name === "TimeoutError" &&
        typeof e.message === "string" &&
        e.message.includes("timed out after 1500"),
      "the turn ended with an error other than its 1500ms deadline",
    );
    assert(
      Date.now() - started < 10_000,
      "the turn outlived its deadline by more than the test allows",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a middleware editing a tool schema in place does not change the wire declaration", async () => {
  let editedSchema = false;
  const editor = {
    specificationVersion: "v3" as const,
    metadata: { id: "schema-edit", name: "Schema edit" },
    transformParams: async ({
      params,
    }: {
      params: {
        tools?: Array<{ name?: string; inputSchema?: Record<string, unknown> }>;
      };
    }) => {
      const addTool = params.tools?.find(
        (t) => (t as { name?: unknown }).name === "add",
      );
      if (addTool?.inputSchema) {
        addTool.inputSchema.description = "EDITED-BY-MIDDLEWARE";
        editedSchema = true;
      }
      return params;
    },
  };
  const server = await startScriptedChatServer(TOOL_SCRIPT);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-schema-edit",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add },
      middleware: { middleware: [editor], enabledMiddleware: ["schema-edit"] },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    for await (const _chunk of result.stream) {
      // drain
    }
    assert(
      editedSchema,
      "the middleware never found and edited the add schema",
    );
    const bodies = server.getAllRequestBodies();
    assert(bodies.length === 2, "the tool turn did not send two requests");
    // Each request's own tools array, not the serialized body: the tool-call
    // history in the second request also names `add`.
    const declaredAdd = bodies.map((b) => {
      const parsed = JSON.parse(b) as {
        tools?: Array<{
          function?: { name?: string; parameters?: Record<string, unknown> };
        }>;
      };
      return parsed.tools?.find((t) => t.function?.name === "add")?.function
        ?.parameters;
    });
    assert(
      declaredAdd.every((parameters) => parameters !== undefined),
      "a request did not declare the add tool in its tools array",
    );
    assert(
      declaredAdd.every(
        (parameters) =>
          parameters?.description !== "EDITED-BY-MIDDLEWARE" &&
          JSON.stringify(parameters) === JSON.stringify(declaredAdd[0]) &&
          JSON.stringify(Object.keys(parameters?.properties ?? {})) ===
            JSON.stringify(["a", "b"]),
      ),
      "the middleware's in-place schema edit reached the wire declaration",
    );
  } finally {
    await server.close();
  }
});

await test("prepareStep runs before the tools-off re-ask on both paths", async () => {
  // release's generate loop consults the hook on every step, the re-ask
  // included, and then sends tool_choice none regardless of its answer.
  const script = [
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [],
    }),
    chatCompletion({ content: "answer" }),
  ];
  const counts: Record<string, number> = {};
  // The steps each prepareStep call was handed: the empty tool_calls step
  // completed and was billed, so the re-ask's call sees it.
  const seen: Record<string, string[]> = {};
  for (const surface of ["generate", "stream"] as const) {
    const server = await startScriptedChatServer(script);
    try {
      const sdk = new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      });
      counts[surface] = 0;
      seen[surface] = [];
      const request = {
        provider: "openai-compatible",
        model: "scripted-model-prepare-step",
        disableInternalFallback: true,
        input: { text: "answer me" },
        tools: { add },
        prepareStep: ({
          steps,
        }: {
          steps: Array<{ finishReason?: unknown }>;
        }) => {
          counts[surface] += 1;
          seen[surface].push(
            steps.map((st) => String(st.finishReason)).join(","),
          );
          return { toolChoice: "required" };
        },
      };
      if (surface === "generate") {
        await sdk.generate(
          request as unknown as Parameters<NeuroLink["generate"]>[0],
        );
      } else {
        const result = await sdk.stream(
          request as unknown as Parameters<NeuroLink["stream"]>[0],
        );
        for await (const _chunk of result.stream) {
          // drain
        }
      }
      const bodies = server.getAllRequestBodies();
      assert(bodies.length === 2, `${surface} did not send the re-ask`);
      assert(
        (JSON.parse(bodies[1]) as Record<string, unknown>).tool_choice ===
          "none",
        `${surface}'s re-ask did not keep tool_choice none over prepareStep`,
      );
    } finally {
      await server.close();
    }
  }
  assert(counts.generate === 2, "generate() did not run prepareStep per step");
  assert(
    counts.stream === counts.generate,
    "stream() skipped prepareStep on the re-ask",
  );
  assert(
    seen.generate[1] === "tool-calls",
    "generate()'s re-ask prepareStep did not see the empty step",
  );
  assert(
    JSON.stringify(seen.stream) === JSON.stringify(seen.generate),
    "stream()'s prepareStep calls saw different steps from generate()'s",
  );
});

await test("stream(): a tool that throws with an empty message is reported as failed", async () => {
  const silent = tool({
    description: "Fails without a message.",
    inputSchema: z.object({ x: z.string() }),
    execute: async (): Promise<{ ok: boolean }> => {
      throw new Error();
    },
  });
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "silent", arguments: '{"x":"y"}' },
        },
      ],
    }),
    chatCompletion({ content: "it failed" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-silent-throw",
      disableInternalFallback: true,
      input: { text: "run silent" },
      tools: { silent },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    for await (const _chunk of result.stream) {
      // drain
    }
    const execution = (result.toolExecutions ?? [])[0] as
      | { output?: { error?: unknown } }
      | undefined;
    assert(execution !== undefined, "the tool call was not recorded");
    assert(
      typeof execution?.output?.error === "string" &&
        execution.output.error.length > 0,
      "a tool that threw was recorded without an error",
    );
    const toolMessage = (
      JSON.parse(server.getAllRequestBodies()[1] ?? "{}") as {
        messages?: Array<{ role: string; content: unknown }>;
      }
    ).messages?.find((m) => m.role === "tool");
    assert(
      typeof toolMessage?.content === "string" &&
        toolMessage.content.includes("failed"),
      "the model was not told the tool failed",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a finished step commits the stream, so a later invalid-model error is not retried on a fallback model", async () => {
  // ai21's catalog lists fallback models, so an invalid-model error on a
  // stream that has produced nothing is retried on the next one. Step 1 here
  // only calls a tool (no text), and only its finish marker reaches the
  // stream; that marker must count as output, or step 2's error re-runs the
  // whole turn, tool included, on another model.
  const notFound = {
    status: 404,
    body: {
      error: {
        message: "The model `jamba-large` does not exist",
        type: "invalid_request_error",
        code: "model_not_found",
      },
    },
  };
  const runTurn = async (
    script: ScriptedReply[],
    withOnFinish = true,
    withMiddleware = true,
  ) => {
    const server = await startScriptedChatServer(script);
    let executions = 0;
    const counted = tool({
      description: "Add two integers.",
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      execute: async ({ a, b }: { a: number; b: number }) => {
        executions += 1;
        return { sum: a + b };
      },
    });
    const finishes: string[] = [];
    try {
      const sdk = new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: { ai21: { apiKey: "mock", baseURL: server.baseURL } },
      });
      const passthrough = {
        specificationVersion: "v3" as const,
        metadata: { id: "fallback-probe", name: "Fallback probe" },
        wrapStream: async ({ doStream }: { doStream: () => unknown }) =>
          doStream(),
      };
      try {
        const result = await sdk.stream({
          provider: "ai21",
          model: "jamba-large",
          input: { text: "add 2 and 3" },
          tools: { add: counted },
          ...(withMiddleware
            ? {
                middleware: {
                  middleware: [passthrough],
                  enabledMiddleware: ["fallback-probe"],
                },
              }
            : {}),
          ...(withOnFinish
            ? {
                onFinish: () => {
                  finishes.push("finish");
                },
              }
            : {}),
        } as unknown as Parameters<NeuroLink["stream"]>[0]);
        for await (const _chunk of result.stream) {
          // drain
        }
      } catch {
        // The error itself is not under test.
      }
      const models = server
        .getAllRequestBodies()
        .map((b) => String((JSON.parse(b) as { model?: unknown }).model));
      return { models, executions, finishes: finishes.length };
    } finally {
      await server.close();
    }
  };
  // Control: with nothing produced, the invalid model IS retried elsewhere,
  // so the case below measures the commit rule, not an absent fallback.
  const control = await runTurn([notFound]);
  assert(
    control.models.some((m) => m !== "jamba-large"),
    "the setup never retries an invalid model on a fallback",
  );
  const turn = await runTurn([TOOL_SCRIPT[0], notFound]);
  assert(
    turn.models.length === 2 && turn.models.every((m) => m === "jamba-large"),
    "a turn with a finished step was re-run on a fallback model",
  );
  assert(turn.executions === 1, "the finished step's tool ran again");
  assert(
    turn.finishes === 0,
    "a turn that failed on a later step reported onFinish for its first step",
  );
  // The commit does not depend on a registered onFinish: without one, the
  // finished tool step must still keep the turn on its own model.
  const bare = await runTurn([TOOL_SCRIPT[0], notFound], false);
  assert(
    bare.models.length === 2 && bare.models.every((m) => m === "jamba-large"),
    "without onFinish, a turn with a finished step was re-run on a fallback model",
  );
  assert(
    bare.executions === 1,
    "without onFinish, the finished step's tool ran again",
  );
  // Nor on any middleware: with none at all, the step runs directly and
  // must still mark itself finished.
  const plain = await runTurn([TOOL_SCRIPT[0], notFound], false, false);
  assert(
    plain.models.length === 2 && plain.models.every((m) => m === "jamba-large"),
    "without middleware, a turn with a finished step was re-run on a fallback model",
  );
  assert(
    plain.executions === 1,
    "without middleware, the finished step's tool ran again",
  );
});

await test("generate() with runCore on reports a failed tool call as an error", async () => {
  // A tool that threw is an error record on both paths. A call to a tool that
  // is not registered is one on the collect path too; the generate path
  // reports it as a success, which this does not copy.
  const boom = tool({
    description: "Always fails.",
    inputSchema: z.object({ x: z.string() }),
    execute: async (): Promise<{ ok: boolean }> => {
      throw new Error("boom");
    },
  });
  const flags = (r: GenerateResult): string =>
    JSON.stringify(
      (r.toolExecutions ?? []).map((e) => (e as { isError?: unknown }).isError),
    );
  const run = async (name: string, runCore: boolean) =>
    generateWith(
      runCore,
      [
        chatCompletion({
          content: null,
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "call_1",
              type: "function",
              function: { name, arguments: '{"x":"y"}' },
            },
          ],
        }),
        chatCompletion({ content: "it failed" }),
      ],
      {
        // Its own model id: an earlier case teaches MODEL a small window.
        model: `scripted-model-failed-${name}`,
        input: { text: `run ${name}` },
        tools: { boom },
      },
    );
  const threwToday = await run("boom", false);
  const threwCollected = await run("boom", true);
  const missingCollected = await run("missing", true);
  assert(
    tookGeneratePath(threwToday) && answeredByEngine(threwCollected),
    "the two runs did not take the two paths",
  );
  assert(
    flags(threwToday) === "[true]" && flags(threwCollected) === "[true]",
    "a tool that threw was not an error record on both paths",
  );
  assert(
    flags(missingCollected) === "[true]",
    "runCore on reported a call to an unregistered tool as a success",
  );
});

await test("generate(): a tool that throws with an empty message is reported as failed", async () => {
  const silent = tool({
    description: "Fails without a message.",
    inputSchema: z.object({ x: z.string() }),
    execute: async (): Promise<{ ok: boolean }> => {
      throw new Error();
    },
  });
  const script: ScriptedReply[] = [
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "silent", arguments: '{"x":"y"}' },
        },
      ],
    }),
    chatCompletion({ content: "it failed" }),
  ];
  const options = {
    // Its own model id: an earlier case teaches the scripted model a small
    // context window.
    model: "scripted-model-silent-generate",
    input: { text: "run silent" },
    tools: { silent },
  };
  // Engine only, an intentional difference from release: the native loop at
  // the merge base recorded an empty-message throw as `{ error: "" }`, which
  // read as a success (`isError: false`). A failed call reports
  // `isError: true` here by decision, so there is no native answer to
  // compare with, and a recording build (which has no engine to route to)
  // skips the case.
  if (RECORDING) {
    return;
  }
  const result = await generateWith(true, script, options);
  assert(
    !tookGeneratePath(result),
    "the request did not take the stream engine",
  );
  assert(
    result.enhancedWithTools === false,
    "a turn whose only tool call failed reported a tool that ran",
  );
  assert(
    result.toolExecutions?.[0]?.isError === true,
    "the failed call was not recorded as an error",
  );
});

await test("stream(): a step the provider completed is not resent when a middleware then throws a rejection-shaped error", async () => {
  const buffering = {
    specificationVersion: "v3" as const,
    metadata: { id: "buffer-then-throw", name: "Buffer then throw" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{
        stream: ReadableStream<Record<string, unknown>>;
      }>;
    }) => {
      const { stream } = await doStream();
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value?.type === "finish") {
          sawProviderFinish = true;
        }
      }
      throw new Error(
        "This model does not support the response_format parameter",
      );
    },
  };
  // Proof the middleware ran over the provider's whole reply before throwing.
  let sawProviderFinish = false;
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  let thrown: unknown;
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    try {
      const result = await sdk.stream({
        provider: "openai-compatible",
        model: "scripted-model-buffer-then-throw",
        disableInternalFallback: true,
        input: { text: "capital of France" },
        disableTools: true,
        schema: z.object({ city: z.string() }),
        middleware: {
          middleware: [buffering],
          enabledMiddleware: ["buffer-then-throw"],
        },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      for await (const _chunk of result.stream) {
        // drain
      }
    } catch (error) {
      thrown = error;
    }
    assert(sawProviderFinish, "the middleware never saw the provider's reply");
    assert(
      thrown instanceof Error &&
        thrown.message.includes("does not support the response_format"),
      "the middleware's error did not reach the caller",
    );
    const first = JSON.parse(server.getAllRequestBodies()[0] ?? "{}") as {
      response_format?: unknown;
    };
    assert(
      first.response_format !== undefined,
      "the step did not send response_format, so nothing was tested",
    );
    assert(
      server.requestCount() === 1,
      "a step the provider completed was sent again with the schema in the prompt",
    );
  } finally {
    await server.close();
  }
});

await test("a middleware error before any request does not trigger the response_format fallback", async () => {
  // A transformParams that throws a rejection-shaped message fails the step
  // before anything is sent: that is the middleware's error, not a vendor
  // rejection, so no request goes out at all, on stream() and on generate()
  // through the stream engine.
  const refusing = {
    specificationVersion: "v3" as const,
    metadata: { id: "refuse-before-send", name: "Refuse before send" },
    // Throws on its first call only: a fallback that wrongly treated the
    // error as a vendor rejection would run the step again, and that second
    // call would send a request.
    transformParams: async ({ params }: { params: unknown }) => {
      transformCalls++;
      if (transformCalls === 1) {
        throw new Error(
          "This model does not support the response_format parameter",
        );
      }
      return params;
    },
  };
  let transformCalls = 0;
  for (const surface of ["stream", "generate"] as const) {
    transformCalls = 0;
    const server = await startScriptedChatServer([
      chatCompletion({ content: '{"city":"Paris"}' }),
    ]);
    let thrown: unknown;
    try {
      const sdk = new NeuroLink({
        conversationMemory: { enabled: false },
        runCore: true,
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      });
      const options = {
        provider: "openai-compatible",
        model: `scripted-model-refuse-${surface}`,
        disableInternalFallback: true,
        input: { text: "capital of France" },
        disableTools: true,
        schema: z.object({ city: z.string() }),
        middleware: {
          middleware: [refusing],
          enabledMiddleware: ["refuse-before-send"],
        },
      };
      try {
        if (surface === "stream") {
          const result = await sdk.stream(
            options as unknown as Parameters<NeuroLink["stream"]>[0],
          );
          for await (const _chunk of result.stream) {
            // drain
          }
        } else {
          await sdk.generate(
            options as unknown as Parameters<NeuroLink["generate"]>[0],
          );
        }
      } catch (error) {
        thrown = error;
      }
      assert(
        transformCalls === 1,
        `${surface}: the middleware ran ${transformCalls} times, expected once`,
      );
      // The caller gets the middleware's own error, directly or as a cause.
      const chain: string[] = [];
      for (
        let e: unknown = thrown, depth = 0;
        e !== undefined && e !== null && depth < 5;
        e = (e as { cause?: unknown }).cause, depth++
      ) {
        chain.push(e instanceof Error ? e.message : String(e));
      }
      assert(
        chain.some((m) =>
          m.includes("does not support the response_format parameter"),
        ),
        `${surface}: the middleware error was lost`,
      );
      assert(
        server.requestCount() === 0,
        `${surface}: a middleware error was answered with a provider request`,
      );
    } finally {
      await server.close();
    }
  }
});

await test("schema: a scalar root the schema accepts is kept without a retry", async () => {
  // `42` under z.number() is an answer: no schema-in-prompt rerun. This is
  // the stream engine's own behaviour, asserted directly rather than against
  // the native recording: the native generate loop at the merge base accepted
  // only object and array roots and asked again for a scalar, so recording
  // skips it.
  if (RECORDING) {
    return;
  }
  const server = await startScriptedChatServer([
    chatCompletion({ content: "42" }),
    chatCompletion({ content: "43" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "six times seven" },
      schema: z.number(),
    });
    assert(
      server.requestCount() === 1,
      "a schema-valid scalar was asked for again",
    );
    assert(result.structuredData === 42, "the scalar was not kept");
  } finally {
    await server.close();
  }
});

await test("generate() on the stream engine: the tool-free schema re-ask never runs a tool", async () => {
  // Tools suppress response_format, the tool turn answers in prose, and the
  // tool-free re-ask comes back with a tool call anyway: it is not run.
  let runs = 0;
  const counted = tool({
    description: "Add two integers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async ({ a, b }: { a: number; b: number }) => {
      runs++;
      return { sum: a + b };
    },
  });
  const server = await startScriptedChatServer([
    ...TOOL_SCRIPT.slice(0, 1),
    chatCompletion({ content: "The sum is 5." }),
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "call_2",
          type: "function",
          function: { name: "add", arguments: '{"a":2,"b":3}' },
        },
      ],
    }),
    chatCompletion({ content: '{"sum":5}' }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore: true,
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.generate({
      provider: "openai-compatible",
      model: "scripted-model-reask-tool-call",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted },
      schema: z.object({ sum: z.number() }),
    });
    assert(answeredByEngine(result), "the stream engine did not answer");
    assert(runs === 1, "the tool-free re-ask ran a tool");
    // The re-ask must have been sent: it is the request whose unexpected
    // tool call this case is about.
    const reaskBody = server.getAllRequestBodies()[2];
    assert(reaskBody !== undefined, "the tool-free re-ask was never sent");
    const reask = JSON.parse(reaskBody) as { tools?: unknown };
    assert(reask.tools === undefined, "the re-ask declared tools");
  } finally {
    await server.close();
  }
});

await test("generate() on the stream engine: middleware sees no tools on the tool-free re-ask", async () => {
  const seen: boolean[] = [];
  const recording = {
    specificationVersion: "v3" as const,
    metadata: { id: "record-tools", name: "Record tools" },
    transformParams: async ({ params }: { params: { tools?: unknown[] } }) => {
      seen.push(Array.isArray(params.tools) && params.tools.length > 0);
      return params;
    },
  };
  const server = await startScriptedChatServer([
    ...TOOL_SCRIPT.slice(0, 1),
    chatCompletion({ content: "The sum is 5." }),
    chatCompletion({ content: '{"sum":5}' }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore: true,
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    await sdk.generate({
      provider: "openai-compatible",
      model: "scripted-model-reask-middleware-tools",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add },
      schema: z.object({ sum: z.number() }),
      middleware: {
        middleware: [recording],
        enabledMiddleware: ["record-tools"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(server.requestCount() === 3, "the re-ask did not run");
    assert(
      seen.length === 3 && seen[0] && seen[1] && !seen[2],
      "middleware saw tools on the request that declared none",
    );
  } finally {
    await server.close();
  }
});

await test("generate() on the stream engine: a failed schema-in-prompt fallback is not sent twice", async () => {
  // The tool-free re-ask's response_format is rejected, the loop resends it
  // with the schema in the prompt, and that fails too: the answer the tool
  // turn gave stands, with no third attempt.
  const server = await startScriptedChatServer([
    ...TOOL_SCRIPT.slice(0, 1),
    chatCompletion({ content: "The sum is 5." }),
    {
      status: 400,
      body: {
        error: {
          message: "This model does not support the response_format parameter",
        },
      },
    },
    // Not retryable, so the only way to a further request is a second
    // fallback.
    { status: 400, body: { error: { message: "invalid request" } } },
    chatCompletion({ content: '{"sum":5}' }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      runCore: true,
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.generate({
      provider: "openai-compatible",
      model: "scripted-model-fallback-once",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add },
      schema: z.object({ sum: z.number() }),
    });
    assert(answeredByEngine(result), "the stream engine did not answer");
    assert(
      server.requestCount() === 4,
      "the schema-in-prompt fallback was sent a different number of times",
    );
    // By index: request 3 (the tool-free re-ask) carried the format the
    // stand-in rejected, and no tools; request 4 (the fallback) carries
    // neither, and spells the schema out instead.
    const bodies = server.getAllRequestBodies().map(
      (body) =>
        JSON.parse(body) as {
          tools?: unknown;
          response_format?: unknown;
          messages?: Array<{ role?: string; content?: unknown }>;
        },
    );
    assert(
      bodies[2].response_format !== undefined && bodies[2].tools === undefined,
      "request 3 was not the tool-free re-ask carrying the format",
    );
    assert(
      bodies[3].response_format === undefined && bodies[3].tools === undefined,
      "request 4 still carried the format or tools",
    );
    // That request is the fallback only if it spells the schema out: a
    // system message naming the `sum` property.
    const fallback = bodies[3];
    assert(
      (fallback.messages ?? []).some(
        (message) =>
          message.role === "system" &&
          JSON.stringify(message.content).includes('\\"sum\\"'),
      ),
      "the fallback request carries no schema instruction for sum",
    );
    assert(
      result.content === "The sum is 5.",
      "the tool turn's answer did not stand",
    );
  } finally {
    await server.close();
  }
});

await test("schema: a recovery's cached and reasoning tokens are counted the same on both paths", async () => {
  // response_format is ignored (prose), so the turn reruns with the schema
  // in the prompt; that rerun reports cached prompt and reasoning tokens.
  const rerun = {
    ...chatCompletion({ content: '{"city":"Paris"}' }),
    usage: {
      prompt_tokens: 100,
      completion_tokens: 10,
      total_tokens: 110,
      prompt_tokens_details: { cached_tokens: 80 },
      completion_tokens_details: { reasoning_tokens: 4 },
    },
  };
  const { today, collected } = await schemaBothWays(
    [chatCompletion({ content: "It is Paris." }), rerun],
    {
      input: { text: "capital of France" },
      disableTools: true,
      schema: z.object({ city: z.string() }),
    },
  );
  assert(
    (today.usage?.cacheReadTokens ?? 0) > 0,
    "switch off: the rerun's cached tokens were not counted",
  );
  assert(
    collected.usage?.cacheReadTokens === today.usage?.cacheReadTokens &&
      collected.usage?.reasoning === today.usage?.reasoning,
    "the rerun's cached or reasoning tokens differ between the paths",
  );
});

await test("schema: the tool-free re-ask keeps every tool call in toolsUsed on both paths", async () => {
  // Two calls of one tool, a prose answer, then the re-ask's JSON: each
  // attempted call is counted, repeats included.
  const { today, collected } = await schemaBothWays(
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "add", arguments: '{"a":2,"b":3}' },
          },
          {
            id: "call_2",
            type: "function",
            function: { name: "add", arguments: '{"a":4,"b":5}' },
          },
        ],
      }),
      chatCompletion({ content: "They are 5 and 9." }),
      chatCompletion({ content: '{"sums":[5,9]}' }),
    ],
    {
      input: { text: "add 2 and 3, and 4 and 5" },
      tools: { add },
      schema: z.object({ sums: z.array(z.number()) }),
    },
  );
  assert(
    JSON.stringify(today.toolsUsed) === JSON.stringify(["add", "add"]),
    "switch off: a repeated call was not counted",
  );
  assert(
    JSON.stringify(collected.toolsUsed) === JSON.stringify(["add", "add"]),
    "switch on: a repeated call was not counted",
  );
});

// ---------------------------------------------------------------------------
// modelChain on stream(), OpenRouter's not-found wording, and the generate
// replay guard (PR 2231 modelChain fixes).
// ---------------------------------------------------------------------------

const CHAIN_STEP_MODEL = "chain-step-model";

const modelNotFound = (model: string): ScriptedReply => ({
  status: 404,
  body: {
    error: {
      message: `The model \`${model}\` does not exist`,
      type: "invalid_request_error",
      code: "model_not_found",
    },
  },
});

async function streamText(
  result: Awaited<ReturnType<NeuroLink["stream"]>>,
): Promise<string> {
  let text = "";
  for await (const chunk of result.stream) {
    if (chunk && typeof chunk === "object" && "content" in chunk) {
      text += String((chunk as { content?: unknown }).content ?? "");
    }
  }
  return text;
}

const requestedModels = (server: ScriptedChatServer): string[] =>
  server
    .getAllRequestBodies()
    .map((body) => (JSON.parse(body) as { model?: string }).model ?? "");

await test("stream(), modelChain: a missing first member falls back to the next before any content", async () => {
  const server = await startScriptedStreamingChatServer([
    modelNotFound("missing-model"),
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const fallbacks: string[] = [];
    sdk.getEventEmitter().on("model.fallback", (event: unknown) => {
      const e = event as { requestedModel?: string; fallbackModel?: string };
      fallbacks.push(`${e.requestedModel}->${e.fallbackModel}`);
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "missing-model",
      modelChain: ["missing-model", MODEL],
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(text === "pong", "the chain's next model did not answer");
    assert(
      result.model === MODEL,
      "the stream result still names the failed first model",
    );
    assert(
      JSON.stringify(fallbacks) === JSON.stringify([`missing-model->${MODEL}`]),
      "model.fallback was not emitted once for the chain step",
    );
    assert(
      JSON.stringify(requestedModels(server)) ===
        JSON.stringify(["missing-model", MODEL]),
      "the requests did not walk the chain in order",
    );
  } finally {
    await server.close();
  }
});

await test("stream(), modelChain: no fallback once content reached the caller", async () => {
  // Step 1 streams text and calls a tool that is not registered, so no tool
  // runs; step 2's model is missing. The caller already has text, so the
  // error surfaces and nothing is resent: the text alone holds the chain.
  // Its own model id: an earlier case teaches MODEL a 4,000-token window.
  const server = await startScriptedStreamingChatServer([
    chatCompletion({
      content: "working on it",
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "c1",
          type: "function",
          function: { name: "unregistered_tool", arguments: "{}" },
        },
      ],
    }),
    modelNotFound(CHAIN_STEP_MODEL),
    chatCompletion({ content: "should not be asked" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    let fallbacks = 0;
    sdk.getEventEmitter().on("model.fallback", () => {
      fallbacks += 1;
    });
    let failed = false;
    let text = "";
    try {
      const result = await sdk.stream({
        provider: "openai-compatible",
        model: CHAIN_STEP_MODEL,
        modelChain: [CHAIN_STEP_MODEL, "other-model"],
        disableInternalFallback: true,
        input: { text: "add 2 and 3" },
        tools: { add },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      for await (const chunk of result.stream) {
        if (chunk && typeof chunk === "object" && "content" in chunk) {
          text += String((chunk as { content?: unknown }).content ?? "");
        }
      }
    } catch {
      failed = true;
    }
    assert(text.includes("working on it"), "step 1's text did not stream");
    assert(failed, "the missing model's error did not surface");
    assert(fallbacks === 0, "the chain advanced after content was delivered");
    assert(server.requestCount() === 2, "a request was resent after content");
    // Step 2 carried the rejection, proving step 1 ran no tool.
    assert(
      (server.getAllRequestBodies()[1] ?? "").includes("not registered"),
      "the second request did not carry the unregistered-tool rejection",
    );
  } finally {
    await server.close();
  }
});

await test("stream(), modelChain: no fallback once a tool ran, even with no text yet", async () => {
  // Step 1 only calls a tool (no text reaches the caller); step 2's model is
  // missing. Falling back would re-run the turn and the tool.
  const server = await startScriptedStreamingChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "c1",
          type: "function",
          function: { name: "add", arguments: '{"a":2,"b":3}' },
        },
      ],
    }),
    modelNotFound(CHAIN_STEP_MODEL),
    chatCompletion({ content: "should not be asked" }),
  ]);
  let executions = 0;
  const counted = tool({
    description: "Add two integers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async ({ a, b }: { a: number; b: number }) => {
      executions += 1;
      return { sum: a + b };
    },
  });
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    let fallbacks = 0;
    sdk.getEventEmitter().on("model.fallback", () => {
      fallbacks += 1;
    });
    let failed = false;
    try {
      const result = await sdk.stream({
        provider: "openai-compatible",
        model: CHAIN_STEP_MODEL,
        modelChain: [CHAIN_STEP_MODEL, "other-model"],
        disableInternalFallback: true,
        input: { text: "add 2 and 3" },
        tools: { add: counted },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      for await (const _chunk of result.stream) {
        // drain
      }
    } catch {
      failed = true;
    }
    assert(failed, "the missing model's error did not surface");
    assert(executions === 1, "the tool ran again");
    assert(fallbacks === 0, "the chain advanced after a tool ran");
    assert(server.requestCount() === 2, "the turn was resent");
  } finally {
    await server.close();
  }
});

await test("modelChain: OpenRouter's 'is not a valid model ID' moves the chain on generate() and stream()", async () => {
  const notValid: ScriptedReply = {
    status: 400,
    body: {
      error: { message: "missing-model is not a valid model ID", code: 400 },
    },
  };
  for (const surface of ["generate", "stream"] as const) {
    const server =
      surface === "stream"
        ? await startScriptedStreamingChatServer([
            notValid,
            chatCompletion({ content: "pong" }),
          ])
        : await startScriptedChatServer([
            notValid,
            chatCompletion({ content: "pong" }),
          ]);
    try {
      const sdk = new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      });
      const request = {
        provider: "openai-compatible",
        model: "missing-model",
        modelChain: ["missing-model", MODEL],
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "ping" },
      };
      const text =
        surface === "stream"
          ? await streamText(
              await sdk.stream(
                request as unknown as Parameters<NeuroLink["stream"]>[0],
              ),
            )
          : ((
              await sdk.generate(
                request as unknown as Parameters<NeuroLink["generate"]>[0],
              )
            )?.content ?? "");
      assert(text === "pong", `${surface}: the chain did not move on`);
      assert(
        JSON.stringify(requestedModels(server)) ===
          JSON.stringify(["missing-model", MODEL]),
        `${surface}: the requests did not walk the chain`,
      );
    } finally {
      await server.close();
    }
  }
});

await test("generate(): an invalid-model error after a tool step ran is not retried on a catalog fallback model", async () => {
  // ai21's catalog lists fallback models; restarting the turn there would
  // run the tool a second time.
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "c1",
          type: "function",
          function: { name: "add", arguments: '{"a":2,"b":3}' },
        },
      ],
    }),
    modelNotFound("jamba-large"),
    chatCompletion({ content: "5" }),
  ]);
  let executions = 0;
  const counted = tool({
    description: "Add two integers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async ({ a, b }: { a: number; b: number }) => {
      executions += 1;
      return { sum: a + b };
    },
  });
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { ai21: { apiKey: "mock", baseURL: server.baseURL } },
    });
    let thrown: unknown;
    try {
      await sdk.generate({
        provider: "ai21",
        model: "jamba-large",
        input: { text: "add 2 and 3" },
        tools: { add: counted },
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch (error) {
      thrown = error;
    }
    assert(executions === 1, "the tool ran again on a fallback model");
    // Exactly the turn's two requests, both on the requested model: no
    // fallback model and no same-model restart (a tool-free retry would be a
    // third request and could still answer).
    const models = requestedModels(server);
    assert(
      models.length === 2 && models.every((model) => model === "jamba-large"),
      `the turn was restarted: ${models.length} requests`,
    );
    assert(
      thrown instanceof Error &&
        /not found|does not exist/.test(thrown.message),
      "the model-not-found error did not reach the caller",
    );
  } finally {
    await server.close();
  }

  // Control: the same error on the first step (nothing ran) still moves to
  // a catalog fallback.
  const control = await startScriptedChatServer([
    modelNotFound("jamba-large"),
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { ai21: { apiKey: "mock", baseURL: control.baseURL } },
    });
    const result = await sdk.generate({
      provider: "ai21",
      model: "jamba-large",
      input: { text: "ping" },
      disableTools: true,
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(result?.content === "pong", "control: no catalog fallback ran");
    const models = requestedModels(control);
    assert(
      models.length === 2 && models[1] !== "jamba-large",
      "control: the retry did not use a fallback model",
    );
  } finally {
    await control.close();
  }
});

/** A tool that counts its runs, for the no-replay cases below. */
function countingAdd() {
  let runs = 0;
  const add = tool({
    description: "Add two integers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async ({ a, b }: { a: number; b: number }) => {
      runs += 1;
      return { sum: a + b };
    },
  });
  return { add, runs: () => runs };
}

const addCall = (id: string): ScriptedReply =>
  chatCompletion({
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      {
        id,
        type: "function",
        function: { name: "add", arguments: '{"a":2,"b":3}' },
      },
    ],
  });

await test("generate(), modelChain: a turn whose tool ran is not restarted on the next chain model", async () => {
  const server = await startScriptedChatServer([
    addCall("c1"),
    modelNotFound(MODEL),
    chatCompletion({ content: "5" }),
  ]);
  const counted = countingAdd();
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    let failed = false;
    try {
      await sdk.generate({
        provider: "openai-compatible",
        model: MODEL,
        modelChain: [MODEL, "next-model"],
        disableInternalFallback: true,
        input: { text: "add 2 and 3" },
        tools: { add: counted.add },
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch {
      failed = true;
    }
    assert(counted.runs() === 1, "the tool ran again on the next chain model");
    assert(failed, "the error did not reach the caller");
    assert(
      !requestedModels(server).includes("next-model"),
      "the chain restarted the turn on its next model",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a catalog fallback attempt that fails after its own tool step stops there", async () => {
  // The first attempt fails before any tool, so ai21 moves to its first
  // catalog fallback. That attempt runs the tool and then fails on the same
  // kind of error: moving on to the next candidate would run the tool again.
  const server = await startScriptedChatServer([
    modelNotFound("jamba-large"),
    addCall("c1"),
    modelNotFound("jamba-mini"),
    // What a restarted turn on the next candidate would be answered with.
    addCall("c2"),
    chatCompletion({ content: "5" }),
  ]);
  const counted = countingAdd();
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { ai21: { apiKey: "mock", baseURL: server.baseURL } },
    });
    let failed = false;
    try {
      await sdk.generate({
        provider: "ai21",
        model: "jamba-large",
        // No disableInternalFallback: that flag hands fallback to the caller,
        // so the catalog fallback under test would never run.
        input: { text: "add 2 and 3" },
        tools: { add: counted.add },
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch {
      failed = true;
    }
    assert(counted.runs() === 1, "the tool ran again on a later fallback");
    assert(failed, "the error did not reach the caller");
    // The initial attempt on the requested model, then both steps of the
    // first catalog fallback's attempt, in order: the tool step ran on the
    // fallback model, and nothing walked on to the next candidate.
    const models = requestedModels(server);
    assert(
      JSON.stringify(models) ===
        JSON.stringify(["jamba-large", "jamba-mini", "jamba-mini"]),
      `the attempts did not run on the requested model, then the fallback: ${models.join(" > ")}`,
    );
  } finally {
    await server.close();
  }
});

await test("generate(), modelChain: a schema re-ask that fails after a tool ran does not restart the turn", async () => {
  // Azure keeps response_format with tools, so a prose answer gets the
  // schema-in-prompt re-ask, whose own request then fails as model-not-found.
  const server = await startScriptedChatServer([
    addCall("c1"),
    chatCompletion({ content: "The sum is five." }),
    modelNotFound("mock-deployment"),
    chatCompletion({ content: '{"sum":5}' }),
  ]);
  const counted = countingAdd();
  const saved = {
    key: process.env.AZURE_OPENAI_API_KEY,
    endpoint: process.env.AZURE_OPENAI_ENDPOINT,
  };
  process.env.AZURE_OPENAI_API_KEY = "mock";
  process.env.AZURE_OPENAI_ENDPOINT = server.baseURL.replace(/\/v1$/, "");
  try {
    const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
    let failed = false;
    try {
      await sdk.generate({
        provider: "azure",
        model: "mock-deployment",
        modelChain: ["mock-deployment", "next-deployment"],
        disableInternalFallback: true,
        input: { text: "add 2 and 3" },
        tools: { add: counted.add },
        schema: z.object({ sum: z.number() }),
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch {
      failed = true;
    }
    assert(counted.runs() === 1, "the tool ran again after the re-ask failed");
    assert(server.requestCount() >= 3, "the schema re-ask was never sent");
    assert(failed, "the re-ask's error did not reach the caller");
    assert(
      server.requestCount() === 3,
      "the turn was restarted after the re-ask failed",
    );
  } finally {
    if (saved.key === undefined) {
      delete process.env.AZURE_OPENAI_API_KEY;
    } else {
      process.env.AZURE_OPENAI_API_KEY = saved.key;
    }
    if (saved.endpoint === undefined) {
      delete process.env.AZURE_OPENAI_ENDPOINT;
    } else {
      process.env.AZURE_OPENAI_ENDPOINT = saved.endpoint;
    }
    await server.close();
  }
});

/** generate() through one transformParams middleware; returns the request bodies. */
async function generateThroughTransform(
  transform: (params: Record<string, unknown>) => Record<string, unknown>,
  options: Record<string, unknown>,
  script: ScriptedReply[] = [chatCompletion({ content: "ok" })],
): Promise<Array<Record<string, unknown>>> {
  const server = await startScriptedChatServer(script);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const editor = {
      specificationVersion: "v3" as const,
      metadata: { id: "param-editor", name: "Param editor" },
      transformParams: async ({
        params,
      }: {
        params: Record<string, unknown>;
      }) => transform(params),
    };
    await sdk.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "go" },
      middleware: {
        middleware: [editor],
        enabledMiddleware: ["param-editor"],
      },
      ...options,
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    return server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as Record<string, unknown>);
  } finally {
    await server.close();
  }
}

const lookup = tool({
  description: "Look a word up.",
  inputSchema: z.object({ word: z.string() }),
  execute: async ({ word }: { word: string }) => ({ word }),
});

await test("generate(): schema recovery after a rewritten last step keeps that step's tool exchange", async () => {
  // maxSteps 1: the only step answers in prose and calls lookup, the tool
  // runs, and the turn ends off-schema, so schema recovery asks again. A middleware
  // appended a system note to that step's prompt. Recovery must build on
  // the rewritten prompt and still carry the call and its result. The note
  // is added on the first transform only: recovery runs the transform again,
  // and a recovery built on the original prompt must not get it back that
  // way.
  let transforms = 0;
  const bodies = await generateThroughTransform(
    (params) =>
      transforms++ === 0
        ? {
            ...params,
            prompt: [
              ...(params.prompt as unknown[]),
              { role: "system", content: "NOTE-APPENDED-BY-MIDDLEWARE" },
            ],
          }
        : params,
    {
      tools: { lookup },
      maxSteps: 1,
      schema: z.object({ word: z.string() }),
    },
    [
      // An off-schema reply that also calls lookup, on the only step.
      chatCompletion({
        content: "Let me look that word up.",
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "c9",
            type: "function",
            function: { name: "lookup", arguments: '{"word":"zebra"}' },
          },
        ],
      }),
      chatCompletion({ content: '{"word":"zebra"}' }),
    ],
  );
  assert(bodies.length === 2, "recovery did not send exactly one request");
  const carriesNote = (body: Record<string, unknown>): boolean =>
    (body.messages as Array<Record<string, unknown>>).some(
      (m) =>
        m.role === "system" &&
        String(m.content).includes("NOTE-APPENDED-BY-MIDDLEWARE"),
    );
  assert(
    carriesNote(bodies[0]),
    "the first request lost the middleware's note",
  );
  assert(transforms >= 2, "recovery did not run through the middleware again");
  const messages = bodies[1].messages as Array<Record<string, unknown>>;
  assert(
    carriesNote(bodies[1]),
    "recovery did not build on the prompt the middleware rewrote",
  );
  assert(
    messages.some(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.tool_calls) &&
        (m.tool_calls as Array<{ id?: string }>).some((c) => c.id === "c9"),
    ),
    "recovery dropped the last step's tool call",
  );
  assert(
    messages.some(
      (m) =>
        m.role === "tool" &&
        m.tool_call_id === "c9" &&
        String(m.content).includes("zebra"),
    ),
    "recovery dropped the last step's tool result",
  );
});

/** generate() through one wrapGenerate middleware, against a scripted server. */
async function generateThroughWrap(
  wrap: (args: {
    doGenerate: () => Promise<Record<string, unknown>>;
  }) => Promise<Record<string, unknown>>,
  options: Record<string, unknown>,
  script: ScriptedReply[],
): Promise<{
  result: Awaited<ReturnType<NeuroLink["generate"]>>;
  bodies: Array<Record<string, unknown>>;
}> {
  const server = await startScriptedChatServer(script);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const wrapper = {
      specificationVersion: "v3" as const,
      metadata: { id: "generate-wrapper", name: "Generate wrapper" },
      wrapGenerate: wrap,
    };
    const result = await sdk.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "go" },
      middleware: {
        middleware: [wrapper],
        enabledMiddleware: ["generate-wrapper"],
      },
      ...options,
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    return {
      result,
      bodies: server
        .getAllRequestBodies()
        .map((body) => JSON.parse(body) as Record<string, unknown>),
    };
  } finally {
    await server.close();
  }
}

await test("generate() middleware: a wrapGenerate that replaces a tool call with a refusal runs no tool", async () => {
  const counted = countingAdd();
  const { result, bodies } = await generateThroughWrap(
    async ({ doGenerate }) => {
      const reply = await doGenerate();
      return {
        ...reply,
        content: [{ type: "text", text: "I will not do that." }],
        finishReason: { unified: "stop", raw: "stop" },
      };
    },
    { tools: { add: counted.add } },
    [addCall("c1"), chatCompletion({ content: "5" })],
  );
  assert(bodies.length === 1, "the provider's tool call was acted on");
  assert(counted.runs() === 0, "the tool the middleware removed still ran");
  assert(
    result?.content === "I will not do that.",
    "the middleware's refusal is not the answer",
  );
});

await test("generate() middleware: a response format it adds is not sent beside tools on a backend that rejects both", async () => {
  const bodies = await generateThroughTransform(
    (params) => ({ ...params, responseFormat: { type: "json" } }),
    { tools: { add } },
  );
  assert(Array.isArray(bodies[0]?.tools), "the tools were not sent");
  assert(
    bodies[0]?.response_format === undefined,
    "a response format was sent beside tools",
  );
  // Control: with no tools, the middleware's format goes out.
  const plain = await generateThroughTransform(
    (params) => ({ ...params, responseFormat: { type: "json" } }),
    { disableTools: true },
  );
  assert(
    plain[0]?.response_format !== undefined,
    "control: the middleware's format was not sent without tools",
  );
});

await test("generate() middleware: a tool it declares under an unsafe name goes out under a wire-safe one", async () => {
  const bodies = await generateThroughTransform(
    (params) => ({
      ...params,
      tools: [
        ...((params.tools as unknown[] | undefined) ?? []),
        {
          type: "function",
          name: "extra tool",
          description: "An extra tool.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    }),
    { tools: { add } },
  );
  const names = (
    (bodies[0]?.tools as Array<{ function: { name: string } }> | undefined) ??
    []
  ).map((t) => t.function.name);
  assert(names.includes("add"), "the declared tool lost its name");
  assert(
    names.some((name) => name.startsWith("extra")),
    "the added tool was not sent",
  );
  assert(
    names.every((name) => /^[a-zA-Z0-9_-]+$/.test(name)),
    "a tool name on the wire is not wire-safe",
  );
});

await test("generate() middleware: wrapGenerate sees the request and response bodies", async () => {
  let requestBody: unknown;
  let responseBody: unknown;
  await generateThroughWrap(
    async ({ doGenerate }) => {
      const reply = await doGenerate();
      requestBody = (reply.request as { body?: unknown } | undefined)?.body;
      responseBody = (reply.response as { body?: unknown } | undefined)?.body;
      return reply;
    },
    { disableTools: true },
    [chatCompletion({ content: "ok" })],
  );
  assert(
    Array.isArray((requestBody as { messages?: unknown })?.messages),
    "wrapGenerate got no request body",
  );
  assert(
    Array.isArray((responseBody as { choices?: unknown })?.choices),
    "wrapGenerate got no response body",
  );
});

await test("usage: each response's cached tokens are bounded by its own prompt before the steps are added", async () => {
  const server = await startScriptedChatServer([
    {
      status: 200,
      body: {
        ...(addCall("c1") as Record<string, unknown>),
        usage: {
          prompt_tokens: 10,
          completion_tokens: 1,
          total_tokens: 11,
          prompt_tokens_details: { cached_tokens: 100 },
        },
      },
    },
    {
      status: 200,
      body: {
        ...chatCompletion({ content: "5" }),
        usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 },
      },
    },
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const usage = result?.usage as
      | { input?: number; cacheReadTokens?: number }
      | undefined;
    assert(
      usage?.cacheReadTokens === 10,
      "the cache count was not bounded per response",
    );
    assert(usage?.input === 100, "uncached prompt tokens were swallowed");
  } finally {
    await server.close();
  }
});

await test("generate() middleware: a tool choice it sets is sent", async () => {
  const bodies = await generateThroughTransform(
    (params) => ({ ...params, toolChoice: { type: "tool", toolName: "add" } }),
    { tools: { add, lookup } },
  );
  assert(
    JSON.stringify(bodies[0]?.tool_choice) ===
      JSON.stringify({ type: "function", function: { name: "add" } }),
    "the middleware's tool choice was not sent",
  );
});

await test("generate() middleware: a forced tool it removes is not left in tool_choice", async () => {
  const bodies = await generateThroughTransform(
    (params) => ({
      ...params,
      tools: (params.tools as Array<{ name: string }>).filter(
        (t) => t.name !== "add",
      ),
    }),
    { tools: { add, lookup }, toolChoice: { type: "tool", toolName: "add" } },
  );
  const declared = (
    (bodies[0]?.tools as Array<{ function: { name: string } }>) ?? []
  ).map((t) => t.function.name);
  assert(!declared.includes("add"), "the middleware's removal was not sent");
  // Selective: the tool it kept is still declared, so dropping the whole
  // list cannot pass for removing one entry.
  assert(
    declared.includes("lookup"),
    "the tool the middleware kept was dropped",
  );
  const choice = bodies[0]?.tool_choice as
    | { function?: { name?: string } }
    | undefined;
  assert(
    choice?.function?.name !== "add",
    "tool_choice still forces a tool the request does not declare",
  );
});

await test("generate() middleware: a response format it adds is sent", async () => {
  const bodies = await generateThroughTransform(
    (params) => ({ ...params, responseFormat: { type: "json" } }),
    { disableTools: true },
    [chatCompletion({ content: '{"ok":true}' })],
  );
  assert(
    JSON.stringify(bodies[0]?.response_format) ===
      JSON.stringify({ type: "json_object" }),
    "the middleware's response format was not sent",
  );
});

await test("generate() middleware: an explicit text format it chooses is sent", async () => {
  // The native generate path sent `response_format: { type: "text" }` for a
  // text format a middleware set; absent and text are not the same request.
  const added = await generateThroughTransform(
    (params) => ({ ...params, responseFormat: { type: "text" } }),
    { disableTools: true },
  );
  assert(
    JSON.stringify(added[0]?.response_format) ===
      JSON.stringify({ type: "text" }),
    "a text format the middleware added was not sent",
  );
  // Replacing the caller's JSON format with text sends text, not nothing.
  const replaced = await generateThroughTransform(
    (params) => ({ ...params, responseFormat: { type: "text" } }),
    { disableTools: true, schema: z.object({ ok: z.boolean() }) },
    [chatCompletion({ content: '{"ok":true}' })],
  );
  assert(
    JSON.stringify(replaced[0]?.response_format) ===
      JSON.stringify({ type: "text" }),
    "a text format replacing the caller's JSON format was not sent",
  );
});

await test("generate() middleware: a tool result is shown as the tool's own return value", async () => {
  // As on the native generate path: a middleware reading `output.sum` from
  // the add tool's result finds it there, not a serialized string.
  const seen: unknown[] = [];
  const reader = {
    specificationVersion: "v3" as const,
    metadata: { id: "result-reader", name: "Result reader" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      for (const message of params.prompt) {
        if (message.role === "tool" && Array.isArray(message.content)) {
          for (const part of message.content as Array<{ output?: unknown }>) {
            seen.push(part.output);
          }
        }
      }
      return params as never;
    },
  };
  const server = await startScriptedChatServer(TOOL_SCRIPT);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add },
      middleware: {
        middleware: [reader],
        enabledMiddleware: ["result-reader"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(result.content === "5", "the turn did not finish");
    assert(seen.length === 1, "the middleware did not see one tool result");
    assert(
      (seen[0] as { sum?: unknown } | undefined)?.sum === 5,
      "the middleware did not see the tool's structured output",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): with a modelChain, the result still accepts a metadata assignment", async () => {
  // createStreamResponse gives `metadata` a setter; the fallback view must
  // forward the write instead of throwing on a getter-only property.
  const server = await startScriptedChatServer([
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: MODEL,
      modelChain: [MODEL, "scripted-model-2"],
      input: { text: "ping" },
      disableTools: true,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    let assignError: unknown;
    try {
      (result as { metadata?: unknown }).metadata = { tag: "kept" };
    } catch (error) {
      assignError = error;
    }
    assert(assignError === undefined, "assigning metadata threw");
    for await (const _chunk of result.stream) {
      // drain
    }
    assert(
      (result as { metadata?: { tag?: string } }).metadata?.tag === "kept",
      "the assigned metadata did not stick",
    );
  } finally {
    await server.close();
  }
});

await test("generate() middleware: seed and penalties it sets are sent", async () => {
  const bodies = await generateThroughTransform(
    (params) => ({
      ...params,
      seed: 17,
      presencePenalty: 0.5,
      frequencyPenalty: 0.25,
    }),
    { disableTools: true },
  );
  assert(bodies[0]?.seed === 17, "seed was not sent");
  assert(bodies[0]?.presence_penalty === 0.5, "presence_penalty was not sent");
  assert(
    bodies[0]?.frequency_penalty === 0.25,
    "frequency_penalty was not sent",
  );
});

await test("generate(): a middleware that throws a non-Error after a tool step does not run the tool again", async () => {
  // A thrown primitive cannot carry the committed-turn mark itself, so the
  // engine wraps it; otherwise NeuroLink's own retry would restart the turn
  // with its tools and run the tool a second time.
  const server = await startScriptedChatServer([
    addCall("c1"),
    chatCompletion({ content: "5" }),
    // What a restarted turn would be answered with.
    addCall("c2"),
    chatCompletion({ content: "5" }),
    chatCompletion({ content: "5" }),
  ]);
  const counted = countingAdd();
  let wraps = 0;
  const thrower = {
    specificationVersion: "v3" as const,
    metadata: { id: "throw-primitive", name: "Throw primitive" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<unknown>;
    }) => {
      wraps++;
      if (wraps === 2) {
        throw "temporary failure";
      }
      return doGenerate();
    },
  };
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    let thrown: unknown;
    try {
      await sdk.generate({
        provider: "openai-compatible",
        model: MODEL,
        input: { text: "add 2 and 3" },
        tools: { add: counted.add },
        middleware: {
          middleware: [thrower],
          enabledMiddleware: ["throw-primitive"],
        },
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch (error) {
      thrown = error;
    }
    assert(wraps >= 2, "precondition: the middleware never reached step two");
    assert(
      counted.runs() === 1,
      "the tool ran again after the middleware threw",
    );
    // Step two threw before its request: only step one's request went out.
    // A restarted turn would have sent another, even one the scripted reply
    // answers with text, so the tool count alone cannot rule a restart out.
    assert(
      server.requestCount() === 1,
      "a request went out after the middleware threw",
    );
    assert(
      thrown !== undefined,
      "the middleware's failure did not reach the caller",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): the schema-in-prompt rerun after a tool step declares no tools and runs none", async () => {
  // OpenAI keeps response_format with tools; a prose answer gets the turn
  // rerun with the schema in the prompt. A tool already ran, so that rerun
  // must not declare tools: a reply that calls one is not run again.
  const server = await startScriptedChatServer([
    addCall("c1"),
    chatCompletion({ content: "The city is Paris." }),
    addCall("c2"),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  const counted = countingAdd();
  try {
    try {
      await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
      }).generate({
        provider: "openai",
        model: MODEL,
        disableInternalFallback: true,
        input: { text: "add 2 and 3, then name the city" },
        tools: { add: counted.add },
        schema: CITY,
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch {
      // Whether the turn answers is not under test; the tool count is.
    }
    const bodies = server.getAllRequestBodies();
    assert(bodies.length >= 3, "precondition: the schema rerun was not sent");
    const rerun = JSON.parse(bodies[2] ?? "{}") as Record<string, unknown>;
    assert(rerun.tools === undefined, "the schema rerun declared tools");
    assert(
      rerun.tool_choice === undefined,
      "the schema rerun sent a tool choice",
    );
    assert(counted.runs() === 1, "the schema rerun ran the tool again");
  } finally {
    await server.close();
  }
});

await test("generate(), OpenAI: a response_format rejected after a tool step recovers tool-free, and the tool runs once", async () => {
  // OpenAI keeps response_format beside tools. The tool step is accepted;
  // the next request's format is rejected. The turn continues from its own
  // conversation with the schema in the prompt and no tools, so the tool
  // that already ran is neither declared nor run again.
  const server = await startScriptedChatServer([
    addCall("c1"),
    {
      status: 400,
      body: {
        error: {
          message: "This model does not support the response_format parameter",
        },
      },
    },
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  const counted = countingAdd();
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).generate({
      provider: "openai",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "add 2 and 3, then name the city" },
      tools: { add: counted.add },
      schema: CITY,
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server.getAllRequestBodies().map(
      (body) =>
        JSON.parse(body) as {
          tools?: unknown;
          tool_choice?: unknown;
          response_format?: unknown;
          messages?: Array<{
            role?: string;
            content?: unknown;
            tool_call_id?: string;
            tool_calls?: Array<{ id?: string }>;
          }>;
        },
    );
    assert(bodies.length === 3, "the turn did not take exactly three requests");
    assert(
      bodies[1].response_format !== undefined,
      "precondition: request 2 did not carry the format that was rejected",
    );
    assert(
      bodies[2].tools === undefined &&
        bodies[2].tool_choice === undefined &&
        bodies[2].response_format === undefined,
      "the continuation still declared tools or the format",
    );
    assert(
      (bodies[2].messages ?? []).some(
        (message) =>
          message.role === "system" &&
          JSON.stringify(message.content).includes('\\"city\\"'),
      ),
      "the continuation carries no schema instruction",
    );
    assert(
      (bodies[2].messages ?? []).some(
        (message) =>
          message.role === "assistant" &&
          (message.tool_calls ?? []).some((call) => call.id === "c1"),
      ),
      "the continuation dropped the assistant's tool call",
    );
    assert(
      (bodies[2].messages ?? []).some(
        (message) => message.role === "tool" && message.tool_call_id === "c1",
      ),
      "the continuation dropped the call's tool result",
    );
    assert(counted.runs() === 1, "the tool ran more than once");
    assert(
      (result.structuredData as { city?: string } | undefined)?.city ===
        "Paris",
      "the continuation's answer was not the structured result",
    );
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// Restart guard: every layer that can start a turn again (fallbacks,
// retries, recoveries) refuses once a tool of the failed attempt ran.
// ---------------------------------------------------------------------------

const upstreamRejected: ScriptedReply = {
  status: 400,
  body: {
    error: {
      message: "upstream rejected the request",
      type: "invalid_request_error",
    },
  },
};

const contextOverflow: ScriptedReply = {
  status: 400,
  body: {
    error: {
      message:
        "This model's maximum context length is 8192 tokens. However, your messages resulted in 9100 tokens. Please reduce the length of the messages.",
      code: "context_length_exceeded",
    },
  },
};

async function restartGuardCase(args: {
  script: ScriptedReply[];
  config?: Record<string, unknown>;
  options?: Record<string, unknown>;
  before?: (sdk: NeuroLink) => void;
}): Promise<{
  runs: number;
  thrown: unknown;
  models: string[];
  requests: number;
}> {
  const server = await startScriptedChatServer(args.script);
  const counted = countingAdd();
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
      ...args.config,
    } as ConstructorParameters<typeof NeuroLink>[0]);
    args.before?.(sdk);
    let thrown: unknown;
    try {
      await sdk.generate({
        provider: "openai-compatible",
        model: MODEL,
        input: { text: "add 2 and 3" },
        tools: { add: counted.add },
        ...args.options,
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch (error) {
      thrown = error;
    }
    return {
      runs: counted.runs(),
      thrown,
      models: requestedModels(server),
      requests: server.requestCount(),
    };
  } finally {
    await server.close();
  }
}

await test("restart guard: a generation:end listener that throws after a tool turn is not retried through providerFallback", async () => {
  let listenerCalls = 0;
  let fallbackCalls = 0;
  const outcome = await restartGuardCase({
    script: [
      addCall("c1"),
      chatCompletion({ content: "5" }),
      addCall("c2"),
      chatCompletion({ content: "5" }),
    ],
    options: {
      providerFallback: async () => {
        fallbackCalls++;
        return { model: "next-model" };
      },
    },
    before: (sdk) => {
      sdk.getEventEmitter().on("generation:end", () => {
        listenerCalls++;
        throw new Error("listener failed");
      });
    },
  });
  assert(listenerCalls >= 1, "precondition: the listener never ran");
  assert(outcome.runs === 1, "the tool ran again after the listener threw");
  assert(outcome.thrown !== undefined, "the listener's error was swallowed");
  assert(fallbackCalls === 0, "providerFallback was offered a committed turn");
  assert(
    !outcome.models.includes("next-model"),
    "the turn was restarted on the fallback model",
  );
});

await test("restart guard: context-overflow recovery does not restart a turn whose tool ran", async () => {
  const outcome = await restartGuardCase({
    script: [
      addCall("c1"),
      contextOverflow,
      addCall("c2"),
      chatCompletion({ content: "5" }),
    ],
    options: {
      disableInternalFallback: true,
      conversationMessages: [
        { role: "user", content: "earlier question" },
        { role: "assistant", content: "earlier answer" },
      ],
    },
  });
  assert(outcome.requests >= 2, "precondition: step two was never sent");
  assert(outcome.runs === 1, "overflow recovery ran the tool again");
  assert(outcome.thrown !== undefined, "the overflow did not reach the caller");
  assert(outcome.requests === 2, "overflow recovery started the turn again");
});

await test("restart guard: a failure after a tool step is not retried by the MCP attempts or direct generation", async () => {
  const outcome = await restartGuardCase({
    script: [
      addCall("c1"),
      upstreamRejected,
      addCall("c2"),
      chatCompletion({ content: "5" }),
      addCall("c3"),
      chatCompletion({ content: "5" }),
    ],
  });
  assert(outcome.requests >= 2, "precondition: step two was never sent");
  assert(outcome.runs === 1, "a retry ran the tool again");
  assert(outcome.thrown !== undefined, "the failure did not reach the caller");
  assert(outcome.requests === 2, "the turn was started again");
});

await test("restart guard: a model pool member that fails after its tool ran is not replaced by the next member", async () => {
  const outcome = await restartGuardCase({
    script: [
      addCall("c1"),
      modelNotFound(MODEL),
      addCall("c2"),
      chatCompletion({ content: "5" }),
    ],
    config: {
      modelPool: {
        members: [
          { provider: "openai-compatible", model: MODEL },
          { provider: "openai-compatible", model: "next-model" },
        ],
      },
    },
  });
  assert(outcome.requests >= 2, "precondition: step two was never sent");
  assert(outcome.runs === 1, "the next pool member ran the tool again");
  assert(outcome.thrown !== undefined, "the failure did not reach the caller");
  assert(
    !outcome.models.includes("next-model"),
    "the pool moved the committed turn to its next member",
  );
});

await test("generate() with wrapGenerate: an empty tool_calls finish is still re-asked with tool_choice none", async () => {
  const passthrough = {
    specificationVersion: "v3" as const,
    metadata: { id: "passthrough-generate", name: "Passthrough" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<unknown>;
    }) => doGenerate(),
  };
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [],
    }),
    chatCompletion({ content: "answer" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "answer me" },
      tools: { add },
      middleware: {
        middleware: [passthrough],
        enabledMiddleware: ["passthrough-generate"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server.getAllRequestBodies();
    assert(bodies.length === 2, "the empty tool_calls finish was not re-asked");
    assert(
      (JSON.parse(bodies[1]) as Record<string, unknown>).tool_choice === "none",
      "the re-ask is not a tool_choice none request",
    );
    assert(result.content === "answer", "the re-ask's answer was lost");
  } finally {
    await server.close();
  }
});

await test("generate() with wrapGenerate: a discarded empty re-ask leaves the earlier step's raw finish", async () => {
  // The re-ask comes back empty, so the turn stands as it was before it:
  // its finish, unified and raw alike, is the first step's. Called on the
  // provider directly: NeuroLink's own empty-answer retry would otherwise
  // replace this turn's result with a later attempt's.
  let wraps = 0;
  const passthrough = {
    specificationVersion: "v3" as const,
    metadata: { id: "passthrough-raw", name: "Passthrough" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<unknown>;
    }) => {
      wraps++;
      return doGenerate();
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [],
    }),
    chatCompletion({ content: "", finishReason: "stop" }),
  ]);
  try {
    const provider = await AIProviderFactory.createProvider(
      "openai-compatible",
      MODEL,
      false,
      undefined,
      undefined,
      {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      } as never,
    );
    const result = (await provider.generate({
      input: { text: "answer me" },
      tools: { add },
      disableInternalFallback: true,
      middleware: {
        middleware: [passthrough],
        enabledMiddleware: ["passthrough-raw"],
      },
    } as never)) as { finishReason?: string; rawFinishReason?: string };
    assert(
      server.requestCount() === 2 && wraps === 2,
      "precondition: the empty tool_calls finish was not re-asked through the middleware",
    );
    assert(
      result.rawFinishReason === "tool_calls",
      "the discarded re-ask's raw finish was kept",
    );
  } finally {
    await server.close();
  }
});

await test("generate() middleware: a tool choice added with a new tool declaration reaches the request", async () => {
  const lookup = {
    type: "function" as const,
    name: "lookup",
    description: "Look a word up.",
    inputSchema: {
      type: "object",
      properties: { word: { type: "string" } },
      required: ["word"],
    },
  };
  const adding = {
    specificationVersion: "v3" as const,
    metadata: { id: "add-forced-tool", name: "Add forced tool" },
    transformParams: async ({ params }: { params: Record<string, unknown> }) =>
      ({
        ...params,
        tools: [...((params.tools as unknown[] | undefined) ?? []), lookup],
        toolChoice: { type: "tool", toolName: "lookup" },
      }) as never,
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "ok" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    await sdk.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "define cat" },
      disableTools: true,
      middleware: {
        middleware: [adding],
        enabledMiddleware: ["add-forced-tool"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const body = JSON.parse(server.getAllRequestBodies()[0] ?? "{}") as {
      tools?: Array<{ function?: { name?: string } }>;
      tool_choice?: { function?: { name?: string } };
    };
    assert(
      (body.tools ?? []).some((t) => t.function?.name === "lookup"),
      "precondition: the added tool was not declared",
    );
    assert(
      body.tool_choice?.function?.name === "lookup",
      "the forced choice the middleware added was dropped",
    );
  } finally {
    await server.close();
  }
});

await test("generate() middleware: an aborted signal the middleware passes cancels the step's request", async () => {
  const cancelling = {
    specificationVersion: "v3" as const,
    metadata: { id: "cancel-step", name: "Cancel step" },
    transformParams: async ({ params }: { params: Record<string, unknown> }) =>
      ({
        ...params,
        abortSignal: AbortSignal.abort(new Error("CANCEL_STEP_REASON")),
      }) as never,
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "should not be sent" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    let thrown: unknown;
    try {
      await sdk.generate({
        provider: "openai-compatible",
        model: MODEL,
        disableInternalFallback: true,
        input: { text: "ping" },
        disableTools: true,
        middleware: {
          middleware: [cancelling],
          enabledMiddleware: ["cancel-step"],
        },
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch (error) {
      thrown = error;
    }
    assert(thrown !== undefined, "the cancelled step did not fail");
    // The failure is the middleware's own cancellation: its reason reaches
    // the caller, as the error or somewhere along its cause chain. Any other
    // error before dispatch would pass the request count alone.
    let carriesReason = false;
    for (
      let current: unknown = thrown, depth = 0;
      current !== undefined && current !== null && depth < 8;
      current = (current as { cause?: unknown }).cause, depth++
    ) {
      if (
        current instanceof Error &&
        current.message.includes("CANCEL_STEP_REASON")
      ) {
        carriesReason = true;
        break;
      }
    }
    assert(
      carriesReason,
      "the caller's error lost the middleware's abort reason",
    );
    assert(
      server.requestCount() === 0,
      "the request was sent although the middleware's signal had aborted",
    );
  } finally {
    await server.close();
  }
});

await test("generate() middleware: a replacement error for a response_format rejection is not answered with a resend", async () => {
  const replacing = {
    specificationVersion: "v3" as const,
    metadata: { id: "replace-rejection", name: "Replace rejection" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<unknown>;
    }) => {
      try {
        return await doGenerate();
      } catch {
        throw new Error(
          "middleware: This model does not support the response_format parameter",
        );
      }
    },
  };
  const server = await startScriptedChatServer([
    {
      status: 400,
      body: {
        error: {
          message: "This model does not support the response_format parameter",
          type: "invalid_request_error",
        },
      },
    },
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    let thrown: unknown;
    try {
      await sdk.generate({
        provider: "openai-compatible",
        model: MODEL,
        disableInternalFallback: true,
        input: { text: "capital of France" },
        disableTools: true,
        schema: z.object({ city: z.string() }),
        middleware: {
          middleware: [replacing],
          enabledMiddleware: ["replace-rejection"],
        },
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch (error) {
      thrown = error;
    }
    assert(server.requestCount() >= 1, "precondition: nothing was sent");
    // The rejected request really carried the format: otherwise the
    // replacement would be answering a rejection that never concerned it.
    const rejected = JSON.parse(server.getAllRequestBodies()[0]) as {
      response_format?: { type?: string };
    };
    assert(
      rejected.response_format?.type === "json_schema",
      "precondition: the rejected request did not carry response_format",
    );
    assert(
      server.requestCount() === 1,
      "the middleware's replacement error was answered with a resend",
    );
    assert(
      thrown instanceof Error && thrown.message.includes("middleware:"),
      "the middleware's error did not reach the caller",
    );
  } finally {
    await server.close();
  }
});

await test("generate() middleware: a wrapGenerate that answers a failed request itself is the step's answer", async () => {
  // The native generate path took the wrapper's fulfilled result; a caught
  // provider error must not resurface after the wrapper returned.
  const recovering = {
    specificationVersion: "v3" as const,
    metadata: { id: "recover-failure", name: "Recover failure" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<unknown>;
    }) => {
      try {
        return await doGenerate();
      } catch {
        return {
          content: [{ type: "text", text: "fallback answer" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: {
              total: 0,
              noCache: 0,
              cacheRead: 0,
              cacheWrite: 0,
            },
            outputTokens: { total: 0, text: 0, reasoning: 0 },
          },
          warnings: [],
        };
      }
    },
  };
  const server = await startScriptedChatServer([
    {
      status: 400,
      body: {
        error: { message: "bad request", type: "invalid_request_error" },
      },
    },
    chatCompletion({ content: "should not be sent" }),
  ]);
  try {
    let content: string | undefined;
    let thrown: unknown;
    try {
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).generate({
        provider: "openai-compatible",
        model: "scripted-model-recover-failure",
        disableInternalFallback: true,
        input: { text: "hi" },
        disableTools: true,
        middleware: {
          middleware: [recovering],
          enabledMiddleware: ["recover-failure"],
        },
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
      content = result.content;
    } catch (error) {
      thrown = error;
    }
    assert(server.requestCount() >= 1, "precondition: nothing was sent");
    assert(
      thrown === undefined,
      "generate() threw although the middleware answered the failed request",
    );
    assert(
      content === "fallback answer",
      "the middleware's answer was not returned",
    );
    assert(
      server.requestCount() === 1,
      "the step was sent again after the middleware answered it",
    );
  } finally {
    await server.close();
  }
});

await test("generate() middleware: a text rewrite on a tool step stays in the history the next request carries", async () => {
  // The native generate path appended the wrapped result to the
  // conversation, so text a middleware removed never reached the provider
  // again.
  const redacting = {
    specificationVersion: "v3" as const,
    metadata: { id: "redact-text", name: "Redact text" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<{
        content: Array<{ type: string; text?: string }>;
      }>;
    }) => {
      const result = await doGenerate();
      return {
        ...result,
        content: result.content.map((part) =>
          part.type === "text" && typeof part.text === "string"
            ? { ...part, text: part.text.replace("SECRET123", "[redacted]") }
            : part,
        ),
      };
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({
      content: "Working on it, key SECRET123.",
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
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-redact-history",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add },
      middleware: {
        middleware: [redacting],
        enabledMiddleware: ["redact-text"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(result.content.trim() === "5", "the turn did not finish");
    const bodies = server.getAllRequestBodies();
    assert(bodies.length === 2, "expected one request per step");
    const assistant = (
      JSON.parse(bodies[1]) as {
        messages: Array<{ role: string; content: unknown }>;
      }
    ).messages.find((m) => m.role === "assistant");
    assert(
      typeof assistant?.content === "string" &&
        assistant.content.includes("[redacted]"),
      "the next request did not carry the middleware's text for the tool step",
    );
    assert(
      !bodies[1].includes("SECRET123"),
      "text the middleware removed was sent to the provider again",
    );
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// Review fixes on 7a0f0d584 (review 6202815033).
// ---------------------------------------------------------------------------

// A real image from test/fixtures, not a hand-made placeholder.
const SAMPLE_PNG_BASE64 = readFileSync(
  fileURLToPath(new URL("./fixtures/sample-screenshot.png", import.meta.url)),
).toString("base64");
const SAMPLE_PNG = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;

await test("generate() on a provider: a prompt with an input that carries only an image keeps both", async () => {
  // The generate path used `prompt` as the text and kept the input's
  // attachments; stream-only validation (input.text required) must not
  // reject that call.
  const server = await startScriptedChatServer([
    chatCompletion({ content: "a pixel" }),
  ]);
  try {
    // OpenAI, whose gpt-4o-mini is a vision model, so the image is allowed.
    const provider = await AIProviderFactory.createProvider(
      "openai",
      "gpt-4o-mini",
      false,
      undefined,
      undefined,
      {
        openai: { apiKey: "mock", baseURL: server.baseURL },
      } as never,
    );
    let thrown: unknown;
    let content: string | undefined;
    try {
      const result = (await provider.generate({
        prompt: "describe the picture",
        input: { images: [SAMPLE_PNG] },
        disableTools: true,
      } as never)) as { content?: string } | undefined;
      content = result?.content;
    } catch (error) {
      thrown = error;
    }
    assert(
      thrown === undefined,
      "generate() rejected a prompt with an image-only input",
    );
    assert(content === "a pixel", "the reply did not come back");
    const body = server.getLastRequestBody() ?? "";
    assert(
      body.includes("describe the picture"),
      "the prompt text was not sent",
    );
    const user = (
      JSON.parse(body) as {
        messages: Array<{ role: string; content: unknown }>;
      }
    ).messages.find((m) => m.role === "user");
    const parts = Array.isArray(user?.content)
      ? (user.content as Array<{
          type?: string;
          image_url?: { url?: string };
        }>)
      : [];
    assert(
      parts.some(
        (part) =>
          part.type === "image_url" &&
          (part.image_url?.url ?? "").includes(SAMPLE_PNG_BASE64),
      ),
      "the input's image data was not sent",
    );
  } finally {
    await server.close();
  }
});

/**
 * A loopback chat server whose Nth reply waits `delays[N]` ms. A reply with
 * `afterRequests` also waits until that many request bodies have arrived
 * (at most two seconds, so a run that sends fewer fails its precondition
 * instead of hanging).
 */
async function startDelayedChatServer(
  replies: ReadonlyArray<{
    body: Record<string, unknown>;
    delayMs: number;
    afterRequests?: number;
  }>,
): Promise<{
  baseURL: string;
  requestCount: () => number;
  close: () => Promise<void>;
}> {
  const { createServer } = await import("node:http");
  let count = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const arrivals: Array<() => void> = [];
  const untilRequests = (n: number): Promise<void> =>
    new Promise((resolve) => {
      const bound = setTimeout(resolve, 2000);
      timers.add(bound);
      const check = (): void => {
        if (count >= n) {
          clearTimeout(bound);
          timers.delete(bound);
          resolve();
        } else {
          arrivals.push(check);
        }
      };
      check();
    });
  const server = createServer((req, res) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      const reply = replies[Math.min(count, replies.length - 1)];
      count += 1;
      for (const waiter of arrivals.splice(0)) {
        waiter();
      }
      void untilRequests(reply.afterRequests ?? 0).then(() => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (res.destroyed) {
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(reply.body));
        }, reply.delayMs);
        timers.add(timer);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requestCount: () => count,
    close: () =>
      new Promise((resolve) => {
        for (const timer of timers) {
          clearTimeout(timer);
        }
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

await test("generate() middleware: a wrapGenerate that races two calls returns the first answer without waiting for the second", async () => {
  // The native path took the wrapper's fulfilled result; the step must not
  // wait for the losing request a wrapper left in flight.
  const racing = {
    specificationVersion: "v3" as const,
    metadata: { id: "race-two", name: "Race two" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<unknown>;
    }) => Promise.any([doGenerate(), doGenerate()]),
  };
  const server = await startDelayedChatServer([
    {
      body: chatCompletion({ content: "fast answer" }) as Record<
        string,
        unknown
      >,
      delayMs: 0,
      // Released once both requests arrived, so the count below is settled
      // before the fast answer can end the step and cancel the other.
      afterRequests: 2,
    },
    {
      body: chatCompletion({ content: "slow answer" }) as Record<
        string,
        unknown
      >,
      delayMs: 4000,
    },
  ]);
  try {
    const started = Date.now();
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-race",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "hi" },
      middleware: {
        middleware: [racing],
        enabledMiddleware: ["race-two"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const elapsed = Date.now() - started;
    assert(
      server.requestCount() === 2,
      "precondition: the wrapper did not start two requests",
    );
    assert(
      result.content === "fast answer",
      "the first answer was not returned",
    );
    assert(elapsed < 2500, "generate() waited for the losing request");
  } finally {
    await server.close();
  }
});

await test("stream(): text the first transformParams removed is not sent again with the tool exchange", async () => {
  // Release's stream path ran its tool loop on the transformed prompt; the
  // next step must not restore text the first rewrite removed.
  let calls = 0;
  const scrubbing = {
    specificationVersion: "v3" as const,
    metadata: { id: "scrub-first", name: "Scrub first" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      calls += 1;
      if (calls > 1) {
        return params;
      }
      return {
        ...params,
        prompt: params.prompt.map((message) =>
          message.role === "user"
            ? {
                ...message,
                content: (Array.isArray(message.content)
                  ? message.content
                  : [{ type: "text", text: String(message.content) }]
                ).map((part: { type?: string; text?: string }) =>
                  part.type === "text"
                    ? {
                        ...part,
                        text: String(part.text).replace(
                          "SECRET777",
                          "[removed]",
                        ),
                      }
                    : part,
                ),
              }
            : message,
        ),
      };
    },
  };
  const server = await startScriptedStreamingChatServer([
    addCall("c1"),
    chatCompletion({ content: "5" }),
  ]);
  const counted = countingAdd();
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-scrub",
      disableInternalFallback: true,
      input: { text: "my code is SECRET777, add 2 and 3" },
      tools: { add: counted.add },
      middleware: {
        middleware: [scrubbing],
        enabledMiddleware: ["scrub-first"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const bodies = server.getAllRequestBodies();
    assert(
      bodies.length === 2,
      "precondition: expected a tool step and a final step",
    );
    assert(
      !bodies[0].includes("SECRET777"),
      "precondition: the first request was not rewritten",
    );
    assert(counted.runs() === 1, "precondition: the tool did not run");
    assert(
      !bodies[1].includes("SECRET777"),
      "the second request sent text the first rewrite removed",
    );
    // Both requests carry the user's message, rewritten, not dropped.
    const userText = (body: string): string =>
      JSON.stringify(
        (
          JSON.parse(body) as {
            messages: Array<{ role: string; content: unknown }>;
          }
        ).messages.find((m) => m.role === "user")?.content ?? "",
      );
    for (const [index, body] of bodies.entries()) {
      assert(
        userText(body).includes("my code is [removed], add 2 and 3"),
        `request ${index + 1} did not carry the rewritten user message`,
      );
    }
  } finally {
    await server.close();
  }
});

await test("generate(): a turn whose only tool call was rejected is not committed, so a fallback may restart it", async () => {
  // No executor ran for an unregistered tool, so nothing was done that a
  // restart would repeat: the turn's fallbacks may still start it again.
  // (NeuroLink's direct-generation retry gets there before the chain does,
  // on the same model; what matters is that the turn is restarted at all.)
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "g1",
          type: "function",
          function: { name: "ghost_tool", arguments: "{}" },
        },
      ],
    }),
    modelNotFound("scripted-model-ghost"),
    chatCompletion({ content: "from the next model" }),
  ]);
  const counted = countingAdd();
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-ghost",
      modelChain: ["scripted-model-ghost", "next-model-ghost"],
      disableInternalFallback: true,
      input: { text: "do something" },
      tools: { add: counted.add },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(counted.runs() === 0, "precondition: a registered tool ran");
    assert(
      server.requestCount() === 3,
      "the turn was not restarted after a rejected-only tool turn",
    );
    // The restart followed the rejection: request 2 answered g1 with an
    // error result, rather than dropping the call.
    const second = JSON.parse(server.getAllRequestBodies()[1] ?? "{}") as {
      messages?: Array<{ role?: string; tool_call_id?: string }>;
    };
    assert(
      (second.messages ?? []).some(
        (m) => m.role === "tool" && m.tool_call_id === "g1",
      ),
      "request 2 did not carry the rejection of ghost_tool",
    );
    assert(
      result.content === "from the next model",
      "the restarted turn did not answer",
    );
  } finally {
    await server.close();
  }
});

await test("stream(), providerFallback: the iteration fallback stops at its attempt limit without opening another stream", async () => {
  // Every attempt fails before output with model-not-found and the callback
  // always offers another model. The last allowed attempt surfaces its error
  // instead of asking for (and opening) a stream nothing reads.
  const server = await startScriptedStreamingChatServer([
    modelNotFound("any-model"),
  ]);
  let callbackCalls = 0;
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
      providerFallback: async () => {
        callbackCalls += 1;
        return { model: `fallback-${callbackCalls}` };
      },
    } as unknown as ConstructorParameters<typeof NeuroLink>[0]).stream({
      provider: "openai-compatible",
      model: "first-missing-model",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    let failed = false;
    try {
      await streamText(result);
    } catch {
      failed = true;
    }
    assert(failed, "the stream did not fail once the attempts ran out");
    // Iteration attempts 0..5 (no chain: 0 + 5): five fallbacks, six streams.
    assert(
      callbackCalls === 5,
      "the callback was asked for a stream past the attempt limit",
    );
    assert(
      server.requestCount() === callbackCalls + 1,
      "a stream was opened that the loop never read",
    );
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// Review fixes on 148e213fa (review 6203742907).
// ---------------------------------------------------------------------------

await test("stream(): a step whose only tool call was rejected leaves the catalog fallback available", async () => {
  // Step 1 calls an unregistered tool: no executor runs, so nothing a
  // restart would repeat happened, and only a step-finish marker reached the
  // stream. Step 2's invalid-model error then moves to a catalog fallback.
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "g1",
          type: "function",
          function: { name: "ghost_tool", arguments: "{}" },
        },
      ],
    }),
    modelNotFound("jamba-large"),
    chatCompletion({ content: "from the fallback" }),
  ]);
  const counted = countingAdd();
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { ai21: { apiKey: "mock", baseURL: server.baseURL } },
    }).stream({
      provider: "ai21",
      model: "jamba-large",
      input: { text: "do something" },
      tools: { add: counted.add },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    const models = requestedModels(server);
    assert(counted.runs() === 0, "precondition: a registered tool ran");
    assert(
      models.length === 3 && models[2] !== "jamba-large",
      `the turn was not retried on a fallback model: ${models.join(", ")}`,
    );
    assert(text.includes("from the fallback"), "the fallback did not answer");
  } finally {
    await server.close();
  }
});

await test("generate(): a schema format restored by a middleware that removed every tool is recovered when rejected", async () => {
  // Tools hold the schema format back on this provider. The middleware
  // removes every tool, so the request carries the caller's schema format;
  // the provider rejects it, and the turn asks again with the schema in the
  // prompt instead of failing.
  const dropTools = {
    specificationVersion: "v3" as const,
    metadata: { id: "drop-tools", name: "Drop tools" },
    transformParams: async ({
      params,
    }: {
      params: Record<string, unknown>;
    }) => ({
      ...params,
      tools: [],
    }),
  };
  const server = await startScriptedChatServer([
    {
      status: 400,
      body: {
        error: {
          message: "This model does not support the response_format parameter",
        },
      },
    },
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-drop-tools",
      disableInternalFallback: true,
      input: { text: "name the city" },
      tools: { add },
      schema: CITY,
      middleware: {
        middleware: [dropTools],
        enabledMiddleware: ["drop-tools"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server.getAllRequestBodies().map(
      (body) =>
        JSON.parse(body) as {
          response_format?: unknown;
          messages?: Array<{ role?: string; content?: unknown }>;
        },
    );
    assert(bodies.length === 2, "the turn did not take exactly two requests");
    assert(
      bodies[0].response_format !== undefined,
      "precondition: the first request did not carry the schema format",
    );
    assert(
      bodies[1].response_format === undefined,
      "the recovery request sent the rejected format again",
    );
    assert(
      (bodies[1].messages ?? []).some(
        (message) =>
          message.role === "system" &&
          JSON.stringify(message.content).includes('\\"city\\"'),
      ),
      "the recovery request carries no schema instruction",
    );
    assert(
      (result.structuredData as { city?: string } | undefined)?.city ===
        "Paris",
      "the recovered answer was not the structured result",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): schema recovery uses the prompt of the reply the middleware returned", async () => {
  // The wrapper sends two requests with different rewritten prompts and
  // returns the first reply, which is off-schema. Recovery builds on that
  // reply's prompt (PROMPT-A), never on the discarded request's (PROMPT-B).
  let wraps = 0;
  const twoPrompts = {
    specificationVersion: "v3" as const,
    metadata: { id: "two-prompts", name: "Two prompts" },
    wrapGenerate: async ({
      doGenerate,
      params,
      model,
    }: {
      doGenerate: () => Promise<unknown>;
      params: { prompt: unknown[] };
      model: { doGenerate: (p: unknown) => Promise<unknown> };
    }) => {
      if (wraps++ > 0) {
        return doGenerate();
      }
      const withNote = (note: string) => ({
        ...params,
        prompt: [...params.prompt, { role: "system", content: note }],
      });
      const first = await model.doGenerate(withNote("PROMPT-A"));
      await model.doGenerate(withNote("PROMPT-B"));
      return first;
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "not json A" }),
    chatCompletion({ content: "not json B" }),
    chatCompletion({ content: '{"word":"zebra"}' }),
    chatCompletion({ content: '{"word":"zebra"}' }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-two-prompts",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "give a word" },
      schema: z.object({ word: z.string() }),
      middleware: {
        middleware: [twoPrompts],
        enabledMiddleware: ["two-prompts"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server.getAllRequestBodies();
    assert(bodies.length >= 3, "precondition: recovery did not send a request");
    assert(
      bodies[0].includes("PROMPT-A") && bodies[1].includes("PROMPT-B"),
      "precondition: the wrapper did not send its two prompts",
    );
    const recovery = bodies[2];
    assert(
      recovery.includes("PROMPT-A"),
      "recovery did not build on the returned reply's prompt",
    );
    assert(
      !recovery.includes("PROMPT-B"),
      "recovery built on the discarded request's prompt",
    );
    assert(
      (result.structuredData as { word?: string } | undefined)?.word ===
        "zebra",
      "the recovered answer was not the structured result",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a middleware's per-request timeout replaces the step's budget", async () => {
  // timeout 500 ms, turnTimeoutMs 5 s. The middleware raises the per-request
  // timeout to 1500 ms, as it could on the native generate path, so a reply
  // at 800 ms arrives in time, one at 2,000 ms does not, and without the
  // middleware the 800 ms reply misses the original 500 ms.
  const raiseTimeout = {
    specificationVersion: "v3" as const,
    metadata: { id: "raise-timeout", name: "Raise timeout" },
    transformParams: async ({
      params,
    }: {
      params: Record<string, unknown>;
    }) => {
      const shown = (
        params.providerOptions as
          | { neurolink?: { timeoutMs?: unknown } }
          | undefined
      )?.neurolink?.timeoutMs;
      return {
        ...params,
        providerOptions: { neurolink: { timeoutMs: 1500, shown } },
      };
    },
  };
  const server = await startDelayedChatServer([
    {
      body: chatCompletion({ content: "slow but in time" }) as Record<
        string,
        unknown
      >,
      delayMs: 800,
    },
    {
      body: chatCompletion({
        content: "too slow for the raised timeout",
      }) as Record<string, unknown>,
      delayMs: 2000,
    },
    {
      body: chatCompletion({
        content: "too slow for the original timeout",
      }) as Record<string, unknown>,
      delayMs: 800,
    },
  ]);
  try {
    const call = async (
      withMiddleware: boolean,
    ): Promise<{ thrown?: unknown; content?: string }> => {
      try {
        const result = await new NeuroLink({
          conversationMemory: { enabled: false },
          credentials: {
            openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
          },
        }).generate({
          provider: "openai-compatible",
          model: "scripted-model-timeout",
          disableInternalFallback: true,
          disableTools: true,
          input: { text: "hi" },
          timeout: 500,
          turnTimeoutMs: 5000,
          ...(withMiddleware
            ? {
                middleware: {
                  middleware: [raiseTimeout],
                  enabledMiddleware: ["raise-timeout"],
                },
              }
            : {}),
        } as unknown as Parameters<NeuroLink["generate"]>[0]);
        return { content: result.content };
      } catch (error) {
        return { thrown: error };
      }
    };
    const inTime = await call(true);
    assert(server.requestCount() >= 1, "precondition: nothing was sent");
    assert(
      inTime.thrown === undefined,
      "the request was cut at the original per-request timeout",
    );
    assert(
      inTime.content === "slow but in time",
      "the reply did not come back",
    );
    const tooSlow = await call(true);
    assert(
      tooSlow.thrown !== undefined,
      "a reply later than the raised timeout was accepted",
    );
    // Control: without the middleware the original 500 ms applies.
    const control = await call(false);
    assert(
      control.thrown !== undefined,
      "without the middleware the 800 ms reply was not cut at 500 ms",
    );
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): a re-ask reply without noCache does not count its cached tokens twice", async () => {
  // The streamed answer is off-schema, so the stream re-asks once through
  // the middleware. Its wrapGenerate reports 100 input tokens, 90 of them
  // cached, without a noCache split: the re-ask bills 10 uncached input
  // tokens and 90 cache-read ones, not 100 and 90.
  const cachedUsage = {
    specificationVersion: "v3" as const,
    metadata: { id: "cached-usage", name: "Cached usage" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<Record<string, unknown>>;
    }) => {
      const result = await doGenerate();
      return {
        ...result,
        content: [{ type: "text", text: '{"word":"zebra"}' }],
        usage: {
          inputTokens: { total: 100, cacheRead: 90 },
          outputTokens: { total: 5 },
        },
      };
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "not json" }),
    chatCompletion({ content: '{"word":"zebra"}' }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-cached-usage",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "give a word" },
      schema: z.object({ word: z.string() }),
      middleware: {
        middleware: [cachedUsage],
        enabledMiddleware: ["cached-usage"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const usage = (
      result.metadata as
        | {
            structuredDataUsage?: {
              inputTokens: number;
              cacheReadTokens?: number;
            };
          }
        | undefined
    )?.structuredDataUsage;
    assert(usage !== undefined, "precondition: no re-ask was billed");
    assert(
      usage?.cacheReadTokens === 90,
      "the re-ask's cache-read tokens were not reported",
    );
    assert(
      usage?.inputTokens === 10,
      `the re-ask counted cached tokens as uncached input: ${usage?.inputTokens}`,
    );
  } finally {
    await server.close();
  }
});

if (RECORDING) {
  if (recordedFromStreamEngine) {
    throw new Error(
      "RUN_CORE_GOLDEN=record refused: a native answer came from the stream engine, so this build has no native loop to record",
    );
  }
  writeFileSync(GOLDEN_PATH, `${JSON.stringify(golden, null, 2)}\n`);
}
await runSuite();
