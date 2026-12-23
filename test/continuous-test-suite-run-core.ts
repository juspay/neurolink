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

import { assert, defineSuite, Skip } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  chatCompletion,
  startScriptedChatServer,
  startScriptedStreamingChatServer,
  type ScriptedChatServer,
  type ScriptedReply,
} from "./helpers/mockChatServer.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  AIProviderFactory,
  NeuroLink,
  ProviderFactory,
  logger,
  tool,
} from "../dist/index.js";
import type {
  GenerateResult,
  NeuroLinkMiddleware,
  OpenAICompatChatRequest,
  RunEvent,
  RunRequest,
  RunRequestEvent,
} from "../dist/index.js";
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
 * and turn every comparison into a tautology. To record, build the merge base
 * (its `dist` has the native loop), check this suite out beside it together
 * with this head's `test/fixtures/run-core-native-golden.json` (the merge base
 * has none, and recording reads it as the reference for answers that must not
 * go missing), and run once with `NEUROLINK_SKIP_DIST_FRESHNESS_CHECK=1` so the freshness check
 * does not stop the run; ordinary runs keep that check.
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

const VOLATILE_FIELDS = new Set(["responseTime", "startedAt", "durationMs"]);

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
    // A recording may wrap its results ({ result, bodies }, { results }):
    // each underlying result is checked, not only the wrapper.
    const wrapped = value as {
      result?: unknown;
      results?: unknown[];
    } | null;
    const underlying = [
      value,
      wrapped?.result,
      ...(Array.isArray(wrapped?.results) ? wrapped.results : []),
    ];
    if (
      underlying.some(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          answeredByStreamEngine.get(item) === true,
      )
    ) {
      recordedFromStreamEngine = true;
    }
    // Clock readings differ on every recording and no comparison reads them.
    golden[key] = JSON.parse(
      JSON.stringify(value, (name, item: unknown) =>
        VOLATILE_FIELDS.has(name) ? undefined : item,
      ),
    ) as unknown;
    return value;
  }
  assert(key in golden, `no recorded native answer for ${key}`);
  return structuredClone(golden[key]) as T;
}

// Cases a recording skipped: they are marked head-only (`headOnly()`), or
// they failed on the build being recorded before they asked for a native
// answer. Either way they assert head-only behaviour.
const skippedInRecording: string[] = [];

/** Thrown by a case that excludes itself from a recording. */
class HeadOnlyCase extends Error {}

/**
 * Marks a case as asserting head-only behaviour: in a recording it is skipped
 * and listed (never counted as a pass), so adding or removing the mark changes
 * the reviewed `__headOnly` set. Outside a recording it does nothing.
 */
function headOnly(): void {
  if (RECORDING) {
    throw new HeadOnlyCase("head-only: excluded from the recording");
  }
}
const test = (
  name: string,
  fn: Parameters<typeof suite.test>[1],
): Promise<void> =>
  suite.test(name, () =>
    oracleScope.run({ name, calls: 0 }, async () => {
      try {
        return await fn();
      } catch (error) {
        if (error instanceof HeadOnlyCase) {
          skippedInRecording.push(name);
          throw new Skip(error.message);
        }
        // A recording runs on the build that still has the native loop. A
        // case that fails there before it records anything has no native
        // answer to lose, so it does not fail the recording. The check at
        // the end refuses a fixture that lost an answer all the same.
        // A broken test (TypeError, ReferenceError, SyntaxError) is never a
        // head-only case: it fails the recording.
        if (
          RECORDING &&
          (oracleScope.getStore()?.calls ?? 0) === 0 &&
          !(
            error instanceof TypeError ||
            error instanceof ReferenceError ||
            error instanceof SyntaxError
          )
        ) {
          skippedInRecording.push(name);
          console.warn(
            `RUN_CORE_GOLDEN=record: "${name}" failed before it asked for a native answer and was skipped as head-only: ${error instanceof Error ? error.message : String(error)}`,
          );
          // Reported as a skip, never as a pass.
          throw new Skip("head-only: failed before a native answer");
        }
        throw error;
      }
    }),
  );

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
  headOnly();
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
  if (RECORDING) {
    // On the merge-base build schema requests stay on the native loop even
    // with the engine switched on, so there is nothing to compare: the
    // native result is recorded as it is.
    return {
      today: today.result,
      collected: collected.result,
      requests: collected.bodies.length,
    };
  }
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
  // Head-only on stream(): the native loop being recorded behaves differently.
  headOnly();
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

await test("stream({ schema }): a null answer is accepted when a JSON Schema with no validator allows null", async () => {
  // Head-only: the stream engine's structured-output recovery is new in this PR.
  headOnly();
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
      model: "scripted-model-nullable",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "answer with null" },
      schema: {
        _type: undefined as unknown,
        jsonSchema: { type: ["string", "null"] },
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    for await (const _chunk of result.stream) {
      // drain
    }
    const data = (result.metadata as Record<string, unknown> | undefined)
      ?.structuredData;
    assert(data === null, "a null the declared schema allows was dropped");
    assert(
      server.requestCount() === 1,
      "a null the declared schema allows was asked for again",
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

for (const mode of ["keep", "swap", "clone", "clone-one"] as const) {
  const reverse = mode === "swap";
  await test(`generate() middleware: equal wire results keep their types after ${mode === "swap" ? "reordering" : mode === "clone" ? "every result part is rebuilt" : mode === "clone-one" ? "one result part is rebuilt" : "an unrelated edit"}`, async () => {
    const lookup = tool({
      description: "Return a value in the requested representation.",
      inputSchema: z.object({ index: z.number() }),
      execute: async ({ index }: { index: number }) =>
        index === 1 ? 1 : String(index === 2 ? 1 : index),
    });
    const call = (index: number) =>
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: index === 3 ? "call_3" : "call_0",
            type: "function",
            function: { name: "lookup", arguments: JSON.stringify({ index }) },
          },
        ],
      });
    let invocation = 0;
    const observed: unknown[] = [];
    const inspect: NeuroLinkMiddleware = {
      specificationVersion: "v3",
      metadata: { id: "reorder-results", name: "Reorder results" },
      transformParams: async ({ params }) => {
        invocation += 1;
        const prompt = params.prompt;
        if (invocation === 3 && reverse) {
          const firstPair = prompt.splice(prompt.length - 4, 2);
          prompt.push(...firstPair);
        }
        if (invocation === 4) {
          for (const message of prompt) {
            if (message.role !== "tool") {
              continue;
            }
            for (const part of message.content) {
              if (part.type === "tool-result" && part.toolCallId === "call_0") {
                observed.push(part.output);
              }
            }
          }
        }
        // A middleware that copies every result part leaves no trace of
        // where each came from: those keep their order.
        if (mode === "clone" || mode === "clone-one") {
          let rebuilt = 0;
          for (const message of [...prompt].reverse()) {
            // "clone-one" rebuilds only the last result; the other keeps
            // its own part, and each must still get its own value.
            if (
              message.role === "tool" &&
              (mode === "clone" || rebuilt === 0)
            ) {
              message.content = message.content.map((part) => ({ ...part }));
              rebuilt++;
            }
          }
        }
        // Rebuild on every call, including the order-preserving control.
        prompt.unshift({ role: "system", content: `Step ${invocation}` });
        return params;
      },
    };
    await generateOnce(
      true,
      [call(1), call(2), call(3), chatCompletion({ content: "done" })],
      {
        model: `scripted-model-reordered-results-${mode}`,
        input: { text: "Look up three values." },
        maxSteps: 4,
        tools: { lookup },
        middleware: {
          middleware: [inspect],
          enabledMiddleware: ["reorder-results"],
        },
      },
    );
    assert(observed.length === 2, "the fourth prompt lacked both results");
    assert(
      observed[reverse ? 1 : 0] === 1 && observed[reverse ? 0 : 1] === "1",
      "structured outputs did not follow their tool exchanges",
    );
  });
}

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
  // A recording's merge-base collect path streams this request, and the plain
  // scripted server's SSE carries no reasoning text: the native answer is
  // saved, and the head-only comparison below does not apply.
  headOnly();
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

await test("run(): tagged text keeps the text event contract", async () => {
  headOnly();
  const server = await startScriptedChatServer([
    chatCompletion({ content: "tagged" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const events: RunEvent[] = [];
    for await (const event of sdk.run({
      kind: "text",
      options: {
        provider: "openai-compatible",
        model: MODEL,
        input: { text: "hello" },
        disableTools: true,
        disableInternalFallback: true,
      },
    })) {
      events.push(event);
    }
    assert(events[0]?.type === "start", "missing tagged text start");
    assert(events.at(-1)?.type === "finish", "missing tagged text finish");
    const text = events
      .map((event) => (event.type === "text" ? event.delta : ""))
      .join("");
    assert(text === "tagged", "tagged text changed");
  } finally {
    await server.close();
  }
});

await test("run(): an unknown kind stays on the text path", async () => {
  headOnly();
  const server = await startScriptedChatServer([
    chatCompletion({ content: "untagged" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    // A misspelt kind and no `input`: before the fix this went down the
    // non-text path and failed there with a TypeError.
    const events: RunEvent[] = [];
    for await (const event of sdk.run({
      kind: "vidoe",
      options: { input: { text: "hello" } },
    } as never)) {
      events.push(event);
    }
    const failure = events.find((event) => event.type === "error");
    assert(
      !(failure?.type === "error" && failure.error instanceof TypeError),
      "an unknown kind was sent down the non-text path",
    );
    assert(
      events[0]?.type === "start" || failure !== undefined,
      "an unknown kind yielded neither a start nor an error",
    );
  } finally {
    await server.close();
  }
});

await test("run(): cancelled kinds terminate before dispatch", async () => {
  headOnly();
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const controller = new AbortController();
  const reason = new Error("cancelled before dispatch");
  controller.abort(reason);
  const signal = controller.signal;
  const input = { text: "hello" };
  const requests: RunRequest[] = [
    {
      kind: "decide",
      options: {
        state: "hello",
        questions: { greeting: { type: "boolean", instructions: "Greeting?" } },
        signal,
      },
    },
    { kind: "transcribe", options: { audio: Buffer.alloc(0) }, signal },
    {
      kind: "transcribe",
      stream: true,
      options: {
        audio: (async function* () {
          yield Buffer.alloc(0);
        })(),
      },
      signal,
    },
    {
      kind: "embed",
      options: { provider: "jina", input: "hello", abortSignal: signal },
    },
    {
      kind: "image",
      options: { input, model: "dall-e-3", abortSignal: signal },
    },
    {
      kind: "video",
      options: { input, output: { mode: "video" }, abortSignal: signal },
    },
    {
      kind: "speech",
      options: { input, tts: { enabled: true }, abortSignal: signal },
    },
    {
      kind: "speech",
      stream: true,
      options: { input, tts: { enabled: true }, abortSignal: signal },
    },
  ];
  for (const request of requests) {
    const events: RunRequestEvent[] = [];
    for await (const event of sdk.run(request)) {
      events.push(event);
    }
    assert(events.length === 2, `unexpected event count for ${request.kind}`);
    assert(events[0]?.type === "start", `missing start for ${request.kind}`);
    const terminal = events[1];
    assert(
      terminal?.type === "error" && terminal.error === reason,
      `cancellation identity lost for ${request.kind}`,
    );
  }
});

await test("run(): an undefined top-level input is treated as absent", async () => {
  headOnly();
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const controller = new AbortController();
  const reason = new Error("cancelled before dispatch");
  controller.abort(reason);
  // A spread of optional fields can leave `input: undefined` on the request.
  // It must still dispatch as an embed request, not as text options.
  const request = {
    kind: "embed",
    input: undefined,
    options: {
      provider: "jina",
      input: "hello",
      abortSignal: controller.signal,
    },
  } as RunRequest;
  const events: RunRequestEvent[] = [];
  for await (const event of sdk.run(request)) {
    events.push(event);
  }
  assert(
    events.length === 2 && events[0]?.type === "start",
    "an embed request with input: undefined left the embed path",
  );
  const terminal = events[1];
  assert(
    terminal?.type === "error" && terminal.error === reason,
    "an embed request with input: undefined was not dispatched as embed",
  );
});

await test("run(): a strict instance never embeds with the host's environment key", async () => {
  headOnly();
  // A test-only value, never a real key. The fake fetch answers any embedding
  // request, so a call that reached the network with it would succeed.
  const envKey = "run-core-test-only-google-key";
  const previous = process.env.GOOGLE_AI_API_KEY;
  const previousAlt = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  const originalFetch = globalThis.fetch;
  const sentKeys: string[] = [];
  process.env.GOOGLE_AI_API_KEY = envKey;
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(
      input instanceof Request ? input.headers : init?.headers,
    );
    const key =
      headers.get("x-goog-api-key") ?? new URL(url).searchParams.get("key");
    if (key) {
      sentKeys.push(key);
    }
    return Response.json({
      embedding: { values: [0.5, 0.25] },
      embeddings: [{ values: [0.5, 0.25] }],
    });
  }) as typeof fetch;
  const embedVia = async (sdk: InstanceType<typeof NeuroLink>) => {
    const events: RunRequestEvent[] = [];
    for await (const event of sdk.run({
      kind: "embed",
      options: { provider: "google-ai", input: "hello" },
    })) {
      events.push(event);
    }
    return events;
  };
  try {
    // Precondition: the fake fetch sees the key when nothing forbids it, so
    // an empty record below means the strict call never sent it.
    const plain = await embedVia(
      new NeuroLink({ conversationMemory: { enabled: false } }),
    );
    assert(
      sentKeys.includes(envKey),
      "the fake fetch did not observe a non-strict embedding request",
    );
    assert(
      plain.some((event) => event.type === "vectors"),
      "the non-strict control did not embed",
    );
    sentKeys.length = 0;
    const strict = await embedVia(
      new NeuroLink({
        conversationMemory: { enabled: false },
        strictCredentials: true,
      }),
    );
    assert(
      !sentKeys.includes(envKey),
      "a strict instance sent the host's environment key",
    );
    assert(
      strict.at(-1)?.type === "error" &&
        !strict.some((event) => event.type === "vectors"),
      "a strict instance embedded without credentials of its own",
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) {
      delete process.env.GOOGLE_AI_API_KEY;
    } else {
      process.env.GOOGLE_AI_API_KEY = previous;
    }
    if (previousAlt !== undefined) {
      process.env.GOOGLE_GENERATIVE_AI_API_KEY = previousAlt;
    }
  }
});

await test("run(): embeddings retain batch order and omit unknown usage", async () => {
  headOnly();
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        data: [
          { index: 1, embedding: [3, 4] },
          { index: 0, embedding: [1, -2] },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("embedding endpoint did not listen");
    }
    const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
    const events: RunRequestEvent<"embed">[] = [];
    for await (const event of sdk.run({
      kind: "embed",
      options: {
        provider: "jina",
        texts: ["first", "second"],
        credentials: {
          jina: { apiKey: "mock", baseURL: `http://127.0.0.1:${address.port}` },
        },
      },
    })) {
      events.push(event);
    }
    assert(calls === 1, "unexpected embedding request count");
    assert(
      events.map((event) => event.type).join() === "start,vectors,finish",
      "incorrect embedding lifecycle",
    );
    const payload = events[1];
    assert(
      payload?.type === "vectors" &&
        JSON.stringify(payload.vectors) === "[[1,-2],[3,4]]",
      "embedding values changed",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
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
    assert(!types.includes("error"), "a successful run reported an error");
    const callAt = types.indexOf("tool-call");
    const resultAt = types.indexOf("tool-result");
    assert(callAt >= 0 && resultAt >= 0, "a tool event is missing");
    assert(callAt < resultAt, "tool result before its call");
    // Settled usage is reported once, after the turn's output and before finish.
    const usageAt = types.indexOf("usage");
    assert(
      types.filter((type) => type === "usage").length === 1,
      "usage was not reported exactly once",
    );
    assert(
      usageAt >
        Math.max(types.lastIndexOf("text"), types.lastIndexOf("tool-result")) &&
        usageAt < types.indexOf("finish"),
      "usage did not follow the turn's output and precede finish",
    );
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
    const errors: unknown[] = [];
    for await (const event of neurolink.run({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "hi" },
      disableTools: true,
    })) {
      types.push(event.type);
      if (event.type === "error") {
        errors.push(event.error);
      }
    }
    assert(types.includes("error"), "no error event for a failed call");
    assert(
      errors.some((error) =>
        (error instanceof Error ? error.message : String(error)).includes(
          "bad request",
        ),
      ),
      "the error event does not carry the scripted rejection",
    );
    assert(
      server.getAllRequestBodies().length === 1,
      "the failed run never reached the scripted provider",
    );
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
    // No provider or model on the call: the pool picks them, so the second
    // request has to name the next member, not retry the first.
    turns: [
      {
        provider: undefined,
        model: undefined,
        input: { text: "ping" },
        disableTools: true,
      },
    ],
  });
  assert(collected.results[0]?.content === "pong", "the pool did not answer");
  const asked = collected.bodies.map(
    (body) => (JSON.parse(body) as { model?: string }).model,
  );
  assert(
    JSON.stringify(asked) === JSON.stringify(["missing-model", MODEL]),
    `the pool did not move to its next member`,
  );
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
  // Head-only: the native loop being recorded behaves differently here, so a
  // recording skips this case rather than fail on it.
  headOnly();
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
  // Head-only on stream(): the native loop being recorded behaves differently.
  headOnly();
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

await test("stream(): an empty tool_calls finish a wrapStream turned into a content filter is not re-asked", async () => {
  // Head-only: the native loop being recorded has no such decision.
  headOnly();
  // The same empty `tool_calls` reply, with a wrapStream that rewrites the
  // finish and with one that passes it through (the control).
  const requestsWith = async (rewrite: boolean): Promise<number> => {
    const filter = {
      specificationVersion: "v3" as const,
      metadata: { id: "filter-empty", name: "Filter empty" },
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
                controller.enqueue(
                  rewrite && (part as { type?: unknown }).type === "finish"
                    ? {
                        ...(part as object),
                        finishReason: { unified: "content-filter", raw: "x" },
                      }
                    : part,
                );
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
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).stream({
        provider: "openai-compatible",
        model: "scripted-model-filter-empty",
        disableInternalFallback: true,
        input: { text: "answer me" },
        tools: { add },
        middleware: {
          middleware: [filter],
          enabledMiddleware: ["filter-empty"],
        },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      await streamText(result);
      return server.getAllRequestBodies().length;
    } finally {
      await server.close();
    }
  };
  assert(
    (await requestsWith(true)) === 1,
    "a re-ask went out after the middleware filtered the finish",
  );
  assert(
    (await requestsWith(false)) === 2,
    "the control: a pass-through wrapStream no longer re-asks the empty reply",
  );
});

for (const [name, reasoningSent, reasoningExpected] of [
  ["keeps its reasoning and text whole", "six times seven", "six times seven"],
  [
    "ignores a reasoning value that is not text",
    { text: "six times seven" },
    undefined,
  ],
] as const) {
  await test(`generate(): LiteLLM's collected stream reply ${name}`, async () => {
    if (process.env.NEUROLINK_LITELLM_SSE_GENERATE === "false") {
      throw new Skip("LiteLLM SSE generate is disabled");
    }
    // The streaming server sends text reasoning in two deltas, a reasoning
    // value that is not text in one, then the answer.
    const server = await startScriptedStreamingChatServer([
      {
        id: "scripted-completion",
        object: "chat.completion",
        created: 1,
        model: "scripted-model",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "forty-two",
              reasoning_content: reasoningSent,
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    ]);
    try {
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          litellm: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).generate({
        provider: "litellm",
        model: `scripted-litellm-held-reply-${typeof reasoningSent}`,
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "6 x 7" },
      });
      const bodies = server
        .getAllRequestBodies()
        .map((body) => JSON.parse(body) as { stream?: boolean });
      assert(
        bodies.length === 1 && bodies[0]?.stream === true,
        "precondition: the request did not go out once over the streaming wire",
      );
      assert(result.content === "forty-two", "the collected text is not whole");
      assert(
        (result.reasoning || undefined) === reasoningExpected,
        "the collected reasoning is not what the text deltas carried",
      );
    } finally {
      await server.close();
    }
  });
}

await test("generate({ schema }): LiteLLM discards a partial SSE reply before the schema resend", async () => {
  if (process.env.NEUROLINK_LITELLM_SSE_GENERATE === "false") {
    throw new Skip("LiteLLM SSE generate is disabled");
  }
  const server = await startScriptedStreamingChatServer([
    {
      ...chatCompletion({ content: "discarded prefix" }),
      streamError: {
        message: "This model does not support the response_format parameter",
      },
    },
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        litellm: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "litellm",
      model: "scripted-litellm-partial-format-7ctenm",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "capital of France" },
      schema: z.object({ city: z.string() }),
    });
    const bodies = server.getAllRequestBodies().map(
      (body) =>
        JSON.parse(body) as {
          stream?: boolean;
          response_format?: unknown;
          messages?: Array<{ role?: string; content?: unknown }>;
        },
    );
    assert(bodies.length === 2, "expected exactly one schema resend");
    assert(
      bodies.every((body) => body.stream === true) &&
        bodies[0].response_format !== undefined &&
        bodies[1].response_format === undefined &&
        bodies[1].messages?.some(
          (m) =>
            m.role === "system" && JSON.stringify(m.content).includes("city"),
        ) === true,
      "the requests did not exercise SSE schema recovery",
    );
    assert(
      result.content === '{"city":"Paris"}',
      "partial text leaked into the answer",
    );
    assert(
      (result.structuredData as { city?: string } | undefined)?.city ===
        "Paris",
      "the recovered object was missing",
    );
    assert(
      result.usage?.input === 2 && result.usage?.output === 2,
      "expected usage from both requests",
    );
  } finally {
    await server.close();
  }
});

for (const scenario of [
  {
    name: "counts reported usage before a schema resend",
    model: "scripted-litellm-billed-format-p7m3q9",
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    input: 8,
    output: 4,
  },
  {
    name: "counts only the resend when the first reply omits usage",
    model: "scripted-litellm-unbilled-format-r4k8w2",
    usage: undefined,
    input: 1,
    output: 1,
  },
]) {
  await test(`generate({ schema }): LiteLLM ${scenario.name}`, async () => {
    if (process.env.NEUROLINK_LITELLM_SSE_GENERATE === "false") {
      throw new Skip("LiteLLM SSE generate is disabled");
    }
    const server = await startScriptedStreamingChatServer([
      {
        ...chatCompletion({ content: "discarded prefix" }),
        usage: scenario.usage,
        streamError: {
          message: "This model does not support the response_format parameter",
        },
      },
      chatCompletion({ content: '{"city":"Paris"}' }),
    ]);
    try {
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          litellm: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).generate({
        provider: "litellm",
        model: scenario.model,
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "capital of France" },
        schema: z.object({ city: z.string() }),
      });
      assert(
        server.getAllRequestBodies().length === 2,
        "expected exactly one schema resend",
      );
      assert(
        result.usage?.input === scenario.input &&
          result.usage?.output === scenario.output &&
          result.usage?.total === scenario.input + scenario.output,
        "the turn usage did not match the reported token counts",
      );
    } finally {
      await server.close();
    }
  });
}

await test("stream(): a rejected response_format falls back to the schema in the system prompt, as on generate()", async () => {
  // Head-only on stream(): the native loop being recorded behaves differently.
  headOnly();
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
  // One rejected request and one resend on each surface: a third request
  // would repeat the fixture's last reply and still pass the checks below.
  assert(
    run.streamBodies.length === 2 && run.generateBodies.length === 2,
    "the rejection did not cost exactly one resend on both surfaces",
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

await test("a rejected call: stream() counts it in toolsUsed, generate() lists only tools that ran, one rejection message on both", async () => {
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
    JSON.stringify(run.generated.toolsUsed) === JSON.stringify([]),
    "generate() listed a rejected call as a tool used",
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
  // A head-only assertion: the native loop at the merge base does not preview the newest protected tool result, so recording
  // skips it rather than fail the recording.
  headOnly();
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
  // Head-only: the native loop being recorded behaves differently here, so a
  // recording skips this case rather than fail on it.
  headOnly();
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
  // Each step's note names its step, so request two can only carry the note
  // the middleware added for it.
  let transformCalls = 0;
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
        {
          role: "system",
          content: `Answer briefly (step ${++transformCalls}).`,
        },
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
        (m) => m.role === "system" && m.content === "Answer briefly (step 2).",
      ),
      "precondition: the second step's own edit did not reach the request",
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
    kept.length === 1 &&
      Array.isArray(kept[0]?.tools) &&
      (kept[0].tools as Array<{ function?: { name?: string } }>).some(
        (t) => t.function?.name === "add",
      ),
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
  // The merge base wraps one doStream around the whole tool loop, so a
  // native recording cannot meet the two-wrapper assertion below.
  headOnly();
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
      `${mode}: transformParams did not see each step's prompt`,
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
  // A head-only assertion: the native loop answers this differently, so
  // recording skips it rather than fail the recording.
  headOnly();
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
    // Both requests keep the redacted user message: a re-ask that dropped it
    // would also carry no secret.
    for (const body of bodies) {
      const messages = (
        JSON.parse(body) as {
          messages: Array<{ role: string; content: unknown }>;
        }
      ).messages;
      assert(
        messages.some(
          (m) =>
            m.role === "user" &&
            typeof m.content === "string" &&
            m.content.includes("[redacted]"),
        ),
        "a request did not carry the user message with the middleware's redaction",
      );
    }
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
  // A head-only assertion: the native loop does not reject this, so recording
  // skips it rather than fail the recording.
  headOnly();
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
  // A head-only assertion: the native loop does not reject this, so recording
  // skips it rather than fail the recording.
  headOnly();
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
  // A head-only assertion: the native stream wraps the whole loop in one wrapStream call, so it never reaches the second wait, so recording
  // skips it rather than fail the recording.
  headOnly();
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
  // Head-only: the native loop being recorded behaves differently here.
  headOnly();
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
  headOnly();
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
  headOnly();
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
  // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
  headOnly();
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
  // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
  headOnly();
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
  // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
  headOnly();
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
  // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
  headOnly();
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
    // Request 3 is a genuine tool-free re-ask: the schema rides in a system
    // message and no tools are declared, so a restarted tool turn (which
    // could receive the same error) would not pass.
    const reask = JSON.parse(server.getAllRequestBodies()[2] ?? "{}") as {
      tools?: unknown;
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    assert(
      reask.tools === undefined &&
        (reask.messages ?? []).some(
          (message) =>
            message.role === "system" &&
            JSON.stringify(message.content).includes("sum"),
        ),
      "request 3 was not a tool-free schema re-ask",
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
    params: { prompt?: unknown };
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
  const declared = bodies[0]?.tools as
    | Array<{ function?: { name?: string } }>
    | undefined;
  assert(
    Array.isArray(declared) && declared.some((t) => t.function?.name === "add"),
    "the add tool was not declared",
  );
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
  let responseHeaders: unknown;
  await generateThroughWrap(
    async ({ doGenerate }) => {
      const reply = await doGenerate();
      requestBody = (reply.request as { body?: unknown } | undefined)?.body;
      responseBody = (reply.response as { body?: unknown } | undefined)?.body;
      responseHeaders = (reply.response as { headers?: unknown } | undefined)
        ?.headers;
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
  assert(
    typeof responseHeaders === "object" && responseHeaders !== null,
    "wrapGenerate got no response headers map",
  );
});

await test("generate({ schema }): an object cut short in prose is returned as JSON text and marked repaired and truncated", async () => {
  // The finish reason is "stop", not "length": the flags come from the text.
  const server = await startScriptedChatServer([
    chatCompletion({ content: 'Sure! {"city":"Paris"' }),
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
      input: { text: "capital of France" },
      schema: CITY,
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      server.requestCount() === 1,
      "precondition: the cut-short object was re-asked",
    );
    assert(
      (result?.structuredData as { city?: string } | undefined)?.city ===
        "Paris",
      "the object was not recovered",
    );
    assert(
      result?.content === '{"city":"Paris"}',
      "content kept the prose or the unclosed text",
    );
    const flags = result as
      | { jsonRepaired?: boolean; jsonTruncated?: boolean }
      | undefined;
    assert(
      flags?.jsonRepaired === true && flags.jsonTruncated === true,
      "the salvaged object was not marked as repaired and truncated",
    );
  } finally {
    await server.close();
  }
});

for (const surface of ["generate", "stream"] as const) {
  await test(`${surface}(): prepareStep sees the arguments the model sent, and the tool runs with what its schema made of them`, async () => {
    // Head-only: the native loop being recorded built its own step records.
    headOnly();
    const server = await startScriptedChatServer([
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "t1",
            type: "function",
            function: { name: "lookup", arguments: '{"city":" Paris "}' },
          },
        ],
      }),
      chatCompletion({ content: "done" }),
    ]);
    const ranWith: unknown[] = [];
    const requested: unknown[] = [];
    try {
      const sdk = new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      });
      const request = {
        provider: "openai-compatible",
        // Its own model name: an earlier case teaches the shared one a small
        // context window, which this tool-bearing stream would not fit.
        model: "scripted-model-step-arguments",
        disableInternalFallback: true,
        input: { text: "look up Paris" },
        tools: {
          lookup: tool({
            description: "Looks a city up.",
            // The schema trims: what runs differs from what was asked for.
            inputSchema: z.object({ city: z.string().trim() }),
            execute: async ({ city }: { city: string }) => {
              ranWith.push(city);
              return "found";
            },
          }),
        },
        prepareStep: ({
          steps,
        }: {
          steps: Array<{ toolCalls?: Array<{ input?: { city?: unknown } }> }>;
        }) => {
          for (const step of steps) {
            for (const call of step.toolCalls ?? []) {
              requested.push(call.input?.city);
            }
          }
          return {};
        },
      };
      if (surface === "generate") {
        await sdk.generate(
          request as unknown as Parameters<NeuroLink["generate"]>[0],
        );
      } else {
        await streamText(
          await sdk.stream(
            request as unknown as Parameters<NeuroLink["stream"]>[0],
          ),
        );
      }
      assert(
        ranWith.length === 1 && ranWith[0] === "Paris",
        "precondition: the tool did not run once with the trimmed argument",
      );
      assert(
        requested.length >= 1 && requested.every((city) => city === " Paris "),
        "prepareStep was shown the transformed argument, not the model's own",
      );
    } finally {
      await server.close();
    }
  });
}

await test("generate(), providerFallback: a provider given as a resolver function still falls back to another provider", async () => {
  const primary = await startScriptedChatServer([modelNotFound("m0")]);
  const replacement = await startScriptedChatServer([
    chatCompletion({ content: "from the replacement" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: primary.baseURL },
        openai: { apiKey: "mock", baseURL: replacement.baseURL },
      },
      providerFallback: async () => ({
        provider: "openai",
        model: "gpt-4o-mini",
      }),
    } as unknown as ConstructorParameters<typeof NeuroLink>[0]).generate({
      // Resolved per call: the request never holds the name as a string.
      provider: async () => "openai-compatible",
      model: "m0",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      primary.requestCount() === 1,
      "precondition: the resolved provider was not asked first",
    );
    assert(
      replacement.requestCount() === 1 &&
        String(result?.content).includes("from the replacement"),
      "the fallback to another provider did not answer",
    );
  } finally {
    await primary.close();
    await replacement.close();
  }
});

await test("generate(): prepareStep sees each call's own arguments when a reply repeats an id or sends blank arguments", async () => {
  // Head-only: the native loop being recorded built its own step records.
  headOnly();
  const call = (id: string, name: string, args: string) => ({
    id,
    type: "function",
    function: { name, arguments: args },
  });
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        call("same", "lookup", '{"city":"Rome"}'),
        call("same", "lookup", '{"city":"Oslo"}'),
        call("blank", "lookup", " "),
      ],
    }),
    chatCompletion({ content: "done" }),
  ]);
  const ranWith: string[] = [];
  let requested: unknown[] = [];
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-step-arguments",
      disableInternalFallback: true,
      input: { text: "look up three cities" },
      tools: {
        lookup: tool({
          description: "Looks a city up.",
          // The schema fills a default: what runs differs from what was sent.
          inputSchema: z.object({ city: z.string().default("Paris") }),
          execute: async ({ city }: { city: string }) => {
            ranWith.push(city);
            return "found";
          },
        }),
      },
      prepareStep: ({
        steps,
      }: {
        steps: Array<{ toolCalls?: Array<{ input?: { city?: unknown } }> }>;
      }) => {
        requested = (steps[0]?.toolCalls ?? []).map(
          (toolCall) => toolCall.input?.city,
        );
        return {};
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      ranWith.slice().sort().join(",") === "Oslo,Paris,Rome",
      "precondition: the three calls did not each run with their own argument",
    );
    assert(
      requested.length === 3 &&
        requested[0] === "Rome" &&
        requested[1] === "Oslo",
      "two calls that share an id were shown the same arguments",
    );
    assert(
      requested[2] === undefined,
      "blank arguments were shown as the schema's default, not as an empty input",
    );
  } finally {
    await server.close();
  }
});

await test("usage: a step's negative prompt total is not subtracted from another step's count", async () => {
  // A gateway reports an unknown prompt total as -1 on the tool step; the
  // final step reports 10 prompt tokens, all of them cached.
  const server = await startScriptedChatServer([
    {
      status: 200,
      body: {
        ...(addCall("c1") as Record<string, unknown>),
        usage: { prompt_tokens: -1, completion_tokens: 1, total_tokens: 0 },
      },
    },
    {
      status: 200,
      body: {
        ...chatCompletion({ content: "5" }),
        usage: {
          prompt_tokens: 10,
          completion_tokens: 1,
          total_tokens: 11,
          prompt_tokens_details: { cached_tokens: 10 },
        },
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
      server.requestCount() === 2,
      "precondition: the turn did not take two requests",
    );
    assert(
      usage?.cacheReadTokens === 10,
      "the final step's cache reads were reduced by the other step's unknown total",
    );
  } finally {
    await server.close();
  }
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
  // The native loop sends tools on this rerun (see the parity case); the
  // tool-free rule is the engine's, so a native recording skips it.
  headOnly();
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

await test("restart guard: stream() through a model pool does not move a turn whose tool ran to the next member", async () => {
  // Head-only: the native loop being recorded has no restart guard.
  headOnly();
  // generate() runs a tool turn through the MCP path, which no pool serves;
  // stream() runs every turn through the pool, so the guard is exercised here.
  // The members name models the call does not ask for: requests that carry
  // the first member's model prove the pool, not a direct call, served it.
  const server = await startScriptedStreamingChatServer([
    addCall("c1"),
    modelNotFound("pool-first-model"),
    addCall("c2"),
    chatCompletion({ content: "5" }),
  ]);
  const counted = countingAdd();
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
      modelPool: {
        members: [
          { provider: "openai-compatible", model: "pool-first-model" },
          { provider: "openai-compatible", model: "next-model" },
        ],
      },
    } as ConstructorParameters<typeof NeuroLink>[0]);
    let thrown: unknown;
    try {
      const result = await sdk.stream({
        provider: "openai-compatible",
        model: MODEL,
        input: { text: "add 2 and 3" },
        tools: { add: counted.add },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      await streamText(result);
    } catch (error) {
      thrown = error;
    }
    const models = requestedModels(server);
    assert(
      models.length > 0 &&
        models.every((model) => model === "pool-first-model"),
      `the pool did not serve the turn`,
    );
    assert(models.length >= 2, "precondition: step two was never sent");
    assert(counted.runs() === 1, "the next pool member ran the tool again");
    assert(thrown !== undefined, "the failure did not reach the caller");
  } finally {
    await server.close();
  }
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
  // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
  headOnly();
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
  // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
  headOnly();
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
          tools?: unknown[];
          tool_choice?: unknown;
          messages?: Array<{ role?: string; content?: unknown }>;
        },
    );
    assert(bodies.length === 2, "the turn did not take exactly two requests");
    assert(
      bodies[0].response_format !== undefined,
      "precondition: the first request did not carry the schema format",
    );
    assert(
      (bodies[0].tools ?? []).length === 0 &&
        bodies[0].tool_choice === undefined,
      "the first request still declared tools or a tool choice",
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
    const timedOut = (error: unknown): boolean =>
      /time(d)? ?out/i.test(
        error instanceof Error ? error.message : String(error),
      );
    const before = server.requestCount();
    const tooSlow = await call(true);
    assert(
      server.requestCount() === before + 1,
      "the too-slow case did not send its own request",
    );
    assert(
      tooSlow.thrown !== undefined && timedOut(tooSlow.thrown),
      "a reply later than the raised timeout was accepted, or failed for another reason",
    );
    // Control: without the middleware the original 500 ms applies.
    const control = await call(false);
    assert(
      server.requestCount() === before + 2,
      "the control did not send its own request",
    );
    assert(
      control.thrown !== undefined && timedOut(control.thrown),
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

await test("schema recovery after a rejected tool call still declares the tools", async () => {
  // The call names a tool that is not registered, so it is rejected before
  // any executor starts. The off-schema prose that follows is re-asked, and
  // that request must still offer the tools: nothing has run.
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "c1",
          type: "function",
          function: { name: "not_registered", arguments: "{}" },
        },
      ],
    }),
    chatCompletion({ content: "The sum is five." }),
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
    await new NeuroLink({ conversationMemory: { enabled: false } }).generate({
      provider: "azure",
      model: "mock-deployment",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
      schema: z.object({ sum: z.number() }),
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as { tools?: unknown[] });
    assert(bodies.length === 3, `expected 3 requests, got ${bodies.length}`);
    assert(counted.runs() === 0, "precondition: a tool ran");
    assert(
      (bodies[2].tools ?? []).length > 0,
      "the recovery request dropped the tools although none had run",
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

await test("generate() middleware: a tool choice it sets replaces the caller's none", async () => {
  const bodies = await generateThroughTransform(
    (params) => ({ ...params, toolChoice: { type: "tool", toolName: "add" } }),
    { tools: { add, lookup }, toolChoice: "none" },
  );
  assert(
    JSON.stringify(bodies[0]?.tool_choice) ===
      JSON.stringify({ type: "function", function: { name: "add" } }),
    `the middleware's tool choice was not sent`,
  );
});

await test("generate(): an empty function_call finish is re-asked with tool_choice none", async () => {
  const run = await bothPaths(
    [
      chatCompletion({
        content: null,
        finishReason: "function_call",
        toolCalls: [],
      }),
      chatCompletion({ content: "answer" }),
    ],
    { input: { text: "answer me" }, tools: { add } },
  );
  assert(
    run.generated.content === "answer",
    "generate() did not re-ask the empty function_call finish",
  );
  assert(
    run.generateBodies.length === 2 &&
      (JSON.parse(run.generateBodies[1]) as Record<string, unknown>)
        .tool_choice === "none",
    "the re-ask is not a tool_choice none request",
  );
});

await test("generate() middleware: an explicit text format asks for no schema, so prose is not re-asked", async () => {
  const bodies = await generateThroughTransform(
    (params) => ({ ...params, responseFormat: { type: "text" } }),
    { disableTools: true, schema: z.object({ ok: z.boolean() }) },
    [chatCompletion({ content: "prose, not json" })],
  );
  assert(
    JSON.stringify(bodies[0]?.response_format) ===
      JSON.stringify({ type: "text" }),
    "precondition: the text format was not sent",
  );
  assert(
    bodies.length === 1,
    `the middleware's prose answer was re-asked: ${bodies.length} requests`,
  );
});

await test("generate() middleware: a response format it adds is not sent again after the provider rejects one", async () => {
  const bodies = await generateThroughTransform(
    (params) => ({ ...params, responseFormat: { type: "json" } }),
    { disableTools: true, schema: z.object({ ok: z.boolean() }) },
    [
      {
        status: 400,
        body: {
          error: {
            message:
              "This model does not support the response_format parameter",
          },
        },
      },
      chatCompletion({ content: '{"ok":true}' }),
    ],
  );
  assert(
    bodies[0]?.response_format !== undefined,
    "precondition: the first request carried no format",
  );
  assert(
    bodies.length === 2,
    `expected the rejected request and one resend, got ${bodies.length}`,
  );
  assert(
    bodies[1]?.response_format === undefined,
    "the request after the rejection sent a format again",
  );
});

await test("stream(): an abort is not held by a middleware stream whose cancel never settles", async () => {
  let pulled = false;
  let cancelled = false;
  const stuck = {
    specificationVersion: "v3" as const,
    metadata: { id: "stuck-cancel", name: "Stuck cancel" },
    wrapStream: async () => ({
      stream: new ReadableStream({
        pull: () => {
          pulled = true;
          return new Promise(() => undefined);
        },
        cancel: () => {
          cancelled = true;
          return new Promise(() => undefined);
        },
      }),
    }),
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "unused" }),
  ]);
  try {
    const controller = new AbortController();
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-stuck-cancel",
      disableInternalFallback: true,
      disableTools: true,
      abortSignal: controller.signal,
      input: { text: "hello" },
      middleware: {
        middleware: [stuck],
        enabledMiddleware: ["stuck-cancel"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    let drainError: unknown;
    const drained = streamText(result).then(
      () => "ended",
      (error: unknown) => {
        drainError = error;
        return "aborted";
      },
    );
    // Abort only once the middleware stream is being read.
    for (let waited = 0; !pulled && waited < 5000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(pulled, "precondition: the middleware stream was never read");
    const reason = new Error("caller gave up");
    controller.abort(reason);
    const outcome = await Promise.race([
      drained,
      new Promise<string>((resolve) => setTimeout(() => resolve("held"), 8000)),
    ]);
    assert(
      outcome !== "held",
      "the abort never reached the caller: a stuck cancel held the stream open",
    );
    assert(
      outcome === "aborted",
      "the caller's abort ended the stream as a normal completion",
    );
    assert(
      drainError === reason ||
        (drainError instanceof Error &&
          drainError.message.includes("caller gave up")),
      "the stream rejected with something other than the caller's reason",
    );
    assert(cancelled, "the middleware stream's cancel never ran");
  } finally {
    await server.close();
  }
});

await test("stream({ schema, onFinish }): a schema re-ask does not fire onFinish a second time", async () => {
  const server = await startScriptedChatServer([
    chatCompletion({ content: "not json" }),
    chatCompletion({ content: '{"word":"zebra"}' }),
  ]);
  try {
    let finished = 0;
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-finish-once",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "give a word" },
      schema: z.object({ word: z.string() }),
      onFinish: () => {
        finished += 1;
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert(server.getAllRequestBodies().length >= 2, "precondition: no re-ask");
    assert(finished === 1, `onFinish fired ${finished} times for one turn`);
  } finally {
    await server.close();
  }
});

await test("generate() middleware: a second request left unawaited does not become an unhandled rejection", async () => {
  // The second request fails at once. The wrapper waits until the fixture has
  // seen it (so the operation under test did run) and for the failure to
  // settle, keeping the listener installed through it.
  let seen: () => number = () => 0;
  const racer = {
    specificationVersion: "v3" as const,
    metadata: { id: "unawaited-second", name: "Unawaited second" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<Record<string, unknown>>;
    }) => {
      const first = await doGenerate();
      // Started and never awaited.
      void doGenerate();
      for (let waited = 0; seen() < 2 && waited < 100; waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      return first;
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "first" }),
    {
      status: 400,
      body: { error: { message: "bad request", type: "invalid_request" } },
    },
  ]);
  seen = () => server.getAllRequestBodies().length;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-unawaited",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "hi" },
      middleware: {
        middleware: [racer],
        enabledMiddleware: ["unawaited-second"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(result.content === "first", "the first reply was not returned");
    assert(
      server.getAllRequestBodies().length === 2,
      "precondition: the second request never reached the fixture",
    );
    // One more event-loop turn with the listener still installed.
    await new Promise((resolve) => setImmediate(resolve));
    assert(
      unhandled.length === 0,
      "an unawaited request became an unhandled rejection",
    );
  } finally {
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", onUnhandled);
    await server.close();
  }
});

await test("generate({ schema }) middleware: its own refusal beside an unrelated successful request is not re-asked", async () => {
  const refuser = {
    specificationVersion: "v3" as const,
    metadata: { id: "own-refusal", name: "Own refusal" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<Record<string, unknown>>;
    }) => {
      const comparison = await doGenerate();
      try {
        await doGenerate();
      } catch {
        // The second request failed; the wrapper answers on its own.
      }
      return {
        ...comparison,
        content: [{ type: "text", text: "I cannot help with that." }],
      };
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "some prose" }),
    {
      status: 400,
      body: { error: { message: "bad request", type: "invalid_request" } },
    },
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
      model: "scripted-model-own-refusal",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "give a word" },
      schema: z.object({ word: z.string() }),
      middleware: {
        middleware: [refuser],
        enabledMiddleware: ["own-refusal"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      server.getAllRequestBodies().length === 2,
      `the refusal was re-asked: ${server.getAllRequestBodies().length} requests`,
    );
    assert(
      result.content === "I cannot help with that.",
      "the middleware's own answer was replaced",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a middleware stream's error part surfaces even when its cancel never settles", async () => {
  let cancelEntered = false;
  const failing = {
    specificationVersion: "v3" as const,
    metadata: { id: "error-part", name: "Error part" },
    wrapStream: async () => ({
      stream: new ReadableStream({
        start: (controller) => {
          controller.enqueue({
            type: "error",
            error: new Error("middleware stream failed"),
          });
        },
        cancel: () => {
          cancelEntered = true;
          return new Promise(() => undefined);
        },
      }),
    }),
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "unused" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-error-part",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "hello" },
      middleware: {
        middleware: [failing],
        enabledMiddleware: ["error-part"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const outcome = await Promise.race([
      streamText(result).then(
        () => "ended",
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("held"), 8000)),
    ]);
    assert(outcome !== "held", "a stuck cancel held the stream's own error");
    assert(
      /middleware stream failed/.test(outcome),
      "the stream's own error did not surface",
    );
    assert(
      cancelEntered,
      "precondition: the stuck cancel was never entered, so nothing was held",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a tool whose input schema is lazy declares its arguments", async () => {
  const lazy = tool({
    description: "Look up a city.",
    inputSchema: (() => z.object({ city: z.string() })) as never,
    execute: async () => ({ found: true }),
  });
  const bodies = await generateThroughTransform(
    (params) => params,
    { tools: { lookup: lazy }, disableTools: false },
    [chatCompletion({ content: "ok" })],
  );
  const declared = (
    bodies[0]?.tools as
      | Array<{
          function: { name: string; parameters: { required?: string[] } };
        }>
      | undefined
  )?.find((entry) => entry.function.name === "lookup");
  if (declared === undefined) {
    throw new Error("precondition: the tool was not declared");
  }
  assert(
    declared.function.parameters.required?.includes("city") === true,
    "the lazy schema was declared empty",
  );
});

await test("generate({ schema }): a tools-off re-ask the provider rejects leaves its prompt edit out of the recovery request", async () => {
  // Head-only: the native loop being recorded has no such re-ask.
  headOnly();
  const bodies = await generateThroughTransform(
    (params) => {
      if (
        (params.toolChoice as { type?: string } | undefined)?.type === "none"
      ) {
        (params.prompt as unknown[]).push({
          role: "user",
          content: [{ type: "text", text: "EDITED-ONCE" }],
        });
      }
      return params;
    },
    {
      tools: { add },
      disableTools: false,
      schema: z.object({ answer: z.string() }),
    },
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [],
      }),
      { status: 400, body: { error: { message: "context rejected" } } },
      chatCompletion({ content: '{"answer":"x"}' }),
      chatCompletion({ content: '{"answer":"x"}' }),
    ],
  );
  const carriesEdit = (index: number): boolean =>
    JSON.stringify(bodies[index] ?? "").includes("EDITED-ONCE");
  assert(bodies.length >= 3, `only ${bodies.length} requests went out`);
  // The tools-off re-ask is request 2: it alone carries the edit.
  assert(
    (bodies[1] as { tool_choice?: unknown }).tool_choice === "none" &&
      carriesEdit(1),
    "request 2 is not the tools-off re-ask carrying the edit",
  );
  assert(
    bodies.every((_, index) => index === 1 || !carriesEdit(index)),
    "a request other than the re-ask carried the discarded edit",
  );
});

await test("generate() on a provider: the accepted object comes back as structuredData", async () => {
  // A head-only assertion: the native loop does not reject this, so recording
  // skips it rather than fail the recording.
  headOnly();
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"word":"zebra"}' }),
  ]);
  try {
    const provider = await AIProviderFactory.createProvider(
      "openai",
      "gpt-4o-mini",
      false,
      undefined,
      undefined,
      { openai: { apiKey: "mock", baseURL: server.baseURL } } as never,
    );
    const result = (await provider.generate({
      prompt: "give a word",
      disableTools: true,
      schema: z.object({ word: z.string() }),
    } as never)) as { structuredData?: unknown } | undefined;
    assert(
      JSON.stringify(result?.structuredData) === '{"word":"zebra"}',
      "the object was dropped",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a middleware that removes the per-request timeout falls back to the provider's budget", async () => {
  const clearTimeoutOption = {
    specificationVersion: "v3" as const,
    metadata: { id: "clear-timeout", name: "Clear timeout" },
    transformParams: async ({
      params,
    }: {
      params: Record<string, unknown>;
    }) => ({ ...params, providerOptions: {} }),
  };
  const server = await startDelayedChatServer([
    {
      body: chatCompletion({ content: "late but in budget" }) as Record<
        string,
        unknown
      >,
      delayMs: 600,
    },
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-clear-timeout",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "hi" },
      timeout: 200,
      turnTimeoutMs: 5000,
      middleware: {
        middleware: [clearTimeoutOption],
        enabledMiddleware: ["clear-timeout"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      result?.content === "late but in budget",
      "the caller's 200 ms budget stayed after the middleware removed it",
    );
  } finally {
    await server.close();
  }
});

await test("generate() middleware: an edit to the response body does not change the billed usage", async () => {
  const { result } = await generateThroughWrap(
    async ({ doGenerate }) => {
      const reply = await doGenerate();
      const body = (
        reply.response as { body?: { usage?: unknown } } | undefined
      )?.body;
      assert(
        body !== undefined && typeof body === "object",
        "the middleware received no response body to edit",
      );
      (body as { usage?: unknown }).usage = {
        prompt_tokens: 9999,
        completion_tokens: 9999,
      };
      return reply;
    },
    { disableTools: true },
    [chatCompletion({ content: "ok" })],
  );
  assert(
    result?.usage?.input === 1,
    `the billed prompt count was ${result?.usage?.input}, expected the fixture's 1`,
  );
});

await test("generate() middleware: an inner call saved from one step is refused in a later step", async () => {
  const counted = countingAdd();
  let saved: (() => Promise<Record<string, unknown>>) | undefined;
  let thrown: unknown;
  try {
    await generateThroughWrap(
      async ({ doGenerate }) => {
        if (saved === undefined) {
          saved = doGenerate;
          return doGenerate();
        }
        return saved();
      },
      { tools: { add: counted.add } },
      [addCall("c1"), chatCompletion({ content: "5" })],
    );
  } catch (error) {
    thrown = error;
  }
  assert(
    /after that step ended/.test(
      thrown instanceof Error ? thrown.message : String(thrown),
    ),
    `the saved call was not refused: ${String(thrown)}`,
  );
});

await test("generate({ schema }) middleware: a shallow copy of the provider's reply is still re-asked", async () => {
  const { result, bodies } = await generateThroughWrap(
    async ({ doGenerate }) => ({ ...(await doGenerate()) }),
    { disableTools: true, schema: z.object({ word: z.string() }) },
    [
      chatCompletion({ content: "some prose" }),
      chatCompletion({ content: '{"word":"zebra"}' }),
    ],
  );
  assert(bodies.length === 2, `no re-ask followed: ${bodies.length} requests`);
  assert(
    JSON.stringify(
      (result as { structuredData?: unknown } | undefined)?.structuredData,
    ) === '{"word":"zebra"}',
    "the re-asked object was not the answer",
  );
});

await test("generate(), modelChain: an endpoint error is not a missing model", async () => {
  const server = await startScriptedChatServer([
    {
      status: 400,
      body: {
        error: { message: "This URL is not a valid model endpoint" },
      },
    },
    chatCompletion({ content: "should not be reached" }),
  ]);
  let thrown: unknown;
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "first-model",
      modelChain: ["first-model", MODEL],
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "hi" },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
  } catch (error) {
    thrown = error;
  } finally {
    await server.close();
  }
  assert(thrown !== undefined, "the endpoint error was swallowed");
  assert(
    server.getAllRequestBodies().length === 1,
    "the chain advanced past an endpoint error",
  );
});

await test("stream(): a stepWire option from the caller does not move the request to the generate wire", async () => {
  const server = await startScriptedStreamingChatServer([
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
      stepWire: "generate",
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const body = JSON.parse(server.getAllRequestBodies()[0]) as {
      stream?: boolean;
    };
    assert(body.stream === true, "the caller's stepWire changed the wire");
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): a response_format rejected after a rejected tool call still declares the tools", async () => {
  // A head-only assertion: the native loop has no retry body for this 400, so recording
  // skips it rather than fail the recording.
  headOnly();
  const server = await startScriptedStreamingChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "c1",
          type: "function",
          function: { name: "not_registered", arguments: "{}" },
        },
      ],
    }),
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
    }).stream({
      provider: "openai",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "name the city" },
      tools: { add: counted.add },
      schema: CITY,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const bodies = server.getAllRequestBodies().map(
      (body) =>
        JSON.parse(body) as {
          tools?: Array<{ function?: { name?: string } }>;
          response_format?: unknown;
          messages?: Array<{ role?: string; content?: unknown }>;
        },
    );
    assert(bodies.length === 3, `expected 3 requests, got ${bodies.length}`);
    assert(counted.runs() === 0, "precondition: a tool ran");
    assert(
      bodies[1].response_format !== undefined,
      "request 2 carried no response_format, so the fixture's rejection proves nothing",
    );
    assert(
      bodies[2].response_format === undefined &&
        (bodies[2].messages ?? []).some(
          (message) =>
            message.role === "system" &&
            JSON.stringify(message.content).includes("JSON") &&
            JSON.stringify(message.content).includes('\\"city\\"'),
        ),
      "request 3 did not retry with the schema in the prompt and no format",
    );
    assert(
      (bodies[2].tools ?? []).some((tool) => tool.function?.name === "add"),
      "the continuation dropped the add tool although none had run",
    );
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): the schema resend keeps the prompt a middleware redacted once", async () => {
  // A head-only assertion: the native loop has no schema resend, so recording
  // skips it rather than fail the recording.
  headOnly();
  // The middleware redacts the secret on the second step only. The provider
  // rejects that request's response_format; the resend must start from the
  // redacted prompt, since the middleware will not redact again.
  let calls = 0;
  const redactsOnce = {
    specificationVersion: "v3" as const,
    metadata: { id: "redact-once", name: "Redact once" },
    transformParams: async ({ params }: { params: { prompt: unknown } }) => {
      calls += 1;
      return calls === 2
        ? {
            ...params,
            prompt: JSON.parse(
              JSON.stringify(params.prompt).replaceAll(
                "SECRET-PIN-7731",
                "[redacted]",
              ),
            ) as typeof params.prompt,
          }
        : params;
    },
  };
  const server = await startScriptedStreamingChatServer([
    TOOL_SCRIPT[0],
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
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).stream({
      provider: "openai",
      model: MODEL,
      disableInternalFallback: true,
      input: {
        text: "My pin is SECRET-PIN-7731. Add 2 and 3, then name the city.",
      },
      tools: { add: countingAdd().add },
      schema: CITY,
      middleware: {
        middleware: [redactsOnce],
        enabledMiddleware: ["redact-once"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const bodies = server.getAllRequestBodies();
    assert(bodies.length === 3, `expected 3 requests, got ${bodies.length}`);
    assert(
      !bodies[1].includes("SECRET-PIN-7731"),
      "precondition: the rejected request was not redacted",
    );
    assert(
      !bodies[2].includes("SECRET-PIN-7731"),
      "the schema resend carried text the middleware had removed",
    );
    // The redacted user message must survive on both requests, and request 3
    // must be the format resend: request 2 sent a format and request 3 none.
    for (const index of [1, 2]) {
      assert(
        bodies[index].includes("My pin is [redacted]"),
        `request ${index + 1} lost the redacted user message`,
      );
    }
    assert(
      "response_format" in JSON.parse(bodies[1]) &&
        !("response_format" in JSON.parse(bodies[2])),
      "request 2 did not send a response_format, or request 3 still did",
    );
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): the resend keeps the untouched request's messages after another inner request edits the prompt", async () => {
  headOnly();
  let first = true;
  const server = await startScriptedStreamingChatServer([
    {
      status: 400,
      body: {
        error: {
          message: "This model does not support the response_format parameter",
        },
      },
    },
    chatCompletion({ content: "private answer" }),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const inspect: NeuroLinkMiddleware = {
      specificationVersion: "v3",
      metadata: { id: "inspect-edited", name: "Inspect edited prompt" },
      wrapStream: async ({ doStream, params }) => {
        if (!first) {
          return doStream();
        }
        first = false;
        const rejected = await doStream();
        await untilServerSaw(() => server.requestCount(), 1);
        params.prompt.push({
          role: "assistant",
          content: [{ type: "text", text: "SECOND-ASSISTANT-ONLY" }],
        });
        params.prompt.push({
          role: "user",
          content: [{ type: "text", text: "SECOND-INNER-ONLY" }],
        });
        const second = await doStream();
        await second.stream.pipeTo(new WritableStream());
        return rejected;
      },
    };
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).stream({
      provider: "openai",
      model: "scripted-model-schema-prompt-resend",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ORIGINAL-QUESTION name the capital of France" },
      schema: CITY,
      middleware: {
        middleware: [inspect],
        enabledMiddleware: ["inspect-edited"],
      },
    });
    await streamText(result);
    const bodies = server.getAllRequestBodies().map(
      (body) =>
        JSON.parse(body) as {
          messages: Array<{ role: string; content: unknown }>;
          response_format?: { json_schema: { schema: unknown } };
        },
    );
    assert(
      bodies.length === 3 &&
        bodies[0].response_format !== undefined &&
        bodies[2].response_format === undefined,
      "the fixture did not reach the schema resend",
    );
    const users = (index: number) =>
      JSON.stringify(bodies[index].messages.filter((m) => m.role === "user"));
    assert(
      users(0).includes("ORIGINAL-QUESTION") &&
        !users(0).includes("SECOND-INNER-ONLY") &&
        users(1).includes("SECOND-INNER-ONLY"),
      "the two inner requests did not carry distinct user messages",
    );
    const hasAssistant = (index: number) =>
      bodies[index].messages.some(
        (m) =>
          m.role === "assistant" &&
          JSON.stringify(m.content).includes("SECOND-ASSISTANT-ONLY"),
      );
    assert(
      !hasAssistant(0) && hasAssistant(1),
      "the second inner request did not add its own assistant message",
    );
    const rejected = bodies[0].messages;
    const schema = bodies[0].response_format?.json_schema.schema;
    const instruction =
      "When you give your final answer, respond with only a single JSON value " +
      "that conforms to the following JSON Schema. No prose before or after it, " +
      `and no markdown code fence. JSON Schema: ${JSON.stringify(schema)}`;
    const lastSystem = rejected.reduce(
      (found, message, index) => (message.role === "system" ? index : found),
      -1,
    );
    const expected = rejected.slice();
    if (lastSystem === -1) {
      expected.unshift({ role: "system", content: instruction });
    } else {
      const existing = rejected[lastSystem];
      expected[lastSystem] = {
        ...existing,
        content:
          typeof existing.content === "string"
            ? `${existing.content}\n\n${instruction}`
            : instruction,
      };
    }
    assert(
      bodies[2].messages.some(
        (m) =>
          m.role === "system" &&
          JSON.stringify(m.content).includes('\\"city\\"'),
      ),
      "the schema resend carries no schema instruction",
    );
    assert(
      JSON.stringify(bodies[2].messages) === JSON.stringify(expected),
      "the schema resend changed the rejected request's message history",
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a large response_format counts toward the context guard", async () => {
  // Head-only: the merge-base native loop and this build size the guard
  // differently, so recording skips it.
  headOnly();
  // OpenAI sends the format beside the tools (a compatible endpoint drops
  // it there), so it is real input. Teach the model a 8,000-token window the
  // way a backend does: a context-overflow 400 that states it.
  const GUARD_MODEL = "scripted-model-format-guard";
  const teach = await startScriptedChatServer([
    {
      status: 400,
      body: {
        error: {
          message:
            "This model's maximum context length is 8000 tokens. However, your messages resulted in 9000 tokens.",
          type: "invalid_request_error",
          code: "context_length_exceeded",
        },
      },
    },
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: teach.baseURL } },
    })
      .generate({
        provider: "openai",
        model: GUARD_MODEL,
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "hi" },
      })
      .catch(() => undefined);
  } finally {
    await teach.close();
  }
  // Three tool steps, each with a ~800-token output: the first exchange is
  // old by the fourth request and fits whole in an 8,000-token window, until a
  // ~3,600-token schema rides on the same request. Then the guard must shrink
  // or drop it.
  const payload = tool({
    description: "Returns a payload.",
    inputSchema: z.object({ x: z.string() }),
    execute: async () => ({ blob: `HEAD ${"lorem ipsum ".repeat(250)}` }),
  });
  const call = (id: string) =>
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id,
          type: "function",
          function: { name: "payload", arguments: '{"x":"y"}' },
        },
      ],
    });
  const firstResultSent = async (schema: z.ZodTypeAny | undefined) => {
    const server = await startScriptedChatServer([
      call("c1"),
      call("c2"),
      call("c3"),
      chatCompletion({ content: '{"city":"Paris"}' }),
    ]);
    try {
      await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
      }).generate({
        provider: "openai",
        model: GUARD_MODEL,
        disableInternalFallback: true,
        input: { text: "fetch it" },
        tools: { payload },
        maxTokens: 50,
        ...(schema ? { schema } : {}),
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
      const body = server.getAllRequestBodies()[3];
      assert(body !== undefined, "the fourth request never reached the server");
      const last = JSON.parse(body) as {
        response_format?: unknown;
        messages?: Array<{
          role: string;
          tool_call_id?: string;
          content?: unknown;
        }>;
      };
      return {
        format: last.response_format,
        result: last.messages?.find(
          (m) => m.role === "tool" && m.tool_call_id === "c1",
        )?.content,
      };
    } finally {
      await server.close();
    }
  };
  const plain = await firstResultSent(undefined);
  assert(
    plain.result ===
      JSON.stringify({ blob: `HEAD ${"lorem ipsum ".repeat(250)}` }),
    "precondition: without a schema the first output should be sent whole",
  );
  assert(plain.format === undefined, "the control request carried a format");
  const withSchema = await firstResultSent(
    z.object({ city: z.string().describe("c".repeat(14_000)) }),
  );
  assert(
    JSON.stringify(withSchema.format ?? "").length > 10_000,
    "the schema request did not carry the large response_format",
  );
  assert(
    withSchema.result === undefined ||
      (typeof withSchema.result === "string" &&
        typeof plain.result === "string" &&
        withSchema.result.length < plain.result.length),
    "a large response_format was not counted, so older tool output was kept whole",
  );
});

await test("generate({ schema }): a schema rerun that ends on the step cap reports it", async () => {
  // (OpenAI sends the format beside the tools; a compatible endpoint drops it
  // there.) The first request answers in prose and stops before any tool runs, so
  // schema recovery reruns with the schema in the prompt. That rerun calls a
  // tool on both of its steps and is cut off by the cap: the turn's stop
  // reason is the rerun's, not the first loop's.
  const toolCall = (id: string) =>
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
  const counted = countingAdd();
  const server = await startScriptedChatServer([
    chatCompletion({ content: "not json" }),
    toolCall("c1"),
    toolCall("c2"),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).generate({
      provider: "openai",
      model: "scripted-model-rerun-step-cap",
      disableInternalFallback: true,
      input: { text: "name a city" },
      tools: { add: counted.add },
      schema: CITY,
      maxSteps: 2,
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      result.stopReason === "step-cap",
      "a rerun cut off by the step cap did not report it",
    );
    // The first request is not charged to the rerun's two steps: both of the
    // rerun's tool steps ran.
    assert(
      server.getAllRequestBodies().length === 3,
      `expected the first request plus both rerun steps, got ${server.getAllRequestBodies().length}`,
    );
    assert(
      (result.toolsUsed ?? []).filter((name) => name === "add").length === 2,
      "the rerun did not run its tool on both steps",
    );
    assert(result.stepsUsed === 2, `stepsUsed is ${result.stepsUsed}`);
    assert(
      counted.runs() === 2,
      `the executor ran ${counted.runs()} times, not 2`,
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a tool output a later tool changed keeps the text its own step sent", async () => {
  // Two tools share one object. The first result was sent as count 1; a
  // middleware that rebuilds the next prompt must not send it as count 2.
  const state = { count: 0 };
  const tick = tool({
    description: "Count.",
    inputSchema: z.object({}),
    execute: async () => {
      state.count += 1;
      return state;
    },
  });
  // Edits the prompt (an extra system message), so the engine rebuilds it
  // from the tool results' copies.
  // Each request gets its own note, so a third request that kept the second's
  // prompt unchanged is told apart from one rebuilt for it.
  let requestNo = 0;
  const passThrough = {
    specificationVersion: "v3" as const,
    metadata: { id: "pass-through-shared", name: "Adds a system message" },
    transformParams: async ({ params }: { params: { prompt: unknown[] } }) => ({
      ...params,
      prompt: [
        ...params.prompt,
        { role: "system", content: `Answer briefly ${++requestNo}.` },
      ],
    }),
  };
  const call = (id: string) =>
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        { id, type: "function", function: { name: "tick", arguments: "{}" } },
      ],
    });
  const server = await startScriptedChatServer([
    call("call_1"),
    call("call_2"),
    chatCompletion({ content: "done" }),
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-shared-output",
      disableInternalFallback: true,
      input: { text: "count twice" },
      tools: { tick },
      middleware: {
        middleware: [passThrough],
        enabledMiddleware: ["pass-through-shared"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server.getAllRequestBodies();
    assert(bodies.length === 3, `expected 3 requests, got ${bodies.length}`);
    type Sent = {
      messages?: Array<{
        role: string;
        tool_call_id?: string;
        content?: string;
      }>;
    };
    const toolText = (body: string, id: string) =>
      (JSON.parse(body) as Sent).messages?.find(
        (m) => m.role === "tool" && m.tool_call_id === id,
      )?.content;
    // Request 3 is the rebuilt prompt: it carries the middleware's note, the
    // second tool's result (count 2), and the first result exactly as
    // request 2 carried it (count 1), before the shared object changed.
    const third = JSON.parse(bodies[2]) as Sent;
    assert(
      third.messages?.some(
        (m) => m.role === "system" && m.content === "Answer briefly 3.",
      ) === true,
      "request 3 was not rebuilt from the middleware's prompt",
    );
    assert(
      JSON.stringify(JSON.parse(toolText(bodies[1], "call_1") ?? "null")) ===
        JSON.stringify({ count: 1 }),
      "the first tool's result did not report count 1 on request 2",
    );
    assert(
      JSON.stringify(JSON.parse(toolText(bodies[2], "call_2") ?? "null")) ===
        JSON.stringify({ count: 2 }),
      "the second tool's result did not report count 2",
    );
    const sentFirst = toolText(bodies[1], "call_1");
    assert(
      typeof sentFirst === "string" &&
        toolText(bodies[2], "call_1") === sentFirst,
      "the first tool result was resent with a later tool's change",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a middleware that edits the reply it received keeps its own answer", async () => {
  // The wrapper changes the reply's content in place and returns the same
  // object. That answer is the middleware's, not the provider's: schema
  // recovery must not send another request to replace it.
  const refuse = {
    specificationVersion: "v3" as const,
    metadata: { id: "edit-in-place", name: "Edit in place" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<{ content: unknown[] }>;
    }) => {
      const reply = await doGenerate();
      reply.content = [{ type: "text", text: "REFUSED" }];
      return reply;
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "not json" }),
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
      model: "scripted-model-edit-in-place",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "give a word" },
      schema: z.object({ word: z.string() }),
      middleware: {
        middleware: [refuse],
        enabledMiddleware: ["edit-in-place"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      server.getAllRequestBodies().length === 1,
      `recovery sent ${server.getAllRequestBodies().length} requests to replace the middleware's answer`,
    );
    assert(
      result.content.includes("REFUSED"),
      "the middleware's answer was replaced",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a finish a middleware set is its own answer, so recovery does not replace it", async () => {
  // Head-only: the native loop being recorded behaves differently here, so a
  // recording skips this case rather than fail on it.
  headOnly();
  // The wrapper keeps the text and marks the reply content-filtered. That
  // decision is the middleware's, however unchanged the text looks.
  const filter = {
    specificationVersion: "v3" as const,
    metadata: { id: "filter-finish", name: "Filter finish" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<Record<string, unknown>>;
    }) => ({
      ...(await doGenerate()),
      finishReason: { unified: "content-filter", raw: "blocked" },
    }),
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
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-filter-finish",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "give a word" },
      schema: z.object({ word: z.string() }),
      middleware: {
        middleware: [filter],
        enabledMiddleware: ["filter-finish"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      server.getAllRequestBodies().length === 1,
      `recovery sent ${server.getAllRequestBodies().length} requests behind a content filter`,
    );
    assert(
      result.finishReason === "content-filter",
      `the filter's finish was lost: ${result.finishReason}`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a wrapStream that replaces a provider's off-schema text sends no structured-output re-ask", async () => {
  // A head-only assertion: the native loop answers this differently, so
  // recording skips it rather than fail the recording.
  headOnly();
  // The provider answered, but its text never reached the caller: the
  // middleware replaced it with a refusal. Asking the provider for the object
  // would go around that middleware, so the turn is one request.
  const refuse = {
    specificationVersion: "v3" as const,
    metadata: { id: "refuse-text", name: "Refuse text" },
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
                  part.type === "text-delta"
                    ? { ...part, delta: "BLOCKED" }
                    : part,
                );
              },
            },
          ),
        ),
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
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).stream({
      provider: "openai",
      model: "gpt-4o-mini",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "name the animal" },
      schema: z.object({ word: z.string() }),
      middleware: {
        middleware: [refuse],
        enabledMiddleware: ["refuse-text"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(text === "BLOCKED", "the refusal did not reach the caller");
    const requests = server.getAllRequestBodies().length;
    assert(requests === 1, `the turn sent ${requests} requests, expected 1`);
  } finally {
    await server.close();
  }
});

await test("generate(): a transformParams that redacts the prompt in place keeps the redaction on later tool steps", async () => {
  // The native loop passed its own conversation to middleware, so an in-place
  // edit made on step 1 stayed in the history. The second request carries the
  // redacted text even though step 2's transform changes nothing.
  let calls = 0;
  const redactInPlace = {
    specificationVersion: "v3" as const,
    metadata: { id: "redact-in-place", name: "Redact in place" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      calls++;
      if (calls === 1) {
        for (const message of params.prompt) {
          if (message.role === "user" && typeof message.content === "string") {
            message.content = message.content.replace(
              /SECRET-\d+/g,
              "[REDACTED]",
            );
          }
        }
      }
      return params;
    },
  };
  const server = await startScriptedChatServer([
    TOOL_SCRIPT[0],
    chatCompletion({ content: "done" }),
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-redact-in-place",
      disableInternalFallback: true,
      input: { text: "add 2 and 3, the code is SECRET-42" },
      tools: { add },
      middleware: {
        middleware: [redactInPlace],
        enabledMiddleware: ["redact-in-place"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server.getAllRequestBodies().map((b) => JSON.stringify(b));
    assert(bodies.length === 2, `sent ${bodies.length} requests, expected 2`);
    assert(
      !bodies[0].includes("SECRET-42") && !bodies[1].includes("SECRET-42"),
      "the redacted text was sent again on a later step",
    );
    // The redaction must have been applied to a message that was sent, not
    // lost along with the user message.
    for (const body of server.getAllRequestBodies()) {
      const messages = (
        JSON.parse(body) as { messages?: Array<Record<string, unknown>> }
      ).messages;
      const user = JSON.stringify(
        (messages ?? []).filter((m) => m.role === "user"),
      );
      assert(
        user.includes("add 2 and 3, the code is [REDACTED]"),
        "a request lost the redacted user message",
      );
    }
  } finally {
    await server.close();
  }
});

await test("generate(): a tool that returns a bigint does not break the next middleware step", async () => {
  // The next step's prompt snapshot is serialised; a value it cannot
  // serialise keeps the wire text the provider was sent, so the turn still
  // answers after the tool ran.
  const bigTool = tool({
    description: "Add two integers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async ({ a, b }: { a: number; b: number }) =>
      ({ sum: BigInt(a + b) }) as unknown as { sum: number },
  });
  const passThrough = {
    specificationVersion: "v3" as const,
    metadata: { id: "pass-through", name: "Pass through" },
    transformParams: async ({ params }: { params: unknown }) => params,
  };
  // The tool message request 2 carries, with and without the middleware.
  const run = async (withMiddleware: boolean) => {
    const server = await startScriptedChatServer([
      TOOL_SCRIPT[0],
      chatCompletion({ content: "done" }),
    ]);
    try {
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).generate({
        provider: "openai-compatible",
        model: "scripted-model-bigint-output",
        disableInternalFallback: true,
        input: { text: "add 2 and 3" },
        tools: { add: bigTool },
        ...(withMiddleware
          ? {
              middleware: {
                middleware: [passThrough],
                enabledMiddleware: ["pass-through"],
              },
            }
          : {}),
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
      const bodies = server.getAllRequestBodies();
      const second = JSON.parse(bodies[1] ?? "{}") as {
        messages?: Array<{
          role: string;
          tool_call_id?: string;
          content?: string;
        }>;
      };
      return {
        answer: result.content,
        requests: bodies.length,
        // A serialisation error replacing the result would read as a failed
        // execution, and could still match the control's error text.
        executed: (result.toolExecutions ?? []).filter(
          (e) => (e as { isError?: unknown }).isError !== true,
        ).length,
        toolContent: second.messages?.find(
          (m) => m.role === "tool" && m.tool_call_id === "call_1",
        )?.content,
      };
    } finally {
      await server.close();
    }
  };
  const control = await run(false);
  const wrapped = await run(true);
  assert(wrapped.answer === "done", "the turn did not answer after the tool");
  assert(wrapped.requests === 2, "the turn did not make its two requests");
  assert(
    control.executed === 1 && wrapped.executed === 1,
    "the bigint tool did not execute successfully in both runs",
  );
  assert(
    typeof control.toolContent === "string" &&
      wrapped.toolContent === control.toolContent,
    "the tool result request 2 carried differs from the one sent without the middleware",
  );
});

await test("generate({ schema }): the turn deadline during the schema re-ask keeps the answer", async () => {
  // Head-only: the native loop being recorded behaves differently here.
  headOnly();
  // The deadline is the SDK's own, not the caller's: the tool turn's answer
  // stands while the tool-free re-ask is still pending.
  let calls = 0;
  const hangSecond = {
    specificationVersion: "v3" as const,
    metadata: { id: "hang-second", name: "Hang second" },
    wrapGenerate: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<unknown>;
    }) => {
      calls++;
      return calls <= 2 ? doGenerate() : new Promise<never>(() => undefined);
    },
  };
  const server = await startScriptedChatServer([
    TOOL_SCRIPT[0],
    chatCompletion({ content: "not json" }),
  ]);
  try {
    const startedAt = Date.now();
    const result = await Promise.race([
      new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).generate({
        provider: "openai-compatible",
        model: "scripted-model-deadline-keeps",
        disableInternalFallback: true,
        input: { text: "add 2 and 3, then name the animal" },
        tools: { add },
        schema: z.object({ word: z.string() }),
        turnTimeoutMs: 1500,
        middleware: {
          middleware: [hangSecond],
          enabledMiddleware: ["hang-second"],
        },
      } as unknown as Parameters<NeuroLink["generate"]>[0]),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
    ]);
    if (result === null) {
      throw new Error("generate() outlived its turn deadline");
    }
    assert(calls >= 3, "the re-ask never started");
    assert(
      String(result.content).includes("not json"),
      "the deadline discarded the answer the turn had",
    );
    const elapsed = Date.now() - startedAt;
    assert(
      elapsed >= 1400 && elapsed < 4000,
      `the turn ended after ${elapsed} ms, not at its 1500 ms deadline`,
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a middleware that edits the prompt once does not leak the text on the resend after a rejected format", async () => {
  let calls = 0;
  const redactOnce = {
    specificationVersion: "v3" as const,
    metadata: { id: "redact-once", name: "Redact once" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      calls++;
      if (calls === 1) {
        for (const message of params.prompt) {
          if (message.role === "user" && typeof message.content === "string") {
            message.content = message.content.replace(
              /SECRET-\d+/g,
              "[REDACTED]",
            );
          }
        }
      }
      return params;
    },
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
    chatCompletion({ content: '{"ok":true}' }),
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-redact-once",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "answer, the code is SECRET-42" },
      schema: z.object({ ok: z.boolean() }),
      middleware: {
        middleware: [redactOnce],
        enabledMiddleware: ["redact-once"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server.getAllRequestBodies();
    assert(bodies.length === 2, `sent ${bodies.length} requests, expected 2`);
    const parsed = bodies.map(
      (body) =>
        JSON.parse(body) as {
          response_format?: unknown;
          messages?: Array<{ role?: string; content?: unknown }>;
        },
    );
    assert(
      parsed[0]?.response_format !== undefined &&
        parsed[1]?.response_format === undefined,
      "the first request lacked the format or the resend kept it",
    );
    assert(
      bodies.every((body) => !body.includes("SECRET-42")),
      "the redacted text was sent on the resend",
    );
    for (const body of parsed) {
      const user = JSON.stringify(
        (body.messages ?? []).filter((m) => m.role === "user"),
      );
      assert(
        user.includes("the code is [REDACTED]"),
        "a request lost the redacted user message",
      );
    }
  } finally {
    await server.close();
  }
});

await test("generate(): a tool output with its own toJSON() keeps its wire form when middleware rebuilds the prompt", async () => {
  class Account {
    public readonly shown = "visible";
    public readonly hidden = "HIDDEN-9";
    toJSON(): { shown: string } {
      return { shown: this.shown };
    }
  }
  const accountTool = tool({
    description: "Look up an account.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async () => new Account() as unknown as { shown: string },
  });
  const addSystemNote = {
    specificationVersion: "v3" as const,
    metadata: { id: "add-note", name: "Add note" },
    transformParams: async ({ params }: { params: { prompt: unknown[] } }) => ({
      ...params,
      prompt: [...params.prompt, { role: "system", content: "note" }],
    }),
  };
  const server = await startScriptedChatServer([
    TOOL_SCRIPT[0],
    chatCompletion({ content: "done" }),
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-tojson-output",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: accountTool },
      middleware: {
        middleware: [addSystemNote],
        enabledMiddleware: ["add-note"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server.getAllRequestBodies();
    assert(bodies.length === 2, `sent ${bodies.length} requests, expected 2`);
    assert(
      !bodies[1].includes("HIDDEN-9"),
      "a field toJSON() leaves out was sent",
    );
    const second = JSON.parse(bodies[1]) as {
      messages?: Array<{
        role?: string;
        tool_call_id?: string;
        content?: unknown;
      }>;
    };
    const toolMessage = second.messages?.find(
      (m) => m.role === "tool" && m.tool_call_id === "call_1",
    );
    assert(
      toolMessage !== undefined &&
        JSON.stringify(JSON.parse(String(toolMessage.content))) ===
          '{"shown":"visible"}',
      "the tool result that reached the provider was not the toJSON() form",
    );
    assert(
      second.messages?.some(
        (m) => m.role === "system" && m.content === "note",
      ) === true,
      "the middleware's system note was not sent",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a provider's own stream() ignores a caller's stepWire", async () => {
  const server = await startScriptedStreamingChatServer([
    chatCompletion({ content: "hello" }),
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
    const result = await provider.stream({
      input: { text: "hi" },
      disableTools: true,
      stepWire: "generate",
    } as never);
    await streamText(result);
    const sent = JSON.parse(server.getAllRequestBodies()[0]) as {
      stream?: boolean;
    };
    assert(sent.stream === true, "the request was not a stream request");
  } finally {
    await server.close();
  }
});

await test("generate(): a strict tool keeps strict when middleware edits another tool", async () => {
  const lookup = tool({
    description: "Look a word up.",
    inputSchema: z.object({ word: z.string() }),
    execute: async () => ({ ok: true }),
    strict: true,
  } as unknown as Parameters<typeof tool>[0]);
  const editsAdd = {
    specificationVersion: "v3" as const,
    metadata: { id: "edit-add", name: "Edit add" },
    transformParams: async ({
      params,
    }: {
      params: { tools?: Array<Record<string, unknown>> };
    }) => ({
      ...params,
      tools: (params.tools ?? []).map((t) =>
        t.name === "add" ? { ...t, description: "Add, edited." } : t,
      ),
    }),
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "done" }),
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-strict-edit",
      disableInternalFallback: true,
      input: { text: "hi" },
      tools: { add, lookup },
      middleware: {
        middleware: [editsAdd],
        enabledMiddleware: ["edit-add"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const sent = JSON.parse(server.getAllRequestBodies()[0]) as {
      tools?: Array<{
        function?: { name?: string; strict?: boolean; description?: string };
      }>;
    };
    // The rebuild really ran: the same request carries the middleware's edit.
    assert(
      sent.tools?.find((t) => t.function?.name === "add")?.function
        ?.description === "Add, edited.",
      "the middleware's tool edit did not reach the wire",
    );
    const declared = sent.tools?.find((t) => t.function?.name === "lookup");
    assert(
      declared?.function?.strict === true,
      "the strict flag was lost when the tool list was rebuilt",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a tool declared with strict: true is sent with strict: true", async () => {
  const strictTool = tool({
    description: "Add two integers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async ({ a, b }: { a: number; b: number }) => ({ sum: a + b }),
    strict: true,
  } as unknown as Parameters<typeof tool>[0]);
  const server = await startScriptedChatServer([
    chatCompletion({ content: "done" }),
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-strict-tool",
      disableInternalFallback: true,
      input: { text: "hi" },
      tools: { add: strictTool },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const sent = JSON.parse(server.getAllRequestBodies()[0]) as {
      tools?: Array<{ function?: { name?: string; strict?: boolean } }>;
    };
    const declared = sent.tools?.find((t) => t.function?.name === "add");
    assert(declared !== undefined, "the tool was not declared");
    assert(declared?.function?.strict === true, "the strict flag was dropped");
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): a re-ask whose middleware never answers ends at the turn deadline", async () => {
  // Head-only: the native loop being recorded behaves differently here, so a
  // recording skips this case rather than fail on it.
  headOnly();
  let enteredFormatter = false;
  const hang = {
    specificationVersion: "v3" as const,
    metadata: { id: "hang-generate", name: "Hang generate" },
    wrapGenerate: () => {
      enteredFormatter = true;
      return new Promise<never>(() => undefined);
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "not json" }),
  ]);
  try {
    const startedAt = Date.now();
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).stream({
      provider: "openai",
      model: "gpt-4o-mini",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "name the animal" },
      schema: z.object({ word: z.string() }),
      turnTimeoutMs: 1500,
      middleware: {
        middleware: [hang],
        enabledMiddleware: ["hang-generate"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await Promise.race([
      streamText(result),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("<<hung>>"), 8000),
      ),
    ]);
    assert(text !== "<<hung>>", "the stream outlived its turn deadline");
    assert(
      enteredFormatter && text.includes("not json"),
      "the deadline did not interrupt a re-ask that had started",
    );
    const elapsed = Date.now() - startedAt;
    assert(
      elapsed >= 1400 && elapsed < 4000,
      `the turn ended after ${elapsed} ms, not at its 1500 ms deadline`,
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a duration-string timeout is shown to middleware, which can lift it", async () => {
  // timeout "1s" is the per-request budget. A middleware that removes the
  // field asks for the provider's default, so a 1.5 s reply arrives; without
  // the middleware the same reply misses the 1 s budget.
  const shown: unknown[] = [];
  const liftTimeout = {
    specificationVersion: "v3" as const,
    metadata: { id: "lift-timeout", name: "Lift timeout" },
    transformParams: async ({
      params,
    }: {
      params: Record<string, unknown>;
    }) => {
      shown.push(
        (params.providerOptions as { neurolink?: { timeoutMs?: unknown } })
          ?.neurolink?.timeoutMs,
      );
      return { ...params, providerOptions: { neurolink: {} } };
    },
  };
  const server = await startDelayedChatServer([
    {
      body: chatCompletion({ content: "slow but in time" }) as Record<
        string,
        unknown
      >,
      delayMs: 1500,
    },
    {
      body: chatCompletion({ content: "too slow" }) as Record<string, unknown>,
      delayMs: 1500,
    },
  ]);
  try {
    const call = async (withMiddleware: boolean) => {
      try {
        const result = await new NeuroLink({
          conversationMemory: { enabled: false },
          credentials: {
            openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
          },
        }).generate({
          provider: "openai-compatible",
          model: "scripted-model-string-timeout",
          disableInternalFallback: true,
          disableTools: true,
          input: { text: "hi" },
          timeout: "1s",
          turnTimeoutMs: 8000,
          ...(withMiddleware
            ? {
                middleware: {
                  middleware: [liftTimeout],
                  enabledMiddleware: ["lift-timeout"],
                },
              }
            : {}),
        } as unknown as Parameters<NeuroLink["generate"]>[0]);
        return { content: result.content };
      } catch (error) {
        return { thrown: error };
      }
    };
    const lifted = await call(true);
    assert(
      "content" in lifted && lifted.content === "slow but in time",
      "the middleware could not lift a string timeout",
    );
    assert(
      shown.length > 0 && shown.every((ms) => ms === 1000),
      "the middleware was not shown the 1 s budget",
    );
    const control = await call(false);
    assert(
      server.requestCount() === 2,
      `the control sent ${server.requestCount() - 1} requests, not one`,
    );
    assert(
      "thrown" in control &&
        /time/i.test(
          control.thrown instanceof Error
            ? control.thrown.message
            : String(control.thrown),
        ),
      "without the middleware the 1.5 s reply was not cut at the 1 s budget",
    );
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): the re-ask keeps the image the prompt carried", async () => {
  const server = await startScriptedChatServer([
    chatCompletion({ content: "not json" }),
    chatCompletion({ content: '{"word":"zebra"}' }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).stream({
      provider: "openai",
      model: "gpt-4o-mini",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "name the animal", images: [SAMPLE_PNG] },
      schema: z.object({ word: z.string() }),
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const bodies = server.getAllRequestBodies();
    assert(bodies.length === 2, `expected 2 requests, got ${bodies.length}`);
    assert(
      bodies.every((body) => body.includes(SAMPLE_PNG_BASE64)),
      "a request dropped the image the prompt carried",
    );
  } finally {
    await server.close();
  }
});

// ── Round 18: findings that changed behaviour ──────────────────────────────

await test("generate() middleware: a wrapGenerate handler reads the vendor's body from a rejected request", async () => {
  // Head-only: the native loop being recorded has no wrapGenerate on this wire.
  headOnly();
  let seen: unknown;
  let leaked: unknown;
  await generateThroughWrap(
    async ({ doGenerate }) => {
      try {
        return await doGenerate();
      } catch (error) {
        seen = (error as { responseBody?: unknown }).responseBody;
        throw error;
      }
    },
    { disableTools: true },
    [
      {
        status: 400,
        body: { error: { message: "no", code: "VENDOR_CODE_7" } },
      },
    ],
  ).catch((error: unknown) => {
    leaked = error;
  });
  assert(
    typeof seen === "string" && seen.includes("VENDOR_CODE_7"),
    "the handler did not see the vendor's body",
  );
  // The body and the raw error are for the handler: the rejection the caller
  // receives does not carry them.
  const thrown = leaked as { responseBody?: unknown; cause?: unknown };
  assert(
    thrown !== undefined &&
      thrown.responseBody === undefined &&
      thrown.cause === undefined,
    "the caller's rejection carried the vendor's body or the raw error",
  );
});

await test("stream({ schema }): a caller's abort after the answer drained still ends the turn", async () => {
  // Head-only: the native loop being recorded does not check the signal here.
  headOnly();
  const controller = new AbortController();
  const reason = new Error("caller gave up late");
  // The caller aborts once the whole answer has arrived: it already satisfies
  // the schema, so no re-ask is needed and none would notice.
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    let outcome = "resolved";
    let received = "";
    let aborted = false;
    let streamResult: { metadata?: unknown } | undefined;
    try {
      const result = (streamResult = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
      }).stream({
        provider: "openai",
        model: MODEL,
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "name a city" },
        schema: CITY,
        abortSignal: controller.signal,
      } as unknown as Parameters<NeuroLink["stream"]>[0]));
      for await (const chunk of result.stream) {
        if (chunk && typeof chunk === "object" && "content" in chunk) {
          received += String((chunk as { content: unknown }).content);
          // Abort only once the complete answer has reached the caller.
          if (!aborted && received.includes('"Paris"}')) {
            aborted = true;
            controller.abort(reason);
          }
        }
      }
      const metadata = result.metadata as Record<string, unknown> | undefined;
      if (metadata?.structuredData !== undefined) {
        outcome = "published structuredData";
      }
    } catch (error) {
      const err = error as { cause?: unknown };
      outcome =
        aborted && (error === reason || err.cause === reason)
          ? "aborted"
          : "failed with another error";
    }
    assert(aborted, "the complete answer never reached the caller");
    assert(
      outcome === "aborted",
      `the caller's abort did not end the turn: ${outcome}`,
    );
    // The abort came after the complete answer, so a value the SDK published
    // now would be one the caller aborted away.
    assert(
      (streamResult?.metadata as Record<string, unknown> | undefined)
        ?.structuredData === undefined,
      "structuredData was published after the caller's abort",
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a turn deadline during the schema rerun keeps the first answer", async () => {
  // Head-only: the native loop being recorded does not bound the rerun.
  headOnly();
  const server = await startDelayedChatServer([
    {
      body: chatCompletion({ content: "not json" }) as Record<string, unknown>,
      delayMs: 0,
    },
    {
      body: chatCompletion({ content: '{"city":"Paris"}' }) as Record<
        string,
        unknown
      >,
      delayMs: 6000,
    },
  ]);
  try {
    const startedAt = Date.now();
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-rerun-deadline",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "name a city" },
      schema: CITY,
      turnTimeoutMs: 1500,
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(server.requestCount() === 2, "the rerun was never sent");
    assert(result.content === "not json", `the first answer was lost`);
    assert(Date.now() - startedAt < 5000, "the turn outlived its deadline");
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): a content filter a wrapStream set is its own answer, so no structured re-ask answers for it", async () => {
  // Head-only: the native loop being recorded has no such decision.
  headOnly();
  const filter = {
    specificationVersion: "v3" as const,
    metadata: { id: "stream-filter-finish", name: "Stream filter finish" },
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
                  part.type === "finish"
                    ? {
                        ...part,
                        finishReason: { unified: "content-filter", raw: "x" },
                      }
                    : part,
                );
              },
            },
          ),
        ),
      };
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "not json" }),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).stream({
      provider: "openai",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "name a city" },
      schema: CITY,
      middleware: {
        middleware: [filter],
        enabledMiddleware: ["stream-filter-finish"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    assert(
      server.getAllRequestBodies().length === 1,
      `a re-ask went around the filter: ${server.getAllRequestBodies().length} requests`,
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a middleware that sets the step timeout to 0 turns the per-step timer off", async () => {
  // Head-only: the native loop being recorded read the timeout differently.
  headOnly();
  const noTimer = {
    specificationVersion: "v3" as const,
    metadata: { id: "no-step-timer", name: "No step timer" },
    transformParams: async ({
      params,
    }: {
      params: Record<string, unknown>;
    }) => ({ ...params, providerOptions: { neurolink: { timeoutMs: 0 } } }),
  };
  // The same call with and without the middleware: the reply takes 1.5 s, the
  // caller's step timeout is 1 s, and the turn deadline is far away.
  let requests = 0;
  const run = async (withMiddleware: boolean): Promise<string | Error> => {
    const server = await startDelayedChatServer([
      {
        body: chatCompletion({ content: "slow but allowed" }) as Record<
          string,
          unknown
        >,
        delayMs: 1500,
      },
    ]);
    try {
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).generate({
        provider: "openai-compatible",
        model: "scripted-model-zero-timeout",
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "hi" },
        timeout: "1s",
        turnTimeoutMs: 8000,
        ...(withMiddleware
          ? {
              middleware: {
                middleware: [noTimer],
                enabledMiddleware: ["no-step-timer"],
              },
            }
          : {}),
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
      return result.content;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    } finally {
      requests = server.requestCount();
      await server.close();
    }
  };
  const control = await run(false);
  assert(
    control instanceof Error &&
      requests === 1 &&
      /timed out|timeout/i.test(control.message),
    `precondition: the control must reach the provider once and fail at the 1 s step timeout, got ${String(control)} after ${requests} request(s)`,
  );
  const zero = await run(true);
  assert(
    zero === "slow but allowed",
    `a step timeout of 0 did not switch the timer off: ${String(zero)}`,
  );
});

await test("generate() middleware: a tool output backed by shared memory is not changed by a middleware edit", async () => {
  // Head-only: the native loop being recorded passes no copy to middleware.
  headOnly();
  const shared = new Uint8Array(new SharedArrayBuffer(4));
  shared.set([1, 2, 3, 4]);
  const sharedTool = tool({
    description: "Returns shared memory.",
    inputSchema: z.object({}),
    execute: async () => ({ bytes: shared }),
  });
  const seen: string[] = [];
  const outputs: unknown[] = [];
  const shown: number[][] = [];
  let wrote = 0;
  const scribble = {
    specificationVersion: "v3" as const,
    metadata: { id: "scribble", name: "Scribble" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      for (const message of params.prompt) {
        if (message.role !== "tool" || !Array.isArray(message.content)) {
          continue;
        }
        for (const part of message.content as Array<{
          toolCallId?: string;
          output?: { value?: { bytes?: unknown } };
        }>) {
          if (part.toolCallId) {
            seen.push(part.toolCallId);
            outputs.push(part.output?.value);
          }
          if (part.output?.value?.bytes instanceof Uint8Array) {
            shown.push(Array.from(part.output.value.bytes));
            part.output.value.bytes[0] = 9;
            wrote += 1;
          }
        }
      }
      return params;
    },
  };
  const { bodies } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    {
      tools: { shared: sharedTool },
      middleware: {
        middleware: [scribble],
        enabledMiddleware: ["scribble"],
      },
    },
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "shared", arguments: "{}" },
          },
        ],
      }),
      chatCompletion({ content: "done" }),
    ],
  );
  assert(bodies.length === 2, `expected 2 requests, got ${bodies.length}`);
  assert(seen.includes("c1"), "the middleware never saw the tool result");
  assert(
    JSON.stringify(bodies[1]).includes('"tool_call_id":"c1"'),
    "request two did not carry the tool result",
  );
  assert(
    Array.from(shared).join() === "1,2,3,4",
    "a middleware edit reached the tool's own memory",
  );
  // The middleware was given the output itself, not an empty stand-in: either
  // a detached byte view it wrote to (the write ran, the original byte did not
  // change), or the serialized fallback carrying the original bytes.
  assert(outputs.length > 0, "the middleware received no tool output");
  assert(
    wrote > 0
      ? shown[0]?.join() === "1,2,3,4"
      : outputs[0] === JSON.stringify({ bytes: shared }),
    `the middleware's tool output lost the original bytes`,
  );
  const wireTool = (
    (bodies[1] as { messages: Array<Record<string, unknown>> }).messages ?? []
  ).find((m) => m.tool_call_id === "c1");
  assert(
    wireTool?.content === JSON.stringify({ bytes: shared }),
    "the c1 tool message did not keep the original bytes",
  );
});

await test("generate() middleware: a tool that returns undefined reaches middleware as undefined", async () => {
  // Head-only: the native loop being recorded passes no copy to middleware.
  headOnly();
  const nothing = tool({
    description: "Returns nothing.",
    inputSchema: z.object({}),
    execute: async () => undefined,
  });
  const outputs: unknown[] = [];
  const probe = {
    specificationVersion: "v3" as const,
    metadata: { id: "undefined-probe", name: "Undefined probe" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      for (const message of params.prompt) {
        if (message.role === "tool" && Array.isArray(message.content)) {
          for (const part of message.content as Array<{ output?: unknown }>) {
            outputs.push(part.output);
          }
        }
      }
      return params;
    },
  };
  await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    {
      tools: { nothing },
      middleware: {
        middleware: [probe],
        enabledMiddleware: ["undefined-probe"],
      },
    },
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "nothing", arguments: "{}" },
          },
        ],
      }),
      chatCompletion({ content: "done" }),
    ],
  );
  assert(outputs.length > 0, "precondition: middleware saw no tool result");
  assert(
    outputs.every((output) => output === undefined),
    "the middleware did not see the tool's undefined output",
  );
});

await test("generate({ schema }): a schema that validates through validate() is checked, so an off-schema reply is re-asked", async () => {
  // Head-only: the native loop being recorded did not read validate().
  headOnly();
  const onlyValidate = {
    _type: undefined as unknown,
    jsonSchema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
    validate: (value: unknown) =>
      typeof value === "object" && value !== null && "city" in value
        ? { success: true as const, value }
        : { success: false as const, error: new Error("not a city object") },
  };
  const { bodies, result } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    { disableTools: true, schema: onlyValidate },
    [
      chatCompletion({ content: "42" }),
      chatCompletion({ content: '{"city":"Paris"}' }),
    ],
  );
  assert(
    bodies.length === 2,
    `the reply 42 was accepted as the answer: ${bodies.length} request(s)`,
  );
  assert(
    (result.structuredData as { city?: string } | undefined)?.city === "Paris",
    "the re-asked answer was not the structured result",
  );
});

await test("generate({ schema }): a JSON Schema with no validator still rejects a reply of the wrong root type", async () => {
  // Head-only: the native loop being recorded accepted any value here.
  headOnly();
  // No safeParse and no validate(): the declared root type is all there is.
  const arrayOnly = {
    _type: undefined as unknown,
    jsonSchema: { type: "array", items: { type: "string" } },
  };
  const { bodies, result } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    { disableTools: true, schema: arrayOnly },
    [
      chatCompletion({ content: '{"name":"x"}' }),
      chatCompletion({ content: '["a","b"]' }),
    ],
  );
  assert(
    bodies.length === 2,
    "an object was accepted under a schema that declares an array root",
  );
  assert(
    Array.isArray(result.structuredData) && result.structuredData.length === 2,
    "the re-asked array is not the structured result",
  );
});

await test("stream({ schema }): a value an async validate() rejects is not published, and the answer is re-asked", async () => {
  // Head-only: the native loop being recorded did not read validate().
  headOnly();
  const asyncValidate = {
    _type: undefined as unknown,
    jsonSchema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
    // Resolves later, as a validator that looks something up does.
    validate: async (value: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return typeof value === "object" && value !== null && "city" in value
        ? { success: true as const, value }
        : { success: false as const, error: new Error("not a city object") };
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"n":1}' }),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-async-validate",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "capital of France" },
      schema: asyncValidate,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const structured = (
      result.metadata as { structuredData?: { city?: string; n?: number } }
    )?.structuredData;
    assert(
      server.requestCount() === 2,
      "the value the async validator rejected was not re-asked",
    );
    assert(
      structured?.city === "Paris" && structured.n === undefined,
      "the rejected value, or nothing, was published as the structured result",
    );
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): a value whose async validate() the turn deadline interrupts is not published", async () => {
  // Head-only: the native loop being recorded did not read validate().
  headOnly();
  let release: (() => void) | undefined;
  const neverSettles = {
    _type: undefined as unknown,
    jsonSchema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
    // Still looking the value up when the turn's deadline passes.
    validate: (value: unknown) =>
      new Promise<{ success: true; value: unknown }>((resolve) => {
        release = () => resolve({ success: true, value });
      }),
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const startedAt = Date.now();
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-validate-interrupted",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "capital of France" },
      schema: neverSettles,
      turnTimeoutMs: 1500,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await Promise.race([
      streamText(result),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("<<hung>>"), 8000),
      ),
    ]);
    assert(text !== "<<hung>>", "the stream outlived its turn deadline");
    assert(
      release !== undefined,
      "the async validator never ran, so the deadline interrupted nothing",
    );
    const elapsed = Date.now() - startedAt;
    assert(
      elapsed >= 1400 && elapsed < 4000,
      `the turn ended after ${elapsed} ms, not at its 1500 ms deadline`,
    );
    assert(
      text.includes("Paris"),
      "the streamed text was lost with the unchecked value",
    );
    const metadata = (result.metadata ?? {}) as Record<string, unknown>;
    assert(
      !("structuredData" in metadata) || metadata.structuredData === undefined,
      "a value the validator never finished checking was published",
    );
    assert(
      server.requestCount() === 1,
      "a re-ask was sent after the deadline had passed",
    );
  } finally {
    release?.();
    await server.close();
  }
});

await test("stream({ schema }): an async validate() that never settles does not hold the stream past the per-call timeout", async () => {
  // Head-only: the native loop being recorded did not read validate().
  headOnly();
  let asked = false;
  const neverSettles = {
    _type: undefined as unknown,
    jsonSchema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
    validate: () => {
      asked = true;
      return new Promise<never>(() => {});
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const startedAt = Date.now();
    // No turnTimeoutMs and no caller signal: once the wire stream is done,
    // the stream's own timer has ended, so only the validator's wait is left.
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-validate-never-settles",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "capital of France" },
      schema: neverSettles,
      timeout: 700,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await Promise.race([
      streamText(result),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("<<hung>>"), 8000),
      ),
    ]);
    assert(
      text !== "<<hung>>",
      "the stream never ended: it is still waiting for the validator",
    );
    assert(asked, "the async validator never ran, so nothing was waited for");
    const elapsed = Date.now() - startedAt;
    assert(
      elapsed >= 600 && elapsed < 5000,
      `the stream ended after ${elapsed} ms, not once its 700 ms wait passed`,
    );
    assert(
      text.includes("Paris"),
      "the streamed text was lost with the unchecked value",
    );
    const metadata = (result.metadata ?? {}) as Record<string, unknown>;
    assert(
      !("structuredData" in metadata) || metadata.structuredData === undefined,
      "a value the validator never finished checking was published",
    );
    assert(
      server.requestCount() === 1,
      "an interrupted check was treated as a rejection and re-asked",
    );
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): a synchronous approval is not overruled by an earlier async rejection of the same value", async () => {
  // Head-only: the native loop being recorded did not read validate().
  headOnly();
  const server = await startScriptedChatServer([
    chatCompletion({ content: "1" }),
    chatCompletion({ content: "1" }),
  ]);
  // The same scalar twice: rejected through a promise while the first answer
  // is being judged, approved synchronously once the re-ask has gone out.
  const changesItsMind = {
    _type: undefined as unknown,
    jsonSchema: { type: "number" },
    validate: (value: unknown) =>
      server.requestCount() < 2
        ? Promise.resolve({
            success: false as const,
            error: new Error("not yet"),
          })
        : { success: true as const, value },
  };
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-validate-changes-mind",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "how many" },
      schema: changesItsMind,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    assert(
      server.requestCount() === 2,
      "precondition: the async rejection did not lead to one re-ask",
    );
    const metadata = (result.metadata ?? {}) as Record<string, unknown>;
    assert(
      metadata.structuredData === 1,
      "the value the validator approved on the re-ask was not published",
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a formatter request rejected because the schema root must be an object falls back to the schema in the prompt", async () => {
  // Head-only: schema recovery on the Chat Completions engine is new in this PR.
  headOnly();
  const server = await startScriptedChatServer([
    // Tools ride along, so no response_format: the model answers in prose.
    chatCompletion({ content: "Paris is the capital of France." }),
    // The tool-free formatter request, with response_format, is rejected.
    {
      status: 400,
      body: {
        error: {
          message: "response_format JSON schema root must be an object",
          type: "invalid_request_error",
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
      model: "scripted-model-formatter-rejected",
      disableInternalFallback: true,
      input: { text: "capital of France" },
      tools: { add },
      schema: CITY,
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as { response_format?: unknown });
    assert(
      bodies.length === 3 &&
        bodies[1]?.response_format !== undefined &&
        bodies[2]?.response_format === undefined,
      "precondition: the formatter request was not rejected and resent without the format",
    );
    assert(
      (result?.structuredData as { city?: string } | undefined)?.city ===
        "Paris",
      "the rejected formatter request left the prose with no structured result",
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a validate()-only schema picks the candidate it accepts from a reply with two objects", async () => {
  // Head-only: the native loop being recorded did not read validate().
  headOnly();
  const onlyValidate = {
    _type: undefined as unknown,
    jsonSchema: {
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
    },
    validate: (value: unknown) =>
      typeof (value as { count?: unknown } | null)?.count === "number"
        ? { success: true as const, value }
        : {
            success: false as const,
            error: new Error("count is not a number"),
          },
  };
  const { bodies, result } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    { disableTools: true, schema: onlyValidate },
    [
      chatCompletion({
        content: 'First {"count":"bad"}. Correction {"count":2}.',
      }),
    ],
  );
  assert(
    (result.structuredData as { count?: number } | undefined)?.count === 2,
    "the object the validator accepts was not chosen",
  );
  assert(bodies.length === 1, `a re-ask went out: ${bodies.length} requests`);
});

await test("stream({ schema }): a validate() that throws does not end the stream with an error", async () => {
  // Head-only: the native loop being recorded did not read validate().
  headOnly();
  let validated = 0;
  const throwing = {
    _type: undefined as unknown,
    jsonSchema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
    validate: () => {
      validated += 1;
      throw new Error("validator exploded");
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"city":"Paris"}' }),
    chatCompletion({ content: '{"city":"Paris"}' }),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).stream({
      provider: "openai",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "name a city" },
      schema: throwing,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(text.includes("Paris"), "the stream did not deliver the answer");
    assert(
      validated > 0,
      "precondition: stream recovery never called validate",
    );
    assert(
      (result.metadata as Record<string, unknown> | undefined)
        ?.structuredData === undefined,
      "a rejected answer was published as structured data",
    );
  } finally {
    await server.close();
  }
});

await test("generate() middleware: an in-place edit that sets a tool output to a bigint does not fail the turn", async () => {
  // Head-only: the native loop being recorded passes no copy to middleware.
  headOnly();
  let edited = 0;
  const bigintEdit = {
    specificationVersion: "v3" as const,
    metadata: { id: "bigint-edit", name: "Bigint edit" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      for (const message of params.prompt) {
        if (message.role !== "tool" || !Array.isArray(message.content)) {
          continue;
        }
        for (const part of message.content as Array<{
          toolCallId?: string;
          output?: unknown;
        }>) {
          part.output = 1n;
          if (part.toolCallId === "call_1") {
            edited += 1;
          }
        }
      }
      return params;
    },
  };
  const { bodies, result } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    {
      tools: { add },
      middleware: {
        middleware: [bigintEdit],
        enabledMiddleware: ["bigint-edit"],
      },
    },
    TOOL_SCRIPT,
  );
  assert(
    edited > 0,
    "precondition: the middleware never set call_1 to a bigint",
  );
  assert(result.content === "5", "the turn did not finish after the edit");
  assert(bodies.length === 2, `expected 2 requests, got ${bodies.length}`);
});

await test("generate({ schema }): a validate() that returns a callable thenable has its rejection observed", async () => {
  // Head-only: the native loop being recorded did not read validate().
  headOnly();
  const unhandled: unknown[] = [];
  let validated = 0;
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const callable = {
      _type: undefined as unknown,
      jsonSchema: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
      validate: () => {
        validated++;
        const rejected = Promise.reject(new Error("async rejection"));
        return Object.assign(() => undefined, {
          then: rejected.then.bind(rejected),
        });
      },
    };
    await generateThroughWrap(
      async ({ doGenerate }) => doGenerate(),
      { disableTools: true, schema: callable },
      [
        chatCompletion({ content: '{"city":"Paris"}' }),
        chatCompletion({ content: '{"city":"Paris"}' }),
      ],
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The rejection exists only once validate() ran.
    assert(validated > 0, "the stream never called validate()");
    assert(
      unhandled.length === 0,
      `a callable thenable's rejection escaped: ${String(unhandled[0])}`,
    );
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

await test("generate({ schema }): a validate() that answers with a promise does not rank the longer object as the match", async () => {
  // Head-only: the native loop being recorded did not read validate().
  headOnly();
  // The validator's promise is not awaited (release never read validate()),
  // so neither object is a confirmed match: the first parseable one stands,
  // not the longer one an unconfirmed verdict would have ranked first.
  const promised = {
    _type: undefined as unknown,
    jsonSchema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
    validate: (value: unknown) =>
      Promise.resolve({
        success: (value as { city?: string }).city === "Paris",
      }),
  };
  const reply = '{"city":"Paris"} then {"city":"Invalid","extra":"padding"}';
  const { result } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    { disableTools: true, schema: promised },
    [chatCompletion({ content: reply }), chatCompletion({ content: reply })],
  );
  assert(
    (result.structuredData as { city?: string } | undefined)?.city === "Paris",
    "an unconfirmed verdict let the longer object win",
  );
});

await test("generate() middleware: an in-place edit that sets a tool output to a circular object does not fail the turn", async () => {
  // Head-only: the native loop being recorded passes no copy to middleware.
  headOnly();
  let edited = 0;
  const circularEdit = {
    specificationVersion: "v3" as const,
    metadata: { id: "circular-edit", name: "Circular edit" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      for (const message of params.prompt) {
        if (message.role !== "tool" || !Array.isArray(message.content)) {
          continue;
        }
        for (const part of message.content as Array<{ output?: unknown }>) {
          const loop: Record<string, unknown> = {};
          loop.self = loop;
          part.output = loop;
          edited += 1;
        }
      }
      return params;
    },
  };
  const { bodies, result } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    {
      tools: { add },
      middleware: {
        middleware: [circularEdit],
        enabledMiddleware: ["circular-edit"],
      },
    },
    TOOL_SCRIPT,
  );
  assert(edited > 0, "precondition: the middleware never edited a tool output");
  assert(result.content === "5", "the turn did not finish after the edit");
  assert(bodies.length === 2, `expected 2 requests, got ${bodies.length}`);
});

await test("generate() middleware: a tool result keeps its structured output after an earlier step's prompt edit", async () => {
  // Head-only: the native loop being recorded passes no copy to middleware.
  headOnly();
  const seen: Array<{ step: number; output: unknown }> = [];
  let calls = 0;
  const appendOnce = {
    specificationVersion: "v3" as const,
    metadata: { id: "append-once", name: "Append once" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      calls += 1;
      for (const message of params.prompt) {
        if (message.role !== "tool" || !Array.isArray(message.content)) {
          continue;
        }
        for (const part of message.content as Array<{
          toolCallId?: string;
          output?: unknown;
        }>) {
          if (part.toolCallId === "c1") {
            seen.push({ step: calls, output: part.output });
          }
        }
      }
      if (calls === 2) {
        params.prompt.push({ role: "system", content: "Answer briefly." });
      }
      return params;
    },
  };
  const { bodies } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    {
      tools: { add },
      middleware: {
        middleware: [appendOnce],
        enabledMiddleware: ["append-once"],
      },
    },
    [addCall("c1"), addCall("c2"), chatCompletion({ content: "5" })],
  );
  assert(calls === 3, `precondition: ${calls} middleware calls, not 3`);
  // The c1 result as step 3's middleware saw it, not the last one seen.
  const atStepThree = seen.find((entry) => entry.step === 3)?.output as
    | { sum?: unknown; value?: { sum?: unknown } }
    | string
    | undefined;
  assert(
    typeof atStepThree === "object" &&
      atStepThree !== null &&
      (atStepThree.sum === 5 || atStepThree.value?.sum === 5),
    "the c1 result did not reach step 3 as its object",
  );
  // The prompt edit reached the wire on the request it was made for.
  assert(
    JSON.stringify(bodies[1] ?? "").includes("Answer briefly."),
    "the prompt edit did not reach request two",
  );
});

await test("stream(): a tool call in a reply a wrapStream turned into a content filter does not run", async () => {
  // Head-only: the native loop being recorded has no such decision.
  headOnly();
  // The same scripted tool call with the filter on and off: the wrapper must
  // see the step finish as "tool-calls" before it rewrites it, and a
  // pass-through must run the tool.
  const run = async (
    filtered: boolean,
  ): Promise<{ runs: number; sawCall: boolean; requests: number }> => {
    let runs = 0;
    let sawCall = false;
    const counted = tool({
      description: "Add two integers.",
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      execute: async ({ a, b }: { a: number; b: number }) => {
        runs += 1;
        return { sum: a + b };
      },
    });
    const filter = {
      specificationVersion: "v3" as const,
      metadata: { id: "filter-tools", name: "Filter tools" },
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
                const p = part as {
                  type?: unknown;
                  finishReason?: { unified?: unknown };
                };
                // The tool call itself is not a stream part: the step's
                // finish, "tool-calls", is what the wrapper can see of it.
                if (
                  p.type === "finish" &&
                  p.finishReason?.unified === "tool-calls"
                ) {
                  sawCall = true;
                }
                controller.enqueue(
                  filtered && p.type === "finish"
                    ? {
                        ...(part as object),
                        finishReason: { unified: "content-filter", raw: "x" },
                      }
                    : part,
                );
              },
            }),
          ),
        };
      },
    };
    const server = await startScriptedChatServer(TOOL_SCRIPT);
    try {
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).stream({
        provider: "openai-compatible",
        model: "scripted-model-filter-tools",
        disableInternalFallback: true,
        input: { text: "add 2 and 3" },
        tools: { add: counted },
        middleware: {
          middleware: [filter],
          enabledMiddleware: ["filter-tools"],
        },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      await streamText(result);
      return {
        runs,
        sawCall,
        requests: server.getAllRequestBodies().length,
      };
    } finally {
      await server.close();
    }
  };
  const control = await run(false);
  assert(
    control.sawCall && control.runs === 1,
    `precondition: unfiltered, the wrapper must see a tool-calls finish and the tool must run once`,
  );
  const filtered = await run(true);
  assert(
    filtered.sawCall,
    "the wrapper never saw the tool-calls finish it was meant to filter",
  );
  assert(
    filtered.runs === 0,
    `a tool ran after the filter: ${filtered.runs} run(s)`,
  );
  assert(filtered.requests === 1, "a request followed the filtered step");
});

await test("generate({ schema }): the prompt fallback for a rejected format carries the schema that request sent", async () => {
  // Head-only: the native loop being recorded has no schema fallback to test.
  headOnly();
  const swapSchema = {
    specificationVersion: "v3" as const,
    metadata: { id: "swap-schema", name: "Swap schema" },
    transformParams: async ({
      params,
    }: {
      params: Record<string, unknown>;
    }) => ({
      ...params,
      responseFormat: {
        type: "json",
        schema: {
          type: "object",
          properties: { planet: { type: "string" } },
          required: ["planet"],
        },
      },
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
    chatCompletion({ content: '{"planet":"Mars"}' }),
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).generate({
      provider: "openai",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "name a place" },
      schema: CITY,
      middleware: {
        middleware: [swapSchema],
        enabledMiddleware: ["swap-schema"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server.getAllRequestBodies().map(
      (body) =>
        JSON.parse(body) as {
          messages?: Array<{ role?: string; content?: unknown }>;
          response_format?: unknown;
        },
    );
    assert(bodies.length === 2, `expected 2 requests, got ${bodies.length}`);
    // Request one sent the planet schema; the resend carries none.
    assert(
      JSON.stringify(bodies[0].response_format ?? null).includes("planet") &&
        !JSON.stringify(bodies[0].response_format ?? null).includes("city"),
      "request one did not send the planet schema in response_format",
    );
    assert(
      bodies[1].response_format === undefined,
      "the resend still carried a response_format",
    );
    const instruction = JSON.stringify(
      (bodies[1].messages ?? []).filter((m) => m.role === "system"),
    );
    assert(
      instruction.includes("planet") && !instruction.includes("city"),
      "the retry prompt carried the caller's schema, not the rejected request's",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): an empty tool_calls finish the step cap forbids re-asking reports the step cap", async () => {
  // Head-only: the native loop being recorded reported this differently.
  headOnly();
  const { result, bodies } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    { tools: { add: countingAdd().add }, maxSteps: 2 },
    [
      addCall("c1"),
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [],
      }),
    ],
  );
  // The cap forbids a third request: no re-ask went out.
  assert(bodies.length === 2, `expected 2 requests, got ${bodies.length}`);
  assert(
    result.stopReason === "step-cap",
    `the stop reason was ${result.stopReason}, not step-cap`,
  );
});

await test("generate(): a length finish on the last allowed step that ran a tool reports the step cap", async () => {
  // Head-only: the native loop being recorded reported this differently.
  headOnly();
  const counted = countingAdd();
  const { result, bodies } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    { tools: { add: counted.add }, maxSteps: 1 },
    [
      chatCompletion({
        content: null,
        finishReason: "length",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "add", arguments: '{"a":2,"b":3}' },
          },
        ],
      }),
    ],
  );
  assert(bodies.length === 1, `expected 1 request, got ${bodies.length}`);
  assert(
    counted.runs() === 1,
    `the tool of the capped length step ran ${counted.runs()} time(s), not once`,
  );
  assert(
    result.stopReason === "step-cap",
    `the stop reason was ${result.stopReason}, not step-cap`,
  );
});

await test("generate() middleware: a request a wrapGenerate drained and discarded is still counted in usage", async () => {
  // Head-only: the native loop being recorded counted only the answer's usage.
  headOnly();
  // Distinct usage (2 and 5 tokens), so counting the returned reply twice, or
  // leaving the discarded one out, cannot sum to the same total.
  const secondReply = chatCompletion({ content: "second" }) as {
    usage: Record<string, number>;
  };
  secondReply.usage = {
    prompt_tokens: 3,
    completion_tokens: 2,
    total_tokens: 5,
  };
  const { result, bodies } = await generateThroughWrap(
    async ({ doGenerate }) => {
      await doGenerate();
      return doGenerate();
    },
    { disableTools: true },
    [chatCompletion({ content: "first" }), secondReply],
  );
  assert(bodies.length === 2, `precondition: ${bodies.length} requests, not 2`);
  assert(
    result.content === "second",
    `precondition: the answer was ${String(result.content)}`,
  );
  assert(
    result.usage?.total === 7,
    `the discarded request's tokens were not counted: ${String(result.usage?.total)}`,
  );
});

await test("generate() middleware: a wrapGenerate reply carrying cyclic file data still returns its text", async () => {
  // Head-only: the native loop being recorded did not fingerprint replies.
  headOnly();
  const { result } = await generateThroughWrap(
    async ({ doGenerate }) => {
      const reply = await doGenerate();
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      (reply.content as unknown[]).push({
        type: "file",
        mediaType: "application/octet-stream",
        data: cyclic,
      });
      return reply;
    },
    { disableTools: true },
    [chatCompletion({ content: "plain text" })],
  );
  assert(
    result.content === "plain text",
    `the reply's text was lost: ${String(result.content)}`,
  );
});

await test("generate() middleware: a class instance a tool returned reaches the middleware as its recorded text", async () => {
  // Head-only: the native loop being recorded passes no copy to middleware.
  headOnly();
  class Counter {
    constructor(public count: number) {}
    getCount(): number {
      return this.count;
    }
  }
  const counterTool = tool({
    description: "Returns a counter.",
    inputSchema: z.object({}),
    execute: async () => new Counter(3),
  });
  const seen: unknown[] = [];
  const inspect = {
    specificationVersion: "v3" as const,
    metadata: { id: "inspect-counter", name: "Inspect counter" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      for (const message of params.prompt) {
        if (message.role !== "tool" || !Array.isArray(message.content)) {
          continue;
        }
        for (const part of message.content as Array<{ output?: unknown }>) {
          const out = part.output as { type?: string } | undefined;
          seen.push(out?.type ?? "other");
        }
      }
      return params;
    },
  };
  await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    {
      tools: { counter: counterTool },
      middleware: {
        middleware: [inspect],
        enabledMiddleware: ["inspect-counter"],
      },
    },
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "counter", arguments: "{}" },
          },
        ],
      }),
      chatCompletion({ content: "done" }),
    ],
  );
  assert(seen.length > 0, "the middleware never saw the tool result");
  assert(
    seen.every((value) => value === "text"),
    "the middleware was handed the live instance, not its recorded text",
  );
});

const middlewarePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const middlewarePngUrl = `data:image/png;base64,${middlewarePng}`;
// Baseline 1x1 grayscale JPEG. One all-zero coefficient block, with
// one-bit Huffman codes for DC category zero and AC end-of-block.
// No APP1 segment or EXIF orientation to trigger re-encoding.
const middlewareJpeg =
  "/9j/2wBDAAEB" +
  "AQEB".repeat(21) +
  "/8AACwgAAQABAQERAP/EACYA" +
  "AQAAAAAAAAAAAAAAAAAAAAAQ" +
  "AQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z";
const middlewareJpegUrl = `data:image/jpeg;base64,${middlewareJpeg}`;

for (const method of ["generate", "stream"] as const) {
  for (const [format, source, mediaType, imageUrl] of [
    ["PNG", "url", "image/png", middlewarePngUrl],
    ["PNG", "buffer", "image/png", middlewarePngUrl],
    ["JPEG", "url", "image/jpeg", middlewareJpegUrl],
  ] as const) {
    for (const check of ["prompt", "wire"] as const) {
      await test(`${method}() middleware: user ${format} ${check} shape from ${source}`, async () => {
        headOnly();
        const modes =
          check === "prompt"
            ? format === "JPEG"
              ? ["control", "pass"]
              : ["pass"]
            : ["control", "pass", "copy", "edit", "replace"];
        const server = await startScriptedChatServer(
          modes.map(() => chatCompletion({ content: "a pixel" })),
        );
        try {
          const sdk = new NeuroLink({
            conversationMemory: { enabled: false },
            credentials: {
              openai: { apiKey: "mock", baseURL: server.baseURL },
            },
          });
          const model = `gpt-4o-mini-mw-image-${method}-${format.toLowerCase()}-${source}-${check}`;
          const prefix = `data:${mediaType};base64,`;
          let control: string[] = [];
          for (const mode of modes) {
            let inspected = false;
            let raw = false;
            let correctMediaType = false;
            const inspector: NeuroLinkMiddleware = {
              specificationVersion: "v3",
              metadata: { id: `image-${mode}`, name: "Inspect user image" },
              transformParams: async ({ params }) => {
                for (const message of params.prompt) {
                  if (
                    message.role !== "user" ||
                    !Array.isArray(message.content)
                  ) {
                    continue;
                  }
                  for (const part of message.content) {
                    if (part.type === "image") {
                      inspected = true;
                      const payload =
                        format === "JPEG"
                          ? control[0]?.slice(prefix.length)
                          : middlewarePng;
                      raw = !!payload && part.image === payload;
                      correctMediaType = part.mediaType === mediaType;
                    } else if (part.type === "text" && mode === "edit") {
                      part.text = "describe the edited picture";
                    }
                  }
                }
                if (mode === "replace") {
                  return {
                    ...params,
                    prompt: params.prompt.map((message) =>
                      message.role === "user" && Array.isArray(message.content)
                        ? {
                            ...message,
                            content: message.content.map((part) =>
                              part.type === "text"
                                ? {
                                    ...part,
                                    text: "describe the replacement picture",
                                  }
                                : part,
                            ),
                          }
                        : message,
                    ),
                  };
                }
                return mode === "copy"
                  ? { ...params, prompt: [...params.prompt] }
                  : params;
              },
            };
            const options = {
              provider: "openai",
              model,
              disableInternalFallback: true,
              disableTools: true,
              input: {
                text: "describe the picture",
                images: [
                  source === "buffer"
                    ? Buffer.from(middlewarePng, "base64")
                    : imageUrl,
                ],
              },
              ...(mode === "control"
                ? {}
                : {
                    middleware: {
                      middleware: [inspector],
                      enabledMiddleware: [inspector.metadata.id],
                    },
                  }),
            };
            if (method === "generate") {
              await sdk.generate(options);
            } else {
              await streamText(await sdk.stream(options));
            }

            if (check === "prompt" && mode !== "control") {
              assert(inspected, "the middleware did not see a user image part");
              assert(
                correctMediaType,
                `the middleware image lost its ${format} media type`,
              );
              assert(
                raw,
                "the middleware image was not the raw base64 payload",
              );
              continue;
            }
            const body = JSON.parse(
              server.getLastRequestBody() ?? "{}",
            ) as OpenAICompatChatRequest;
            const user = body.messages?.find(
              (message) => message.role === "user",
            );
            const parts = Array.isArray(user?.content) ? user.content : [];
            const urls = parts.flatMap((part) =>
              part.type === "image_url" ? [part.image_url.url] : [],
            );
            assert(
              urls.length === 1,
              `expected exactly one user image in the ${mode} request`,
            );
            if (mode === "control") {
              assert(
                format === "JPEG"
                  ? urls[0]?.startsWith(prefix) &&
                      urls[0].length > prefix.length
                  : urls[0] === middlewarePngUrl,
                `the control did not carry the ${format} URL`,
              );
              control = urls;
            } else {
              assert(inspected, "the middleware did not inspect the image");
              assert(
                urls.length === control.length &&
                  urls.every((url, index) => url === control[index]),
                `the ${mode} middleware changed the ordered image URLs`,
              );
              if (mode === "edit" || mode === "replace") {
                const expectedText =
                  mode === "edit"
                    ? "describe the edited picture"
                    : "describe the replacement picture";
                assert(
                  parts.some(
                    (p) => p.type === "text" && p.text === expectedText,
                  ),
                  `the ${mode} text did not reach the captured request`,
                );
              }
            }
          }
          assert(
            server.requestCount() === modes.length,
            "unexpected request count",
          );
        } finally {
          await server.close();
        }
      });
    }
  }
}

// What an image part with no media type is labelled on the wire. The
// middleware swaps the caller's image for a few leading bytes of each format,
// so the image intake's own type detection plays no part.
for (const [format, head, mediaType, expected] of [
  [
    "JPEG",
    [0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1],
    undefined,
    "image/jpeg",
  ],
  ["GIF", [71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 0, 0], undefined, "image/gif"],
  [
    "WebP",
    [82, 73, 70, 70, 36, 0, 0, 0, 87, 69, 66, 80],
    undefined,
    "image/webp",
  ],
  [
    "unknown bytes",
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    undefined,
    "image/png",
  ],
  [
    "RIFF that is not WebP",
    [82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69],
    undefined,
    "image/png",
  ],
  [
    "RIFF whose tag is one bit off WebP",
    [82, 73, 70, 70, 36, 0, 0, 0, 0x17, 69, 66, 80],
    undefined,
    "image/png",
  ],
  [
    "JPEG with a stated type",
    [0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1],
    "image/png",
    "image/png",
  ],
] as const) {
  await test(`generate() middleware: an image part rebuilt without a media type goes out as ${expected} (${format})`, async () => {
    headOnly();
    const payload = Buffer.from(head).toString("base64");
    let swapped = 0;
    const rebuilds: NeuroLinkMiddleware = {
      specificationVersion: "v3",
      metadata: { id: "rebuilds-image", name: "Rebuilds the image part" },
      transformParams: async ({ params }) => ({
        ...params,
        prompt: params.prompt.map((message) =>
          message.role === "user" && Array.isArray(message.content)
            ? {
                ...message,
                content: message.content.map((part) => {
                  if (part.type !== "image") {
                    return part;
                  }
                  swapped++;
                  return {
                    type: "image" as const,
                    image: payload,
                    ...(mediaType ? { mediaType } : {}),
                  };
                }),
              }
            : message,
        ),
      }),
    };
    const server = await startScriptedChatServer([
      chatCompletion({ content: "a picture" }),
    ]);
    try {
      await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
      }).generate({
        provider: "openai",
        model: `gpt-4o-mini-mw-image-untyped-${expected.slice(6)}-${head[8]}-${mediaType ? "typed" : "untyped"}`,
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "describe the picture", images: [middlewarePngUrl] },
        middleware: {
          middleware: [rebuilds],
          enabledMiddleware: ["rebuilds-image"],
        },
      });
      const body = JSON.parse(
        server.getLastRequestBody() ?? "{}",
      ) as OpenAICompatChatRequest;
      const urls = (body.messages ?? []).flatMap((message) =>
        message.role === "user" && Array.isArray(message.content)
          ? message.content.flatMap((part) =>
              part.type === "image_url" ? [part.image_url.url] : [],
            )
          : [],
      );
      assert(
        swapped === 1 && urls.length === 1,
        `precondition: the middleware did not rebuild one image that reached the request (${swapped} rebuilt, ${urls.length} sent)`,
      );
      assert(
        urls[0] === `data:${expected};base64,${payload}`,
        `the rebuilt image did not go out labelled ${expected}`,
      );
    } finally {
      await server.close();
    }
  });
}

for (const method of ["generate", "stream"] as const) {
  for (const [shape, image] of [
    ["remote", "https://example.invalid/pixel.png"],
    ["parameters", `data:image/png;charset=utf-8;base64,${middlewarePng}`],
    ["white-space", `data:image/jpeg;base64,\n${middlewareJpeg}`],
    [
      "split-signature",
      `data:image/jpeg;base64,${middlewareJpeg.slice(0, 2)}\n${middlewareJpeg.slice(2)}`,
    ],
    [
      "svg",
      "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%221%22%20height%3D%221%22%2F%3E",
    ],
  ] as const) {
    await test(`${method}() middleware: preserve ${shape} image URL in a prior user turn`, async () => {
      headOnly();
      const modes = ["control", "copy"] as const;
      const server = await startScriptedChatServer(
        modes.map(() => chatCompletion({ content: "a pixel" })),
      );
      try {
        const sdk = new NeuroLink({
          conversationMemory: { enabled: false },
          credentials: {
            openai: { apiKey: "mock", baseURL: server.baseURL },
          },
        });
        const model = `gpt-4o-mini-mw-prior-image-${method}-${shape}`;
        let control: string | undefined;
        for (const mode of modes) {
          const seen: unknown[] = [];
          const inspector: NeuroLinkMiddleware = {
            specificationVersion: "v3",
            metadata: { id: `prior-${shape}`, name: "Inspect prior image" },
            transformParams: async ({ params }) => {
              const prior = params.prompt.find((m) => m.role === "user");
              if (prior && Array.isArray(prior.content)) {
                for (const part of prior.content) {
                  if (part.type === "image") {
                    seen.push(part.image);
                  }
                }
              }
              return { ...params, prompt: [...params.prompt] };
            },
          };
          // The current PNG selects the multimodal history builder. Earlier
          // user parts bypass the current attachment loader and downloader.
          const options = {
            provider: "openai",
            model,
            disableInternalFallback: true,
            disableTools: true,
            input: { text: "compare the pictures", images: [middlewarePngUrl] },
            conversationMessages: [
              {
                id: "prior-picture",
                role: "user" as const,
                content: [
                  { type: "text" as const, text: "the first picture" },
                  { type: "image" as const, image },
                ],
              },
              {
                id: "prior-reply",
                role: "assistant" as const,
                content: "seen",
              },
            ],
            ...(mode === "control"
              ? {}
              : {
                  middleware: {
                    middleware: [inspector],
                    enabledMiddleware: [inspector.metadata.id],
                  },
                }),
          };
          if (method === "generate") {
            await sdk.generate(options);
          } else {
            await streamText(await sdk.stream(options));
          }
          const body = JSON.parse(
            server.getLastRequestBody() ?? "{}",
          ) as OpenAICompatChatRequest;
          const prior = body.messages?.find((m) => m.role === "user");
          const parts = Array.isArray(prior?.content) ? prior.content : [];
          const urls = parts.flatMap((part) =>
            part.type === "image_url" ? [part.image_url.url] : [],
          );
          assert(urls.length === 1, "expected one prior image on the wire");
          if (mode === "control") {
            assert(urls[0] === image, "the control changed the prior image");
            control = urls[0];
          } else {
            assert(urls[0] === control, "the copy changed the prior image");
            assert(
              seen.length === 1 && seen[0] === urls[0],
              "the middleware did not see the complete prior image URL",
            );
          }
        }
        assert(
          server.requestCount() === modes.length,
          "unexpected request count",
        );
      } finally {
        await server.close();
      }
    });
  }
}

await test("modelPool: a typed authentication error that names a model does not move to the next member", async () => {
  // Head-only: the native loop being recorded has no pool classification here.
  headOnly();
  const attempt = async (status: number, message: string) => {
    const server = await startScriptedChatServer([
      { status, body: { error: { message } } },
      chatCompletion({ content: "from the next member" }),
    ]);
    try {
      let thrown: unknown;
      try {
        await new NeuroLink({
          conversationMemory: { enabled: false },
          credentials: {
            openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
          },
          modelPool: {
            members: [
              { provider: "openai-compatible", model: "pool-first-model" },
              { provider: "openai-compatible", model: "next-model" },
            ],
          },
        } as ConstructorParameters<typeof NeuroLink>[0]).generate({
          provider: "openai-compatible",
          model: MODEL,
          disableTools: true,
          disableInternalFallback: true,
          input: { text: "hi" },
        } as unknown as Parameters<NeuroLink["generate"]>[0]);
      } catch (error) {
        thrown = error;
      }
      return { models: requestedModels(server), thrown };
    } finally {
      await server.close();
    }
  };
  // A rejected credential never moves on, however its message reads.
  const auth = await attempt(
    401,
    "The requested alias is not a valid model ID for this API key",
  );
  assert(
    auth.models.length > 0 && auth.models[0] === "pool-first-model",
    `the pool did not serve the call`,
  );
  assert(
    !auth.models.includes("next-model"),
    "an authentication error moved on to the next member",
  );
  assert(
    auth.thrown !== undefined &&
      /401|auth|api key|not a valid model/i.test(String(auth.thrown)),
    `the authentication rejection did not reach the caller: ${String(auth.thrown)}`,
  );
  // A bad request field is not a missing model.
  const parameter = await attempt(
    400,
    "temperature is not a valid model parameter",
  );
  assert(
    parameter.models.length === 1 && parameter.models[0] === "pool-first-model",
    `the bad-parameter case did not stop at the first member`,
  );
  assert(
    /temperature is not a valid model parameter/i.test(
      String(parameter.thrown),
    ),
    `the parameter rejection did not reach the caller: ${String(parameter.thrown)}`,
  );
  // An unknown model id still moves on.
  const missing = await attempt(404, "x/y is not a valid model ID");
  assert(
    missing.models.includes("next-model"),
    "a missing model id did not move on to the next member",
  );
  // A long quoted model id is still a missing model.
  const longId = await attempt(
    404,
    `The model \`${"m".repeat(200)}\` does not exist`,
  );
  assert(
    longId.models.includes("next-model"),
    "a long missing model id did not move on to the next member",
  );
});

await test("generate() middleware: a content-filter finish that leaves a tool call in the reply runs no tool", async () => {
  // Head-only: the native loop being recorded dispatched the call.
  headOnly();
  const counted = countingAdd();
  const { result } = await generateThroughWrap(
    async ({ doGenerate }) => ({
      ...(await doGenerate()),
      finishReason: { unified: "content-filter", raw: "content_filter" },
    }),
    { tools: { add: counted.add } },
    [addCall("c1"), chatCompletion({ content: "5" })],
  );
  assert(
    counted.runs() === 0,
    `a tool ran after the middleware applied a content filter: ${counted.runs()}`,
  );
  // Control: the same reply passed through untouched does run the tool.
  const control = countingAdd();
  await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    { tools: { add: control.add } },
    [addCall("c1"), chatCompletion({ content: "5" })],
  );
  assert(
    control.runs() === 1,
    "precondition: the control did not run the tool",
  );
  assert(
    result.finishReason === "content-filter",
    `the turn did not end on the content filter: ${String(result.finishReason)}`,
  );
});

await test("generate() middleware: a retryable failure a wrapGenerate raises before it sends a request is retried", async () => {
  // Head-only: the native loop being recorded retried the whole step.
  headOnly();
  let calls = 0;
  const { result, bodies } = await generateThroughWrap(
    async ({ doGenerate }) => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("middleware backend busy"), {
          statusCode: 503,
          retryAfterMs: 20,
        });
      }
      return doGenerate();
    },
    { disableTools: true },
    [chatCompletion({ content: "after retry" })],
  );
  assert(calls === 2, `the middleware ran ${calls} time(s), not twice`);
  assert(
    result.content === "after retry",
    `the retried step's answer was lost: ${String(result.content)}`,
  );
  assert(bodies.length === 1, "the provider was asked more than once");
  // Control: a failure after the request went out is not retried.
  let late = 0;
  let fulfilled = false;
  let thrown: unknown;
  try {
    await generateThroughWrap(
      async ({ doGenerate }) => {
        late += 1;
        await doGenerate();
        fulfilled = true;
        throw Object.assign(new Error("middleware failed late"), {
          statusCode: 503,
          retryAfterMs: 20,
        });
      },
      { disableTools: true },
      [chatCompletion({ content: "first" }), chatCompletion({ content: "x" })],
    );
  } catch (error) {
    thrown = error;
  }
  assert(
    fulfilled,
    "precondition: doGenerate never fulfilled before the failure",
  );
  assert(
    String((thrown as Error | undefined)?.message ?? thrown).includes(
      "middleware failed late",
    ) ||
      String(
        ((thrown as { cause?: Error } | undefined)?.cause as Error | undefined)
          ?.message,
      ).includes("middleware failed late"),
    `the rejection is not the deliberate late failure: ${String(thrown)}`,
  );
  assert(late === 1, `a step whose request went out was repeated: ${late}`);
});

await test("generate({ schema }): a null reply is re-asked under a schema that cannot validate it", async () => {
  // Head-only: the native loop being recorded did not read null replies here.
  headOnly();
  const unchecked = {
    _type: undefined as unknown,
    jsonSchema: { type: "object", properties: { city: { type: "string" } } },
  };
  const { bodies, result } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    { disableTools: true, schema: unchecked },
    [
      chatCompletion({ content: "null" }),
      chatCompletion({ content: '{"city":"Paris"}' }),
    ],
  );
  assert(
    bodies.length === 2,
    `the null reply was accepted as the answer: ${bodies.length} request(s)`,
  );
  assert(
    (result.structuredData as { city?: string } | undefined)?.city === "Paris",
    "the re-asked object was not the structured result",
  );
});

await test("stream(), providerFallback: a field the callback omits is the failed attempt's, not the request's", async () => {
  // Head-only: at the merge base stream() did not retry this failure.
  headOnly();
  const server = await startScriptedStreamingChatServer([
    modelNotFound("m0"),
    modelNotFound("m1"),
    chatCompletion({ content: "pong" }),
  ]);
  const answers: Array<{ provider?: string; model?: string }> = [
    { model: "m1" },
    { provider: "openai-compatible" },
  ];
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "m0",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
      providerFallback: async () => answers.shift() ?? null,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(text === "pong", `the walk did not reach an answer: ${text}`);
    assert(
      JSON.stringify(requestedModels(server)) ===
        JSON.stringify(["m0", "m1", "m1"]),
      `a provider-only answer reset the model`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(), providerFallback: a model-only answer stays on the provider the request router chose", async () => {
  // Head-only: at the merge base stream() did not retry this failure.
  headOnly();
  const server = await startScriptedStreamingChatServer([
    modelNotFound("m0"),
    chatCompletion({ content: "pong" }),
  ]);
  let routed = 0;
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
      requestRouter: () => {
        routed++;
        return { provider: "openai-compatible", model: "m0" };
      },
    });
    // The caller pins neither: the router chose the provider and model.
    const result = await sdk.stream({
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
      providerFallback: async () => ({ model: "m1" }),
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(routed > 0, "precondition: the request router was never asked");
    assert(text === "pong", `the walk did not reach an answer: ${text}`);
    assert(
      JSON.stringify(requestedModels(server)) === JSON.stringify(["m0", "m1"]),
      `the model-only answer left the routed provider`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(), providerFallback: a caller's abort ends the wait for the callback", async () => {
  // Head-only: at the merge base stream() did not retry this failure.
  headOnly();
  const server = await startScriptedStreamingChatServer([modelNotFound("m0")]);
  const controller = new AbortController();
  let release: (() => void) | undefined;
  let entered = false;
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "m0",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
      abortSignal: controller.signal,
      providerFallback: () =>
        new Promise<null>((resolve) => {
          entered = true;
          release = () => resolve(null);
        }),
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const started = Date.now();
    // Abort from the test once the callback is waiting: the drain has to
    // end while it is still pending.
    const reason = new Error("the caller gave up waiting");
    let aborted = false;
    const watcher = setInterval(() => {
      if (entered) {
        aborted = true;
        controller.abort(reason);
        clearInterval(watcher);
      }
    }, 10);
    let caught: unknown;
    const outcome = await Promise.race([
      streamText(result).then(
        () => "ended",
        (error: unknown) => {
          caught = error;
          return "failed";
        },
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 4000)),
    ]);
    clearInterval(watcher);
    release?.();
    assert(entered, "precondition: providerFallback was never called");
    assert(aborted, "precondition: the caller never aborted");
    assert(
      outcome !== "hung",
      "the stream kept waiting for the callback after the caller aborted",
    );
    const surfaced = caught as { name?: string; cause?: unknown } | undefined;
    assert(
      outcome === "failed" &&
        (caught === reason ||
          surfaced?.cause === reason ||
          surfaced?.name === "AbortError"),
      `the caller's cancellation was not surfaced: ${String(caught)}`,
    );
    assert(Date.now() - started < 3500, "the abort took too long to end it");
  } finally {
    await server.close();
  }
});

await test("generate() middleware: a wrapGenerate sees a provider's 429 before any retry wait and may answer it", async () => {
  // Head-only: the native loop being recorded retries around the whole call.
  headOnly();
  const { createServer } = await import("node:http");
  let requests = 0;
  const server = createServer((req, res) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      requests++;
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "5",
      });
      res.end(JSON.stringify({ error: { message: "slow down" } }));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  try {
    const port = (server.address() as { port: number }).port;
    let seen: unknown;
    const wrapper = {
      specificationVersion: "v3" as const,
      metadata: { id: "answer-429", name: "Answer 429" },
      wrapGenerate: async ({
        doGenerate,
      }: {
        doGenerate: () => Promise<Record<string, unknown>>;
      }) => {
        try {
          return await doGenerate();
        } catch (error) {
          seen = error;
          return {
            content: [{ type: "text", text: "local answer" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 1 },
              outputTokens: { total: 1 },
            },
            warnings: [],
          };
        }
      },
    };
    const started = Date.now();
    // The turn has 1 s: a 5 s Retry-After wait inside the call would end it.
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: {
          apiKey: "mock",
          baseURL: `http://127.0.0.1:${port}`,
        },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-429-wrap",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "hi" },
      turnTimeoutMs: 1000,
      middleware: {
        middleware: [wrapper],
        enabledMiddleware: ["answer-429"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(seen !== undefined, "the middleware never saw the 429");
    // The provider's own 429, with its 5 s Retry-After hint intact.
    const seen429 = seen as
      | {
          statusCode?: unknown;
          retryAfterMs?: unknown;
          responseHeaders?: Record<string, string>;
        }
      | undefined;
    assert(
      seen429?.statusCode === 429 &&
        (seen429.retryAfterMs === 5000 ||
          seen429.responseHeaders?.["retry-after"] === "5"),
      "the middleware saw an error that is not the provider's 429",
    );
    assert(
      result.content === "local answer",
      "the middleware's answer was lost",
    );
    assert(requests === 1, `the 429 was retried first: ${requests} request(s)`);
    assert(Date.now() - started < 3000, "the call waited out the Retry-After");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

await test("generate() middleware: a tool it adds to a request with none still gets the empty tool_calls re-ask", async () => {
  // Head-only: the native loop being recorded decided on the loop's own tools.
  headOnly();
  const bodies = await generateThroughTransform(
    (params) => ({
      ...params,
      tools: [
        {
          type: "function",
          name: "extra",
          description: "An extra tool.",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    }),
    { disableTools: true },
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [],
      }),
      chatCompletion({ content: "answer" }),
    ],
  );
  assert(
    bodies.length === 2,
    `the empty tool_calls finish was not re-asked: ${bodies.length} request(s)`,
  );
  // Precondition: the middleware's tool reached request one. The re-ask then
  // has to switch tool selection off, not merely send a second request.
  const declared = (body: Record<string, unknown>): number =>
    Array.isArray(body.tools) ? body.tools.length : 0;
  assert(declared(bodies[0]) === 1, "request one did not declare the tool");
  assert(
    bodies[1].tool_choice === "none" ||
      (declared(bodies[1]) === 0 && bodies[1].tool_choice === undefined),
    "the re-ask left tool selection on",
  );
});

await test("generate(): the retry after a 429's Retry-After wait still has its own request timeout", async () => {
  // Head-only: the native loop being recorded keeps its own retry timing.
  headOnly();
  const { createServer } = await import("node:http");
  let requests = 0;
  const server = createServer((req, res) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      requests++;
      if (requests === 1) {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": "1",
        });
        res.end(JSON.stringify({ error: { message: "slow down" } }));
        return;
      }
      // The second request outlasts the 1 s request budget but not a 2 s one,
      // so a retry that got a longer timeout would accept the reply.
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(chatCompletion({ content: "too late" })));
      }, 1500);
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  try {
    const port = (server.address() as { port: number }).port;
    let thrown: unknown;
    try {
      await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: {
            apiKey: "mock",
            baseURL: `http://127.0.0.1:${port}`,
          },
        },
      }).generate({
        provider: "openai-compatible",
        model: "scripted-model-retry-timeout",
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "hi" },
        timeout: "1s",
        turnTimeoutMs: 30000,
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch (error) {
      thrown = error;
    }
    assert(requests === 2, `expected the retry, got ${requests} request(s)`);
    assert(
      thrown !== undefined && /timed out|timeout/i.test(String(thrown)),
      `the retry had no request timeout: ${String(thrown)}`,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

await test("generate(): a 429's Retry-After wait is not charged to the step's own timeout", async () => {
  // Head-only: the native loop being recorded keeps its own retry timing.
  headOnly();
  const { createServer } = await import("node:http");
  let requests = 0;
  const arrivals: number[] = [];
  const server = createServer((req, res) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      requests++;
      arrivals.push(performance.now());
      if (requests === 1) {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": "2",
        });
        res.end(JSON.stringify({ error: { message: "slow down" } }));
        return;
      }
      // The retry spends part of its own 1 s budget (a 100 ms budget would
      // reject this reply), and not more than it.
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(chatCompletion({ content: "after retry" })));
      }, 500);
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  try {
    const port = (server.address() as { port: number }).port;
    // The per-request budget is 1 s and the wait 2 s: the turn has 30 s.
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: {
          apiKey: "mock",
          baseURL: `http://127.0.0.1:${port}`,
        },
      },
    }).generate({
      provider: "openai-compatible",
      model: "scripted-model-retry-wait",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "hi" },
      timeout: "1s",
      turnTimeoutMs: 30000,
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(requests === 2, `expected the retry, got ${requests} request(s)`);
    assert(result.content === "after retry", "the retried answer was lost");
    // The retry waited for the 2 s hint: not at once, and not the default
    // backoff (10 s).
    const gap = arrivals[1] - arrivals[0];
    assert(
      gap >= 1800 && gap < 6000,
      "the retry did not wait for the Retry-After hint",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

await test("generate() middleware: reasoning a provider does not take back still reaches the next step's prompt", async () => {
  // Head-only: the native loop being recorded kept it in its own way.
  headOnly();
  const withReasoning = chatCompletion({
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: "c1",
        type: "function",
        function: { name: "add", arguments: '{"a":2,"b":3}' },
      },
    ],
  }) as { choices: Array<{ message: Record<string, unknown> }> };
  withReasoning.choices[0].message.reasoning_content = "KEPT-THINKING";
  const seen: string[][] = [];
  const probe = {
    specificationVersion: "v3" as const,
    metadata: { id: "reasoning-probe", name: "Reasoning probe" },
    transformParams: async ({
      params,
    }: {
      params: {
        prompt: Array<{ role: string; content: unknown }>;
      };
    }) => {
      seen.push(
        params.prompt.flatMap((message) =>
          Array.isArray(message.content)
            ? (message.content as Array<{ type: string; text?: string }>).map(
                (part) => `${message.role}:${part.type}:${part.text ?? ""}`,
              )
            : [],
        ),
      );
      return params;
    },
  };
  const { bodies } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    {
      tools: { add: countingAdd().add },
      middleware: {
        middleware: [probe],
        enabledMiddleware: ["reasoning-probe"],
      },
    },
    [withReasoning, chatCompletion({ content: "5" })],
  );
  assert(seen.length === 2, `expected 2 prompts, got ${seen.length}`);
  assert(
    seen[1].includes("assistant:reasoning:KEPT-THINKING"),
    `the second prompt lost the reasoning`,
  );
  assert(
    !JSON.stringify(bodies[1]).includes("KEPT-THINKING"),
    "reasoning went to a provider that does not take it back",
  );
});

await test("generate() middleware: a Buffer tool output reaches the middleware as a Buffer", async () => {
  // Head-only: the native loop being recorded passes no copy to middleware.
  headOnly();
  const bufferTool = tool({
    description: "Returns a Buffer.",
    inputSchema: z.object({}),
    execute: async () => Buffer.from([1, 2]),
  });
  const kinds: string[] = [];
  const inspect = {
    specificationVersion: "v3" as const,
    metadata: { id: "inspect-buffer", name: "Inspect buffer" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      for (const message of params.prompt) {
        if (message.role !== "tool" || !Array.isArray(message.content)) {
          continue;
        }
        for (const part of message.content as Array<{
          output?: unknown;
        }>) {
          kinds.push(Buffer.isBuffer(part.output) ? "buffer" : "other");
        }
      }
      return params;
    },
  };
  await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    {
      tools: { buf: bufferTool },
      middleware: {
        middleware: [inspect],
        enabledMiddleware: ["inspect-buffer"],
      },
    },
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "buf", arguments: "{}" },
          },
        ],
      }),
      chatCompletion({ content: "done" }),
    ],
  );
  assert(kinds.length > 0, "the middleware never saw the tool result");
  assert(
    kinds.every((kind) => kind === "buffer"),
    "the Buffer reached the middleware as another type",
  );
});

await test("stream(), modelChain: a replacement rejected during construction advances to the next model", async () => {
  headOnly();
  const provider = "run-core-chain-setup-7boz1g";
  const first = "scripted-chain-read-7boz1g";
  const missing = "scripted-chain-setup-7boz1g";
  const working = "scripted-chain-working-7boz1g";
  const server = await startScriptedStreamingChatServer([
    modelNotFound(first),
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const baseURL = server.baseURL;
    ProviderFactory.registerProvider(
      provider,
      async (model, _name, sdk, region) => {
        if (model === missing) {
          throw new Error("model not found during chain construction 7boz1g");
        }
        return ProviderFactory.createProvider(
          "openai-compatible",
          model,
          sdk,
          region,
          {
            openaiCompatible: { apiKey: "mock", baseURL },
          },
        );
      },
    );
    const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
    const fallbacks: Array<{ fallbackModel?: string; reason?: string }> = [];
    sdk.getEventEmitter().on("model.fallback", (event: unknown) => {
      fallbacks.push(event as { fallbackModel?: string; reason?: string });
    });
    const result = await sdk.stream({
      provider,
      model: first,
      modelChain: [first, missing, working],
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
    });
    assert((await streamText(result)) === "pong", "the chain did not finish");
    assert(
      fallbacks.length === 2 &&
        fallbacks[0].fallbackModel === missing &&
        fallbacks[1].fallbackModel === working &&
        fallbacks[1].reason?.includes("chain construction 7boz1g") === true,
      "the replacement did not fail during construction",
    );
    assert(
      JSON.stringify(requestedModels(server)) ===
        JSON.stringify([first, working]),
      "the rejected constructor sent a request or the chain skipped a member",
    );
  } finally {
    await server.close();
  }
});

await test("stream(), modelChain: two members the server rejects on first read are walked in order", async () => {
  // Head-only: at the merge base stream() did not retry this failure.
  // This covers the iteration walk: on the chat wire the 404 surfaces when the
  // SDK first reads the replacement stream, not when its setup returns, so a
  // setup-time rejection is not reachable through a scripted HTTP server.
  headOnly();
  const server = await startScriptedStreamingChatServer([
    modelNotFound("missing-a"),
    modelNotFound("missing-b"),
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
      model: "missing-a",
      modelChain: ["missing-a", "missing-b", MODEL],
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(text === "pong", "the chain stopped before its working member");
    assert(
      JSON.stringify(requestedModels(server)) ===
        JSON.stringify(["missing-a", "missing-b", MODEL]),
      "the requests did not walk every chain member in order",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a content filter a wrapStream set on the empty-reply re-ask is the turn's finish", async () => {
  // Head-only: the native loop being recorded has no such decision.
  headOnly();
  // The re-ask comes back empty and its finish is rewritten to a content
  // filter; the same turn with a pass-through wrapStream is the control.
  const finishWith = async (rewrite: boolean): Promise<string> => {
    let streams = 0;
    const filter = {
      specificationVersion: "v3" as const,
      metadata: { id: "filter-reask", name: "Filter re-ask" },
      wrapStream: async ({
        doStream,
      }: {
        doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
      }) => {
        streams += 1;
        const isReask = streams === 2;
        const inner = await doStream();
        return {
          ...inner,
          stream: inner.stream.pipeThrough(
            new TransformStream<unknown, unknown>({
              transform(part, controller) {
                controller.enqueue(
                  rewrite &&
                    isReask &&
                    (part as { type?: unknown }).type === "finish"
                    ? {
                        ...(part as object),
                        finishReason: { unified: "content-filter", raw: "x" },
                      }
                    : part,
                );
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
      chatCompletion({ content: "" }),
      chatCompletion({ content: "no third request" }),
    ]);
    try {
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).stream({
        provider: "openai-compatible",
        model: "scripted-model-filter-reask",
        disableInternalFallback: true,
        input: { text: "answer me" },
        tools: { add },
        middleware: {
          middleware: [filter],
          enabledMiddleware: ["filter-reask"],
        },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      await streamText(result);
      assert(
        server.getAllRequestBodies().length === 2,
        "the turn was not one request and its re-ask",
      );
      return String(
        (result as { finishReason?: unknown }).finishReason ??
          (result as { stopReason?: unknown }).stopReason,
      );
    } finally {
      await server.close();
    }
  };
  const filtered = await finishWith(true);
  assert(
    filtered === "content-filter",
    `the filter on the re-ask was dropped: ${filtered}`,
  );
  const control = await finishWith(false);
  assert(
    control !== "content-filter",
    "the control reported a content filter nothing set",
  );
});

await test("generate() middleware: two tool results that share an id and a wire text keep their own outputs", async () => {
  // Head-only: the native loop being recorded passes no copy to middleware.
  headOnly();
  const one = tool({
    description: "Returns the number 1.",
    inputSchema: z.object({}),
    execute: async () => 1,
  });
  const oneText = tool({
    description: "Returns the text 1.",
    inputSchema: z.object({}),
    execute: async () => "1",
  });
  const atStepThree: string[] = [];
  let calls = 0;
  const appendOnce = {
    specificationVersion: "v3" as const,
    metadata: { id: "append-ids", name: "Append ids" },
    transformParams: async ({
      params,
    }: {
      params: { prompt: Array<{ role: string; content: unknown }> };
    }) => {
      calls += 1;
      if (calls === 3) {
        for (const message of params.prompt) {
          if (message.role !== "tool" || !Array.isArray(message.content)) {
            continue;
          }
          for (const part of message.content as Array<{
            output?: unknown;
          }>) {
            atStepThree.push(typeof part.output);
          }
        }
      }
      if (calls === 2) {
        params.prompt.push({ role: "system", content: "Answer briefly." });
      }
      return params;
    },
  };
  const call = (name: string): ScriptedReply =>
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "same",
          type: "function",
          function: { name, arguments: "{}" },
        },
      ],
    });
  const { bodies } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    {
      tools: { one, oneText },
      middleware: {
        middleware: [appendOnce],
        enabledMiddleware: ["append-ids"],
      },
    },
    [call("one"), call("oneText"), chatCompletion({ content: "done" })],
  );
  assert(calls === 3, `precondition: ${calls} middleware calls, not 3`);
  // The prompt is rebuilt from the middleware's edited copy: request two
  // carries its note, and request three both results under their shared id.
  assert(
    JSON.stringify(bodies[1] ?? "").includes("Answer briefly."),
    "the added system note did not reach request two",
  );
  const sentResults = (
    ((bodies[2] as { messages?: unknown[] } | undefined)?.messages ??
      []) as Array<{ role?: string; tool_call_id?: string; content?: unknown }>
  ).filter((m) => m.role === "tool");
  assert(
    sentResults.length === 2 &&
      sentResults.every((m) => m.tool_call_id === "same" && m.content === "1"),
    'request three did not carry both results as id same, content "1"',
  );
  assert(
    JSON.stringify(atStepThree) === JSON.stringify(["number", "string"]),
    "the two results did not reach step 3 as a number and a string",
  );
});

// ---------------------------------------------------------------------------
// Round 28 review fixes.
// ---------------------------------------------------------------------------

const syntheticCall = (finish: string): Record<string, unknown> => ({
  content: [
    {
      type: "tool-call",
      toolCallId: "s1",
      toolName: "add",
      input: '{"a":2,"b":3}',
    },
  ],
  finishReason: { unified: finish, raw: finish },
  usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
  warnings: [],
});

await test("generate() middleware: a synthetic content-filter reply that keeps a tool call runs no tool", async () => {
  // Head-only: the native loop being recorded dispatched the call.
  headOnly();
  const filtered = countingAdd();
  const { result } = await generateThroughWrap(
    async () => syntheticCall("content-filter"),
    { tools: { add: filtered.add } },
    [chatCompletion({ content: "5" })],
  );
  assert(
    filtered.runs() === 0,
    `a tool ran after a synthetic reply applied a content filter: ${filtered.runs()}`,
  );
  assert(
    result.finishReason === "content-filter",
    `the turn did not end on the content filter: ${String(result.finishReason)}`,
  );
  // Control: the same synthetic reply that asks for the tool normally does run it.
  const control = countingAdd();
  let controlCalls = 0;
  await generateThroughWrap(
    async () => {
      controlCalls += 1;
      return controlCalls === 1
        ? syntheticCall("tool-calls")
        : {
            content: [{ type: "text", text: "5" }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
            warnings: [],
          };
    },
    { tools: { add: control.add } },
    [chatCompletion({ content: "5" })],
  );
  assert(
    control.runs() === 1,
    `precondition: the control's synthetic tool call ran ${control.runs()} times, not once`,
  );
});

await test("generate() middleware: a comparison request's usage is billed when the selected reply reports none", async () => {
  // Head-only: the native loop being recorded did not bill discarded requests.
  // Passes on the previous head too: the loop already sums every completed
  // request of a step, so this guards the behaviour and does not prove a fix.
  headOnly();
  const { result } = await generateThroughWrap(
    async ({ doGenerate }) => {
      await doGenerate();
      return doGenerate();
    },
    { disableTools: true },
    [
      {
        ...chatCompletion({ content: "A" }),
        usage: { prompt_tokens: 5, completion_tokens: 0, total_tokens: 5 },
      },
      { ...chatCompletion({ content: "B" }), usage: undefined },
    ],
  );
  assert(result.content === "B", "the selected reply was not the answer");
  assert(
    result.usage?.input === 5,
    `the first request's five prompt tokens were not billed: ${String(result.usage?.input)}`,
  );
});

/**
 * Wait until a scripted server has received `n` requests. The server hands out
 * its replies in arrival order, so a test that needs one request to arrive
 * before another is made waits here. It fails by name when the request never
 * comes: going on would let the replies be handed out in the wrong order.
 */
async function untilServerSaw(
  requestCount: () => number,
  n: number,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (requestCount() < n) {
    if (Date.now() >= deadline) {
      throw new Error(
        `untilServerSaw: the scripted server saw ${requestCount()} request(s), not ${n}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

await test("stream(): a request that is retried sends what it sent the first time, not a prompt edited since for another request", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  let wraps = 0;
  const editsDuringBackoff = {
    specificationVersion: "v3" as const,
    metadata: { id: "edits-in-backoff", name: "Edits during a retry backoff" },
    wrapStream: async ({
      doStream,
      params,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
      params: {
        prompt: Array<{
          role: string;
          content: string | Array<{ type: string; text?: string }>;
        }>;
      };
    }) => {
      wraps++;
      if (wraps !== 1) {
        return doStream();
      }
      // Hold the first request's reply until the edited request arrives.
      await doStream();
      await untilServerSaw(() => server.bodies.length, 1);
      // Meanwhile the prompt is edited in place for a second request: the
      // text of the message already sent is rewritten, and a message is added.
      for (const message of params.prompt) {
        if (message.role !== "user") {
          continue;
        }
        if (typeof message.content === "string") {
          message.content = `${message.content} REWRITTEN-FOR-SECOND`;
          continue;
        }
        for (const part of message.content) {
          if (typeof part.text === "string") {
            part.text = `${part.text} REWRITTEN-FOR-SECOND`;
          }
        }
      }
      params.prompt.push({
        role: "user",
        content: [{ type: "text", text: "EDIT-FOR-SECOND" }],
      });
      const second = await doStream();
      await untilServerSaw(() => server.bodies.length, 2);
      server.release();
      // Hold the step until the first request's retry has gone out.
      await untilServerSaw(() => server.bodies.length, 3, 20000);
      return second;
    },
  };
  const server = await startHeldRejectionServer({
    status: 429,
    body: { error: { message: "synthetic throttle fixture" } },
  });
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-retry-snapshot",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ORIGINAL-QUESTION" },
      middleware: {
        middleware: [editsDuringBackoff],
        enabledMiddleware: ["edits-in-backoff"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const { bodies } = server;
    const edited = (index: number): boolean =>
      (bodies[index] ?? "").includes("EDIT-FOR-SECOND");
    const rewritten = (index: number): boolean =>
      (bodies[index] ?? "").includes("REWRITTEN-FOR-SECOND");
    assert(
      bodies.length === 3 &&
        (bodies[0] ?? "").includes("ORIGINAL-QUESTION") &&
        !edited(0) &&
        !rewritten(0) &&
        edited(1) &&
        rewritten(1),
      `precondition: the first request did not go out unedited and the second edited (${bodies.length} requests)`,
    );
    assert(
      (bodies[2] ?? "").includes("ORIGINAL-QUESTION"),
      "precondition: the third request is not the first request's retry",
    );
    assert(
      !edited(2),
      "the retry of the first request carried the edit made for the second",
    );
    assert(
      !rewritten(2),
      "the retry of the first request carried a message rewritten for the second",
    );
    assert(
      bodies[2] === bodies[0],
      "the retry is not the same request that was sent the first time",
    );
  } finally {
    await server.close();
  }
});

/**
 * Hold the first rejection until the test releases it. The default is a
 * context-overflow 400. Answer every later request at once with a plain
 * completion. Loopback only.
 */
async function startHeldRejectionServer(firstReply?: {
  status: number;
  body: Record<string, unknown>;
}): Promise<{
  baseURL: string;
  bodies: string[];
  release: () => void;
  close: () => Promise<void>;
}> {
  const bodies: string[] = [];
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const index = bodies.push(text);
      if (index === 1) {
        void released.then(() => {
          if (firstReply) {
            res.writeHead(firstReply.status, {
              "Content-Type": "application/json",
            });
            res.end(JSON.stringify(firstReply.body));
            return;
          }
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message:
                  "This model's maximum context length is 8192 tokens. However, your messages resulted in 1100 tokens. Please reduce the length of the messages.",
                code: "context_length_exceeded",
              },
            }),
          );
        });
        return;
      }
      if (text.includes('"stream":true')) {
        const chunk = (delta: Record<string, unknown>, finish: string | null) =>
          `data: ${JSON.stringify({
            id: "held-fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: "scripted-model",
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `${chunk({ role: "assistant", content: "answered" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(chatCompletion({ content: "answered" })));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    bodies,
    release,
    close: () =>
      new Promise<void>((resolve) => {
        release();
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

await test("stream(): a request corrected after a 400 carries the conversation that was rejected, not a prompt edited since", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  let wraps = 0;
  const editsBeforeRejection = {
    specificationVersion: "v3" as const,
    metadata: { id: "edits-before-400", name: "Edits before a 400 arrives" },
    wrapStream: async ({
      doStream,
      params,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
      params: { prompt: unknown[] };
    }) => {
      wraps++;
      if (wraps !== 1) {
        return doStream();
      }
      // The first request goes out and its reply is held.
      await doStream();
      await untilServerSaw(() => server.bodies.length, 1);
      // Meanwhile the prompt is edited in place for a second request.
      params.prompt.push({
        role: "user",
        content: [{ type: "text", text: "EDIT-FOR-SECOND" }],
      });
      const second = await doStream();
      await untilServerSaw(() => server.bodies.length, 2);
      // Now the first request is rejected, and is corrected and sent again.
      server.release();
      await untilServerSaw(() => server.bodies.length, 3);
      return second;
    },
  };
  const server = await startHeldRejectionServer();
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-rejected-snapshot",
      disableInternalFallback: true,
      disableTools: true,
      maxTokens: 7000,
      input: { text: "ORIGINAL-QUESTION" },
      middleware: {
        middleware: [editsBeforeRejection],
        enabledMiddleware: ["edits-before-400"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const requests = server.bodies.map(
      (body) =>
        JSON.parse(body) as { max_tokens?: unknown; messages?: unknown },
    );
    const messages = (index: number): string =>
      JSON.stringify(requests[index]?.messages);
    assert(
      requests.length === 3 &&
        requests[0]?.max_tokens === 7000 &&
        messages(0).includes("ORIGINAL-QUESTION") &&
        !messages(0).includes("EDIT-FOR-SECOND") &&
        messages(1).includes("EDIT-FOR-SECOND"),
      `precondition: the first request did not go out unedited and the second edited (${requests.length} requests)`,
    );
    assert(
      typeof requests[2]?.max_tokens === "number" &&
        requests[2].max_tokens < 7000,
      "precondition: the third request is not the corrected first request",
    );
    assert(
      messages(2) === messages(0),
      "the corrected request did not carry the conversation that was rejected",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a corrected request that is retried sends exactly what it sent after the correction", async () => {
  headOnly();
  const callerStops = ["ORIGINAL-STOP"];
  const editsAfterRefit = {
    specificationVersion: "v3" as const,
    metadata: { id: "edits-after-refit", name: "Edits after a correction" },
    wrapStream: async ({
      doStream,
      params,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
      params: { prompt: unknown[]; stopSequences: string[] };
    }) => {
      await doStream();
      await untilServerSaw(() => server.requestCount(), 2);
      params.prompt.push({
        role: "user",
        content: [{ type: "text", text: "EDIT-AFTER-REFIT" }],
      });
      // The correction owns a parsed copy of the messages, but the wire
      // stop list still refers to the caller's array. Edit both stop lists.
      callerStops[0] = "EDITED-STOP";
      params.stopSequences[0] = "EDITED-STOP";
      const second = await doStream();
      await untilServerSaw(() => server.requestCount(), 4, 20000);
      return second;
    },
  };
  const server = await startScriptedChatServer([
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
    {
      status: 429,
      body: { error: { message: "synthetic throttle fixture" } },
    },
    chatCompletion({ content: "second answer" }),
    chatCompletion({ content: "corrected answer" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-corrected-retry",
      disableInternalFallback: true,
      disableTools: true,
      maxTokens: 7000,
      stopSequences: callerStops,
      input: { text: "ORIGINAL-QUESTION" },
      middleware: {
        middleware: [editsAfterRefit],
        enabledMiddleware: ["edits-after-refit"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const bodies = server.getAllRequestBodies();
    const requests = bodies.map(
      (body) =>
        JSON.parse(body) as {
          max_tokens?: unknown;
          messages?: unknown;
          stop?: string[];
        },
    );
    assert(
      requests.length === 4 &&
        requests[0]?.max_tokens === 7000 &&
        typeof requests[1]?.max_tokens === "number" &&
        requests[1].max_tokens < 7000,
      "precondition: the second request did not carry a reduced output budget",
    );
    assert(
      (bodies[0] ?? "").includes("ORIGINAL-QUESTION") &&
        !(bodies[1] ?? "").includes("EDIT-AFTER-REFIT") &&
        JSON.stringify(requests[1]?.messages) ===
          JSON.stringify(requests[0]?.messages) &&
        (bodies[2] ?? "").includes("EDIT-AFTER-REFIT") &&
        requests[1]?.stop?.[0] === "ORIGINAL-STOP" &&
        requests[2]?.stop?.[0] === "EDITED-STOP",
      "precondition: the intervening request did not carry both edits after the correction",
    );
    assert(
      bodies[3] === bodies[1],
      "the corrected request changed between its first send and its retry",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a wrapStream that starts two inner streams and returns the first gets the first one's tool calls", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const counted = countingAdd();
  let starts = 0;
  const startsTwo = {
    specificationVersion: "v3" as const,
    metadata: { id: "starts-two", name: "Starts two streams" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      starts++;
      // Only the first step starts a second stream; later steps pass through.
      if (starts > 1) {
        return doStream();
      }
      const first = await doStream();
      await untilServerSaw(() => server.requestCount(), 1);
      const second = await doStream();
      // The second is read to its end and thrown away; the first is returned.
      const reader = second.stream.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) {
          break;
        }
      }
      return first;
    },
  };
  const server = await startScriptedChatServer([
    // The stream the middleware returns: it asks for the tool.
    addCall("first-stream"),
    // The stream it discards: a plain answer that ends the turn.
    chatCompletion({ content: "discarded answer" }),
    // After the tool ran.
    chatCompletion({ content: "the sum is 5" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-two-inner-streams",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
      middleware: {
        middleware: [startsTwo],
        enabledMiddleware: ["starts-two"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(
      server.requestCount() >= 2,
      `precondition: the middleware did not start two inner streams (${server.requestCount()} request(s))`,
    );
    assert(
      counted.runs() === 1,
      `the returned stream asked for the tool, and it ran ${counted.runs()} time(s)`,
    );
    assert(
      server.requestCount() === 3 && text.includes("the sum is 5"),
      `the turn did not go on to the step after the tool (${server.requestCount()} request(s))`,
    );
    assert(
      !text.includes("discarded answer"),
      "text from the stream the middleware dropped reached the caller",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a plain answer a wrapStream passed on ends the turn, and the tool call of a stream it dropped does not run", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const counted = countingAdd();
  const keepsPlain = {
    specificationVersion: "v3" as const,
    metadata: { id: "keeps-plain", name: "Keeps the plain answer" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      const first = await doStream();
      await untilServerSaw(() => server.requestCount(), 1);
      const second = await doStream();
      // The second, started last, asks for a tool: it is read and dropped.
      const reader = second.stream.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) {
          break;
        }
      }
      return first;
    },
  };
  const server = await startScriptedChatServer([
    // Passed on: a plain answer that ends the turn.
    chatCompletion({ content: "kept plain answer" }),
    // Dropped: it asks for the tool.
    addCall("dropped-tool-call"),
    // Reached only if the dropped call runs.
    chatCompletion({ content: "after a tool that should not have run" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-keeps-plain",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
      middleware: {
        middleware: [keepsPlain],
        enabledMiddleware: ["keeps-plain"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(
      server.requestCount() >= 2,
      `precondition: the middleware did not start two inner streams (${server.requestCount()} request(s))`,
    );
    assert(
      counted.runs() === 0,
      `the tool call of the stream the middleware dropped ran ${counted.runs()} time(s)`,
    );
    assert(
      server.requestCount() === 2 && text.includes("kept plain answer"),
      `the turn did not end on the answer that was passed on (${server.requestCount()} request(s))`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a wrapStream that starts two inner streams and returns the second gets the second one's result, though it read the first one last", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const counted = countingAdd();
  let starts = 0;
  const returnsSecond = {
    specificationVersion: "v3" as const,
    metadata: { id: "returns-second", name: "Returns the second stream" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      starts++;
      if (starts > 1) {
        return doStream();
      }
      const first = await doStream();
      await untilServerSaw(() => server.requestCount(), 1);
      const second = await doStream();
      // Buffer the second to its end, then drain and drop the first, then
      // hand back the second's parts: the first is the one read last.
      const kept: unknown[] = [];
      const secondReader = second.stream.getReader();
      for (;;) {
        const { done, value } = await secondReader.read();
        if (done) {
          break;
        }
        kept.push(value);
      }
      const firstReader = first.stream.getReader();
      for (;;) {
        const { done } = await firstReader.read();
        if (done) {
          break;
        }
      }
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of kept) {
              controller.enqueue(part);
            }
            controller.close();
          },
        }),
      };
    },
  };
  const server = await startScriptedChatServer([
    // Discarded: a plain answer that would end the turn.
    chatCompletion({ content: "discarded answer" }),
    // Passed on: it asks for the tool.
    addCall("second-stream"),
    chatCompletion({ content: "the sum is 5" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-two-inner-streams-second",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
      middleware: {
        middleware: [returnsSecond],
        enabledMiddleware: ["returns-second"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(
      server.requestCount() >= 2,
      `precondition: the middleware did not start two inner streams (${server.requestCount()} request(s))`,
    );
    assert(
      counted.runs() === 1,
      `the stream passed on asked for the tool, and it ran ${counted.runs()} time(s)`,
    );
    assert(
      server.requestCount() === 3 && text.includes("the sum is 5"),
      `the turn did not go on to the step after the tool (${server.requestCount()} request(s))`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a finish part a wrapStream kept from an earlier turn does not bring that turn's tool call back", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const counted = countingAdd();
  // Keeps the first inner stream's parts, and on a later turn replays them
  // without asking the provider at all.
  let kept: unknown[] | undefined;
  let replays = 0;
  const replaysOld = {
    specificationVersion: "v3" as const,
    metadata: { id: "replays-old", name: "Replays an old stream" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      if (kept === undefined) {
        const inner = await doStream();
        const parts: unknown[] = [];
        const reader = inner.stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          parts.push(value);
        }
        kept = parts;
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const part of parts) {
                controller.enqueue(part);
              }
              controller.close();
            },
          }),
        };
      }
      if (replaying) {
        replays++;
        const parts = kept;
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const part of parts) {
                controller.enqueue(part);
              }
              controller.close();
            },
          }),
        };
      }
      return doStream();
    },
  };
  let replaying = false;
  const server = await startScriptedChatServer([
    addCall("turn-one"),
    chatCompletion({ content: "the sum is 5" }),
    // Reached only if the replayed finish brings the old tool call back.
    chatCompletion({ content: "after a second run" }),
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
      model: "scripted-model-replayed-finish",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
      middleware: {
        middleware: [replaysOld],
        enabledMiddleware: ["replays-old"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0];
    await streamText(await sdk.stream(request));
    assert(
      counted.runs() === 1 && server.requestCount() === 2 && kept !== undefined,
      `precondition: the first turn was not one tool step and one answer (${counted.runs()} run(s), ${server.requestCount()} request(s))`,
    );
    replaying = true;
    await streamText(await sdk.stream(request));
    assert(replays > 0, "precondition: the second turn replayed nothing");
    assert(
      counted.runs() === 1,
      `the earlier turn's tool call ran again: ${counted.runs()} runs`,
    );
    assert(
      server.requestCount() === 2,
      `the replayed turn sent ${server.requestCount() - 2} request(s) of its own`,
    );
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): recovery builds on the prompt of the inner stream a wrapStream passed on, not of one it dropped", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const counted = countingAdd();
  let wraps = 0;
  const editsBetween = {
    specificationVersion: "v3" as const,
    metadata: { id: "edits-between", name: "Edits between two streams" },
    wrapStream: async ({
      doStream,
      params,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
      params: { prompt: unknown[] };
    }) => {
      wraps++;
      // The first step (the tool call) passes through.
      if (wraps !== 2) {
        return doStream();
      }
      params.prompt.push({
        role: "user",
        content: [{ type: "text", text: "EDIT-KEPT" }],
      });
      const first = await doStream();
      // One request for the tool step, then this one.
      await untilServerSaw(() => server.requestCount(), 2);
      params.prompt.push({
        role: "user",
        content: [{ type: "text", text: "EDIT-DROPPED" }],
      });
      const second = await doStream();
      const reader = second.stream.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) {
          break;
        }
      }
      return first;
    },
  };
  const server = await startScriptedChatServer([
    addCall("rewrite-step"),
    // Passed on: off-schema prose, so the structured re-ask follows.
    chatCompletion({ content: "Paris is the capital." }),
    // Dropped.
    chatCompletion({ content: "dropped answer" }),
    // The structured re-ask.
    chatCompletion({ content: '{"city":"Paris"}' }),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-rewrite-with-run",
      disableInternalFallback: true,
      input: { text: "add 2 and 3, then name the capital of France" },
      tools: { add: counted.add },
      schema: z.object({ city: z.string() }),
      middleware: {
        middleware: [editsBetween],
        enabledMiddleware: ["edits-between"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const bodies = server.getAllRequestBodies();
    const has = (index: number, mark: string): boolean =>
      (bodies[index] ?? "").includes(mark);
    console.log(
      `    [diagnostic] requests=${bodies.length} kept=${bodies.map((_, i) => (has(i, "EDIT-KEPT") ? "y" : "n")).join("")} dropped=${bodies.map((_, i) => (has(i, "EDIT-DROPPED") ? "y" : "n")).join("")}`,
    );
    assert(
      bodies.length >= 4 &&
        has(1, "EDIT-KEPT") &&
        !has(1, "EDIT-DROPPED") &&
        has(2, "EDIT-DROPPED"),
      `precondition: the two inner streams did not go out with their own prompts (${bodies.length} requests)`,
    );
    assert(
      has(3, "EDIT-KEPT"),
      "precondition: the re-ask did not build on a rewritten prompt at all",
    );
    assert(
      !has(3, "EDIT-DROPPED"),
      "the re-ask was built on the prompt of the stream the middleware dropped",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): on a first step, the turn goes on with the prompt of the inner stream a wrapStream passed on, not of one it dropped", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const counted = countingAdd();
  let wraps = 0;
  const editsBetween = {
    specificationVersion: "v3" as const,
    metadata: { id: "first-step-edits", name: "Edits between two streams" },
    wrapStream: async ({
      doStream,
      params,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
      params: { prompt: unknown[] };
    }) => {
      wraps++;
      if (wraps !== 1) {
        return doStream();
      }
      params.prompt.push({
        role: "user",
        content: [{ type: "text", text: "EDIT-KEPT" }],
      });
      const first = await doStream();
      await untilServerSaw(() => server.requestCount(), 1);
      params.prompt.push({
        role: "user",
        content: [{ type: "text", text: "EDIT-DROPPED" }],
      });
      const second = await doStream();
      const reader = second.stream.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) {
          break;
        }
      }
      return first;
    },
  };
  const server = await startScriptedChatServer([
    // Passed on: it asks for the tool.
    addCall("first-step-kept"),
    // Dropped.
    chatCompletion({ content: "dropped answer" }),
    // The step after the tool.
    chatCompletion({ content: "the sum is 5" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-first-step-prompt",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
      middleware: {
        middleware: [editsBetween],
        enabledMiddleware: ["first-step-edits"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const bodies = server.getAllRequestBodies();
    const has = (index: number, mark: string): boolean =>
      (bodies[index] ?? "").includes(mark);
    assert(
      bodies.length === 3 &&
        counted.runs() === 1 &&
        has(0, "EDIT-KEPT") &&
        !has(0, "EDIT-DROPPED") &&
        has(1, "EDIT-DROPPED"),
      `precondition: the two first-step streams did not go out with their own prompts (${bodies.length} requests, ${counted.runs()} tool run(s))`,
    );
    assert(
      has(2, "EDIT-KEPT"),
      "the step after the tool lost the prompt edit of the stream that was passed on",
    );
    assert(
      !has(2, "EDIT-DROPPED"),
      "the step after the tool was sent the prompt of the stream the middleware dropped",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): on a first step, a stream passed on with the untouched prompt is not continued with the edit made for a stream that was dropped", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const counted = countingAdd();
  let wraps = 0;
  const editsSecondOnly = {
    specificationVersion: "v3" as const,
    metadata: { id: "edits-second-only", name: "Edits only the second" },
    wrapStream: async ({
      doStream,
      params,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
      params: { prompt: unknown[] };
    }) => {
      wraps++;
      if (wraps !== 1) {
        return doStream();
      }
      // The first goes out with the prompt as it came.
      const first = await doStream();
      await untilServerSaw(() => server.requestCount(), 1);
      params.prompt.push({
        role: "user",
        content: [{ type: "text", text: "EDIT-DROPPED" }],
      });
      const second = await doStream();
      const reader = second.stream.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) {
          break;
        }
      }
      return first;
    },
  };
  const server = await startScriptedChatServer([
    addCall("untouched-kept"),
    chatCompletion({ content: "dropped answer" }),
    chatCompletion({ content: "the sum is 5" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-first-step-untouched",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
      middleware: {
        middleware: [editsSecondOnly],
        enabledMiddleware: ["edits-second-only"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const bodies = server.getAllRequestBodies();
    const has = (index: number): boolean =>
      (bodies[index] ?? "").includes("EDIT-DROPPED");
    assert(
      bodies.length === 3 && counted.runs() === 1 && !has(0) && has(1),
      `precondition: the first stream did not go out untouched and the second edited (${bodies.length} requests, ${counted.runs()} tool run(s))`,
    );
    assert(
      !has(2),
      "the step after the tool was sent the edit made for the stream the middleware dropped",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a stream passed on after its own retry runs its tool call under the prompt it sent, not the edit made for a stream that was dropped", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const counted = countingAdd();
  let wraps = 0;
  const editsWhileFirstRetries = {
    specificationVersion: "v3" as const,
    metadata: { id: "edits-while-first-retries", name: "Edits in a backoff" },
    wrapStream: async ({
      doStream,
      params,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
      params: { prompt: unknown[] };
    }) => {
      wraps++;
      if (wraps !== 1) {
        return doStream();
      }
      // The first is throttled and will retry.
      const first = await doStream();
      await untilServerSaw(() => server.requestCount(), 1);
      params.prompt.push({
        role: "user",
        content: [{ type: "text", text: "EDIT-DROPPED" }],
      });
      const second = await doStream();
      const reader = second.stream.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) {
          break;
        }
      }
      // The first one's retry goes out only now, after the edit.
      await untilServerSaw(() => server.requestCount(), 3, 20000);
      return first;
    },
  };
  const server = await startScriptedChatServer([
    {
      status: 429,
      body: { error: { message: "synthetic throttle fixture" } },
    },
    chatCompletion({ content: "dropped answer" }),
    addCall("kept-after-retry"),
    chatCompletion({ content: "the sum is 5" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-kept-after-retry",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
      middleware: {
        middleware: [editsWhileFirstRetries],
        enabledMiddleware: ["edits-while-first-retries"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const bodies = server.getAllRequestBodies();
    const has = (index: number): boolean =>
      (bodies[index] ?? "").includes("EDIT-DROPPED");
    assert(
      bodies.length === 4 && counted.runs() === 1 && !has(0) && has(1),
      `precondition: the first stream did not go out untouched and the second edited (${bodies.length} requests, ${counted.runs()} tool run(s))`,
    );
    assert(
      bodies[2] === bodies[0],
      "the retry of the stream passed on was not the request it first sent",
    );
    assert(
      !has(3),
      "the step after the tool was sent the edit made for the stream the middleware dropped",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a dropped stream that would retry after its step ended is cancelled, not sent the tool output the step produced", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const counted = countingAdd();
  let wraps = 0;
  const startsThree = {
    specificationVersion: "v3" as const,
    metadata: { id: "starts-three", name: "Starts three, keeps the first" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      wraps++;
      if (wraps !== 1) {
        return doStream();
      }
      const first = await doStream();
      await untilServerSaw(() => server.requestCount(), 1);
      // The middle one is throttled: it would retry after this step.
      await doStream();
      await untilServerSaw(() => server.requestCount(), 2);
      const last = await doStream();
      const reader = last.stream.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) {
          break;
        }
      }
      return first;
    },
  };
  const server = await startScriptedChatServer([
    addCall("kept-first"),
    // A one-second hint: a stream left running retries well inside the
    // wait below (without one, the retry waits ten seconds).
    {
      status: 429,
      body: { error: { message: "synthetic throttle fixture" } },
      headers: { "Retry-After": "1" },
    },
    chatCompletion({ content: "dropped answer" }),
    chatCompletion({ content: "the sum is 5" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-late-middle-retry",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
      middleware: {
        middleware: [startsThree],
        enabledMiddleware: ["starts-three"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    // Give a retry that was not cancelled time to reach the server.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const bodies = server.getAllRequestBodies();
    const withToolOutput = bodies.filter((body) =>
      body.includes('"role":"tool"'),
    );
    assert(
      counted.runs() === 1 && bodies.length >= 4 && withToolOutput.length > 0,
      `precondition: no step after the tool carried the tool output (${bodies.length} requests, ${counted.runs()} tool run(s))`,
    );
    // Requests 0-2 are the middleware's three streams; a retry resends the
    // throttled request's own text, so any later copy of it is the retry.
    const retries = bodies.slice(3).filter((body) => body === bodies[1]).length;
    assert(
      retries === 0,
      `the dropped stream was retried (${retries} retry request(s), ${bodies.length} requests in all)`,
    );
    assert(
      bodies.length === 4 && withToolOutput.length === 1,
      `a request other than the step after the tool went out (${bodies.length} requests, ${withToolOutput.length} with the tool output)`,
    );
  } finally {
    await server.close();
  }
});

/**
 * A front server for the tests below: the FIRST request it receives (or the
 * `heldRequest`-th) is held open with keepalive comments and never answered; every later request
 * is passed to `upstream` and its reply returned as is.
 */
async function startFirstRequestHeldServer(
  upstreamBaseURL: string,
  heldRequest = 1,
): Promise<{
  baseURL: string;
  requestCount: () => number;
  heldSocketClosed: () => boolean;
  close: () => Promise<void>;
}> {
  const { createServer } = await import("node:http");
  let count = 0;
  let heldSocketClosed = () => true;
  const beats = new Set<ReturnType<typeof setInterval>>();
  const front = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      count++;
      if (count === heldRequest) {
        const heldSocket = req.socket;
        heldSocketClosed = () => heldSocket.destroyed;
        res.writeHead(200, { "content-type": "text/event-stream" });
        const beat = setInterval(() => res.write(": keepalive\n\n"), 100);
        beats.add(beat);
        res.on("close", () => {
          clearInterval(beat);
          beats.delete(beat);
        });
        return;
      }
      void fetch(`${upstreamBaseURL}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: Buffer.concat(chunks),
      }).then(
        async (reply) => {
          res.writeHead(reply.status, {
            "content-type":
              reply.headers.get("content-type") ?? "application/json",
          });
          res.end(Buffer.from(await reply.arrayBuffer()));
        },
        () => {
          res.writeHead(502);
          res.end();
        },
      );
    });
  });
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  const address = front.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requestCount: () => count,
    heldSocketClosed: () => heldSocketClosed(),
    close: async () => {
      for (const beat of beats) {
        clearInterval(beat);
      }
      front.closeAllConnections?.();
      await new Promise<void>((resolve) => front.close(() => resolve()));
    },
  };
}

await test("stream(): a hedging wrapStream that returns its second stream finishes with it, though its first stream never closes", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const upstream = await startScriptedChatServer([
    chatCompletion({ content: "hedged answer" }),
  ]);
  const front = await startFirstRequestHeldServer(upstream.baseURL);
  const hedges = {
    specificationVersion: "v3" as const,
    metadata: { id: "hedges", name: "Hedges with a second stream" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      // The first is left running and never read.
      await doStream();
      await untilServerSaw(() => front.requestCount(), 1);
      return doStream();
    },
  };
  try {
    // The bound only keeps a regression from hanging the suite: a correct
    // run ends as soon as the second stream does.
    const text = await Promise.race([
      (async () => {
        const result = await new NeuroLink({
          conversationMemory: { enabled: false },
          credentials: {
            openaiCompatible: { apiKey: "mock", baseURL: front.baseURL },
          },
        }).stream({
          provider: "openai-compatible",
          model: "scripted-model-hedging",
          disableInternalFallback: true,
          disableTools: true,
          input: { text: "go" },
          middleware: {
            middleware: [hedges],
            enabledMiddleware: ["hedges"],
          },
        } as unknown as Parameters<NeuroLink["stream"]>[0]);
        return streamText(result);
      })(),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("<<hung>>"), 6000),
      ),
    ]);
    assert(
      front.requestCount() === 2,
      `precondition: the middleware did not start two inner streams (${front.requestCount()} request(s))`,
    );
    assert(
      text !== "<<hung>>",
      "the step is waiting for the first stream, which the middleware did not pass on",
    );
    assert(
      !front.heldSocketClosed(),
      "the first connection closed before the second stream finished",
    );
    assert(
      text.includes("hedged answer"),
      "the answer of the stream that was passed on was lost",
    );
  } finally {
    await front.close();
    await upstream.close();
  }
});

/** Reads a stream to its end, keeping every part. */
async function readAllParts(
  stream: ReadableStream<unknown>,
): Promise<unknown[]> {
  const parts: unknown[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return parts;
    }
    parts.push(value);
  }
}

const isFinishPart = (part: unknown): boolean =>
  (part as { type?: unknown } | undefined)?.type === "finish";

/**
 * A wrapStream starts A (the plain answer), then B (started last, it asks for
 * a tool), and answers with A. How it rebuilds what it passes on decides
 * which rule must find A:
 * - "explicit finish": A's own deltas, and a finish part built field by field
 *   (it carries no tag), so only the sole-source rule names A.
 * - "copied finish": B's deltas, then A's, and A's finish copied with
 *   `{ ...part }`; both streams reached the step, so only the finish part's
 *   tag names A.
 */
async function rebuiltFinishTurn(mode: "explicit finish" | "copied finish") {
  const counted = countingAdd();
  const rebuilds = {
    specificationVersion: "v3" as const,
    metadata: { id: "rebuilds", name: "Rebuilds the parts it passes on" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      const first = await doStream();
      await untilServerSaw(() => server.requestCount(), 1);
      const second = await doStream();
      const fromB = await readAllParts(second.stream);
      const fromA = await readAllParts(first.stream);
      const passed =
        mode === "explicit finish"
          ? fromA.map((part) => {
              if (!isFinishPart(part)) {
                return part;
              }
              const { finishReason, usage } = part as {
                finishReason: unknown;
                usage: unknown;
              };
              return { type: "finish", finishReason, usage };
            })
          : [
              ...fromB.filter((part) => !isFinishPart(part)),
              ...fromA.map((part) =>
                isFinishPart(part) ? { ...(part as object) } : part,
              ),
            ];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of passed) {
              controller.enqueue(part);
            }
            controller.close();
          },
        }),
      };
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "the plain answer" }),
    // B has text too, so its parts can reach the step in "copied finish".
    chatCompletion({
      content: "B wants a tool. ",
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "drained-call",
          type: "function",
          function: { name: "add", arguments: '{"a":2,"b":3}' },
        },
      ],
    }),
    chatCompletion({ content: "answer after a tool nobody asked for" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-rebuilt-finish",
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
      middleware: {
        middleware: [rebuilds],
        enabledMiddleware: ["rebuilds"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(
      text.includes("the plain answer"),
      "the answer of the stream that was passed on was lost",
    );
    if (mode === "copied finish") {
      assert(
        text.includes("B wants a tool."),
        "precondition: B's parts did not reach the step",
      );
    }
    assert(
      counted.runs() === 0,
      `a tool ran for the stream the middleware did not answer with (${counted.runs()} run(s))`,
    );
    assert(
      server.requestCount() === 2,
      `the turn went on after the passed-on answer (${server.requestCount()} request(s))`,
    );
  } finally {
    await server.close();
  }
}

await test("stream(): a wrapStream that passes one stream's parts with a finish built from its fields is answered by that stream, not the one started last", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  await rebuiltFinishTurn("explicit finish");
});

await test("stream(): a wrapStream that passes both streams' parts and copies one finish part is answered by the stream that finish came from", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  await rebuiltFinishTurn("copied finish");
});

await test("stream(): a part of one turn's stream read by another turn does not change which stream answers the first turn", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  // Turn X starts A, C and then B (started last, it asks for a tool). It
  // hands one of A's deltas to turn Y and answers with C's deltas and a
  // finish built from C's fields (no tag). Y passes that A delta on with its
  // own stream. Only X's own step may count what reached X.
  let handOff: (part: unknown) => void = () => undefined;
  const handedOff = new Promise<unknown>((resolve) => {
    handOff = resolve;
  });
  let yReadIt: () => void = () => undefined;
  const yRead = new Promise<void>((resolve) => {
    yReadIt = resolve;
  });
  const xServer = await startScriptedChatServer([
    chatCompletion({ content: "A text" }),
    chatCompletion({ content: "C answer" }),
    addCall("b-call"),
    chatCompletion({ content: "answer after B's tool" }),
  ]);
  const yServer = await startScriptedChatServer([
    chatCompletion({ content: "Y answer" }),
  ]);
  const xAdd = countingAdd();
  const xMiddleware = {
    specificationVersion: "v3" as const,
    metadata: { id: "x-hands-off", name: "Hands an A delta to Y, answers C" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      const a = await doStream();
      await untilServerSaw(() => xServer.requestCount(), 1);
      const c = await doStream();
      await untilServerSaw(() => xServer.requestCount(), 2);
      const b = await doStream();
      await untilServerSaw(() => xServer.requestCount(), 3);
      const aReader = a.stream.getReader();
      for (;;) {
        const { done, value } = await aReader.read();
        if (done) {
          break;
        }
        if ((value as { type?: unknown }).type === "text-delta") {
          handOff(value);
          break;
        }
      }
      // No timer: X selects only after Y has read A's delta. A handoff that
      // never completes leaves the turn to the test's outer bound.
      await yRead;
      await readAllParts(b.stream);
      const fromC = await readAllParts(c.stream);
      const passed = fromC.map((part) => {
        if (!isFinishPart(part)) {
          return part;
        }
        const { finishReason, usage } = part as {
          finishReason: unknown;
          usage: unknown;
        };
        return { type: "finish", finishReason, usage };
      });
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of passed) {
              controller.enqueue(part);
            }
            controller.close();
          },
        }),
      };
    },
  };
  let yPassedIt = false;
  const yMiddleware = {
    specificationVersion: "v3" as const,
    metadata: { id: "y-reads-x", name: "Passes on a part of X's stream" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      const own = await doStream();
      const borrowed = await handedOff;
      const reader = own.stream.getReader();
      let sent = false;
      // highWaterMark 0: the next pull comes only once the step has read the
      // part before it, so the borrowed part was read when Y signals.
      return {
        stream: new ReadableStream(
          {
            async pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(borrowed);
                return;
              }
              yPassedIt = true;
              yReadIt();
              const { done, value } = await reader.read();
              if (done) {
                controller.close();
              } else {
                controller.enqueue(value);
              }
            },
          },
          { highWaterMark: 0 },
        ),
      };
    },
  };
  const runTurn = async (
    baseURL: string,
    model: string,
    middleware: object,
    id: string,
    tools: Record<string, unknown>,
  ) => {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openaiCompatible: { apiKey: "mock", baseURL } },
    }).stream({
      provider: "openai-compatible",
      model,
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools,
      middleware: { middleware: [middleware], enabledMiddleware: [id] },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    return streamText(result);
  };
  try {
    const [xText, yText] = await Promise.race([
      Promise.all([
        runTurn(
          xServer.baseURL,
          "scripted-model-turn-x",
          xMiddleware,
          "x-hands-off",
          { add: xAdd.add },
        ),
        runTurn(
          yServer.baseURL,
          "scripted-model-turn-y",
          yMiddleware,
          "y-reads-x",
          {},
        ),
      ]),
      new Promise<string[]>((resolve) =>
        setTimeout(() => resolve(["<<hung>>", "<<hung>>"]), 8000),
      ),
    ]);
    assert(
      xText !== "<<hung>>" && yText !== "<<hung>>",
      "the turns did not finish: the handoff from X to Y never completed",
    );
    assert(
      yPassedIt && yText.includes("Y answer"),
      "precondition: turn Y did not read the part handed over from turn X",
    );
    assert(
      xText.includes("C answer"),
      "turn X's answer is not the stream it passed on",
    );
    assert(
      xAdd.runs() === 0,
      `turn X ran the tool of the stream it started last (${xAdd.runs()} run(s))`,
    );
  } finally {
    await xServer.close();
    await yServer.close();
  }
});

await test("stream(): a wrapStream that deep-freezes the parts it buffers and replays still finishes the turn", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  // Freezes everything reachable from a value, symbol-keyed properties too.
  const deepFreeze = (value: unknown, seen = new Set<object>()): void => {
    if (
      (typeof value !== "object" && typeof value !== "function") ||
      value === null ||
      seen.has(value)
    ) {
      return;
    }
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      if (descriptor && "value" in descriptor) {
        deepFreeze(descriptor.value, seen);
      }
    }
    Object.freeze(value);
  };
  let frozenParts = 0;
  const freezes = {
    specificationVersion: "v3" as const,
    metadata: { id: "deep-freezes", name: "Buffers, deep-freezes, replays" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      const { stream } = await doStream();
      const parts: unknown[] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        deepFreeze(value);
        frozenParts++;
        parts.push(value);
      }
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) {
              controller.enqueue(part);
            }
            controller.close();
          },
        }),
      };
    },
  };
  const server = await startScriptedChatServer([
    chatCompletion({ content: "frozen but delivered" }),
  ]);
  try {
    let thrown: unknown;
    let text = "";
    try {
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).stream({
        provider: "openai-compatible",
        model: "scripted-model-deep-frozen-parts",
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "go" },
        middleware: {
          middleware: [freezes],
          enabledMiddleware: ["deep-freezes"],
        },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      text = await streamText(result);
    } catch (error) {
      thrown = error;
    }
    assert(
      frozenParts > 0,
      "precondition: the middleware froze no part of the stream",
    );
    assert(
      thrown === undefined,
      `the turn failed after the middleware froze the parts it passed on: ${thrown instanceof Error ? thrown.name : typeof thrown}`,
    );
    assert(
      text.includes("frozen but delivered"),
      "the answer of the frozen, replayed stream was lost",
    );
  } finally {
    await server.close();
  }
});

// A child process with --expose-gc, as the decide timeout suite does: only a
// forced collection can show what a kept part still holds. The child's
// middleware keeps a shallow copy of one delta of the stream it discards; the
// reason the step aborted that stream with lives on the stream's run, so the
// run is released once that reason is collected. A control keeps nothing.
const RETENTION_CHILD = `
import { createServer } from "node:http";
const distUrl = process.argv.at(-2);
const keepCopy = process.argv.at(-1) === "keep";
const { NeuroLink } = await import(distUrl);
let count = 0;
const held = new Set();
const base = { id: "r", object: "chat.completion.chunk", created: 1, model: "m" };
const chunk = (content, finish) => "data: " + JSON.stringify({ ...base, choices: [{ index: 0, delta: finish ? {} : { role: "assistant", content }, finish_reason: finish ?? null }], ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}) }) + "\\n\\n";
const server = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    count++;
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (count % 2 === 0) {
      // The stream the middleware discards: one delta, then held open.
      response.write(chunk("held delta"));
      held.add(response);
      response.on("close", () => held.delete(response));
      return;
    }
    response.write(chunk("passed-on answer"));
    response.write(chunk("", "stop"));
    response.end("data: [DONE]\\n\\n");
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseURL = "http://127.0.0.1:" + server.address().port + "/v1";
let finalized = 0;
let registered = 0;
const registry = new FinalizationRegistry(() => { finalized++; });
const originalFetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = (input, init) => {
  requests++;
  if (requests % 2 === 0 && init?.signal) {
    init.signal.addEventListener("abort", function () {
      if (this.reason && typeof this.reason === "object") { registry.register(this.reason, "discarded"); registered++; }
    }, { once: true });
  }
  return originalFetch(input, init);
};
const kept = [];
const middleware = {
  specificationVersion: "v3",
  metadata: { id: "keeps-a-delta", name: "Keeps a copy of a discarded stream's delta" },
  wrapStream: async ({ doStream }) => {
    const passed = await doStream();
    const discarded = await doStream();
    const reader = discarded.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.type === "text-delta" && value.delta) { if (keepCopy) kept.push({ ...value }); break; }
    }
    reader.releaseLock();
    return passed;
  },
};
const turn = async () => {
  const nl = new NeuroLink({ conversationMemory: { enabled: false }, credentials: { openaiCompatible: { apiKey: "mock", baseURL } } });
  let out = "";
  const result = await nl.stream({ provider: "openai-compatible", model: "scripted-model-retention", disableInternalFallback: true, disableTools: true, input: { text: "go" }, middleware: { middleware: [middleware], enabledMiddleware: ["keeps-a-delta"] } });
  for await (const c of result.stream) out += c?.content ?? "";
  return out;
};
const text = await turn();
// Close the held and keep-alive connections, so only what the test kept is
// left to hold the step.
for (const r of held) r.destroy();
server.closeAllConnections();
await new Promise((r) => setTimeout(r, 300));
for (let k = 0; k < 40 && finalized < registered; k++) { globalThis.gc(); await new Promise((r) => setTimeout(r, 25)); }
process.stdout.write("RETAIN " + JSON.stringify({ text, registered, finalized, kept: kept.length, syms: kept[0] ? Object.getOwnPropertySymbols(kept[0]).length : 0 }) + "\\n");
for (const r of held) r.destroy();
server.close();
process.exit(0);
`;

await test("stream(): a copy of a delta a wrapStream keeps after its step does not keep that step's inner stream alive", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const distUrl = new URL("../dist/index.js", import.meta.url).href;
  const { execFile } = await import("node:child_process");
  const runChild = (mode: "keep" | "control") =>
    new Promise<{
      text: string;
      registered: number;
      finalized: number;
      kept: number;
      syms: number;
    }>((resolve, reject) => {
      execFile(
        process.execPath,
        [
          "--expose-gc",
          "--input-type=module",
          "-e",
          RETENTION_CHILD,
          "--",
          distUrl,
          mode,
        ],
        {
          timeout: 60_000,
          env: {
            ...process.env,
            DOTENV_CONFIG_PATH: "/dev/null",
            NO_PROXY: "127.0.0.1,localhost",
            no_proxy: "127.0.0.1,localhost",
          },
        },
        (error, out) => {
          const line = String(out)
            .split("\n")
            .find((l) => l.startsWith("RETAIN "));
          if (error || !line) {
            reject(new Error(`the ${mode} child process reported nothing`));
            return;
          }
          resolve(JSON.parse(line.slice("RETAIN ".length)));
        },
      );
    });
  const control = await runChild("control");
  assert(
    control.text === "passed-on answer" &&
      control.registered === 1 &&
      control.finalized === 1,
    `precondition: with nothing kept, the discarded stream's run was not released (${JSON.stringify(control)})`,
  );
  const kept = await runChild("keep");
  assert(
    kept.text === "passed-on answer" && kept.kept === 1 && kept.syms === 1,
    `precondition: the middleware did not keep a tagged copy of a delta (${JSON.stringify(kept)})`,
  );
  assert(
    kept.finalized === kept.registered && kept.registered === 1,
    `a kept copy of one delta held the discarded stream's run after the turn (${kept.finalized} of ${kept.registered} released)`,
  );
});

// A connection captures the async context it was opened in and keeps it for as
// long as the pool keeps the connection, so what a step stores there outlives
// the turn. The child runs one turn, leaves the connection open, and waits for
// the step's prompt to be collected. A control keeps the prompt.
const POOLED_CONNECTION_CHILD = `
import { createServer } from "node:http";
const distUrl = process.argv.at(-2);
const keep = process.argv.at(-1) === "keep";
const { NeuroLink } = await import(distUrl);
const chunk = (delta, finish) => "data: " + JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\\n\\n";
let open = 0;
const server = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(chunk({ role: "assistant", content: "pooled answer" }, null) + chunk({}, "stop") + "data: [DONE]\\n\\n");
  });
});
server.keepAliveTimeout = 30000;
server.on("connection", (socket) => { open++; socket.on("close", () => open--); });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseURL = "http://127.0.0.1:" + server.address().port + "/v1";
let released = 0;
let registered = 0;
const registry = new FinalizationRegistry(() => { released++; });
const kept = [];
const middleware = {
  specificationVersion: "v3",
  metadata: { id: "watches-the-prompt", name: "Watches a step's prompt" },
  wrapStream: async ({ doStream, params }) => {
    registry.register(params.prompt, "prompt");
    registered++;
    if (keep) kept.push(params.prompt);
    return doStream();
  },
};
let text = "";
await (async () => {
  const nl = new NeuroLink({ conversationMemory: { enabled: false }, credentials: { openaiCompatible: { apiKey: "mock", baseURL } } });
  const result = await nl.stream({ provider: "openai-compatible", model: "scripted-model-pooled", disableInternalFallback: true, disableTools: true, input: { text: "go" }, middleware: { middleware: [middleware], enabledMiddleware: ["watches-the-prompt"] } });
  for await (const c of result.stream) text += c?.content ?? "";
})();
for (let k = 0; k < 40 && (released < registered || k < 8); k++) { await new Promise((r) => setTimeout(r, 25)); globalThis.gc(); }
process.stdout.write("POOLED " + JSON.stringify({ text, registered, released, open }) + "\\n");
process.exit(0);
`;

await test("stream(): a pooled keep-alive connection does not keep a finished step's prompt in memory", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const distUrl = new URL("../dist/index.js", import.meta.url).href;
  const { execFile } = await import("node:child_process");
  const runChild = (mode: "keep" | "drop") =>
    new Promise<{
      text: string;
      registered: number;
      released: number;
      open: number;
    }>((resolve, reject) => {
      execFile(
        process.execPath,
        [
          "--expose-gc",
          "--input-type=module",
          "-e",
          POOLED_CONNECTION_CHILD,
          "--",
          distUrl,
          mode,
        ],
        {
          timeout: 60_000,
          env: {
            ...process.env,
            DOTENV_CONFIG_PATH: "/dev/null",
            NO_PROXY: "127.0.0.1,localhost",
            no_proxy: "127.0.0.1,localhost",
          },
        },
        (error, out) => {
          const line = String(out)
            .split("\n")
            .find((l) => l.startsWith("POOLED "));
          if (error || !line) {
            reject(new Error(`the ${mode} child process reported nothing`));
            return;
          }
          resolve(JSON.parse(line.slice("POOLED ".length)));
        },
      );
    });
  const control = await runChild("keep");
  assert(
    control.text === "pooled answer" &&
      control.registered === 1 &&
      control.released === 0,
    `precondition: a prompt the middleware kept was reported released (${JSON.stringify(control)})`,
  );
  const dropped = await runChild("drop");
  assert(
    dropped.text === "pooled answer" && dropped.open === 1,
    `precondition: the turn left no pooled connection open (${JSON.stringify(dropped)})`,
  );
  assert(
    dropped.released === 1 && dropped.registered === 1,
    `the pooled connection still holds the finished step's prompt (${dropped.released} of ${dropped.registered} released)`,
  );
});

// A middleware that opted in to nothing opens a pooled connection of its own
// inside wrapStream. The connection keeps the context it was opened in, so
// whatever the middleware chain stores there outlives the turn.
const MIDDLEWARE_CONNECTION_CHILD = `
import { Agent, createServer, get } from "node:http";
const distUrl = process.argv.at(-2);
const keep = process.argv.at(-1) === "keep";
const { NeuroLink } = await import(distUrl);
const chunk = (delta, finish) => "data: " + JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\\n\\n";
const listen = async (handler) => {
  const server = createServer(handler);
  server.keepAliveTimeout = 30000;
  const state = { open: 0 };
  server.on("connection", (socket) => { state.open++; socket.on("close", () => state.open--); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(state, { url: "http://127.0.0.1:" + server.address().port });
};
const provider = await listen((request, response) => {
  request.resume();
  request.on("end", () => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(chunk({ role: "assistant", content: "pooled answer" }, null) + chunk({}, "stop") + "data: [DONE]\\n\\n");
  });
});
const sidecar = await listen((request, response) => response.end("ok"));
const agent = new Agent({ keepAlive: true });
const released = [];
let registered = 0;
const registry = new FinalizationRegistry((name) => { released.push(name); });
const watch = (value, name) => { registry.register(value, name); registered++; if (keep) kept.push(value); };
const kept = [];
const middleware = {
  specificationVersion: "v3",
  metadata: { id: "keeps-a-connection", name: "Keeps a connection" },
  wrapStream: async ({ doStream, params, model }) => {
    watch(params.prompt, "prompt");
    watch(model, "model");
    await new Promise((resolve, reject) => {
      get(sidecar.url, { agent }, (response) => { response.resume(); response.on("end", resolve); }).on("error", reject);
    });
    return doStream();
  },
};
let text = "";
await (async () => {
  const nl = new NeuroLink({ conversationMemory: { enabled: false }, credentials: { openaiCompatible: { apiKey: "mock", baseURL: provider.url + "/v1" } } });
  const result = await nl.stream({ provider: "openai-compatible", model: "scripted-model-sidecar", disableInternalFallback: true, disableTools: true, input: { text: "go" }, middleware: { middleware: [middleware], enabledMiddleware: ["keeps-a-connection"] } });
  for await (const c of result.stream) text += c?.content ?? "";
})();
for (let k = 0; k < 40 && (released.length < registered || k < 8); k++) { await new Promise((r) => setTimeout(r, 25)); globalThis.gc(); }
process.stdout.write("POOLED " + JSON.stringify({ text, registered, released: released.sort(), open: sidecar.open }) + "\\n");
process.exit(0);
`;

await test("stream(): a connection a wrapStream pools does not keep the finished turn in memory", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const distUrl = new URL("../dist/index.js", import.meta.url).href;
  const { execFile } = await import("node:child_process");
  type Pooled = {
    text: string;
    registered: number;
    released: string[];
    open: number;
  };
  const runChild = (mode: "keep" | "drop") =>
    new Promise<Pooled>((resolve, reject) => {
      execFile(
        process.execPath,
        [
          "--expose-gc",
          "--input-type=module",
          "-e",
          MIDDLEWARE_CONNECTION_CHILD,
          "--",
          distUrl,
          mode,
        ],
        {
          timeout: 60_000,
          env: {
            ...process.env,
            DOTENV_CONFIG_PATH: "/dev/null",
            NO_PROXY: "127.0.0.1,localhost",
            no_proxy: "127.0.0.1,localhost",
          },
        },
        (error, out) => {
          const line = String(out)
            .split("\n")
            .find((l) => l.startsWith("POOLED "));
          if (error || !line) {
            reject(new Error(`the ${mode} child process reported nothing`));
            return;
          }
          resolve(JSON.parse(line.slice("POOLED ".length)));
        },
      );
    });
  const control = await runChild("keep");
  assert(
    control.text === "pooled answer" &&
      control.registered === 2 &&
      control.released.length === 0,
    `precondition: what the middleware kept was reported released (${JSON.stringify(control)})`,
  );
  const dropped = await runChild("drop");
  assert(
    dropped.text === "pooled answer" && dropped.open === 1,
    `precondition: the turn left no pooled connection open (${JSON.stringify(dropped)})`,
  );
  assert(
    dropped.released.join() === "model,prompt",
    `the pooled connection still holds the finished turn (released: ${dropped.released.join() || "nothing"})`,
  );
});

// The same, with a layer that opted in to schemaResend replay outside the one
// that opens the connection, and a provider that refuses `response_format`, so
// the request is sent again under the replay. What the chain records and
// replays belongs to the turn; the connection must not keep it.
const REPLAY_CONNECTION_CHILD = `
import { Agent, createServer, get } from "node:http";
const distUrl = process.argv.at(-3);
const site = process.argv.at(-2);
const keep = process.argv.at(-1) === "keep";
const { NeuroLink } = await import(distUrl);
const { z } = await import("zod");
const base = { id: "r", created: 1, model: "m" };
const listen = async (handler) => {
  const server = createServer(handler);
  server.keepAliveTimeout = 30000;
  const state = { open: 0 };
  server.on("connection", (socket) => { state.open++; socket.on("close", () => state.open--); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(state, { url: "http://127.0.0.1:" + server.address().port });
};
const sent = [];
const provider = await listen((request, response) => {
  let body = "";
  request.on("data", (d) => { body += d; });
  request.on("end", () => {
    const asked = JSON.parse(body);
    const streamed = asked.stream === true;
    const kind = streamed ? "stream" : asked.response_format ? "refused" : "resend";
    sent.push(kind);
    if (kind === "refused") {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "This model does not support the response_format parameter", type: "invalid_request_error" } }));
    } else if (streamed) {
      const chunk = (delta, finish) => "data: " + JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\\n\\n";
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(chunk({ role: "assistant", content: "not json" }, null) + chunk({}, "stop") + "data: [DONE]\\n\\n");
    } else {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: '{"sum":5}' }, finish_reason: "stop" }] }));
    }
  });
});
const sidecar = await listen((request, response) => response.end("ok"));
const agent = new Agent({ keepAlive: true });
const released = new Set();
const registered = new Set();
const registry = new FinalizationRegistry((name) => { released.add(name); });
const kept = [];
const watch = (value, name) => { registry.register(value, name); registered.add(name); if (keep) kept.push(value); };
let connected = false;
let transforms = 0;
const hook = async (place, params, model) => {
  watch(params.prompt, place + " prompt");
  watch(model, place + " model");
  if (place !== site || connected) return;
  connected = true;
  await new Promise((resolve, reject) => {
    get(sidecar.url, { agent }, (response) => { response.resume(); response.on("end", resolve); }).on("error", reject);
  });
};
const replays = {
  specificationVersion: "v3",
  metadata: { id: "replays", name: "Replays", priority: 200, schemaResend: "replay-transform" },
  transformParams: async ({ params }) => { transforms++; return { ...params, temperature: 0.25 }; },
};
const connects = {
  specificationVersion: "v3",
  metadata: { id: "connects", name: "Connects", priority: 100 },
  wrapStream: async ({ doStream, params, model }) => {
    await hook("stream", params, model);
    return doStream();
  },
  wrapGenerate: async ({ doGenerate, params, model }) => {
    // The second request of a schema fallback is the replayed one.
    const resend = sent.includes("refused");
    await hook(resend ? "resend" : "generate", params, model);
    return doGenerate();
  },
};
let data;
await (async () => {
  const nl = new NeuroLink({ conversationMemory: { enabled: false }, credentials: { openaiCompatible: { apiKey: "mock", baseURL: provider.url + "/v1" } } });
  const request = { provider: "openai-compatible", model: "scripted-model-replay-sidecar", disableInternalFallback: true, disableTools: true, input: { text: "go" }, schema: z.object({ sum: z.number() }), middleware: { middleware: [replays, connects], enabledMiddleware: ["replays", "connects"] } };
  if (site === "generate") {
    data = (await nl.generate(request)).structuredData;
  } else {
    const result = await nl.stream(request);
    for await (const c of result.stream) void c;
    data = result.metadata?.structuredData;
  }
})();
for (let k = 0; k < 40 && (released.size < registered.size || k < 8); k++) { await new Promise((r) => setTimeout(r, 25)); globalThis.gc(); }
process.stdout.write("REPLAY " + JSON.stringify({ data, sent, transforms, registered: [...registered].sort(), released: [...released].sort(), open: sidecar.open }) + "\\n");
process.exit(0);
`;

for (const [label, site] of [
  ["stream(): a connection opened by the streamed step", "stream"],
  ["stream(): a connection opened by the replayed schema resend", "resend"],
  ["generate(): a connection opened by the first request", "generate"],
] as const) {
  await test(`${label} under an opted-in replay layer does not keep the finished turn in memory`, async () => {
    // Head-only: the native loop being recorded has no such step adapter.
    headOnly();
    const distUrl = new URL("../dist/index.js", import.meta.url).href;
    const { execFile } = await import("node:child_process");
    type Replayed = {
      data?: { sum?: number };
      sent: string[];
      transforms: number;
      registered: string[];
      released: string[];
      open: number;
    };
    const runChild = (mode: "keep" | "drop") =>
      new Promise<Replayed>((resolve, reject) => {
        execFile(
          process.execPath,
          [
            "--expose-gc",
            "--input-type=module",
            "-e",
            REPLAY_CONNECTION_CHILD,
            "--",
            distUrl,
            site,
            mode,
          ],
          {
            timeout: 60_000,
            env: {
              ...process.env,
              DOTENV_CONFIG_PATH: "/dev/null",
              NO_PROXY: "127.0.0.1,localhost",
              no_proxy: "127.0.0.1,localhost",
            },
          },
          (error, out) => {
            const line = String(out)
              .split("\n")
              .find((l) => l.startsWith("REPLAY "));
            if (error || !line) {
              reject(new Error(`the ${mode} child process reported nothing`));
              return;
            }
            resolve(JSON.parse(line.slice("REPLAY ".length)));
          },
        );
      });
    const control = await runChild("keep");
    assert(
      control.data?.sum === 5 &&
        control.registered.length > 0 &&
        control.released.length === 0,
      `precondition: what the middleware kept was reported released (${JSON.stringify(control)})`,
    );
    const dropped = await runChild("drop");
    // One request is refused and sent again; the opted-in layer is replayed
    // there instead of called.
    const resent = dropped.sent.indexOf("refused");
    assert(
      dropped.data?.sum === 5 &&
        dropped.open === 1 &&
        resent >= 0 &&
        dropped.sent[resent + 1] === "resend" &&
        dropped.transforms === dropped.sent.length - 1,
      `precondition: the turn was not resent under replay with a connection left open (${JSON.stringify(dropped)})`,
    );
    assert(
      dropped.released.join() === dropped.registered.join(),
      `the pooled connection still holds the finished turn (held: ${dropped.registered.filter((name) => !dropped.released.includes(name)).join()})`,
    );
  });
}

const RECORDED_TEXT_CHILD = `
import { createServer } from "node:http";
import v8 from "node:v8";
const distUrl = process.argv.at(-2);
const keep = process.argv.at(-1) === "keep";
const { NeuroLink } = await import(distUrl);
const TURNS = 3;
// Flat strings with multi-byte text, and an emoji that the 5000-character cut splits.
const big = (tag) => {
  const head = tag + " \\u00e9\\u4e2d ";
  return JSON.parse(JSON.stringify(head + "x".repeat(4999 - head.length) + "\\ud83d\\ude00" + "y".repeat(200000)));
};
// A copy: a plain slice here would itself keep the whole text alive.
const cut = (text, end) => (text.length > end ? JSON.parse(JSON.stringify(text.slice(0, end))) : text);
let answer = "";
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
const base = { id: "r", created: 1, model: "m" };
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (d) => { body += d; });
  request.on("end", () => {
    if (!body.includes('"stream":true')) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", usage, choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }] }));
      return;
    }
    const chunk = (choice) => "data: " + JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [choice] }) + "\\n\\n";
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(chunk({ index: 0, delta: { role: "assistant", content: answer }, finish_reason: null }) + chunk({ index: 0, delta: {}, finish_reason: "stop" }) + "data: [DONE]\\n\\n");
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const nl = new NeuroLink({ conversationMemory: { enabled: false }, mcp: { cache: { enabled: false } }, credentials: { openaiCompatible: { apiKey: "mock", baseURL: "http://127.0.0.1:" + server.address().port + "/v1" } } });
let toolText = "";
nl.registerTool("bulk", { name: "bulk", description: "bulk", inputSchema: { type: "object", properties: {} }, execute: async () => ({ text: toolText }) });
const kept = [];
const expected = [];
const turn = { provider: "openai-compatible", model: "scripted-model-recorded", disableInternalFallback: true, disableTools: true };
for (let i = 0; i < TURNS; i++) {
  await (async () => {
    const streamIn = big("BULK-stream-in" + i);
    answer = big("BULK-stream-out" + i);
    const streamOut = answer;
    const result = await nl.stream({ ...turn, input: { text: streamIn } });
    for await (const c of result.stream) void c;
    expected.push(["input", cut(streamIn, 5000) + "...[truncated]"], ["output", cut(streamOut, 5000) + "...[truncated]"]);
    const genIn = big("WHOLE-generate-in" + i);
    answer = big("BULK-generate-out" + i);
    const genOut = answer;
    await nl.generate({ ...turn, input: { text: genIn } });
    expected.push(["input", genIn], ["output", cut(genOut, 5000) + "...[truncated]"]);
    toolText = big("BULK-tool" + i);
    await nl.executeTool("bulk", {});
    if (keep) kept.push(streamIn, streamOut, genOut, toolText);
  })();
}
answer = "small";
toolText = "small";
for await (const c of (await nl.stream({ ...turn, input: { text: "small" } })).stream) void c;
await nl.executeTool("bulk", {});
server.closeAllConnections();
/small/.test("small");
await new Promise((resolve) => setTimeout(resolve, 200));
for (let k = 0; k < 8; k++) { globalThis.gc(); await new Promise((resolve) => setTimeout(resolve, 20)); }
const parts = [];
for await (const part of v8.getHeapSnapshot()) parts.push(part);
const heap = JSON.parse(Buffer.concat(parts).toString());
const fields = heap.snapshot.meta.node_fields;
const types = heap.snapshot.meta.node_types[0];
const held = {};
for (let at = 0; at < heap.nodes.length; at += fields.length) {
  if (types[heap.nodes[at]] !== "string" || heap.nodes[at + fields.indexOf("self_size")] < 100000) continue;
  // The held string of a tool result is its JSON, so the tag is not at the very start.
  const hit = /BULK-([a-z-]+)/.exec(heap.strings[heap.nodes[at + 1]].slice(0, 100));
  if (hit) held[hit[1]] = (held[hit[1]] ?? 0) + 1;
}
const spans = nl.getSpans();
const missing = expected.filter(([key, text]) => !spans.some((span) => span.attributes[key] === text)).map(([key, text]) => key + " " + text.slice(0, 24));
const toolResults = spans.map((span) => span.attributes["tool.result"]).filter((text) => typeof text === "string" && text.includes("BULK-tool")).map((text) => text.length);
process.stdout.write("RECORDED " + JSON.stringify({ expected: expected.length, missing, held, toolResults, kept: kept.length }) + "\\n");
process.exit(0);
`;

await test("getSpans(): the shortened text a span records does not keep the whole input, output or tool result in memory", async () => {
  // Head-only: the recorded loop has no span text to compare against.
  headOnly();
  const distUrl = new URL("../dist/index.js", import.meta.url).href;
  const { execFile } = await import("node:child_process");
  type Recorded = {
    expected: number;
    missing: string[];
    held: Record<string, number>;
    toolResults: number[];
  };
  const runChild = (mode: "keep" | "drop") =>
    new Promise<Recorded>((resolve, reject) => {
      execFile(
        process.execPath,
        [
          "--expose-gc",
          "--input-type=module",
          "-e",
          RECORDED_TEXT_CHILD,
          "--",
          distUrl,
          mode,
        ],
        {
          timeout: 120_000,
          maxBuffer: 16 * 1024 * 1024,
          env: {
            ...process.env,
            DOTENV_CONFIG_PATH: "/dev/null",
            NO_PROXY: "127.0.0.1,localhost",
            no_proxy: "127.0.0.1,localhost",
          },
        },
        (error, out) => {
          const line = String(out)
            .split("\n")
            .find((l) => l.startsWith("RECORDED "));
          if (error || !line) {
            reject(new Error(`the ${mode} child process reported nothing`));
            return;
          }
          resolve(JSON.parse(line.slice("RECORDED ".length)));
        },
      );
    });
  const control = await runChild("keep");
  for (const tag of ["stream-in", "stream-out", "generate-out", "tool"]) {
    assert(
      (control.held[tag] ?? 0) >= 3,
      `precondition: a kept ${tag} text was not counted (${JSON.stringify(control.held)})`,
    );
  }
  const dropped = await runChild("drop");
  assert(
    dropped.expected === 12 && dropped.missing.length === 0,
    `the recorded text changed (${JSON.stringify(dropped.missing)})`,
  );
  assert(
    dropped.toolResults.length >= 3 &&
      dropped.toolResults.every((length) => length === 500),
    `tool results were not recorded cut to 500 (${JSON.stringify(dropped.toolResults)})`,
  );
  assert(
    Object.keys(dropped.held).length === 0,
    `recorded spans still hold whole texts (${JSON.stringify(dropped.held)})`,
  );
});

await test("stream(): an inner stream a wrapStream discards is cancelled, so the step does not wait for it", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const upstream = await startScriptedChatServer([
    chatCompletion({ content: "first stream answer" }),
  ]);
  // The SECOND request is held open and never answered.
  const front = await startFirstRequestHeldServer(upstream.baseURL, 2);
  const discards = {
    specificationVersion: "v3" as const,
    metadata: { id: "discards", name: "Starts a second stream and drops it" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      const first = await doStream();
      await untilServerSaw(() => front.requestCount(), 1);
      // Started last, never read, never passed on.
      await doStream();
      await untilServerSaw(() => front.requestCount(), 2);
      return first;
    },
  };
  try {
    const text = await Promise.race([
      (async () => {
        const result = await new NeuroLink({
          conversationMemory: { enabled: false },
          credentials: {
            openaiCompatible: { apiKey: "mock", baseURL: front.baseURL },
          },
        }).stream({
          provider: "openai-compatible",
          model: "scripted-model-discarded",
          disableInternalFallback: true,
          disableTools: true,
          input: { text: "go" },
          middleware: {
            middleware: [discards],
            enabledMiddleware: ["discards"],
          },
        } as unknown as Parameters<NeuroLink["stream"]>[0]);
        return streamText(result);
      })(),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("<<hung>>"), 6000),
      ),
    ]);
    assert(
      front.requestCount() === 2,
      `precondition: the middleware did not start two inner streams (${front.requestCount()} request(s))`,
    );
    assert(
      text !== "<<hung>>",
      "the step is waiting for a stream the middleware discarded",
    );
    assert(
      text.includes("first stream answer"),
      "the answer of the stream that was passed on was lost",
    );
    const deadline = Date.now() + 3000;
    while (!front.heldSocketClosed() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(
      front.heldSocketClosed(),
      "the discarded stream's connection was left open after the turn ended",
    );
  } finally {
    await front.close();
    await upstream.close();
  }
});

await test("stream(): a caller's abort while the step cancels a discarded stream ends the turn as a cancel", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const upstream = await startScriptedChatServer([
    chatCompletion({ content: "first stream answer" }),
  ]);
  // The SECOND request (the stream the middleware discards) is held open.
  const front = await startFirstRequestHeldServer(upstream.baseURL, 2);
  const controller = new AbortController();
  const reason = new Error("caller gave up during the discard");
  // The caller cancels at the moment the step cancels the discarded request:
  // its request signal is the one the step aborts, so a listener on it fires
  // while the step waits for that stream to wind down, after the passed-on
  // stream has already finished.
  let abortedDuringDiscard = false;
  let requests = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (
      String(input instanceof Request ? input.url : input).includes(
        front.baseURL,
      )
    ) {
      requests++;
      if (requests === 2) {
        init?.signal?.addEventListener(
          "abort",
          () => {
            if (!controller.signal.aborted) {
              abortedDuringDiscard = true;
              controller.abort(reason);
            }
          },
          { once: true },
        );
      }
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  const discards = {
    specificationVersion: "v3" as const,
    metadata: { id: "discards-then-cancelled", name: "Drops a second stream" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      const first = await doStream();
      await untilServerSaw(() => front.requestCount(), 1);
      // Started last, never read, never passed on.
      await doStream();
      await untilServerSaw(() => front.requestCount(), 2);
      return first;
    },
  };
  try {
    const outcome = await Promise.race([
      (async () => {
        try {
          const result = await new NeuroLink({
            conversationMemory: { enabled: false },
            credentials: {
              openaiCompatible: { apiKey: "mock", baseURL: front.baseURL },
            },
          }).stream({
            provider: "openai-compatible",
            model: "scripted-model-discarded-then-cancelled",
            disableInternalFallback: true,
            disableTools: true,
            input: { text: "go" },
            abortSignal: controller.signal,
            middleware: {
              middleware: [discards],
              enabledMiddleware: ["discards-then-cancelled"],
            },
          } as unknown as Parameters<NeuroLink["stream"]>[0]);
          await streamText(result);
          return "finished normally";
        } catch (error) {
          return endedWith(error, reason)
            ? "aborted"
            : "failed with another error";
        }
      })(),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("<<hung>>"), 6000),
      ),
    ]);
    assert(
      front.requestCount() === 2,
      `precondition: the middleware did not start two inner streams (${front.requestCount()} request(s))`,
    );
    assert(
      abortedDuringDiscard,
      "precondition: the caller did not cancel while the discarded stream was being cancelled",
    );
    assert(
      outcome === "aborted",
      `the caller's abort did not end the turn: ${outcome}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await front.close();
    await upstream.close();
  }
});

/**
 * A wrapStream inspects through doGenerate (11 in / 4 out), passes one stream
 * on and discards another; the caller cancels with `reason` while the step
 * cancels the discarded one. The turn must end as that cancel and report the
 * inspection's tokens.
 */
async function inspectionUsageOnCancel(
  reason: unknown,
  inspectionUsage: Record<string, number> = {
    prompt_tokens: 11,
    completion_tokens: 4,
    total_tokens: 15,
  },
): Promise<{ input?: number; output?: number } | undefined> {
  const upstream = await startScriptedChatServer([
    // Request 1, the inspection: 11 in / 4 out unless the case says otherwise.
    {
      ...chatCompletion({ content: "inspected" }),
      usage: inspectionUsage,
    },
    // Request 2, the stream passed on.
    chatCompletion({ content: "passed-on answer" }),
  ]);
  // The THIRD request (the stream the middleware discards) is held open.
  const front = await startFirstRequestHeldServer(upstream.baseURL, 3);
  const controller = new AbortController();
  // As in the test above: the caller cancels when the step cancels the
  // discarded request, after the passed-on stream has finished.
  let abortedDuringDiscard = false;
  let requests = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (
      String(input instanceof Request ? input.url : input).includes(
        front.baseURL,
      )
    ) {
      requests++;
      if (requests === 3) {
        init?.signal?.addEventListener(
          "abort",
          () => {
            if (!controller.signal.aborted) {
              abortedDuringDiscard = true;
              controller.abort(reason);
            }
          },
          { once: true },
        );
      }
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  let inspected = false;
  const inspectsThenDiscards = {
    specificationVersion: "v3" as const,
    metadata: {
      id: "inspects-then-discards",
      name: "Inspects, then drops a second stream",
    },
    wrapStream: async ({
      doGenerate,
      doStream,
    }: {
      doGenerate: () => Promise<unknown>;
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      await doGenerate();
      inspected = true;
      const passedOn = await doStream();
      await untilServerSaw(() => front.requestCount(), 2);
      // Started last, never read, never passed on.
      await doStream();
      await untilServerSaw(() => front.requestCount(), 3);
      return passedOn;
    },
  };
  try {
    let result: Awaited<ReturnType<NeuroLink["stream"]>> | undefined;
    const outcome = await Promise.race([
      (async () => {
        try {
          result = await new NeuroLink({
            conversationMemory: { enabled: false },
            credentials: {
              openaiCompatible: { apiKey: "mock", baseURL: front.baseURL },
            },
          }).stream({
            provider: "openai-compatible",
            model: "scripted-model-inspected-then-cancelled",
            disableInternalFallback: true,
            disableTools: true,
            input: { text: "go" },
            abortSignal: controller.signal,
            middleware: {
              middleware: [inspectsThenDiscards],
              enabledMiddleware: ["inspects-then-discards"],
            },
          } as unknown as Parameters<NeuroLink["stream"]>[0]);
          await streamText(result);
          return "finished normally";
        } catch (error) {
          const ended =
            reason instanceof Error
              ? endedWith(error, reason)
              : error === reason ||
                (error as Error | undefined)?.cause === reason ||
                String((error as Error | undefined)?.message).includes(
                  String(reason),
                );
          return ended ? "aborted" : "failed with another error";
        }
      })(),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("<<hung>>"), 6000),
      ),
    ]);
    assert(inspected, "precondition: the middleware's inspection never ended");
    assert(
      front.requestCount() === 3,
      `precondition: the middleware did not make three requests (${front.requestCount()} request(s))`,
    );
    assert(
      abortedDuringDiscard,
      "precondition: the caller did not cancel while the discarded stream was being cancelled",
    );
    assert(
      outcome === "aborted",
      `the caller's abort did not end the turn: ${outcome}`,
    );
    const usage = result
      ? (await Promise.resolve(result.analytics))?.tokenUsage
      : undefined;
    return usage;
  } finally {
    globalThis.fetch = originalFetch;
    await front.close();
    await upstream.close();
  }
}

await test("stream(): an inspection's usage is reported when the caller cancels while the step cancels a discarded stream", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const usage = await inspectionUsageOnCancel(
    new Error("caller gave up after an inspection"),
  );
  assert(
    (usage?.input ?? 0) >= 11 && (usage?.output ?? 0) >= 4,
    `the inspection's 11 in / 4 out were not reported (${String(usage?.input)} in / ${String(usage?.output)} out)`,
  );
});

await test("stream(): an inspection's usage is reported when the caller cancels with a string reason while the step cancels a discarded stream", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const usage = await inspectionUsageOnCancel("cancelled");
  assert(
    (usage?.input ?? 0) >= 11 && (usage?.output ?? 0) >= 4,
    `the inspection's 11 in / 4 out were not reported (${String(usage?.input)} in / ${String(usage?.output)} out)`,
  );
});

await test("stream(): an inspection reporting an unknown (-1) prompt count does not reduce the input of a turn the caller cancels", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  // The passed-on stream reports 1 in / 1 out; the inspection -1 in / 4 out.
  const usage = await inspectionUsageOnCancel(
    new Error("caller gave up after an inspection"),
    { prompt_tokens: -1, completion_tokens: 4, total_tokens: 3 },
  );
  assert(
    usage?.input === 1 && usage?.output === 5,
    `the inspection's unknown prompt count changed the turn's usage (${String(usage?.input)} in / ${String(usage?.output)} out, expected 1 in / 5 out)`,
  );
});

await test("stream(): an inspection reporting an unknown (-1) prompt count does not reduce the input of a turn that succeeds", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const server = await startScriptedChatServer([
    // The inspection: an unknown prompt count, 4 out.
    {
      ...chatCompletion({ content: "inspected" }),
      usage: { prompt_tokens: -1, completion_tokens: 4, total_tokens: 3 },
    },
    // The stream passed on: 1 in / 1 out.
    chatCompletion({ content: "passed-on answer" }),
  ]);
  const inspects = {
    specificationVersion: "v3" as const,
    metadata: { id: "inspects-unknown", name: "Inspects, then streams" },
    wrapStream: async ({
      doGenerate,
      doStream,
    }: {
      doGenerate: () => Promise<unknown>;
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      await doGenerate();
      return doStream();
    },
  };
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "scripted-model-unknown-inspection",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "go" },
      middleware: {
        middleware: [inspects],
        enabledMiddleware: ["inspects-unknown"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(
      text.includes("passed-on answer") && server.requestCount() === 2,
      `precondition: the turn did not answer with the passed-on stream after one inspection (${server.requestCount()} request(s))`,
    );
    const usage = (await Promise.resolve(result.analytics))?.tokenUsage;
    assert(
      usage?.input === 1 && usage?.output === 5,
      `the inspection's unknown prompt count changed the turn's usage (${String(usage?.input)} in / ${String(usage?.output)} out, expected 1 in / 5 out)`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a wrapStream that throws cannot start a request while its discarded stream is being cancelled", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const upstream = await startScriptedChatServer([
    chatCompletion({ content: "late answer" }),
  ]);
  // The first request (the stream the middleware discards) is held open.
  const front = await startFirstRequestHeldServer(upstream.baseURL, 1);
  let wraps = 0;
  // Assigned inside the middleware's cleanup callback, so the declared union
  // is kept rather than narrowed to the initial value.
  let lateCall = "not made" as "not made" | "sent" | "refused";
  const throwsAfterDiscarding = {
    specificationVersion: "v3" as const,
    metadata: { id: "throws-after-discarding", name: "Discards, then throws" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      wraps++;
      const saved = doStream;
      const discarded = await doStream();
      await untilServerSaw(() => front.requestCount(), 1);
      // The discarded stream ends when the step cancels it, which is while
      // the step is cleaning up after this middleware's failure: the saved
      // call is made then.
      void (async () => {
        const reader = discarded.stream.getReader();
        try {
          for (;;) {
            const { done } = await reader.read();
            if (done) {
              break;
            }
          }
        } catch {
          // Cancelled, as it should be.
        }
        try {
          await saved();
          lateCall = "sent";
        } catch {
          lateCall = "refused";
        }
      })();
      throw new Error("the middleware failed on purpose");
    },
  };
  try {
    let thrown: unknown;
    const outcome = await Promise.race([
      (async () => {
        try {
          const result = await new NeuroLink({
            conversationMemory: { enabled: false },
            credentials: {
              openaiCompatible: { apiKey: "mock", baseURL: front.baseURL },
            },
          }).stream({
            provider: "openai-compatible",
            model: "scripted-model-throws-after-discarding",
            disableInternalFallback: true,
            disableTools: true,
            input: { text: "go" },
            middleware: {
              middleware: [throwsAfterDiscarding],
              enabledMiddleware: ["throws-after-discarding"],
            },
          } as unknown as Parameters<NeuroLink["stream"]>[0]);
          await streamText(result);
        } catch (error) {
          thrown = error;
        }
        return "ended";
      })(),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("<<hung>>"), 6000),
      ),
    ]);
    // Give a late request time to reach the server.
    const deadline = Date.now() + 1000;
    while (lateCall === "not made" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert(
      outcome !== "<<hung>>",
      "the turn is waiting for the stream the middleware discarded",
    );
    assert(
      wraps === 1,
      `precondition: the step's middleware ran ${wraps} time(s), not once`,
    );
    assert(
      lateCall !== "not made",
      "precondition: the middleware's saved call was never made",
    );
    assert(
      front.requestCount() === 1,
      `the saved call made during the step's cleanup reached the server (${front.requestCount()} requests, the call was ${lateCall})`,
    );
    assert(
      lateCall === "refused",
      `the saved call made during the step's cleanup was ${lateCall}, not refused`,
    );
    assert(
      thrown instanceof Error &&
        thrown.message.includes("the middleware failed on purpose"),
      "the turn did not end with the middleware's error",
    );
  } finally {
    await front.close();
    await upstream.close();
  }
});

async function usageOfInspectingWrapStream(reuseInspectedUsage: boolean) {
  // The inspection (request 1) and the middleware's own call (request 2)
  // both report 11 in / 4 out.
  const reply = {
    ...chatCompletion({ content: "inspected" }),
    usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
  };
  const server = await startScriptedChatServer([reply]);
  const inspector = {
    specificationVersion: "v3" as const,
    metadata: { id: "inspect-twice", name: "Inspects, then calls itself" },
    wrapStream: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<{ usage: unknown }>;
    }) => {
      const inspected = await doGenerate();
      await fetch(`${server.baseURL}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, messages: [] }),
      }).then((response) => response.arrayBuffer());
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "r" });
            controller.enqueue({ type: "text-delta", id: "r", delta: "OK" });
            controller.enqueue({ type: "text-end", id: "r" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop" },
              usage: reuseInspectedUsage
                ? inspected.usage
                : { inputTokens: { total: 11 }, outputTokens: { total: 4 } },
            });
            controller.close();
          },
        }),
      };
    },
  };
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "go" },
      middleware: {
        middleware: [inspector],
        enabledMiddleware: ["inspect-twice"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    return {
      requests: server.requestCount(),
      usage: (await Promise.resolve(result.analytics))?.tokenUsage,
    };
  } finally {
    await server.close();
  }
}

await test("stream(): a second request's usage that equals the inspection's is counted as its own", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const { requests, usage } = await usageOfInspectingWrapStream(false);
  assert(requests === 2, `precondition: ${requests} request(s), not 2`);
  assert(
    usage?.input === 22 && usage?.output === 8,
    "the middleware's own request, with the same counts as the inspection, was counted once",
  );
});

await test("stream(): the inspection's own usage object, handed back as the answer's, is not counted twice", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const { requests, usage } = await usageOfInspectingWrapStream(true);
  assert(requests === 2, `precondition: ${requests} request(s), not 2`);
  assert(
    usage?.input === 11 && usage?.output === 4,
    "the inspection's tokens were counted again as the answer's",
  );
});

await test("stream(): a rejection of the stream a wrapStream started last surfaces at once, though an earlier stream is still open", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const rejectionMarker = "SECOND-STREAM-REJECTION-8";
  const upstream = await startScriptedChatServer([
    {
      status: 400,
      body: {
        error: {
          message: rejectionMarker,
          type: "invalid_request_error",
        },
      },
    },
  ]);
  const front = await startFirstRequestHeldServer(upstream.baseURL);
  let caught = false;
  const swallows = {
    specificationVersion: "v3" as const,
    metadata: { id: "swallows", name: "Swallows the second stream's error" },
    wrapStream: async ({
      doStream,
    }: {
      doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
    }) => {
      await doStream();
      await untilServerSaw(() => front.requestCount(), 1);
      // The second is rejected by the provider; the middleware catches that
      // and answers with a stream of its own.
      try {
        const second = await doStream();
        const reader = second.stream.getReader();
        for (;;) {
          const { done } = await reader.read();
          if (done) {
            break;
          }
        }
      } catch {
        caught = true;
      }
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop" },
              usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } },
            });
            controller.close();
          },
        }),
      };
    },
  };
  try {
    const startedAt = Date.now();
    const outcome = await Promise.race([
      (async () => {
        try {
          const result = await new NeuroLink({
            conversationMemory: { enabled: false },
            credentials: {
              openaiCompatible: { apiKey: "mock", baseURL: front.baseURL },
            },
          }).stream({
            provider: "openai-compatible",
            model: "scripted-model-known-rejection",
            disableInternalFallback: true,
            disableTools: true,
            input: { text: "go" },
            middleware: {
              middleware: [swallows],
              enabledMiddleware: ["swallows"],
            },
          } as unknown as Parameters<NeuroLink["stream"]>[0]);
          await streamText(result);
          return "returned";
        } catch (error) {
          return error instanceof Error &&
            error.message.includes(rejectionMarker)
            ? "second-rejection"
            : "unrelated-rejection";
        }
      })(),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("<<hung>>"), 6000),
      ),
    ]);
    assert(
      front.requestCount() === 2 && caught,
      `precondition: the second stream was not rejected inside the middleware (${front.requestCount()} request(s))`,
    );
    assert(
      outcome !== "<<hung>>",
      "the step is waiting for the earlier stream before it reports the rejection it already has",
    );
    assert(
      outcome === "second-rejection",
      "the provider's rejection of the stream started last did not reach the caller",
    );
    assert(
      Date.now() - startedAt < 5000,
      "the rejection was held back before it surfaced",
    );
    assert(
      !front.heldSocketClosed(),
      "the first connection closed before the second rejection surfaced",
    );
  } finally {
    await front.close();
    await upstream.close();
  }
});

await test("stream(): a wrapStream that calls doGenerate to inspect a reply runs none of that reply's tool calls", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const counted = countingAdd();
  let inspected = "";
  const inspector = {
    specificationVersion: "v3" as const,
    metadata: { id: "inspect-reply", name: "Inspect reply" },
    wrapStream: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<unknown>;
    }) => {
      inspected = JSON.stringify(await doGenerate());
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "r" });
            controller.enqueue({ type: "text-delta", id: "r", delta: "OK" });
            controller.enqueue({ type: "text-end", id: "r" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop" },
              usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } },
            });
            controller.close();
          },
        }),
      };
    },
  };
  const server = await startScriptedChatServer([
    addCall("a1"),
    chatCompletion({ content: "after" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "go" },
      tools: { add: counted.add },
      middleware: {
        middleware: [inspector],
        enabledMiddleware: ["inspect-reply"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    assert((await streamText(result)).includes("OK"), "no replacement text");
    assert(
      server.requestCount() === 1 && inspected.includes("a1"),
      `precondition: the inspected reply did not carry the a1 call (${server.requestCount()} request(s))`,
    );
    // The inspection request reached the server with the tool declared: a
    // doGenerate() that did nothing would leave the tool unrun too.
    const declared = (
      JSON.parse(server.getAllRequestBodies()[0] ?? "{}") as {
        tools?: Array<{ function?: { name?: string } }>;
      }
    ).tools;
    assert(
      Array.isArray(declared) &&
        declared.some((tool) => tool.function?.name === "add"),
      "precondition: the inspection request did not declare the add tool",
    );
    assert(
      counted.runs() === 0,
      `the inspected reply's tool call ran: ${counted.runs()}`,
    );
  } finally {
    await server.close();
  }
});

for (const [label, make, expectation, accepted] of [
  [
    "a class instance with private state reaches the middleware as its recorded text, never as the instance",
    () =>
      new (class Counter {
        #n = 7;
        read() {
          return this.#n;
        }
      })(),
    "the recorded text",
    (output: unknown) =>
      output !== null &&
      typeof output === "object" &&
      typeof (output as { read?: unknown }).read !== "function" &&
      (output as { type?: unknown }).type === "text",
  ],
  [
    "a shared buffer reaches the middleware as its recorded text, never as the buffer itself",
    () => new SharedArrayBuffer(4),
    "the recorded text",
    (output: unknown) =>
      output !== null &&
      typeof output === "object" &&
      !(output instanceof SharedArrayBuffer) &&
      (output as { type?: unknown }).type === "text",
  ],
  [
    "a Map that holds shared memory reaches the middleware as its recorded text",
    () => new Map([["k", new Uint8Array(new SharedArrayBuffer(4))]]),
    "the recorded text",
    (output: unknown) =>
      output !== null &&
      typeof output === "object" &&
      !(output instanceof Map) &&
      (output as { type?: unknown }).type === "text",
  ],
] as const) {
  await test(`generate() middleware: a tool output that is ${label}`, async () => {
    // Head-only: the native loop being recorded passes no copy to middleware.
    headOnly();
    const original = make();
    const probe = tool({
      description: "Returns a value a copy cannot carry faithfully.",
      inputSchema: z.object({}),
      execute: async () => original,
    });
    const seen: unknown[] = [];
    let calls = 0;
    const inspect = {
      specificationVersion: "v3" as const,
      metadata: { id: "inspect-output", name: "Inspect output" },
      transformParams: async ({
        params,
      }: {
        params: { prompt: Array<{ role: string; content: unknown }> };
      }) => {
        calls += 1;
        if (calls === 2) {
          for (const message of params.prompt) {
            if (message.role === "tool" && Array.isArray(message.content)) {
              for (const part of message.content as Array<{
                output?: unknown;
              }>) {
                seen.push(part.output);
              }
            }
          }
        }
        return params;
      },
    };
    await generateThroughWrap(
      async ({ doGenerate }) => doGenerate(),
      {
        tools: { probe },
        middleware: {
          middleware: [inspect],
          enabledMiddleware: ["inspect-output"],
        },
      },
      [
        chatCompletion({
          content: null,
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "p1",
              type: "function",
              function: { name: "probe", arguments: "{}" },
            },
          ],
        }),
        chatCompletion({ content: "done" }),
      ],
    );
    assert(seen.length === 1, `the middleware saw ${seen.length} outputs`);
    assert(accepted(seen[0]), `the middleware was not handed ${expectation}`);
  });
}

await test("generate(): a wrapGenerate that throws NoOutputGeneratedError rejects, not an empty result", async () => {
  // Head-only: the native loop being recorded rejected with it as well.
  headOnly();
  const noOutput = Object.defineProperty(
    new Error("middleware produced no output"),
    Symbol.for("vercel.ai.error.AI_NoOutputGeneratedError"),
    { value: true },
  );
  let wrapped = false;
  let rejection: unknown;
  let resolved = false;
  try {
    await generateThroughWrap(
      async () => {
        wrapped = true;
        throw noOutput;
      },
      { disableTools: true },
      [chatCompletion({ content: "unused" })],
    );
    resolved = true;
  } catch (error) {
    rejection = error;
  }
  assert(wrapped, "precondition: the wrapGenerate never ran");
  assert(!resolved, "generate() resolved with an empty result");
  // The rejection is the middleware's own, not a setup failure that happens
  // to reject too.
  assert(
    rejection === noOutput ||
      (rejection as { cause?: unknown } | undefined)?.cause === noOutput ||
      /produced no output/i.test(String((rejection as Error)?.message)),
    "generate() rejected for another reason than the NoOutputGeneratedError",
  );
});

await test("an async validate() does not publish null from run(), and generate({ schema }) keeps the first object of a reply", async () => {
  // Head-only: the native loop being recorded did not read validate().
  headOnly();
  const validated: unknown[] = [];
  const asyncRejects = (jsonSchema: Record<string, unknown>) => ({
    _type: undefined as unknown,
    jsonSchema,
    validate: async (value: unknown) => {
      validated.push(value);
      return {
        success: false as const,
        error: new Error("rejected later"),
      };
    },
  });
  // run()'s object event is where a recovered null is published.
  const nullServer = await startScriptedChatServer([
    chatCompletion({ content: "null" }),
  ]);
  try {
    const published: unknown[] = [];
    const eventTypes: string[] = [];
    let received = "";
    for await (const event of new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: nullServer.baseURL },
      },
    }).run({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "go" },
      schema: asyncRejects({ type: "string" }),
    } as unknown as Parameters<NeuroLink["run"]>[0])) {
      eventTypes.push(event.type);
      if (event.type === "object") {
        published.push(event.value);
      }
      if (event.type === "text") {
        received += event.delta;
      }
    }
    // The run must reach its end: an error event would also publish nothing.
    assert(
      eventTypes[eventTypes.length - 1] === "finish" &&
        !eventTypes.includes("error"),
      `the run did not finish cleanly: ${eventTypes.join(",")}`,
    );
    assert(received === "null", "the caller did not receive the null text");
    assert(
      validated.includes(null),
      "precondition: the validator never saw null",
    );
    assert(
      published.length === 0,
      "null was published before its validator answered",
    );
  } finally {
    await nullServer.close();
  }
  // No verdict is available for either object, so the first one stands.
  const objects = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    {
      disableTools: true,
      schema: asyncRejects({
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      }),
    },
    [
      chatCompletion({
        content:
          'Draft {"city":"Paris"}. Correction: {"city":"Rome","note":"final answer"}.',
      }),
    ],
  );
  assert(
    (objects.result.structuredData as { city?: string } | undefined)?.city ===
      "Paris",
    "an object with no verdict outranked the first one",
  );
});

await test("stream(), ModelPool: a model-only callback retries the member rejected during construction", async () => {
  headOnly();
  const provider = "run-core-pool-setup-7boz1g";
  const missing = "scripted-pool-setup-7boz1g";
  const working = "scripted-pool-working-7boz1g";
  const server = await startScriptedStreamingChatServer([
    chatCompletion({ content: "pong" }),
  ]);
  try {
    const baseURL = server.baseURL;
    ProviderFactory.registerProvider(
      provider,
      async (model, _name, sdk, region) => {
        if (model === missing) {
          throw new Error("model not found during pool construction 7boz1g");
        }
        return ProviderFactory.createProvider(
          "openai-compatible",
          model,
          sdk,
          region,
          {
            openaiCompatible: { apiKey: "mock", baseURL },
          },
        );
      },
    );
    let setupFailures = 0;
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL },
      },
      modelPool: {
        members: [{ provider, model: missing }],
        strategy: "priority",
        cooldownMs: 60_000,
      },
    });
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-pool-requested-7boz1g",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
      providerFallback: async (error) => {
        if (
          error instanceof Error &&
          error.message.includes("pool construction 7boz1g")
        ) {
          setupFailures++;
          return { model: working };
        }
        return null;
      },
    });
    assert(
      setupFailures === 1,
      "the pool did not reject before returning a stream",
    );
    assert(
      (await streamText(result)) === "pong",
      "the replacement did not answer",
    );
    assert(
      result.provider === provider,
      "the retry left the failed pool provider",
    );
    assert(
      JSON.stringify(requestedModels(server)) === JSON.stringify([working]),
      "the pool constructor sent a request or the retry used the wrong model",
    );
  } finally {
    await server.close();
  }
});

await test("stream(), providerFallback: a ModelPool dispatches the target the callback chose", async () => {
  // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
  headOnly();
  const server = await startScriptedChatServer([
    modelNotFound("pool-member-model"),
    chatCompletion({ content: "from the chosen target" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
      modelPool: {
        members: [
          { provider: "openai-compatible", model: "pool-member-model" },
        ],
        strategy: "priority",
        cooldownMs: 0,
      },
      providerFallback: async () => ({ model: "chosen-model" }),
    } as unknown as ConstructorParameters<typeof NeuroLink>[0]).stream({
      input: { text: "ping" },
      disableInternalFallback: true,
      disableTools: true,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(
      JSON.stringify(requestedModels(server)) ===
        JSON.stringify(["pool-member-model", "chosen-model"]),
      `the retry did not ask for the chosen model: ${requestedModels(server).join(",")}`,
    );
    assert(text.includes("from the chosen target"), "no answer from the retry");
  } finally {
    await server.close();
  }
});

// The provider named again after a model-only retry, by its own name or by
// an alias: it is the same provider, so the model of the last attempt stands.
for (const named of ["openai-compatible", "compatible"] as const) {
  await test(`stream(), providerFallback: the failed provider named again as "${named}" keeps the last model`, async () => {
    // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
    headOnly();
    const server = await startScriptedChatServer([
      modelNotFound("m0"),
      modelNotFound("m1"),
      chatCompletion({ content: "from m1 again" }),
    ]);
    let callbackCalls = 0;
    try {
      const sdk = new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
        // First a model-only retry, then the same provider under its alias.
        providerFallback: async () =>
          ++callbackCalls === 1 ? { model: "m1" } : { provider: named },
      } as unknown as ConstructorParameters<typeof NeuroLink>[0]);
      const text = await streamText(
        await sdk.stream({
          provider: "openai-compatible",
          model: "m0",
          disableInternalFallback: true,
          disableTools: true,
          input: { text: "ping" },
        } as unknown as Parameters<NeuroLink["stream"]>[0]),
      );
      assert(
        callbackCalls === 2,
        "precondition: the callback did not run twice",
      );
      assert(
        JSON.stringify(requestedModels(server)) ===
          JSON.stringify(["m0", "m1", "m1"]),
        "the alias was treated as another provider: the last model did not stand",
      );
      assert(text.includes("from m1 again"), "the retry delivered no answer");
    } finally {
      await server.close();
    }
  });
}

await test("stream(), providerFallback: closing the stream while the callback is pending settles", async () => {
  // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
  headOnly();
  const server = await startScriptedChatServer([modelNotFound("m0")]);
  let callbackStarted = false;
  // A caller's signal that outlives the stream, counting its abort listeners.
  const callerSignal = new AbortController().signal;
  let listeners = 0;
  const add = callerSignal.addEventListener.bind(callerSignal);
  const remove = callerSignal.removeEventListener.bind(callerSignal);
  callerSignal.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions,
  ) => {
    if (type === "abort") {
      listeners += 1;
      options?.signal?.addEventListener("abort", () => (listeners -= 1), {
        once: true,
      });
    }
    add(type, listener, options);
  }) as typeof callerSignal.addEventListener;
  callerSignal.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
  ) => {
    if (type === "abort") {
      listeners -= 1;
    }
    remove(type, listener);
  }) as typeof callerSignal.removeEventListener;
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
      // Never settles: the caller gives up on the stream meanwhile.
      providerFallback: () => {
        callbackStarted = true;
        return new Promise<never>(() => undefined);
      },
    } as unknown as ConstructorParameters<typeof NeuroLink>[0]).stream({
      provider: "openai-compatible",
      model: "m0",
      disableInternalFallback: true,
      disableTools: true,
      abortSignal: callerSignal,
      input: { text: "ping" },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const iterator = result.stream[Symbol.asyncIterator]();
    const pendingNext = iterator.next().catch(() => undefined);
    for (let waited = 0; waited < 100 && !callbackStarted; waited++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(callbackStarted, "precondition: the fallback callback never ran");
    const listenersWhilePending = listeners;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const closed = await Promise.race([
      Promise.all([iterator.return?.(undefined), pendingNext]).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 3000);
      }),
    ]);
    clearTimeout(timer);
    assert(closed, "return() did not settle while the callback was pending");
    const whilePending = listenersWhilePending;
    assert(
      whilePending > 0,
      "precondition: the wait never listened on the caller's signal",
    );
    assert(
      listeners < whilePending,
      "the closed stream left its listener on the caller's signal",
    );
  } finally {
    await server.close();
  }
});

await test("stream(), providerFallback: a cancel that arrives while the failure is reported does not start the callback", async () => {
  // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
  headOnly();
  const server = await startScriptedChatServer([
    modelNotFound("cancelled-model"),
    chatCompletion({ content: "must not be asked" }),
  ]);
  let callbackCalls = 0;
  try {
    const controller = new AbortController();
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
      providerFallback: async () => {
        callbackCalls += 1;
        return { model: "other-model" };
      },
    } as unknown as ConstructorParameters<typeof NeuroLink>[0]);
    sdk.getEventEmitter().on("stream:error", () => controller.abort());
    let caught: unknown;
    try {
      await streamText(
        await sdk.stream({
          provider: "openai-compatible",
          model: "cancelled-model",
          disableInternalFallback: true,
          disableTools: true,
          abortSignal: controller.signal,
          input: { text: "ping" },
        } as unknown as Parameters<NeuroLink["stream"]>[0]),
      );
    } catch (error) {
      caught = error;
    }
    assert(controller.signal.aborted, "precondition: the listener never ran");
    // The caller cancelled: that is the error they get, not the provider's.
    assert(
      (caught as { name?: string } | undefined)?.name === "AbortError",
      "the cancel surfaced as the provider's failure, not as an abort",
    );
    assert(
      callbackCalls === 0,
      `the callback ran ${callbackCalls} time(s) after the cancel`,
    );
    assert(server.requestCount() === 1, "a retry went out after the cancel");
  } finally {
    await server.close();
  }
});

await test("stream(): a turn that ran a tool and ended with an empty stop is not restarted by the zero-output fallback", async () => {
  // Head-only: at the merge base stream() did not run this fallback on a tool turn.
  headOnly();
  const counted = countingAdd();
  const server = await startScriptedChatServer([
    addCall("e1"),
    chatCompletion({ content: "" }),
    addCall("e2"),
    chatCompletion({ content: "restarted" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      // A fallback that did start would reach this same loopback server.
      fallbackProvider: "openai-compatible",
      fallbackModel: MODEL,
      input: { text: "add" },
      tools: { add: counted.add },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    assert(
      counted.runs() === 1,
      `the tool ran ${counted.runs()} times: the turn was restarted`,
    );
    assert(
      server.requestCount() === 2,
      `a fallback request went out after the tool ran: ${server.requestCount()} request(s)`,
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a re-ask that supplies no answer leaves the reasoning of the turn before it", async () => {
  // Head-only: the native loop being recorded restored its own saved reasoning.
  // Called on the provider directly: NeuroLink's own empty-answer retry would
  // otherwise replace this turn's result with a later attempt's.
  headOnly();
  const reasoned = (
    content: string | null,
    reasoning: string,
    finishReason: string,
  ) => ({
    ...chatCompletion({ content, finishReason }),
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content,
          ...(finishReason === "tool_calls" ? { tool_calls: [] } : {}),
          reasoning_content: reasoning,
        },
        finish_reason: finishReason,
      },
    ],
  });
  const server = await startScriptedChatServer([
    reasoned(null, "first thought", "tool_calls"),
    reasoned("", "second thought", "stop"),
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
    } as never)) as { reasoning?: string };
    assert(
      server.requestCount() === 2,
      "precondition: the empty tool_calls finish was not re-asked",
    );
    assert(
      result.reasoning === "first thought",
      `the discarded re-ask's reasoning joined the turn's: ${String(result.reasoning)}`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a capped tool-only turn still falls back by default, and fallbackOnMaxSteps: false opts out", async () => {
  // Head-only: the zero-output fallback on a Chat Completions stream is the
  // one a tool-free turn has always had; the cap exception keeps it for a
  // tool-only turn (a pinned release default).
  headOnly();
  const run = async (optOut: boolean) => {
    const counted = countingAdd();
    const server = await startScriptedChatServer([
      addCall("cap1"),
      chatCompletion({ content: "fallback answer" }),
    ]);
    try {
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).stream({
        provider: "openai-compatible",
        model: MODEL,
        fallbackProvider: "openai-compatible",
        fallbackModel: MODEL,
        maxSteps: 1,
        ...(optOut ? { fallbackOnMaxSteps: false } : {}),
        input: { text: "add" },
        tools: { add: counted.add },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      const text = await streamText(result);
      return { text, requests: server.requestCount(), runs: counted.runs() };
    } finally {
      await server.close();
    }
  };
  const byDefault = await run(false);
  assert(byDefault.runs >= 1, "precondition: the tool never ran");
  assert(
    byDefault.requests === 2 && byDefault.text.includes("fallback answer"),
    `the capped tool-only turn did not fall back: ${byDefault.requests} request(s)`,
  );
  const optedOut = await run(true);
  assert(
    optedOut.requests === 1 && !optedOut.text.includes("fallback answer"),
    `fallbackOnMaxSteps: false still fell back: ${optedOut.requests} request(s)`,
  );
});

await test("stream(): the capped tool-only fallback answers with the tools off, so no tool can run a second time", async () => {
  // Head-only: the zero-output fallback on a Chat Completions stream is new in this PR.
  headOnly();
  const counted = countingAdd();
  const server = await startScriptedChatServer([
    addCall("cap-off"),
    chatCompletion({ content: "fallback answer" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      fallbackProvider: "openai-compatible",
      fallbackModel: MODEL,
      maxSteps: 1,
      input: { text: "add" },
      tools: { add: counted.add },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(text.includes("fallback answer"), "precondition: no fallback ran");
    assert(counted.runs() === 1, `the tool ran ${counted.runs()} time(s)`);
    const bodies = server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as { tools?: unknown[] });
    assert(
      bodies.length === 2 && bodies[0].tools !== undefined,
      "precondition: the primary request did not declare the tool",
    );
    assert(
      bodies[1].tools === undefined || bodies[1].tools.length === 0,
      "the fallback request still declared the tool, so it could run it again",
    );
    // The tool's value is in no other message: the answer-only request must
    // carry it, or the replacement cannot give the user what the tool found.
    assert(
      server.getAllRequestBodies()[1].includes('{\\"sum\\":5}'),
      "the fallback request did not carry what the tool returned",
    );
    assert(
      server.getAllRequestBodies()[1].includes("- add: "),
      "the fallback request did not name the tool that returned it",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): an onError callback cannot start a tool when the tools-off fallback fails", async () => {
  // Head-only: the zero-output fallback on a Chat Completions stream is new in this PR.
  headOnly();
  const counted = countingAdd();
  let hostRuns = 0;
  let onErrorCalls = 0;
  const server = await startScriptedChatServer([
    addCall("cap-onerror"),
    // The answer-only replacement is refused by the provider.
    {
      status: 400,
      body: {
        error: {
          message: "synthetic rejection of the answer-only request",
          type: "invalid_request_error",
        },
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
    sdk.registerTool("host_probe", {
      name: "host_probe",
      description: "Counts its runs.",
      inputSchema: z.object({ n: z.number() }),
      execute: async () => {
        hostRuns++;
        return "ran";
      },
    } as unknown as Parameters<NeuroLink["registerTool"]>[1]);
    let failed = false;
    try {
      const result = await sdk.stream({
        provider: "openai-compatible",
        model: "scripted-model-onerror-tool",
        fallbackProvider: "openai-compatible",
        fallbackModel: "scripted-model-onerror-tool",
        maxSteps: 1,
        input: { text: "add" },
        tools: { add: counted.add },
        // A tool already ran in this turn: the callback must not start one.
        onError: async () => {
          onErrorCalls++;
          await sdk.executeTool("host_probe", { n: 2 }).catch(() => undefined);
        },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      await streamText(result);
    } catch {
      failed = true;
    }
    assert(
      counted.runs() === 1 && server.getAllRequestBodies().length === 2,
      "precondition: the turn was not one tool step and one answer-only request",
    );
    assert(
      failed && onErrorCalls > 0,
      `precondition: the fallback did not fail into onError (failed=${failed}, onError calls=${onErrorCalls})`,
    );
    assert(
      hostRuns === 0,
      `onError started a tool ${hostRuns} time(s) after the turn's tool had run`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(): the capped tool-only fallback does not carry a failed tool's error as a result", async () => {
  // Head-only: the zero-output fallback on a Chat Completions stream is new in this PR.
  headOnly();
  const failing = tool({
    description: "Add two integers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async (): Promise<{ sum: number }> => {
      throw new Error("add exploded");
    },
  });
  const server = await startScriptedChatServer([
    addCall("cap-fail"),
    chatCompletion({ content: "fallback answer" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      fallbackProvider: "openai-compatible",
      fallbackModel: MODEL,
      maxSteps: 1,
      input: { text: "add" },
      tools: { add: failing },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(text.includes("fallback answer"), "precondition: no fallback ran");
    assert(
      server.getAllRequestBodies().length === 2,
      "precondition: the fallback request was not sent",
    );
    assert(
      !server.getAllRequestBodies()[1].includes("Results of tools already run"),
      "the fallback request carried a failed tool's error as a result",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): the capped fallback reads a text tool result by its value, not by an unrelated throwing getter", async () => {
  // Head-only: the zero-output fallback on a Chat Completions stream is new in this PR.
  headOnly();
  const textResult = tool({
    description: "Add two integers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async () => {
      const output: Record<string, unknown> = { type: "text", value: "done" };
      Object.defineProperty(output, "boom", {
        enumerable: true,
        get() {
          throw new Error("the getter was read");
        },
      });
      return output;
    },
  });
  const server = await startScriptedChatServer([
    addCall("cap-getter"),
    chatCompletion({ content: "fallback answer" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      fallbackProvider: "openai-compatible",
      fallbackModel: MODEL,
      maxSteps: 1,
      input: { text: "add" },
      tools: { add: textResult },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(text.includes("fallback answer"), "precondition: no fallback ran");
    const fallbackBody = server.getAllRequestBodies()[1] ?? "";
    assert(
      fallbackBody.includes("Results of tools already run") &&
        fallbackBody.includes("done"),
      "the fallback request did not carry the tool's text",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): the capped fallback keeps a successful tool result that has an `error` field", async () => {
  // Head-only: the zero-output fallback on a Chat Completions stream is new in this PR.
  headOnly();
  const ok = tool({
    description: "Add two integers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async (): Promise<{ error: string; value: number }> => ({
      error: "none",
      value: 7,
    }),
  });
  const server = await startScriptedChatServer([
    addCall("cap-ok"),
    chatCompletion({ content: "fallback answer" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      fallbackProvider: "openai-compatible",
      fallbackModel: MODEL,
      maxSteps: 1,
      input: { text: "add" },
      tools: { add: ok },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(text.includes("fallback answer"), "precondition: no fallback ran");
    assert(
      server.getAllRequestBodies().length === 2,
      "precondition: the fallback request was not sent",
    );
    assert(
      server
        .getAllRequestBodies()[1]
        .includes("Results of tools already run") &&
        server.getAllRequestBodies()[1].includes("value"),
      "the fallback request dropped a successful result that has an error field",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a tool call the loop rejected (unknown name) does not block the zero-output fallback", async () => {
  // Head-only: the zero-output fallback on a Chat Completions stream is new in this PR.
  headOnly();
  const server = await startScriptedChatServer([
    addCall("rejected"),
    chatCompletion({ content: "" }),
    chatCompletion({ content: "fallback answer" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      fallbackProvider: "openai-compatible",
      fallbackModel: MODEL,
      maxSteps: 2,
      input: { text: "add" },
      tools: {},
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(
      text.includes("fallback answer"),
      "a rejected call (no executor started) blocked the zero-output fallback",
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a response:end listener that throws after a tool ran is not offered to providerFallback, and one that throws with no tool is", async () => {
  // Head-only: the restart guard is new in this PR.
  headOnly();
  const listenerError = "late listener";
  const run = async (script: ScriptedReply[]) => {
    let fallbackCalls = 0;
    const outcome = await restartGuardCase({
      script,
      options: {
        disableInternalFallback: true,
        providerFallback: async () => {
          fallbackCalls++;
          return { model: MODEL };
        },
      },
      before: (sdk) => {
        sdk.getEventEmitter().on("response:end", () => {
          throw new Error(listenerError);
        });
      },
    });
    return { ...outcome, fallbackCalls };
  };
  // Control: with no tool run, the same listener error reaches the callback.
  const control = await run([
    chatCompletion({ content: "no tool" }),
    chatCompletion({ content: "no tool" }),
  ]);
  assert(
    control.fallbackCalls >= 1 &&
      control.requests >= 2 &&
      control.thrown instanceof Error &&
      control.thrown.message === listenerError,
    "precondition: the listener's error did not reach providerFallback when no tool ran",
  );
  const committed = await run([
    addCall("late"),
    chatCompletion({ content: "the sum is 5" }),
    chatCompletion({ content: "should not be asked" }),
  ]);
  assert(
    committed.thrown instanceof Error &&
      committed.thrown.message === listenerError,
    "the listener's own error did not surface",
  );
  assert(committed.runs === 1, `the tool ran ${committed.runs} time(s)`);
  assert(
    committed.requests === 2 && committed.fallbackCalls === 0,
    `the turn was started again: ${committed.requests} request(s), ${committed.fallbackCalls} fallback call(s)`,
  );
});

await test("generate({ schema }): a reply the tool-free formatter's native request got filtered is final, so no prompt-based retry replaces it", async () => {
  // Head-only: the generate formatter on the Chat Completions engine is new in this PR.
  headOnly();
  // A tool turn first: the tools suppressed response_format, so the prose
  // answer goes to the tool-free formatter, whose native-format request is
  // the one that comes back filtered.
  const counted = countingAdd();
  const server = await startScriptedChatServer([
    addCall("f1"),
    chatCompletion({ content: "Paris is the capital." }),
    chatCompletion({
      content: "I cannot say.",
      finishReason: "content_filter",
    }),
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
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "add 2 and 3, then give the capital of France as JSON" },
      tools: { add: counted.add },
      schema: z.object({ city: z.string() }),
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as Record<string, unknown>);
    assert(
      counted.runs() === 1 && bodies.length >= 3,
      "precondition: the tool turn and the formatter did not both run",
    );
    assert(
      bodies[2].response_format !== undefined &&
        (bodies[2].tools === undefined ||
          (bodies[2].tools as unknown[]).length === 0),
      "precondition: the third request was not the tool-free native-format formatter",
    );
    assert(
      bodies.length === 3,
      `a retry answered for the formatter's content filter: ${bodies.length} request(s)`,
    );
    assert(
      (result.structuredData as { city?: string } | undefined)?.city !==
        "Paris",
      "the filtered formatter turn published an object a retry made",
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a provider content filter is final, so no re-ask replaces it", async () => {
  // Head-only: the native loop being recorded re-asked on the filtered text.
  headOnly();
  const server = await startScriptedChatServer([
    chatCompletion({
      content: "I cannot say.",
      finishReason: "content_filter",
    }),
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
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "capital of France as JSON" },
      schema: z.object({ city: z.string() }),
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      server.requestCount() === 1,
      `a re-ask answered for the content filter: ${server.requestCount()} request(s)`,
    );
    assert(
      result.finishReason === "content-filter",
      `the turn did not keep the content filter: ${String(result.finishReason)}`,
    );
    assert(
      (result.structuredData as { city?: string } | undefined)?.city !==
        "Paris",
      "the filtered turn published an object a re-ask made",
    );
  } finally {
    await server.close();
  }
});

await test("generate() middleware: a provider content filter beside a tool call runs no tool, though a wrapGenerate passes the reply through", async () => {
  // Head-only: the native loop being recorded has no step middleware adapter.
  headOnly();
  const counted = countingAdd();
  const { result } = await generateThroughWrap(
    async ({ doGenerate }) => doGenerate(),
    { tools: { add: counted.add } },
    [
      chatCompletion({
        content: null,
        finishReason: "content_filter",
        toolCalls: [
          {
            id: "f1",
            type: "function",
            function: { name: "add", arguments: '{"a":2,"b":3}' },
          },
        ],
      }),
    ],
  );
  assert(
    counted.runs() === 0,
    `a tool ran beside the provider's content filter: ${counted.runs()}`,
  );
  assert(
    result.finishReason === "content-filter",
    `the turn did not end on the content filter: ${String(result.finishReason)}`,
  );
});

await test("stream(): a request a wrapStream makes through doGenerate is billed to the turn", async () => {
  // Head-only: the native loop being recorded has no such step adapter.
  headOnly();
  const inspector = {
    specificationVersion: "v3" as const,
    metadata: { id: "inspect-usage", name: "Inspect usage" },
    wrapStream: async ({
      doGenerate,
    }: {
      doGenerate: () => Promise<unknown>;
    }) => {
      await doGenerate();
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "r" });
            controller.enqueue({ type: "text-delta", id: "r", delta: "OK" });
            controller.enqueue({ type: "text-end", id: "r" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop" },
              usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } },
            });
            controller.close();
          },
        }),
      };
    },
  };
  const server = await startScriptedChatServer([
    {
      ...chatCompletion({ content: "inspected" }),
      usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
    },
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "go" },
      middleware: {
        middleware: [inspector],
        enabledMiddleware: ["inspect-usage"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    assert((await streamText(result)).includes("OK"), "no replacement text");
    assert(server.requestCount() === 1, "precondition: no inspection request");
    const usage = (await Promise.resolve(result.analytics))?.tokenUsage;
    assert(
      usage?.input === 11 && usage?.output === 4,
      `the inspection request's tokens were not billed`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(), providerFallback: a model-only answer stays on the provider a ModelPool dispatched to", async () => {
  // Head-only: at the merge base stream() did not retry this failure.
  headOnly();
  const server = await startScriptedChatServer([
    modelNotFound("pool-member-model"),
    chatCompletion({ content: "from the pool member's provider" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
      modelPool: {
        members: [
          { provider: "openai-compatible", model: "pool-member-model" },
        ],
        strategy: "priority",
        cooldownMs: 0,
      },
      providerFallback: async () => ({ model: "chosen-model" }),
    } as unknown as ConstructorParameters<typeof NeuroLink>[0]).stream({
      // The request names another provider; the pool serves its own member.
      provider: "openai",
      input: { text: "ping" },
      disableInternalFallback: true,
      disableTools: true,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(
      JSON.stringify(requestedModels(server)) ===
        JSON.stringify(["pool-member-model", "chosen-model"]),
      `the retry left the pool member's provider: ${requestedModels(server).join(",")}`,
    );
    assert(text.includes("from the pool member's provider"), "no retry answer");
  } finally {
    await server.close();
  }
});

await test("stream(), providerFallback: a provider-only answer does not carry the failed ModelPool member's model to the new provider", async () => {
  // Head-only: at the merge base this failure was not retried on stream().
  headOnly();
  const member = await startScriptedChatServer([
    modelNotFound("pool-member-model"),
  ]);
  const replacement = await startScriptedChatServer([
    chatCompletion({ content: "from the replacement" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: member.baseURL },
        openai: { apiKey: "mock", baseURL: replacement.baseURL },
      },
      modelPool: {
        members: [
          { provider: "openai-compatible", model: "pool-member-model" },
        ],
        strategy: "priority",
        cooldownMs: 0,
      },
      providerFallback: async () => ({ provider: "openai" }),
    } as unknown as ConstructorParameters<typeof NeuroLink>[0]);
    const options = {
      provider: "openai-compatible",
      input: { text: "ping" },
      disableInternalFallback: true,
      disableTools: true,
    };
    const text = await streamText(
      await sdk.stream(
        options as unknown as Parameters<NeuroLink["stream"]>[0],
      ),
    );
    assert(
      JSON.stringify(requestedModels(member)) ===
        JSON.stringify(["pool-member-model"]),
      `precondition: the failed request did not use the pool member: ${requestedModels(member).join(",")}`,
    );
    assert(
      replacement.requestCount() === 1 &&
        !requestedModels(replacement).includes("pool-member-model"),
      `the replacement provider was sent the failed member's model: ${requestedModels(replacement).join(",")} (${replacement.requestCount()} request(s))`,
    );
    assert(text.includes("from the replacement"), "no replacement answer");
  } finally {
    await member.close();
    await replacement.close();
  }
});

await test("a gateway's negative prompt_tokens gives generate() middleware no negative cache-read count", async () => {
  // Head-only: the native loop being recorded read the counts as sent.
  headOnly();
  let seen: { cacheRead?: number; total?: number } | undefined;
  await generateThroughWrap(
    async ({ doGenerate }) => {
      const reply = await doGenerate();
      seen = (
        reply as {
          usage?: { inputTokens?: { cacheRead?: number; total?: number } };
        }
      ).usage?.inputTokens;
      return reply;
    },
    { disableTools: true },
    [
      {
        ...chatCompletion({ content: "ok" }),
        usage: {
          prompt_tokens: -1,
          completion_tokens: 1,
          total_tokens: 0,
          prompt_tokens_details: { cached_tokens: 5 },
        },
      },
    ],
  );
  assert(seen !== undefined, "precondition: the middleware saw no usage");
  assert(
    (seen?.cacheRead ?? 0) >= 0,
    `the middleware was handed a negative cache-read count: ${String(seen?.cacheRead)}`,
  );
});

await test("generate() middleware: a tool output with shared children is scanned once per node, not once per path", async () => {
  // Head-only: the native loop being recorded passes no copy to middleware.
  // 26 Maps, each holding the next twice: 2^26 paths, 26 nodes. The wire text
  // of a Map is `{}`, so only the scan itself tells this graph apart.
  headOnly();
  let node: Map<string, unknown> = new Map();
  for (let level = 0; level < 26; level++) {
    node = new Map([
      ["a", node],
      ["b", node],
    ]);
  }
  const probe = tool({
    description: "Returns a graph that shares its children.",
    inputSchema: z.object({}),
    execute: async () => node,
  });
  // The scan only happens if the second step's prompt carries the graph.
  let graphReachedMiddleware = false;
  const startedAt = Date.now();
  await generateThroughWrap(
    async ({ doGenerate, params }) => {
      const parts = (
        (params.prompt as Array<{ content?: unknown }> | undefined) ?? []
      ).flatMap((message) =>
        Array.isArray(message.content) ? message.content : [],
      ) as Array<{ type?: string; toolCallId?: string; output?: unknown }>;
      const g1 = parts.find(
        (part) => part.type === "tool-result" && part.toolCallId === "g1",
      )?.output;
      // The Map itself, with its two entries still sharing one child.
      if (
        g1 instanceof Map &&
        g1.get("a") instanceof Map &&
        g1.get("a") === g1.get("b")
      ) {
        graphReachedMiddleware = true;
      }
      return doGenerate();
    },
    { tools: { probe } },
    [
      chatCompletion({
        content: null,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "g1",
            type: "function",
            function: { name: "probe", arguments: "{}" },
          },
        ],
      }),
      chatCompletion({ content: "done" }),
    ],
  );
  const elapsed = Date.now() - startedAt;
  assert(
    graphReachedMiddleware,
    "precondition: the second step's prompt did not carry the shared-child graph",
  );
  assert(
    elapsed < 20_000,
    `the scan of a shared-child graph took ${elapsed} ms`,
  );
});

await test("stream(): a forced choice on a tool whose name is not wire-safe is sent under its wire name", async () => {
  // Head-only: at the merge base stream() did not force a tool at all.
  // Passes on the previous head too: the step loop now translates the choice
  // with the final name map (so a tool discovery adds mid-turn under a name
  // another tool's wire name already holds is not confused with it), and this
  // guards the translation for the names the turn starts with. The hydration
  // case itself needs search_tools, which this suite cannot reach.
  headOnly();
  const server = await startScriptedChatServer([
    chatCompletion({ content: "done" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "go" },
      tools: {
        "a b": tool({
          description: "A tool whose name is not wire-safe.",
          inputSchema: z.object({}),
          execute: async () => "ok",
        }),
      },
      toolChoice: { type: "tool", toolName: "a b" },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const body = JSON.parse(server.getAllRequestBodies()[0]) as {
      tools?: Array<{ function: { name: string } }>;
      tool_choice?: { function?: { name?: string } };
    };
    assert(
      body.tools?.some((t) => t.function.name === "a_b") === true,
      "precondition: the tool was not declared as a_b",
    );
    assert(
      body.tool_choice?.function?.name === "a_b",
      `the forced choice named ${String(body.tool_choice?.function?.name)}`,
    );
  } finally {
    await server.close();
  }
});

await test("stream(), providerFallback: a replacement that fails to start still delivers the primary's no-output diagnostic first", async () => {
  // Head-only: at the merge base stream() did not retry this failure.
  headOnly();
  const server = await startScriptedStreamingChatServer([modelNotFound("m0")]);
  let fallbackCalls = 0;
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: "m0",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "ping" },
      // A provider that does not exist: the replacement cannot even start.
      providerFallback: async () => {
        fallbackCalls++;
        return { provider: "no-such-provider" };
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const chunks: unknown[] = [];
    let rejection: unknown;
    try {
      for await (const chunk of result.stream) {
        chunks.push(chunk);
      }
    } catch (error) {
      rejection = error;
    }
    assert(
      fallbackCalls === 1 &&
        rejection instanceof Error &&
        rejection.message.includes("no-such-provider"),
      "precondition: the turn did not end with the replacement's own setup error",
    );
    assert(
      chunks.some(
        (chunk) =>
          (chunk as { metadata?: { noOutput?: boolean } })?.metadata
            ?.noOutput === true,
      ),
      "the primary's no-output diagnostic never reached the caller",
    );
  } finally {
    await server.close();
  }
});

const rejectsResponseFormat: ScriptedReply = {
  status: 400,
  body: {
    error: {
      message: "This model does not support the response_format parameter",
      type: "invalid_request_error",
    },
  },
};

for (const propagated of ["first", "second"] as const) {
  await test(`stream({ schema }): the resend follows the ${propagated} of two inner rejections when that error is propagated`, async () => {
    headOnly();
    let first = true;
    const errors: unknown[] = [];
    const server = await startScriptedStreamingChatServer([
      rejectsResponseFormat,
      rejectsResponseFormat,
      chatCompletion({ content: '{"city":"Paris"}' }),
    ]);
    try {
      const inspect: NeuroLinkMiddleware = {
        specificationVersion: "v3",
        metadata: { id: "choose-rejection", name: "Choose a rejection" },
        wrapStream: async ({ doStream, params }) => {
          if (!first) {
            return doStream();
          }
          first = false;
          // doStream returns a stream before the provider settles.
          const readRejection = async () => {
            const inner = await doStream();
            try {
              await inner.stream.pipeTo(new WritableStream());
            } catch (error) {
              errors.push(error);
              return;
            }
            throw new Error("an inner stream unexpectedly completed");
          };
          await readRejection();
          params.prompt.push({
            role: "user",
            content: [{ type: "text", text: "SECOND-REJECTION-ONLY" }],
          });
          await readRejection();
          throw errors[propagated === "first" ? 0 : 1];
        },
      };
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
      }).stream({
        provider: "openai",
        model: `scripted-model-schema-failure-record-${propagated}`,
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "ORIGINAL-QUESTION name the capital of France" },
        schema: CITY,
        middleware: {
          middleware: [inspect],
          enabledMiddleware: ["choose-rejection"],
        },
      });
      await streamText(result);
      const bodies = server.getAllRequestBodies().map(
        (body) =>
          JSON.parse(body) as {
            messages: Array<{ role: string; content: unknown }>;
            response_format?: unknown;
          },
      );
      assert(
        errors.length === 2 &&
          errors[0] !== errors[1] &&
          bodies.length === 3 &&
          bodies[0].response_format !== undefined &&
          bodies[1].response_format !== undefined &&
          bodies[2].response_format === undefined,
        "the fixture did not reach a resend after two distinct inner rejections",
      );
      const users = (index: number) =>
        JSON.stringify(
          bodies[index].messages.filter((message) => message.role === "user"),
        );
      assert(
        users(0).includes("ORIGINAL-QUESTION") &&
          !users(0).includes("SECOND-REJECTION-ONLY") &&
          users(1).includes("SECOND-REJECTION-ONLY"),
        "the rejected inner requests did not carry distinct user messages",
      );
      assert(
        bodies[2].messages.some(
          (m) =>
            m.role === "system" &&
            JSON.stringify(m.content).includes('\\"city\\"'),
        ),
        "the schema resend carries no schema instruction",
      );
      assert(
        users(2) === users(propagated === "first" ? 0 : 1),
        "the schema resend used the wrong inner request's prompt",
      );
    } finally {
      await server.close();
    }
  });
}

/** Whether a rejection is the caller's abort reason, or an error that carries it. */
function endedWith(error: unknown, reason: Error): boolean {
  return (
    error === reason ||
    (error as Error)?.cause === reason ||
    String((error as Error)?.message).includes(reason.message)
  );
}

/** A schema whose validate() cancels the caller as it accepts a city object. */
function cancellingSchema(controller: AbortController, reason: Error) {
  return {
    _type: undefined as unknown,
    jsonSchema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
    validate: (value: unknown) => {
      if (typeof value === "object" && value !== null && "city" in value) {
        controller.abort(reason);
        return { success: true as const, value };
      }
      return { success: false as const, error: new Error("not a city") };
    },
  };
}

await test("stream({ schema }): a validate() that cancels the caller as it accepts the streamed answer ends the turn as a cancel", async () => {
  // Head-only: stream() recovery on the Chat Completions engine is new in this PR.
  headOnly();
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      abortSignal: controller.signal,
      input: { text: "name a city" },
      schema: cancellingSchema(controller, reason),
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    let rejection: unknown;
    try {
      await streamText(result);
    } catch (error) {
      rejection = error;
    }
    assert(controller.signal.aborted, "precondition: validate never ran");
    assert(
      endedWith(rejection, reason),
      "the stream did not end with the caller's abort reason",
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a validate() that cancels the caller as it accepts the formatter's schema-in-prompt reply ends the turn as a cancel", async () => {
  // Head-only: the generate formatter on the Chat Completions engine is new in this PR.
  headOnly();
  const counted = countingAdd();
  const server = await startScriptedChatServer([
    addCall("v1"),
    chatCompletion({ content: "Paris is the capital." }),
    rejectsResponseFormat,
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    let rejection: unknown;
    let result: Awaited<ReturnType<NeuroLink["generate"]>> | undefined;
    try {
      result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).generate({
        provider: "openai-compatible",
        model: MODEL,
        disableInternalFallback: true,
        abortSignal: controller.signal,
        input: { text: "add 2 and 3, then name the capital of France" },
        tools: { add: counted.add },
        schema: cancellingSchema(controller, reason),
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch (error) {
      rejection = error;
    }
    assert(
      controller.signal.aborted && server.requestCount() === 4,
      `precondition: the formatter's schema-in-prompt reply was not validated (${server.requestCount()} request(s))`,
    );
    assert(
      result === undefined && endedWith(rejection, reason),
      "generate() did not end with the caller's abort reason",
    );
    // The reply that cancelled answered the schema-in-prompt resend.
    const sent = server.getAllRequestBodies().map(
      (body) =>
        JSON.parse(body) as {
          response_format?: unknown;
          messages?: Array<{ role?: string; content?: unknown }>;
        },
    );
    assert(
      sent[2]?.response_format !== undefined &&
        sent[3]?.response_format === undefined &&
        (sent[3]?.messages ?? []).some(
          (m) => m.role === "system" && String(m.content).includes("city"),
        ),
      "request four was not the schema-in-prompt resend of the rejected format",
    );
  } finally {
    await server.close();
  }
});

await test("stream(): a wrapStream's awaited doGenerate() is part of the turn's usage", async () => {
  // Head-only: the native loop being recorded passes no wrapper this request.
  headOnly();
  const reply = (prompt: number, completion: number, content: string) => ({
    ...chatCompletion({ content }),
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    },
  });
  const server = await startScriptedChatServer([
    reply(5, 1, "auxiliary"),
    reply(10, 2, "the answer"),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).stream({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "go" },
      middleware: {
        middleware: [
          {
            specificationVersion: "v3" as const,
            metadata: { id: "aux-usage", name: "Aux usage" },
            wrapStream: async ({
              doGenerate,
              doStream,
            }: {
              doGenerate: () => Promise<unknown>;
              doStream: () => Promise<unknown>;
            }) => {
              await doGenerate();
              return doStream();
            },
          },
        ],
        enabledMiddleware: ["aux-usage"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    const usage = (await Promise.resolve(result.analytics))?.tokenUsage;
    assert(server.requestCount() === 2, "precondition: two requests expected");
    assert(
      usage?.input === 15 && usage?.output === 3,
      `the turn reported ${usage?.input} input / ${usage?.output} output tokens, not 15 / 3`,
    );
  } finally {
    await server.close();
  }
});

await test("generate(): a reply the provider filtered runs none of the tool calls it carries", async () => {
  // Head-only: the shared loop on the Chat Completions engine is new in this PR.
  headOnly();
  const counted = countingAdd();
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "content_filter",
      toolCalls: [
        {
          id: "filtered",
          type: "function",
          function: { name: "add", arguments: '{"a":2,"b":3}' },
        },
      ],
    }),
    chatCompletion({ content: "should not be asked" }),
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    }).generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "add 2 and 3" },
      tools: { add: counted.add },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(server.requestCount() >= 1, "precondition: no request was sent");
    assert(counted.runs() === 0, `the filtered call ran ${counted.runs()}x`);
  } finally {
    await server.close();
  }
});

await test("stream(), modelChain: an iteration retry the chain chose is dispatched as chosen, not handed back to a ModelPool in cooldown", async () => {
  // Head-only: at the merge base stream() did not retry this failure.
  headOnly();
  const server = await startScriptedChatServer([
    modelNotFound("pool-member-model"),
    chatCompletion({ content: "from the chain" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
      modelPool: {
        members: [
          { provider: "openai-compatible", model: "pool-member-model" },
        ],
        strategy: "priority",
        cooldownMs: 60_000,
      },
    } as unknown as ConstructorParameters<typeof NeuroLink>[0]).stream({
      provider: "openai-compatible",
      input: { text: "ping" },
      modelChain: ["chain-model"],
      disableInternalFallback: true,
      disableTools: true,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(
      JSON.stringify(requestedModels(server)) ===
        JSON.stringify(["pool-member-model", "chain-model"]),
      `the chain's model was not dispatched as chosen: ${requestedModels(server).join(",")}`,
    );
    assert(text.includes("from the chain"), "the retry delivered no answer");
  } finally {
    await server.close();
  }
});

await test("stream(): a capped tool-only turn's text fallback does not let a wrapStream run a host tool again", async () => {
  // Head-only: the restart guard is new in this PR.
  headOnly();
  let hostRuns = 0;
  const server = await startScriptedChatServer([
    addCall("cap"),
    chatCompletion({ content: "fallback answer" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    sdk.registerTool("host_probe", {
      name: "host_probe",
      description: "Counts its runs.",
      inputSchema: z.object({ n: z.number() }),
      execute: async () => {
        hostRuns++;
        return "ran";
      },
    } as unknown as Parameters<NeuroLink["registerTool"]>[1]);
    let calls = 0;
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: MODEL,
      maxSteps: 1,
      // The replacement is the scripted server, not whatever the router picks.
      fallbackProvider: "openai-compatible",
      fallbackModel: MODEL,
      input: { text: "add" },
      tools: { add: countingAdd().add },
      middleware: {
        middleware: [
          {
            specificationVersion: "v3" as const,
            metadata: { id: "host-tool", name: "Host tool" },
            wrapStream: async ({ doStream }: { doStream: () => unknown }) => {
              await sdk.executeTool("host_probe", { n: ++calls });
              return doStream();
            },
          },
        ],
        enabledMiddleware: ["host-tool"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    try {
      await streamText(result);
    } catch {
      // The refused tool may end the fallback turn; what matters is below.
    }
    assert(
      calls >= 1 && hostRuns >= 1,
      "precondition: the middleware's tool never ran for the primary",
    );
    // The replacement's wrapper reached its own executeTool() call, and only
    // the primary's call ran: a refused start, not a fallback that never ran.
    assert(calls >= 2, `the replacement never ran its wrapper (${calls})`);
    assert(hostRuns === 1, `the host tool ran ${hostRuns} times`);
  } finally {
    await server.close();
  }
});

await test("stream(), modelChain: a model-only iteration retry stays on the provider the failed ModelPool member was dispatched to", async () => {
  // Head-only: at the merge base stream() did not retry this failure.
  headOnly();
  const server = await startScriptedChatServer([
    modelNotFound("pool-member-model"),
    chatCompletion({ content: "from the chain" }),
  ]);
  // The provider the request names: a retry sent there would answer, wrongly.
  const requested = await startScriptedChatServer([
    chatCompletion({ content: "from the requested provider" }),
  ]);
  try {
    const result = await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        openai: { apiKey: "mock", baseURL: requested.baseURL },
      },
      modelPool: {
        members: [
          { provider: "openai-compatible", model: "pool-member-model" },
        ],
        strategy: "priority",
        cooldownMs: 60_000,
      },
    } as unknown as ConstructorParameters<typeof NeuroLink>[0]).stream({
      // The request names another provider; the pool dispatches elsewhere.
      provider: "openai",
      input: { text: "ping" },
      modelChain: ["chain-model"],
      disableInternalFallback: true,
      disableTools: true,
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    const text = await streamText(result);
    assert(
      JSON.stringify(requestedModels(server)) ===
        JSON.stringify(["pool-member-model", "chain-model"]) &&
        requested.requestCount() === 0,
      `the chain's model did not go to the provider that failed: ${requestedModels(server).join(",")}, ${requested.requestCount()} request(s) to the requested provider`,
    );
    assert(text.includes("from the chain"), "the retry delivered no answer");
  } finally {
    await server.close();
    await requested.close();
  }
});

await test("stream(): a tool an onFinish callback runs counts, so the zero-output fallback does not start the turn again", async () => {
  // Head-only: the restart guard is new in this PR.
  headOnly();
  let hostRuns = 0;
  const server = await startScriptedChatServer([
    chatCompletion({ content: "" }),
    chatCompletion({ content: "fallback answer" }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    sdk.registerTool("host_probe", {
      name: "host_probe",
      description: "Counts its runs.",
      inputSchema: z.object({ n: z.number() }),
      execute: async () => {
        hostRuns++;
        return "ran";
      },
    } as unknown as Parameters<NeuroLink["registerTool"]>[1]);
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: MODEL,
      fallbackProvider: "openai-compatible",
      fallbackModel: MODEL,
      disableTools: true,
      input: { text: "say nothing" },
      onFinish: async () => {
        await sdk.executeTool("host_probe", { n: 1 });
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    try {
      await streamText(result);
    } catch {
      // What matters is how often the callback's tool ran.
    }
    assert(hostRuns >= 1, "precondition: the callback's tool never ran");
    assert(
      hostRuns === 1 && server.requestCount() === 1,
      `the callback's tool ran ${hostRuns} times over ${server.requestCount()} request(s)`,
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a middleware that adds a tool on every call adds it once to the resend", async () => {
  headOnly();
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
  const handedTools: string[][] = [];
  const addsEveryCall = {
    specificationVersion: "v3" as const,
    metadata: { id: "adds-every-call", name: "Adds a tool on every call" },
    transformParams: async ({
      params,
    }: {
      params: Record<string, unknown>;
    }) => {
      const tools = (params.tools as Array<{ name: string }> | undefined) ?? [];
      handedTools.push(tools.map((tool) => tool.name));
      return {
        ...params,
        tools: [...tools, lookup],
      } as never;
    },
  };
  const server = await startScriptedChatServer([
    rejectsResponseFormat,
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    await new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    }).generate({
      provider: "openai",
      model: "scripted-model-schema-tools-added",
      disableInternalFallback: true,
      input: { text: "name the capital of France" },
      tools: { add: countingAdd().add },
      schema: CITY,
      middleware: {
        middleware: [addsEveryCall],
        enabledMiddleware: ["adds-every-call"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const requests = server.getAllRequestBodies().map(
      (body) =>
        JSON.parse(body) as {
          messages: Array<{ role: string; content: unknown }>;
          response_format?: unknown;
          tools?: Array<{ function?: { name?: string } }>;
        },
    );
    const declared = (index: number): string[] =>
      (requests[index]?.tools ?? []).map((t) => t.function?.name ?? "").sort();
    const lookups = (index: number): number =>
      declared(index).filter((name) => name === "lookup").length;
    assert(
      handedTools.length === 2 &&
        requests.length === 2 &&
        requests[0]?.response_format !== undefined &&
        requests[1]?.response_format === undefined &&
        declared(0).includes("add") &&
        lookups(0) === 1,
      `precondition: the fixture did not reach a schema resend through the middleware (${handedTools.length} call(s), ${requests.length} request(s), ${lookups(0)} added)`,
    );
    assert(
      handedTools.every(
        (names) =>
          names.includes("add") &&
          !names.includes("lookup") &&
          names.join(",") === (handedTools[0] ?? []).join(","),
      ),
      "the middleware was not handed the loop's own tools, without the added one, on both calls",
    );
    assert(
      requests[1].messages.some(
        (m) =>
          m.role === "system" &&
          JSON.stringify(m.content).includes('\\"city\\"'),
      ),
      "the schema resend carries no schema instruction",
    );
    assert(
      lookups(1) === 1 && declared(1).join(",") === declared(0).join(","),
      "the schema resend did not declare the same tools as the rejected request, the added one once",
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a rejected response_format after a registered tool ran resends without the tools", async () => {
  // Head-only: schema recovery on the Chat Completions engine is new in this PR.
  headOnly();
  let hostRuns = 0;
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "h1",
          type: "function",
          function: { name: "host_probe", arguments: '{"n":1}' },
        },
      ],
    }),
    rejectsResponseFormat,
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    });
    sdk.registerTool("host_probe", {
      name: "host_probe",
      description: "Counts its runs.",
      inputSchema: z.object({ n: z.number() }),
      execute: async () => {
        hostRuns++;
        return "ran";
      },
    } as unknown as Parameters<NeuroLink["registerTool"]>[1]);
    await sdk.generate({
      provider: "openai",
      model: "gpt-4o-mini",
      disableInternalFallback: true,
      input: { text: "probe, then name the capital of France" },
      schema: z.object({ city: z.string() }),
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server
      .getAllRequestBodies()
      .map(
        (body) =>
          JSON.parse(body) as { tools?: unknown[]; response_format?: unknown },
      );
    assert(
      hostRuns === 1 &&
        bodies.length === 3 &&
        bodies[1]?.response_format !== undefined,
      `precondition: the tool ran ${hostRuns}x over ${bodies.length} request(s)`,
    );
    assert(
      bodies[2]?.tools === undefined || bodies[2].tools.length === 0,
      "the resend after the rejected format still declared tools",
    );
    assert(
      bodies[2]?.response_format === undefined,
      "the resend after the rejected format repeated response_format",
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a tool-free schema re-ask after a tool ran refuses a tool its middleware starts", async () => {
  // Head-only: schema recovery on the Chat Completions engine is new in this PR.
  headOnly();
  let hostRuns = 0;
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "h1",
          type: "function",
          function: { name: "host_probe", arguments: '{"n":1}' },
        },
      ],
    }),
    chatCompletion({ content: "not json" }),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: { openai: { apiKey: "mock", baseURL: server.baseURL } },
    });
    sdk.registerTool("host_probe", {
      name: "host_probe",
      description: "Counts its runs.",
      inputSchema: z.object({ n: z.number() }),
      execute: async () => {
        hostRuns++;
        return "ran";
      },
    } as unknown as Parameters<NeuroLink["registerTool"]>[1]);
    // Starts a host tool before the request that declares no tools (the re-ask).
    let attempts = 0;
    const startsATool = {
      specificationVersion: "v3" as const,
      metadata: { id: "starts-a-tool", name: "Starts a tool" },
      wrapGenerate: async ({
        doGenerate,
        params,
      }: {
        doGenerate: () => Promise<Record<string, unknown>>;
        params: { tools?: unknown[] };
      }) => {
        if ((params.tools ?? []).length === 0) {
          attempts++;
          await sdk.executeTool("host_probe", { n: 2 }).catch(() => undefined);
        }
        return doGenerate();
      },
    };
    // Not caught: the refusal is the middleware's to swallow, and the
    // recovery after it must still complete.
    const result = await sdk.generate({
      provider: "openai",
      model: "gpt-4o-mini",
      disableInternalFallback: true,
      input: { text: "probe, then name the capital of France" },
      schema: z.object({ city: z.string() }),
      middleware: {
        middleware: [startsATool],
        enabledMiddleware: ["starts-a-tool"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      server.getAllRequestBodies().length >= 2,
      "precondition: the turn never reached the schema re-ask",
    );
    assert(
      attempts === 1,
      `precondition: the middleware attempted the tool ${attempts} time(s), not once`,
    );
    assert(
      hostRuns === 1,
      `the host tool ran ${hostRuns} times (the model's own call is the only one allowed)`,
    );
    assert(
      (result.structuredData as { city?: string } | undefined)?.city ===
        "Paris",
      "schema recovery did not complete after the refused tool start",
    );
  } finally {
    await server.close();
  }
});

await test("generate({ schema }): a re-ask after a provider that suppresses response_format with tools refuses a tool its middleware starts", async () => {
  // Head-only: schema recovery on the Chat Completions engine is new in this PR.
  headOnly();
  let hostRuns = 0;
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "h1",
          type: "function",
          function: { name: "host_probe", arguments: '{"n":1}' },
        },
      ],
    }),
    chatCompletion({ content: "not json" }),
    chatCompletion({ content: "still not json" }),
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    sdk.registerTool("host_probe", {
      name: "host_probe",
      description: "Counts its runs.",
      inputSchema: z.object({ n: z.number() }),
      execute: async () => {
        hostRuns++;
        return "ran";
      },
    } as unknown as Parameters<NeuroLink["registerTool"]>[1]);
    // Starts a host tool before the request that declares no tools (the re-ask).
    let attempts = 0;
    const startsATool = {
      specificationVersion: "v3" as const,
      metadata: { id: "starts-a-tool", name: "Starts a tool" },
      wrapGenerate: async ({
        doGenerate,
        params,
      }: {
        doGenerate: () => Promise<Record<string, unknown>>;
        params: { tools?: unknown[] };
      }) => {
        if ((params.tools ?? []).length === 0) {
          attempts++;
          await sdk.executeTool("host_probe", { n: 2 }).catch(() => undefined);
        }
        return doGenerate();
      },
    };
    // Not caught: the refusal is the middleware's to swallow, and the
    // recovery after it must still complete.
    const result = await sdk.generate({
      provider: "openai-compatible",
      model: MODEL,
      disableInternalFallback: true,
      input: { text: "probe, then name the capital of France" },
      schema: z.object({ city: z.string() }),
      middleware: {
        middleware: [startsATool],
        enabledMiddleware: ["starts-a-tool"],
      },
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    assert(
      server.getAllRequestBodies().length >= 2,
      "precondition: the turn never reached the schema re-ask",
    );
    assert(
      attempts >= 1,
      "precondition: the middleware never attempted the tool on a tool-free re-ask",
    );
    assert(
      hostRuns === 1,
      `the host tool ran ${hostRuns} times (the model's own call is the only one allowed)`,
    );
    assert(
      (result.structuredData as { city?: string } | undefined)?.city ===
        "Paris",
      "schema recovery did not complete after the refused tool start",
    );
  } finally {
    await server.close();
  }
});

for (const shape of ["a plain object", "a class instance"] as const) {
  await test(`generate(): ${shape} tool output that would cost more than a bounded serialisation keeps its recorded text`, async () => {
    // Head-only: the native loop being recorded passes no copy to middleware.
    headOnly();
    // 19 levels of plain objects, each holding the next twice: 2^19 paths for
    // JSON.stringify, 19 nodes for a scan that visits each node once.
    let node: Record<string, unknown> = { leaf: 1 };
    for (let level = 0; level < 19; level++) {
      node = { a: node, b: node };
    }
    const probe = tool({
      description: "Returns text beside shared metadata.",
      inputSchema: z.object({}),
      execute: async () => {
        if (shape === "a plain object") {
          return { type: "text", value: "ok", meta: node };
        }
        class TextOutput {
          type = "text";
          value = "ok";
          meta = node;
        }
        return new TextOutput();
      },
    });
    let seen: unknown;
    const startedAt = Date.now();
    await generateThroughWrap(
      async ({ doGenerate, params }) => {
        const parts = (
          (params.prompt as Array<{ content?: unknown }> | undefined) ?? []
        ).flatMap((message) =>
          Array.isArray(message.content) ? message.content : [],
        ) as Array<{ type?: string; toolCallId?: string; output?: unknown }>;
        seen ??= parts.find(
          (part) => part.type === "tool-result" && part.toolCallId === "m1",
        )?.output;
        return doGenerate();
      },
      { tools: { probe } },
      [
        chatCompletion({
          content: null,
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "m1",
              type: "function",
              function: { name: "probe", arguments: "{}" },
            },
          ],
        }),
        chatCompletion({ content: "done" }),
      ],
    );
    const elapsed = Date.now() - startedAt;
    assert(
      seen !== undefined,
      "precondition: no tool result reached the middleware",
    );
    assert(
      (seen as { meta?: unknown }).meta === undefined,
      "the middleware was handed a copy whose serialisation grows with its paths",
    );
    assert(
      (seen as { type?: unknown }).type === "text" &&
        (seen as { value?: unknown }).value === "ok",
      "the middleware was not handed the recorded text result",
    );
    assert(elapsed < 20_000, `the turn took ${elapsed} ms`);
  });
}

// The answer may forward the auxiliary usage object, spread it (its token-count
// objects stay the same objects), or zero its totals. A deep copy is not on the
// list: it cannot be told from another request that reports the same counts.
for (const spelling of ["forwarded", "spread", "zeroed"] as const) {
  await test(`stream(): a wrapStream that answers with its own doGenerate's usage (${spelling}) is billed for that request once`, async () => {
    // Head-only: the native loop being recorded passes no wrapper this request.
    headOnly();
    const server = await startScriptedChatServer([
      {
        ...chatCompletion({ content: "inspected" }),
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      },
    ]);
    try {
      const result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).stream({
        provider: "openai-compatible",
        model: MODEL,
        disableInternalFallback: true,
        disableTools: true,
        input: { text: "go" },
        middleware: {
          middleware: [
            {
              specificationVersion: "v3" as const,
              metadata: { id: "answer-from-aux", name: "Answer from aux" },
              wrapStream: async ({
                doGenerate,
              }: {
                doGenerate: () => Promise<{ usage: unknown }>;
              }) => {
                const aux = await doGenerate();
                return {
                  stream: new ReadableStream({
                    start(controller) {
                      controller.enqueue({ type: "text-start", id: "r" });
                      controller.enqueue({
                        type: "text-delta",
                        id: "r",
                        delta: "OK",
                      });
                      controller.enqueue({ type: "text-end", id: "r" });
                      controller.enqueue({
                        type: "finish",
                        finishReason: { unified: "stop" },
                        usage:
                          spelling === "forwarded"
                            ? aux.usage
                            : spelling === "spread"
                              ? { ...(aux.usage as object) }
                              : {
                                  inputTokens: { total: 0 },
                                  outputTokens: { total: 0 },
                                },
                      });
                      controller.close();
                    },
                  }),
                };
              },
            },
          ],
          enabledMiddleware: ["answer-from-aux"],
        },
      } as unknown as Parameters<NeuroLink["stream"]>[0]);
      await streamText(result);
      const usage = (await Promise.resolve(result.analytics))?.tokenUsage;
      assert(server.requestCount() === 1, "precondition: one request expected");
      assert(
        usage?.input === 5 && usage?.output === 1,
        `the turn reported ${usage?.input} input / ${usage?.output} output tokens, not 5 / 1`,
      );
    } finally {
      await server.close();
    }
  });
}

await test("generate({ schema }): a validate() that cancels the caller as it accepts the first reply ends the turn as a cancel", async () => {
  // Head-only: the generate wire on the Chat Completions engine is new in this PR.
  headOnly();
  const server = await startScriptedChatServer([
    chatCompletion({ content: '{"city":"Paris"}' }),
  ]);
  try {
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    let rejection: unknown;
    let result: Awaited<ReturnType<NeuroLink["generate"]>> | undefined;
    try {
      result = await new NeuroLink({
        conversationMemory: { enabled: false },
        credentials: {
          openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
        },
      }).generate({
        provider: "openai-compatible",
        model: MODEL,
        disableInternalFallback: true,
        disableTools: true,
        abortSignal: controller.signal,
        input: { text: "name a city" },
        schema: cancellingSchema(controller, reason),
      } as unknown as Parameters<NeuroLink["generate"]>[0]);
    } catch (error) {
      rejection = error;
    }
    assert(controller.signal.aborted, "precondition: validate never ran");
    assert(
      result === undefined && endedWith(rejection, reason),
      "generate() resolved with the answer a cancelling validator accepted",
    );
  } finally {
    await server.close();
  }
});

await test("stream(), modelChain: a tool call that was only rejected does not hold the chain", async () => {
  // Head-only: at the merge base stream() did not retry this failure (a fix in this PR), so recording skips it.
  headOnly();
  // Step 1 calls an unregistered tool (no executor starts, no text); step 2's
  // model is missing. No tool ran, so the next chain model may answer.
  const server = await startScriptedStreamingChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "r1",
          type: "function",
          function: { name: "unregistered_tool", arguments: "{}" },
        },
      ],
    }),
    modelNotFound("rejected-first"),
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
      model: "rejected-first",
      modelChain: ["rejected-first", "rejected-second"],
      disableInternalFallback: true,
      input: { text: "ping" },
      tools: { add },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    assert(
      (await streamText(result)) === "pong",
      "the chain's next model did not answer",
    );
    // The unregistered call was answered with a rejection, not dropped.
    const second = JSON.parse(server.getAllRequestBodies()[1] ?? "{}") as {
      messages?: Array<{
        role?: string;
        tool_call_id?: string;
        content?: unknown;
      }>;
    };
    assert(
      (second.messages ?? []).some(
        (m) =>
          m.role === "tool" &&
          m.tool_call_id === "r1" &&
          String(m.content).includes("not registered"),
      ),
      "request two did not carry the unregistered call's rejection",
    );
    assert(
      JSON.stringify(requestedModels(server)) ===
        JSON.stringify(["rejected-first", "rejected-first", "rejected-second"]),
      "the requests did not walk the chain after the rejected-only tool call",
    );
  } finally {
    await server.close();
  }
});

await test("stream({ schema }): a middleware's own error worded like a format rejection is not resent as one", async () => {
  // Head-only: the stream engine's structured-output recovery is new in this PR.
  headOnly();
  // The formatter's wrapGenerate refuses a request that carries a response
  // format before anything is sent. Its message matches the provider-rejection
  // rule, but the provider rejected nothing: no second request may follow.
  const server = await startScriptedStreamingChatServer([
    chatCompletion({ content: "not json" }),
    chatCompletion({ content: '{"a":1}' }),
  ]);
  let refusedFormat = 0;
  const refuseFormat = {
    specificationVersion: "v3" as const,
    metadata: { id: "refuse-format", name: "Refuse format" },
    wrapGenerate: async ({
      doGenerate,
      params,
    }: {
      doGenerate: () => Promise<unknown>;
      params: { responseFormat?: unknown };
    }) => {
      if (params.responseFormat) {
        refusedFormat++;
        throw new Error(
          "invalid JSON schema for response_format: schema must have type 'object' (local check)",
        );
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
    const result = await sdk.stream({
      provider: "openai-compatible",
      model: "scripted-model-refuse-format",
      disableInternalFallback: true,
      disableTools: true,
      input: { text: "give a" },
      schema: z.object({ a: z.number() }),
      middleware: {
        middleware: [refuseFormat],
        enabledMiddleware: ["refuse-format"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    await streamText(result);
    assert(
      refusedFormat >= 1,
      "precondition: the formatter never reached the middleware's refusal",
    );
    assert(
      server.requestCount() === 1,
      `a request followed the middleware's own refusal: ${server.requestCount()} requests`,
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
  // Staged per process, and put in place only when the whole suite passed: a
  // request that failed before its native answer was saved would otherwise
  // replace the complete fixture with a partial one, and two recordings must
  // not share a staging file.
  const staged = `${GOLDEN_PATH}.${process.pid}.recording`;
  // The cases a recording skipped as head-only are part of the fixture, and a
  // change to that set is reviewed: a new case that failed while starting its
  // fixture, before it asked for a native answer, would otherwise be
  // indistinguishable from one that is head-only by design.
  const committedHeadOnly = ((
    JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>
  ).__headOnly ?? []) as string[];
  const headOnly = [...skippedInRecording].sort();
  const headOnlyChanged =
    JSON.stringify(headOnly) !== JSON.stringify([...committedHeadOnly].sort());
  golden.__headOnly = headOnly;
  writeFileSync(staged, `${JSON.stringify(golden, null, 2)}\n`);
  process.on("exit", (code) => {
    if (
      code === 0 &&
      headOnlyChanged &&
      process.env.RUN_CORE_GOLDEN_ACCEPT_HEAD_ONLY !== "1"
    ) {
      console.error(
        `RUN_CORE_GOLDEN=record refused: the head-only cases changed (now: ${headOnly.join(", ") || "none"}). Check that each failed by design, then record again with RUN_CORE_GOLDEN_ACCEPT_HEAD_ONLY=1`,
      );
      process.exitCode = 1;
    }
    // An answer the committed fixture holds and this run did not record means
    // a case failed before it saved it: the fixture would lose it.
    const lost = Object.keys(
      JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, unknown>,
    ).filter((key) => !(key in golden));
    if (code === 0 && lost.length > 0) {
      console.error(
        `RUN_CORE_GOLDEN=record refused: ${lost.length} native answers were not recorded (first: ${lost[0]}; cases skipped as head-only: ${skippedInRecording.join(", ") || "none"})`,
      );
      process.exitCode = 1;
    }
    if (
      code === 0 &&
      lost.length === 0 &&
      (!headOnlyChanged || process.env.RUN_CORE_GOLDEN_ACCEPT_HEAD_ONLY === "1")
    ) {
      renameSync(staged, GOLDEN_PATH);
    } else {
      // This run's own staging file only: another run's is its own.
      rmSync(staged, { force: true });
    }
  });
}
await runSuite();
