#!/usr/bin/env tsx
import "./helpers/credentialFreeEnv.js";

/**
 * Continuous Test Suite — agentic-loop engine primitives (Plan 08, rule 15
 * determinism exception).
 *
 * ALL-SRC module graph (rule 15): every import below resolves to
 * `../src/...`. This is the deliberate, documented exception to rule 15's
 * "one module graph per suite, end-to-end tests only" mandate. The modules
 * under test — `src/lib/core/streamChannel.ts`,
 * `src/lib/core/nativeToolFormat.ts`, `src/lib/core/loopEngine.ts`, and
 * `BaseProvider`'s default `executeStream` — have no exported surface at
 * all: none of them is reachable through package.json's `exports` map
 * (`.`, `./client`, `./types`, `./cli`, `./server`, `./browser`, ... — no
 * entry resolves into `src/lib/core/`). The Anthropic, Bedrock, AI Studio
 * and Vertex clients (`src/lib/providers/anthropic/client.ts`,
 * `amazonBedrock/client.ts`, `googleAiStudio/client.ts` and
 * `googleVertex/client.ts`) now run their turns on `runAgenticLoop`, so a
 * live call does reach the engine; a hand-written fake adapter is what gives
 * deterministic control of what this suite asserts. Concretely, it asserts
 * facts no live or mocked `generate()`/`stream()` call can be made to
 * produce on demand:
 *
 *   - `streamChannel`'s exact push/drain/close/error ordering, including
 *     producer-ahead-of-consumer and consumer-ahead-of-producer interleaving
 *     — an internal queue/backpressure contract, not an HTTP response shape.
 *   - `nativeToolFormat`'s two wire-format branches (`input_schema` vs.
 *     `functionDeclarations`) compared directly against each other for the
 *     same input tool set — a conversion-function contract, not something
 *     any single provider response exposes.
 *   - `loopEngine`'s per-step retry-call counts against a hand-written fake
 *     adapter, and — most importantly — `PostEmissionStepError`'s
 *     unwrap-in-both-directions behavior (a retryable error before any chunk
 *     is emitted DOES retry; the identical error after a chunk has already
 *     been pushed to the channel does NOT retry and surfaces the original,
 *     unwrapped error). A real provider only produces this sequence when a
 *     429 arrives after its first streamed chunk, which no live call can be
 *     made to do on demand; the fake adapter throws it deterministically.
 *   - `BaseProvider`'s default `executeStream`, which only exists for
 *     subclasses that implement the optional `doStream` hook (today
 *     `AmazonSageMakerProvider` is the one that does). `BaseProvider` is
 *     abstract and never constructed by callers, and a live call reaches the
 *     default only through a real SageMaker endpoint. This suite builds
 *     minimal fake subclasses so the contract is pinned deterministically.
 *
 * No API keys, no network, no LLM.
 *
 * Run: npx tsx test/continuous-test-suite-loop-engine.ts
 *      pnpm run test:loop-engine
 */

import { defineSuite, assert, assertEqual } from "./helpers/harness.js";
import { createStreamChannel } from "../src/lib/core/streamChannel.js";
import { toNativeToolDeclarations } from "../src/lib/core/nativeToolFormat.js";
import { runAgenticLoop } from "../src/lib/core/loopEngine.js";
import { BaseProvider } from "../src/lib/core/baseProvider.js";
import type { AIProviderName } from "../src/lib/constants/enums.js";
import type { StreamOptions } from "../src/lib/types/index.js";
import type {
  AgenticLoopAdapter,
  AgenticLoopStepResult,
  Tool,
} from "../src/lib/types/index.js";

const { test, runSuite } = defineSuite("Agentic loop engine primitives", {
  offline: true,
});

function mkTool(
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
  extra: { cacheControl?: boolean } = {},
): Tool {
  return {
    description,
    inputSchema: {
      type: "object",
      properties,
      required,
    } as unknown as Tool["inputSchema"],
    ...(extra.cacheControl
      ? {
          providerOptions: {
            anthropic: { cacheControl: { type: "ephemeral" } },
          },
        }
      : {}),
  } as unknown as Tool;
}

async function drain<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const value of iterable) {
    out.push(value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Section 1: streamChannel — push/drain ordering
// ---------------------------------------------------------------------------

await test("streamChannel delivers pushed values in order then closes", async () => {
  const channel = createStreamChannel<{ content: string }>();
  channel.push({ content: "a" });
  channel.push({ content: "b" });
  channel.close();
  const values = await drain(channel.iterable);
  assertEqual(
    values.map((v) => v.content).join(","),
    "a,b",
    "push order preserved",
  );
});

await test("streamChannel supports interleaved push-then-drain (consumer ahead of producer)", async () => {
  const channel = createStreamChannel<{ content: string }>();
  const collected: string[] = [];
  const consumerDone = (async () => {
    for await (const value of channel.iterable) {
      collected.push(value.content);
    }
  })();
  channel.push({ content: "first" });
  await new Promise((r) => setTimeout(r, 5));
  channel.push({ content: "second" });
  channel.close();
  await consumerDone;
  assertEqual(
    collected.join(","),
    "first,second",
    "consumer-ahead-of-producer delivery",
  );
});

await test("streamChannel.error() propagates as a thrown error to the consumer", async () => {
  const channel = createStreamChannel<{ content: string }>();
  channel.push({ content: "before-error" });
  channel.error(new Error("boom"));
  let threw = false;
  try {
    await drain(channel.iterable);
  } catch (err) {
    threw = true;
    assert(
      err instanceof Error && err.message === "boom",
      "error propagated with original message",
    );
  }
  assert(threw, "consumer observed the error");
});

await test("streamChannel with zero pushes and an immediate close drains empty", async () => {
  const channel = createStreamChannel<{ content: string }>();
  channel.close();
  const values = await drain(channel.iterable);
  assertEqual(values.length, 0, "no values delivered");
});

// ---------------------------------------------------------------------------
// Section 2: nativeToolFormat — toNativeToolDeclarations wire-format branches
// ---------------------------------------------------------------------------

await test("toNativeToolDeclarations: input_schema and functionDeclarations agree on tool names for the same input", async () => {
  const tools: Record<string, Tool> = {
    get_weather: mkTool("Get the weather", {
      city: { type: "string" },
    }),
    search_docs: mkTool("Search documents", {
      query: { type: "string" },
    }),
  };

  const anthropicDecls = toNativeToolDeclarations(tools, "anthropic");
  const geminiResult = toNativeToolDeclarations(tools, "functionDeclarations");

  assert(!!anthropicDecls, "input_schema branch returns declarations");
  assertEqual(
    (anthropicDecls ?? [])
      .map((d) => d.name)
      .sort()
      .join(","),
    "get_weather,search_docs",
    "input_schema declares both tool names",
  );
  assertEqual(
    geminiResult.toolsConfig[0].functionDeclarations
      .map((d) => d.name)
      .sort()
      .join(","),
    "get_weather,search_docs",
    "functionDeclarations declares both tool names (safe names, unchanged for already-safe input)",
  );
});

await test("toNativeToolDeclarations: input_schema converts the JSON-schema shape (properties + required preserved)", async () => {
  const tools: Record<string, Tool> = {
    get_weather: mkTool("Get the weather", { city: { type: "string" } }, [
      "city",
    ]),
  };
  const decls = toNativeToolDeclarations(tools, "anthropic");
  const decl = (decls ?? [])[0];
  assert(!!decl, "declaration produced");
  assertEqual(decl.name, "get_weather", "name preserved");
  assertEqual(decl.input_schema.type, "object", "input_schema.type preserved");
  const props = decl.input_schema.properties as Record<string, unknown>;
  assert(!!props?.city, "input_schema.properties.city preserved");
  assertEqual(
    (decl.input_schema.required as string[])?.[0],
    "city",
    "input_schema.required preserved",
  );
});

await test("toNativeToolDeclarations: input_schema honors an ephemeral cache_control breakpoint", async () => {
  const tools: Record<string, Tool> = {
    last_tool: mkTool(
      "Last tool in the request",
      { q: { type: "string" } },
      [],
      { cacheControl: true },
    ),
  };
  const decls = toNativeToolDeclarations(tools, "anthropic");
  const decl = (decls ?? [])[0];
  assert(!!decl, "declaration produced");
  assertEqual(
    decl.cache_control?.type,
    "ephemeral",
    "cache_control breakpoint carried through to the native declaration",
  );
});

await test("toNativeToolDeclarations: input_schema returns undefined for an empty tool record", async () => {
  const decls = toNativeToolDeclarations({}, "anthropic");
  assertEqual(decls, undefined, "no declarations for an empty record");
});

await test("toNativeToolDeclarations: functionDeclarations returns a well-formed empty result for an empty tool record", async () => {
  const result = toNativeToolDeclarations({}, "functionDeclarations");
  assertEqual(
    result.toolsConfig[0].functionDeclarations.length,
    0,
    "empty functionDeclarations array",
  );
  assertEqual(result.executeMap.size, 0, "empty executeMap");
  assertEqual(result.originalNameMap.size, 0, "empty originalNameMap");
});

// ---------------------------------------------------------------------------
// Section 3: loopEngine — runAgenticLoop driven by a fake adapter
// ---------------------------------------------------------------------------

type FakeConversation = { turns: string[] };

function fakeAdapter(
  steps: Array<AgenticLoopStepResult<unknown>>,
  overrides: Partial<AgenticLoopAdapter<FakeConversation>> = {},
): AgenticLoopAdapter<FakeConversation> {
  let stepIndex = 0;
  return {
    providerLabel: "fake",
    maxSteps: 10,
    buildStepRequest: (conversation) => ({ raw: conversation }),
    executeStep: async (_request, channel) => {
      const result = steps[Math.min(stepIndex, steps.length - 1)];
      stepIndex++;
      if (result.text) {
        channel.push({ content: result.text });
      }
      return result;
    },
    buildToolResultMessages: (conversation, _stepResult, toolResults) => ({
      turns: [
        ...conversation.turns,
        // JSON.stringify, not String(): tool outputs from the not-found and
        // breaker-tripped paths are plain objects (e.g. {error, status,
        // do_not_retry}), and String({...}) collapses to the useless
        // "[object Object]" — losing exactly the "permanently_failed" /
        // "TOOL_NOT_FOUND" text the breaker tests below assert on.
        ...toolResults.map((r) => `tool:${r.name}=${JSON.stringify(r.output)}`),
      ],
    }),
    mapFinishReason: (raw, hadToolCalls) =>
      hadToolCalls ? "tool-calls" : raw === "MAX_TOKENS" ? "length" : "stop",
    ...overrides,
  };
}

async function drainChunks(
  iterable: AsyncIterable<{ content: string }>,
): Promise<string> {
  let out = "";
  for await (const chunk of iterable) {
    out += chunk.content;
  }
  return out;
}

await test("runAgenticLoop: single step, no tool calls, resolves immediately", async () => {
  const adapter = fakeAdapter([
    {
      text: "hello world",
      toolCalls: [],
      usage: { inputTokens: 5, outputTokens: 2 },
      rawStopReason: "end_turn",
      raw: undefined,
    },
  ]);
  const { stream, resultPromise } = runAgenticLoop(adapter, { turns: [] }, {});
  const text = await drainChunks(stream);
  const result = await resultPromise;
  assertEqual(
    text,
    "hello world",
    "streamed text matches the single step's output",
  );
  assertEqual(
    result.finishReason,
    "stop",
    "finishReason resolved via adapter.mapFinishReason",
  );
  assertEqual(result.usage.inputTokens, 5, "usage accumulated from the step");
});

await test("runAgenticLoop: tool-call round trip across two steps", async () => {
  const tools = {
    add_numbers: {
      description: "add",
      execute: async (args: Record<string, unknown>) => {
        const a = typeof args.a === "number" ? args.a : 0;
        const b = typeof args.b === "number" ? args.b : 0;
        return a + b;
      },
    },
  };
  const adapter = fakeAdapter([
    {
      text: "",
      toolCalls: [{ id: "call_1", name: "add_numbers", args: { a: 2, b: 3 } }],
      usage: { inputTokens: 10, outputTokens: 4 },
      rawStopReason: "tool_use",
      raw: undefined,
    },
    {
      text: "the answer is 5",
      toolCalls: [],
      usage: { inputTokens: 12, outputTokens: 6 },
      rawStopReason: "end_turn",
      raw: undefined,
    },
  ]);
  const { stream, resultPromise } = runAgenticLoop(
    adapter,
    { turns: [] },
    { tools },
  );
  const text = await drainChunks(stream);
  const result = await resultPromise;
  assertEqual(text, "the answer is 5", "final step's text streamed through");
  assertEqual(result.toolCalls.length, 1, "one tool call recorded");
  assertEqual(result.toolCalls[0].name, "add_numbers", "tool name recorded");
  assertEqual(
    result.toolExecutions[0].output,
    5,
    "tool actually executed (2+3=5)",
  );
  assertEqual(
    result.usage.inputTokens,
    22,
    "usage summed across both steps (10+12)",
  );
  assertEqual(
    result.usage.outputTokens,
    10,
    "output usage summed across both steps (4+6)",
  );
});

// A model that narrates around its tool calls ("I'll read X." → tool → "Now
// I'll write Y." → tool → "Done.") used to reach the consumer as one run of
// text: "…read X.Now I'll write Y.Done." — every stream consumer and every
// provider that aggregates the stream showed and saved it glued.
function narratedSteps(texts: string[]): Array<AgenticLoopStepResult<unknown>> {
  return texts.map((text, index) => ({
    text,
    toolCalls:
      index < texts.length - 1
        ? [{ id: `call_${index}`, name: "noop", args: {} }]
        : [],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: index < texts.length - 1 ? "tool_use" : "end_turn",
    raw: undefined,
  }));
}
const noopTools = {
  noop: { description: "does nothing", execute: async () => "ok" },
};

await test("runAgenticLoop: text after a tool round starts a new paragraph", async () => {
  const adapter = fakeAdapter(
    narratedSteps([
      "I'll read the brand first.",
      "Now I'll write the draft.",
      "Done! The draft is saved.",
    ]),
  );
  const { stream, resultPromise } = runAgenticLoop(
    adapter,
    { turns: [] },
    { tools: noopTools },
  );
  const text = await drainChunks(stream);
  const result = await resultPromise;
  assertEqual(
    text,
    "I'll read the brand first.\n\nNow I'll write the draft.\n\nDone! The draft is saved.",
    "each tool round separates the prose around it with a paragraph break",
  );
  assertEqual(
    result.text,
    "Done! The draft is saved.",
    "the final step's own text is left exactly as the model wrote it",
  );
});

await test("runAgenticLoop: white space the model already wrote around a tool round is not doubled", async () => {
  const trailing = fakeAdapter(
    narratedSteps(["Reading the brand.\n", "Done."]),
  );
  const first = runAgenticLoop(trailing, { turns: [] }, { tools: noopTools });
  assertEqual(
    await drainChunks(first.stream),
    "Reading the brand.\nDone.",
    "a step that ends in white space gets no extra break",
  );
  await first.resultPromise;
  const leading = fakeAdapter(narratedSteps(["Reading the brand.", " Done."]));
  const second = runAgenticLoop(leading, { turns: [] }, { tools: noopTools });
  assertEqual(
    await drainChunks(second.stream),
    "Reading the brand. Done.",
    "a step that starts with white space gets no extra break",
  );
  await second.resultPromise;
});

await test("runAgenticLoop: deltas inside one step and a tool round before any text are left alone", async () => {
  const deltas: AgenticLoopAdapter<FakeConversation> = {
    ...fakeAdapter([]),
    executeStep: async (_request, channel) => {
      channel.push({ content: "One sent" });
      channel.push({ content: "ence.Next" });
      return {
        text: "One sentence.Next",
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
        rawStopReason: "end_turn",
        raw: undefined,
      };
    },
  };
  const within = runAgenticLoop(deltas, { turns: [] }, {});
  assertEqual(
    await drainChunks(within.stream),
    "One sentence.Next",
    "text with no tool round in between is never rewritten",
  );
  await within.resultPromise;
  const silentFirst = fakeAdapter(narratedSteps(["", "Here is the result."]));
  const after = runAgenticLoop(
    silentFirst,
    { turns: [] },
    { tools: noopTools },
  );
  assertEqual(
    await drainChunks(after.stream),
    "Here is the result.",
    "an answer that starts after a tool round does not open with blank lines",
  );
  await after.resultPromise;
});

await test("runAgenticLoop: TOOL_NOT_FOUND without a breaker produces one error result and continues (Anthropic/Bedrock semantics)", async () => {
  const adapter = fakeAdapter([
    {
      text: "",
      toolCalls: [{ id: "call_1", name: "missing_tool", args: {} }],
      usage: { inputTokens: 1, outputTokens: 1 },
      rawStopReason: "tool_use",
      raw: undefined,
    },
    {
      text: "done",
      toolCalls: [],
      usage: { inputTokens: 1, outputTokens: 1 },
      rawStopReason: "end_turn",
      raw: undefined,
    },
  ]);
  const { resultPromise } = runAgenticLoop(
    adapter,
    { turns: [] },
    { tools: {} },
  );
  const result = await resultPromise;
  const toolTurn = result.conversation.turns.find((t) =>
    t.startsWith("tool:missing_tool="),
  );
  assert(
    toolTurn !== undefined,
    "a single error tool-result turn was appended, no breaker without adapter.toolFailureBreaker",
  );
});

await test("runAgenticLoop: TOOL_NOT_FOUND without a breaker never trips the breaker's count-based branch (missing-tool path can't reach it)", async () => {
  // failedTools is only incremented in the tool-execution catch block, and
  // the missing-tool path returns before ever reaching it — so a breaker
  // config alone proves nothing about maxRetries unless the tool actually
  // exists and its execute() fails. See the test below for that case.
  const stepWithMissingTool: AgenticLoopStepResult<unknown> = {
    text: "",
    toolCalls: [{ id: "call_x", name: "missing_tool", args: {} }],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "tool_use" as const,
    raw: undefined,
  };
  const finalStep: AgenticLoopStepResult<unknown> = {
    text: "gave up",
    toolCalls: [],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "end_turn" as const,
    raw: undefined,
  };
  const adapter = fakeAdapter([stepWithMissingTool, finalStep], {
    toolFailureBreaker: { maxRetries: 1 },
  });
  const { resultPromise } = runAgenticLoop(
    adapter,
    { turns: [] },
    { tools: {} },
  );
  const result = await resultPromise;
  const notFoundTurn = result.conversation.turns.find((t) =>
    t.includes("TOOL_NOT_FOUND"),
  );
  assert(
    notFoundTurn !== undefined,
    "missing tool reported TOOL_NOT_FOUND on the very first call, before any breaker count is consulted",
  );
});

await test("runAgenticLoop: tool failure breaker trips after maxRetries and stops re-invoking the failing tool (Gemini semantics)", async () => {
  // Unlike TOOL_NOT_FOUND, a real registered tool whose execute() throws
  // DOES increment failedTools, so this is the only path that can actually
  // exercise the maxRetries count. With maxRetries: 1, the tool must run
  // exactly once (the attempt that trips the breaker) — every subsequent
  // call is short-circuited to permanently_failed without invoking execute
  // again.
  let executeAttempts = 0;
  const tools = {
    flaky_tool: {
      description: "always fails",
      execute: async () => {
        executeAttempts++;
        throw new Error("boom");
      },
    },
  };
  const callFlakyTool: AgenticLoopStepResult<unknown> = {
    text: "",
    toolCalls: [{ id: "call_flaky", name: "flaky_tool", args: {} }],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "tool_use" as const,
    raw: undefined,
  };
  const finalStep: AgenticLoopStepResult<unknown> = {
    text: "gave up",
    toolCalls: [],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "end_turn" as const,
    raw: undefined,
  };
  const adapter = fakeAdapter(
    [callFlakyTool, callFlakyTool, callFlakyTool, finalStep],
    { toolFailureBreaker: { maxRetries: 1 } },
  );
  const { resultPromise } = runAgenticLoop(adapter, { turns: [] }, { tools });
  const result = await resultPromise;
  const permanentlyFailedTurns = result.conversation.turns.filter((t) =>
    t.includes("TOOL_PERMANENTLY_FAILED"),
  );
  assertEqual(
    executeAttempts,
    1,
    "flaky_tool.execute ran exactly once — the breaker short-circuited every call after the cap was hit",
  );
  assertEqual(
    permanentlyFailedTurns.length,
    2,
    "the two calls after the cap were both marked permanently_failed",
  );
  assert(
    permanentlyFailedTurns.every((t) =>
      t.includes('"status":"permanently_failed"'),
    ),
    "permanently_failed turns carry the permanently_failed status",
  );
});

await test("runAgenticLoop: hydratedToolNames clears a tripped breaker so a deferred tool becomes callable again", async () => {
  // The breaker is consulted BEFORE the tool lookup, so a tool whose earlier
  // strikes were recorded while it genuinely did not resolve yet stays refused
  // for the rest of the turn at the exact moment it becomes usable. The engine
  // clears those strikes for any name the adapter reports as freshly declared
  // (the real producer is refreshNativeToolDeclarations in geminiLoopAdapter).
  //
  // This is the mirror of the breaker test above: identical adapter, identical
  // cap, the ONLY difference is that hydratedToolNames names the tool from step
  // 1 onward. That test asserts execute runs once; this one asserts it runs
  // every step. The delta between them is the whole feature — without the
  // clearing loop this test sees 1 and fails.
  let executeAttempts = 0;
  const tools = {
    flaky_tool: {
      description: "fails until it is re-declared",
      execute: async () => {
        executeAttempts++;
        throw new Error("boom");
      },
    },
  };
  const callFlakyTool: AgenticLoopStepResult<unknown> = {
    text: "",
    toolCalls: [{ id: "call_flaky", name: "flaky_tool", args: {} }],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "tool_use" as const,
    raw: undefined,
  };
  const finalStep: AgenticLoopStepResult<unknown> = {
    text: "done",
    toolCalls: [],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "end_turn" as const,
    raw: undefined,
  };
  const adapter = fakeAdapter(
    [callFlakyTool, callFlakyTool, callFlakyTool, finalStep],
    {
      toolFailureBreaker: { maxRetries: 1 },
      buildStepRequest: (conversation, step) => ({
        raw: conversation,
        // Step 0 declares nothing, so its failure records a strike exactly as
        // it would without hydration. Every later step re-declares the tool.
        ...(step > 0 ? { hydratedToolNames: ["flaky_tool"] } : {}),
      }),
    },
  );
  const { resultPromise } = runAgenticLoop(adapter, { turns: [] }, { tools });
  const result = await resultPromise;
  const permanentlyFailedTurns = result.conversation.turns.filter((t) =>
    t.includes("TOOL_PERMANENTLY_FAILED"),
  );
  assertEqual(
    executeAttempts,
    3,
    "execute ran on every tool-calling step — re-declaring the tool cleared its strike each time",
  );
  assertEqual(
    permanentlyFailedTurns.length,
    0,
    "no call was short-circuited as permanently failed while the tool kept being re-declared",
  );
});

await test("runAgenticLoop: planReclaim stop ends the turn before the next request is built", async () => {
  // The contract is ordering, not just termination: a guard that cannot reclaim
  // room must stop BEFORE buildStepRequest, because stepping into a provider
  // rejection would lose every completed step of the turn. Counting both hooks
  // is what distinguishes "stopped early" from "stopped after building one more
  // request it never should have built".
  let builds = 0;
  let executes = 0;
  const callTool: AgenticLoopStepResult<unknown> = {
    text: "",
    toolCalls: [{ id: "call_noop", name: "noop", args: {} }],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "tool_use" as const,
    raw: undefined,
  };
  const tools = { noop: { description: "noop", execute: async () => "ok" } };
  const base = fakeAdapter([callTool]);
  const adapter: AgenticLoopAdapter<FakeConversation> = {
    ...base,
    planReclaim: (_conversation, step) =>
      step === 1 ? { stop: true } : undefined,
    buildStepRequest: (conversation, step) => {
      builds++;
      return base.buildStepRequest(conversation, step);
    },
    executeStep: async (request, channel, signal) => {
      executes++;
      return base.executeStep(request, channel, signal);
    },
  };
  const { resultPromise } = runAgenticLoop(adapter, { turns: [] }, { tools });
  await resultPromise;
  assertEqual(
    builds,
    1,
    "only step 0 built a request — step 1 stopped before buildStepRequest",
  );
  assertEqual(
    executes,
    1,
    "only step 0 reached the provider — the reclaim stop prevented a second round-trip",
  );
});

await test("runAgenticLoop: respects maxSteps and stops without a final answer", async () => {
  const alwaysToolCall: AgenticLoopStepResult<unknown> = {
    text: "",
    toolCalls: [{ id: "call_loop", name: "noop", args: {} }],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "tool_use" as const,
    raw: undefined,
  };
  const tools = { noop: { description: "noop", execute: async () => "ok" } };
  const adapter: AgenticLoopAdapter<FakeConversation> = {
    ...fakeAdapter([alwaysToolCall]),
    maxSteps: 3,
  };
  const { resultPromise } = runAgenticLoop(adapter, { turns: [] }, { tools });
  const result = await resultPromise;
  assertEqual(
    result.finishReason,
    "tool-calls",
    "step-cap exit maps to tool-calls, mirroring today's providers",
  );
  assertEqual(
    result.stopReason,
    "step-cap",
    "the engine exposes its own actual cap independently of the raw provider reason",
  );
});

await test("runAgenticLoop: retries a pre-first-chunk 429 once and succeeds on the second attempt", async () => {
  let calls = 0;
  const finalStep: AgenticLoopStepResult<unknown> = {
    text: "recovered",
    toolCalls: [],
    usage: { inputTokens: 3, outputTokens: 2 },
    rawStopReason: "end_turn",
    raw: undefined,
  };
  const adapter: AgenticLoopAdapter<FakeConversation> = {
    ...fakeAdapter([finalStep]),
    executeStep: async (_request, channel) => {
      calls++;
      if (calls === 1) {
        // retryAfterMs:0 keeps withProviderRetry's backoff sleep at 0ms so
        // this test doesn't actually wait out its floor delay.
        throw Object.assign(new Error("rate limited"), {
          statusCode: 429,
          retryAfterMs: 0,
        });
      }
      // Unlike the default fakeAdapter's executeStep, this override must
      // push the successful step's text itself — the assertion below reads
      // from the stream (drainChunks), not from result.text.
      channel.push({ content: finalStep.text });
      return finalStep;
    },
  };
  const { stream, resultPromise } = runAgenticLoop(adapter, { turns: [] }, {});
  const text = await drainChunks(stream);
  const result = await resultPromise;
  assertEqual(
    calls,
    2,
    "executeStep was retried exactly once after the pre-first-chunk 429",
  );
  assertEqual(
    text,
    "recovered",
    "the successful retry's text streamed through",
  );
  assertEqual(
    result.finishReason,
    "stop",
    "loop completed normally after the retry",
  );
});

await test("runAgenticLoop: does NOT retry a 429 that arrives after this step already streamed a chunk", async () => {
  let calls = 0;
  const thrown = Object.assign(new Error("rate limited mid-step"), {
    statusCode: 429,
    retryAfterMs: 0,
  });
  const adapter: AgenticLoopAdapter<FakeConversation> = {
    ...fakeAdapter([]),
    executeStep: async (_request, channel) => {
      calls++;
      channel.push({ content: "partial" });
      throw thrown;
    },
  };
  const { stream, resultPromise } = runAgenticLoop(adapter, { turns: [] }, {});
  const drainOutcome = drainChunks(stream).catch((err) => err);
  let rejected = false;
  let caught: unknown;
  try {
    await resultPromise;
  } catch (err) {
    rejected = true;
    caught = err;
  }
  await drainOutcome;
  assert(
    rejected,
    "resultPromise rejects instead of silently retrying past already-streamed content",
  );
  assertEqual(
    calls,
    1,
    "executeStep was called exactly once — no retry once a chunk had already reached the consumer",
  );
  // Identity, not the message: PostEmissionStepError copies its cause's
  // message, so a comparison on the message alone passes even when the wrapper
  // leaks to the caller and the original's statusCode and retryAfterMs are lost.
  assert(
    caught === thrown,
    "the original error object surfaces unwrapped, not the internal PostEmissionStepError sentinel",
  );
});

await test("runAgenticLoop: a stream-only consumer observes the failure — the stream iteration itself rejects, not just resultPromise (regression pin: close-before-error ordering)", async () => {
  // A caller that only cares about tokens (e.g. piping to a UI) may never
  // await resultPromise at all. This pins the bug where `finally` closed
  // the channel before the `.catch` marked it as errored, so a consumer
  // parked on `stream` alone would resume on close(), see done===true with
  // no fatalError yet set, and return normally — silently truncating a
  // failed turn into what looked like a successful one.
  const adapter: AgenticLoopAdapter<FakeConversation> = {
    ...fakeAdapter([]),
    executeStep: async (_request, channel) => {
      channel.push({ content: "partial-before-failure" });
      throw new Error("step failed after emitting a chunk");
    },
  };
  const { stream, resultPromise } = runAgenticLoop(adapter, { turns: [] }, {});

  // Not part of what's under test (that's the `stream` iteration below) —
  // attached only so this test doesn't crash the process on an unhandled
  // rejection while resultPromise settles in the background.
  resultPromise.catch(() => {});

  let streamThrew = false;
  let streamErrorMessage = "";
  try {
    await drainChunks(stream);
  } catch (err) {
    streamThrew = true;
    streamErrorMessage = err instanceof Error ? err.message : String(err);
  }
  assert(
    streamThrew,
    "a consumer iterating only `stream` observed the failure instead of a clean end of stream",
  );
  assertEqual(
    streamErrorMessage,
    "step failed after emitting a chunk",
    "the stream-only consumer sees the original error",
  );

  // Both consumers must learn of the same failure — confirm resultPromise
  // still rejects too, independent of whether anything reads the stream.
  let resultRejected = false;
  try {
    await resultPromise;
  } catch {
    resultRejected = true;
  }
  assert(resultRejected, "resultPromise also rejects for the same failure");
});

// ---------------------------------------------------------------------------
// BaseProvider's default executeStream (Plan 08, Task 5)
// ---------------------------------------------------------------------------

/** The smallest subclass that satisfies BaseProvider's remaining abstracts. */
abstract class FakeProviderBase extends BaseProvider {
  protected getProviderName(): AIProviderName {
    return "fake" as AIProviderName;
  }
  protected getDefaultModel(): string {
    return "fake-model";
  }
  public getAISDKModel(): never {
    throw new Error("not used by these cases");
  }
  protected formatProviderError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
  }
}

class WorkingDoStreamProvider extends FakeProviderBase {
  protected async doStream(_options: StreamOptions) {
    async function* chunks() {
      yield { content: "hello " };
      yield { content: "world" };
    }
    return {
      stream: chunks(),
      finishReason: Promise.resolve("stop"),
      usage: Promise.resolve({ inputTokens: 3, outputTokens: 2 }),
      warnings: [],
    };
  }
}

class ThrowingDoStreamProvider extends FakeProviderBase {
  protected async doStream(_options: StreamOptions): Promise<never> {
    throw new Error("synthetic doStream failure");
  }
}

/** Implements neither doStream nor an executeStream override. */
class NoStreamProvider extends FakeProviderBase {}

await test("the default executeStream streams a doStream provider's chunks", async () => {
  const provider = new WorkingDoStreamProvider("fake-model");
  const result = await provider.stream({ input: { text: "hi there" } });
  let text = "";
  for await (const chunk of result.stream) {
    text += "content" in chunk ? chunk.content : "";
  }
  assertEqual(
    text,
    "hello world",
    "streamed text did not match doStream's chunks",
  );
});

await test("the default executeStream reports finishReason and usage from doStream's promises", async () => {
  const provider = new WorkingDoStreamProvider("fake-model");
  const result = await provider.stream({ input: { text: "hi there" } });
  for await (const chunk of result.stream) {
    void chunk;
  }
  const analytics = await result.analytics;
  assertEqual(
    analytics?.tokenUsage?.output,
    2,
    "usage was not the value doStream's promise resolved to",
  );
  assertEqual(
    result.metadata?.finishReason,
    "stop",
    "finishReason was not the value doStream's promise resolved to",
  );
});

await test("analytics settles even when the consumer never drains the stream", async () => {
  // Binding analytics to the stream iterator's finally block is the natural
  // shape and the wrong one: a generator body does not run until iterated, so
  // a caller that awaits analytics without consuming the stream waits
  // forever. That exact bug shipped in the Bedrock provider and is pinned
  // here so the shared default cannot reintroduce it.
  const provider = new WorkingDoStreamProvider("fake-model");
  const result = await provider.stream({ input: { text: "hi there" } });
  // The timer is cleared rather than left pending: an uncleared timeout keeps
  // the event loop alive and holds the suite open for its full duration after
  // the assertion has already passed.
  let timer: NodeJS.Timeout | undefined;
  const settled = await Promise.race([
    Promise.resolve(result.analytics).then(() => "SETTLED"),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve("TIMED_OUT"), 10_000);
    }),
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
  assertEqual(settled, "SETTLED", "analytics never settled without a drain");
});

await test("a doStream rejection propagates instead of being swallowed", async () => {
  const provider = new ThrowingDoStreamProvider("fake-model");
  let threw = false;
  try {
    const result = await provider.stream({ input: { text: "hi" } });
    for await (const chunk of result.stream) {
      void chunk;
    }
  } catch {
    threw = true;
  }
  assert(
    threw,
    "a doStream rejection must propagate, not be silently swallowed",
  );
});

await test("a provider with neither doStream nor an override never yields a silent empty stream", async () => {
  // The default's throw is deliberately not asserted on here. `stream()`
  // re-throws only a small allowlist (abort/timeout/401/403/quota/rate
  // limit/authentication) and falls back to fake streaming for everything
  // else, so this provider degrades through generate() rather than
  // surfacing the configuration error — which is the intended behaviour,
  // and why the default's message shows up in logs rather than to the
  // caller. What must never happen is the third outcome: a clean, empty,
  // apparently-successful stream that silently produces nothing.
  const provider = new NoStreamProvider("fake-model");
  let failed = false;
  let chunkCount = 0;
  try {
    const result = await provider.stream({ input: { text: "hi" } });
    for await (const chunk of result.stream) {
      chunkCount++;
      void chunk;
    }
  } catch {
    failed = true;
  }
  assert(
    failed || chunkCount > 0,
    "a provider that cannot stream produced a silent empty success",
  );
});

// ---------------------------------------------------------------------------
// resolveToolOnMiss hydration hook (Plan 08, Task 7)
// ---------------------------------------------------------------------------

function makeHydrationAdapter(config: {
  toolCallsByStep: Array<
    Array<{ id: string; name: string; args: Record<string, unknown> }>
  >;
  resolveToolOnMiss?: AgenticLoopAdapter<string[]>["resolveToolOnMiss"];
}): AgenticLoopAdapter<string[]> {
  let step = 0;
  return {
    providerLabel: "fake-hydration",
    maxSteps: 5,
    resolveToolOnMiss: config.resolveToolOnMiss,
    buildStepRequest: (conversation) => ({ raw: conversation }),
    executeStep: async () => {
      const calls = config.toolCallsByStep[step] ?? [];
      step++;
      return {
        text: calls.length === 0 ? "final answer" : "",
        toolCalls: calls,
        usage: { inputTokens: 1, outputTokens: 1 },
        rawStopReason: calls.length === 0 ? "end_turn" : "tool_use",
        raw: undefined,
      };
    },
    buildToolResultMessages: (conversation) => conversation,
    mapFinishReason: (raw) => (raw === "end_turn" ? "stop" : "tool-calls"),
  };
}

await test("a tool call absent from options.tools is hydrated rather than failing as TOOL_NOT_FOUND", async () => {
  let hydratedArgs: Record<string, unknown> | undefined;
  const adapter = makeHydrationAdapter({
    toolCallsByStep: [
      [{ id: "call_1", name: "discovered_tool", args: { q: "x" } }],
      [],
    ],
    resolveToolOnMiss: (name) =>
      name === "discovered_tool"
        ? {
            execute: async (args) => {
              hydratedArgs = args;
              return { ok: true };
            },
          }
        : undefined,
  });
  const { resultPromise } = runAgenticLoop(adapter, [], { tools: {} });
  const result = await resultPromise;
  assertEqual(hydratedArgs?.q, "x", "hydrated execute got the call's args");
  const executed = result.toolExecutions.find(
    (e) => e.name === "discovered_tool",
  );
  assert(
    executed !== undefined &&
      !("error" in ((executed.output ?? {}) as Record<string, unknown>)),
    "a hydrated tool call must not be recorded as a failed execution",
  );
});

await test("resolveToolOnMiss is not consulted when the name is already executable", async () => {
  let consulted = false;
  const adapter = makeHydrationAdapter({
    toolCallsByStep: [[{ id: "call_1", name: "known_tool", args: {} }], []],
    resolveToolOnMiss: () => {
      consulted = true;
      return undefined;
    },
  });
  const { resultPromise } = runAgenticLoop(adapter, [], {
    tools: { known_tool: { execute: async () => ({ ok: true }) } },
  });
  await resultPromise;
  assert(
    !consulted,
    "resolveToolOnMiss must only be consulted on a miss, not for an executable tool",
  );
});

await test("a declared-but-unexecutable tool is treated as a miss and hydrated", async () => {
  // A deferred-catalog placeholder is present under its name but carries no
  // execute. The engine's own guard already treats that as absent, so
  // hydration has to reach it too, or the very shape this hook exists for
  // would fall straight through to TOOL_NOT_FOUND.
  let hydrated = false;
  const adapter = makeHydrationAdapter({
    toolCallsByStep: [[{ id: "call_1", name: "deferred_tool", args: {} }], []],
    resolveToolOnMiss: (name) =>
      name === "deferred_tool"
        ? {
            execute: async () => {
              hydrated = true;
              return { ok: true };
            },
          }
        : undefined,
  });
  const { resultPromise } = runAgenticLoop(adapter, [], {
    // Declared, but with nothing to run — the deferred-catalog shape.
    tools: { deferred_tool: {} },
  });
  await resultPromise;
  assert(hydrated, "a declared-but-unexecutable tool was not hydrated");
});

// ---------------------------------------------------------------------------
// Terminal tool-call pattern needs no engine change (Task 7 proof)
// ---------------------------------------------------------------------------

await test("an adapter that omits a terminal call from toolCalls ends the turn via the existing zero-toolCalls path", async () => {
  // Proves a design decision rather than new production code: Tasks 8 and 11
  // mark a detected `final_result` terminal by leaving it out of `toolCalls`
  // and putting its parsed payload in `text`. If that works against the
  // engine as it stands, those tasks need no contract change.
  const adapter: AgenticLoopAdapter<string[]> = {
    providerLabel: "fake-terminal",
    maxSteps: 5,
    buildStepRequest: (conversation) => ({ raw: conversation }),
    executeStep: async () => ({
      text: JSON.stringify({ answer: 42 }),
      toolCalls: [],
      usage: { inputTokens: 5, outputTokens: 5 },
      rawStopReason: "tool_use",
      raw: undefined,
    }),
    buildToolResultMessages: (conversation) => conversation,
    mapFinishReason: () => "stop",
  };
  const { resultPromise } = runAgenticLoop(adapter, [], { tools: {} });
  const result = await resultPromise;
  assertEqual(
    result.text,
    JSON.stringify({ answer: 42 }),
    "a terminal step's parsed text became the turn's final text",
  );
  assertEqual(
    result.toolCalls.length,
    0,
    "a terminal call must not appear in the turn's toolCalls",
  );
  assertEqual(
    result.toolExecutions.length,
    0,
    "a terminal call must not be dispatched or recorded as an execution",
  );
});

// ---------------------------------------------------------------------------
// Reasoning chunks survive the engine's channel
// ---------------------------------------------------------------------------

await test("a reasoning delta pushed by an adapter reaches the consumer", async () => {
  // Extended-thinking providers (direct Anthropic, AI Studio, Vertex) emit a
  // chunk whose `content` is empty and whose thinking delta rides in
  // `reasoning`. A channel typed `{ content: string }` drops that field
  // silently — the text path keeps working, so the loss would only show up as
  // missing thinking output for every one of those providers at once, which
  // is exactly what Tasks 8-11 would have shipped.
  const adapter: AgenticLoopAdapter<string[]> = {
    providerLabel: "fake-reasoning",
    maxSteps: 2,
    buildStepRequest: (conversation) => ({ raw: conversation }),
    executeStep: async (_request, channel) => {
      channel.push({ content: "", reasoning: "thinking out loud" });
      channel.push({ content: "the answer" });
      return {
        text: "the answer",
        reasoning: "thinking out loud",
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
        rawStopReason: "end_turn",
        raw: undefined,
      };
    },
    buildToolResultMessages: (conversation) => conversation,
    mapFinishReason: () => "stop",
  };
  const { stream, resultPromise } = runAgenticLoop(adapter, [], { tools: {} });
  const chunks: Array<{ content: string; reasoning?: string }> = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  await resultPromise;
  assert(
    chunks.some((c) => c.reasoning === "thinking out loud"),
    "the reasoning delta was dropped on its way through the engine channel",
  );
  assert(
    chunks.some((c) => c.content === "the answer"),
    "the text chunk did not survive alongside the reasoning chunk",
  );
});

await test("a successful execution records the call id and no error", async () => {
  const adapter = makeHydrationAdapter({
    toolCallsByStep: [
      [{ id: "call_abc", name: "ok_tool", args: { q: 1 } }],
      [],
    ],
  });
  const { resultPromise } = runAgenticLoop(adapter, [], {
    tools: {
      ok_tool: {
        execute: async () => ({ ok: true }),
      },
    },
  });
  const result = await resultPromise;
  const record = result.toolExecutions.find((e) => e.name === "ok_tool");
  assertEqual(
    record?.id,
    "call_abc",
    "a successful execution must carry the provider's tool-call id",
  );
  assertEqual(
    record?.error,
    undefined,
    "a successful execution must not be recorded with an error",
  );
});

await test("a throwing tool records the call id and its error message", async () => {
  // Providers store a failed tool result differently from a successful one,
  // so the engine has to say which it was. Without `error` a migrated loop
  // would persist every failure as if it had succeeded.
  const adapter = makeHydrationAdapter({
    toolCallsByStep: [[{ id: "call_bad", name: "bad_tool", args: {} }], []],
  });
  const { resultPromise } = runAgenticLoop(adapter, [], {
    tools: {
      bad_tool: {
        execute: async () => {
          throw new Error("upstream unavailable");
        },
      },
    },
  });
  const result = await resultPromise;
  const record = result.toolExecutions.find((e) => e.name === "bad_tool");
  assertEqual(
    record?.id,
    "call_bad",
    "a failed execution must still carry the tool-call id",
  );
  assert(
    typeof record?.error === "string" && record.error.length > 0,
    "a failed execution must be recorded with an error message",
  );
});

await test("an unresolvable tool name is recorded with an id and an error", async () => {
  const adapter = makeHydrationAdapter({
    toolCallsByStep: [
      [{ id: "call_missing", name: "nowhere_tool", args: {} }],
      [],
    ],
  });
  const { resultPromise } = runAgenticLoop(adapter, [], { tools: {} });
  const result = await resultPromise;
  const record = result.toolExecutions.find((e) => e.name === "nowhere_tool");
  assertEqual(
    record?.id,
    "call_missing",
    "an unresolved call must still carry the tool-call id",
  );
  assert(
    typeof record?.error === "string" && record.error.length > 0,
    "an unresolved call must be recorded with an error message",
  );
});

await test("the engine's breaker dispatches an always-failing tool exactly twice at maxRetries 2", async () => {
  // Task 9 prerequisite, proven rather than assumed. AI Studio's own
  // dispatcher stops after DEFAULT_TOOL_MAX_RETRIES (2) failures, which the
  // characterization suite measured end-to-end as attempts=2 across 4 model
  // calls. Migrating that loop onto this engine is only safe if the engine
  // reproduces the same count from the same threshold.
  let attempts = 0;
  const adapter: AgenticLoopAdapter<string[]> = {
    ...makeHydrationAdapter({
      toolCallsByStep: [
        [{ id: "c1", name: "flaky", args: {} }],
        [{ id: "c2", name: "flaky", args: {} }],
        [{ id: "c3", name: "flaky", args: {} }],
        [{ id: "c4", name: "flaky", args: {} }],
        [],
      ],
    }),
    toolFailureBreaker: { maxRetries: 2 },
  };
  const { resultPromise } = runAgenticLoop(adapter, [], {
    tools: {
      flaky: {
        execute: async () => {
          attempts++;
          throw new Error("synthetic tool failure");
        },
      },
    },
  });
  const result = await resultPromise;
  assertEqual(
    attempts,
    2,
    "the breaker must stop dispatching after maxRetries failures",
  );
  // Every call is still ANSWERED — the model is told the tool is permanently
  // failed rather than the turn stalling. Four calls, two dispatches.
  const answered = result.toolExecutions.filter((e) => e.name === "flaky");
  assertEqual(
    answered.length,
    4,
    "every call must be answered even once the breaker has tripped",
  );
});

await test("the Gemini adapter uses a supplied collectStep instead of the shared collector", async () => {
  // Task 10 prerequisite. Vertex drains its stream itself — folding cumulative
  // usage counts as deltas and capturing thought signatures its own way — and
  // that behaviour is characterized, so migrating it must not silently swap in
  // the shared collector. This proves the hook is honoured rather than
  // decorative.
  const { createGeminiLoopAdapter } =
    await import("../src/lib/core/geminiLoopAdapter.js");
  // Two steps, not one. A single-step turn would pass even if the adapter
  // consulted the hook once and then fell back to the shared collector, so
  // the first step asks for a tool and the second ends the turn.
  let called = 0;
  const adapter = createGeminiLoopAdapter({
    provider: "probe",
    providerLabel: "probe",
    maxSteps: 3,
    liveTools: {},
    buildRequest: () => ({ model: "probe", contents: [] }),
    sendStep: async () => ({}) as never,
    collectStep: async () => {
      called++;
      if (called === 1) {
        return {
          rawResponseParts: [{ text: "step one" }],
          stepFunctionCalls: [{ name: "probe_tool", args: {} }],
          inputTokens: 4,
          outputTokens: 1,
          finishReason: "STOP",
        };
      }
      return {
        rawResponseParts: [{ text: "from the custom collector" }],
        stepFunctionCalls: [],
        inputTokens: 7,
        outputTokens: 3,
        finishReason: "STOP",
      };
    },
  });
  const { resultPromise } = runAgenticLoop(adapter, [], {
    tools: {
      probe_tool: { execute: async () => ({ ok: true }) },
    },
  });
  const result = await resultPromise;
  assertEqual(called, 2, "the supplied collector was not used on every step");
  // The SUM of both steps (4 + 7). The engine accumulates usage across a
  // turn, so this asserts every step's counts came from the supplied
  // collector — a single-step expectation would have passed while the second
  // step silently used the shared one.
  assertEqual(
    result.usage.inputTokens,
    11,
    "usage did not come from the supplied collector on every step",
  );
  assert(
    result.text.includes("from the custom collector"),
    "text did not come from the supplied collector",
  );
});

await test("runAgenticLoop: renewing the last step does not report a stale cap", async () => {
  const toolStep: AgenticLoopStepResult<unknown> = {
    text: "",
    toolCalls: [{ id: "renew_call", name: "noop", args: {} }],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "tool_use",
    raw: undefined,
  };
  const finalStep: AgenticLoopStepResult<unknown> = {
    text: "renewed answer",
    toolCalls: [],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "end_turn",
    raw: undefined,
  };
  const adapter: AgenticLoopAdapter<FakeConversation> = {
    ...fakeAdapter([toolStep, finalStep]),
    maxSteps: 1,
  };
  let renewals = 0;
  const { resultPromise } = runAgenticLoop(
    adapter,
    { turns: [] },
    {
      tools: { noop: { execute: async () => "ok" } },
      beforeStep: async ({ maxSteps }) => {
        renewals++;
        return { maxSteps: maxSteps + 1 };
      },
    },
  );
  const result = await resultPromise;
  assertEqual(renewals, 1, "the last-step renewal hook never ran");
  assertEqual(
    result.text,
    "renewed answer",
    "the renewed step never produced its actual answer",
  );
  assert(
    result.stopReason !== "step-cap",
    "a renewed turn inherited its superseded cap outcome",
  );
});

await test("runAgenticLoop: aborting at the last tool step takes priority over cap outcome", async () => {
  const controller = new AbortController();
  const toolStep: AgenticLoopStepResult<unknown> = {
    text: "",
    toolCalls: [{ id: "aborted_cap_call", name: "cancel", args: {} }],
    usage: { inputTokens: 1, outputTokens: 1 },
    rawStopReason: "tool_use",
    raw: undefined,
  };
  const adapter: AgenticLoopAdapter<FakeConversation> = {
    ...fakeAdapter([toolStep]),
    maxSteps: 1,
  };
  let toolCalls = 0;
  const { resultPromise } = runAgenticLoop(
    adapter,
    { turns: [] },
    {
      abortSignal: controller.signal,
      tools: {
        cancel: {
          execute: async () => {
            toolCalls++;
            controller.abort();
            return "cancelled at the actual tool";
          },
        },
      },
    },
  );
  const result = await resultPromise;
  assertEqual(toolCalls, 1, "the controlled last-step tool never executed");
  assert(result.aborted, "the engine did not observe the real abort signal");
  assertEqual(
    result.stopReason,
    "aborted",
    "a last-step abort was mislabeled as an exhausted cap",
  );
});

// ---------------------------------------------------------------------------
// toolDispatch hooks: opt-in dispatch behaviours, all off by default
// ---------------------------------------------------------------------------

type DispatchHooks = NonNullable<AgenticLoopAdapter<string[]>["toolDispatch"]>;

/** One step that calls `calls`, then a final answer, with the hooks set. */
function dispatchAdapter(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  toolDispatch?: DispatchHooks,
): AgenticLoopAdapter<string[]> {
  return {
    ...makeHydrationAdapter({ toolCallsByStep: [calls, []] }),
    ...(toolDispatch ? { toolDispatch } : {}),
  };
}

await test("with no toolDispatch hooks, dispatch is unchanged: failure shape, no timing, default deadline", async () => {
  let sawPause: unknown = "not-called";
  const { resultPromise } = runAgenticLoop(
    dispatchAdapter([
      { id: "call_bad", name: "bad_tool", args: { when: "2026-01-02" } },
      { id: "call_ok", name: "ok_tool", args: {} },
    ]),
    [],
    {
      tools: {
        bad_tool: {
          execute: async () => {
            throw new Error("fixture failure");
          },
        },
        ok_tool: {
          execute: async (_args: unknown, opts: unknown) => {
            sawPause = typeof (opts as { pauseDeadline?: unknown })
              .pauseDeadline;
            return { ok: true };
          },
        },
      },
    },
  );
  const result = await resultPromise;
  const bad = result.toolExecutions.find((e) => e.name === "bad_tool");
  assertEqual(
    JSON.stringify(bad?.output),
    JSON.stringify({ error: "fixture failure", status: "failed" }),
    "the default failure payload changed",
  );
  assert(
    result.toolExecutions.every(
      (e) => e.startTime === undefined && e.endTime === undefined,
    ),
    "tool timing was recorded without the adapter asking for it",
  );
  assertEqual(
    sawPause,
    "function",
    "the default per-tool deadline no longer guards a call",
  );
});

await test("toolDispatch.validateInput: converted input reaches the tool, and a refused call does not run", async () => {
  const received: unknown[] = [];
  const rejected: Array<[string, string, string]> = [];
  const { resultPromise } = runAgenticLoop(
    dispatchAdapter(
      [
        { id: "call_ok", name: "book", args: { seats: "2" } },
        { id: "call_bad", name: "book", args: { seats: "two" } },
      ],
      {
        validateInput: async (_tool, args) => {
          const seats = Number(args.seats);
          return Number.isFinite(seats)
            ? { input: { seats } }
            : { input: args, error: "seats must be a number" };
        },
        onRejectedCall: (name, error, id) => rejected.push([name, error, id]),
      },
    ),
    [],
    {
      tools: {
        book: {
          execute: async (args: unknown) => {
            received.push(args);
            return { booked: true };
          },
        },
      },
    },
  );
  const result = await resultPromise;
  assertEqual(
    JSON.stringify(received),
    JSON.stringify([{ seats: 2 }]),
    "the tool did not run exactly once, with the validator's converted input",
  );
  const refused = result.toolExecutions.find((e) => e.id === "call_bad");
  assertEqual(
    refused?.error,
    "Tool book: seats must be a number",
    "the refused call was not recorded with the validator's reason",
  );
  assertEqual(
    JSON.stringify(refused?.input),
    JSON.stringify({ seats: "two" }),
    "the refused call's record lost the input the model sent",
  );
  assertEqual(
    JSON.stringify(rejected),
    JSON.stringify([["book", "Tool book: seats must be a number", "call_bad"]]),
    "onRejectedCall was not told once about the refused call, and only it",
  );
});

await test("toolDispatch.onRejectedCall: told about an unknown tool, not about a tool that ran and failed", async () => {
  const rejected: Array<[string, string, string]> = [];
  const { resultPromise } = runAgenticLoop(
    dispatchAdapter(
      [
        { id: "call_ghost", name: "ghost_tool", args: {} },
        { id: "call_bad", name: "bad_tool", args: {} },
      ],
      { onRejectedCall: (name, error, id) => rejected.push([name, error, id]) },
    ),
    [],
    {
      tools: {
        bad_tool: {
          execute: async () => {
            throw new Error("fixture failure");
          },
        },
      },
    },
  );
  const result = await resultPromise;
  assertEqual(
    result.toolExecutions.length,
    2,
    "precondition: both calls were dispatched",
  );
  assertEqual(
    JSON.stringify(rejected),
    JSON.stringify([
      ["ghost_tool", "Tool not found: ghost_tool", "call_ghost"],
    ]),
    "onRejectedCall did not fire once, for the unknown tool only",
  );
});

await test("toolDispatch.bareFailurePayload: a tool that throws goes back as { error } alone", async () => {
  const { resultPromise } = runAgenticLoop(
    dispatchAdapter([{ id: "call_bad", name: "bad_tool", args: {} }], {
      bareFailurePayload: true,
    }),
    [],
    {
      tools: {
        bad_tool: {
          execute: async () => {
            throw new Error("fixture failure");
          },
        },
      },
    },
  );
  const result = await resultPromise;
  assertEqual(
    JSON.stringify(result.toolExecutions[0]?.output),
    JSON.stringify({ error: "fixture failure" }),
    "the failure payload still carries a status field",
  );
  assertEqual(
    result.toolExecutions[0]?.error,
    "fixture failure",
    "the execution record lost its error",
  );
});

await test("toolDispatch.noDefaultToolTimeout: no deadline unless the caller set one, and the caller's is still applied", async () => {
  const run = async (toolTimeoutMs: number | undefined) => {
    let sawPause: unknown = "not-called";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { resultPromise } = runAgenticLoop(
      dispatchAdapter([{ id: "call_slow", name: "slow_tool", args: {} }], {
        noDefaultToolTimeout: true,
      }),
      [],
      {
        ...(toolTimeoutMs !== undefined ? { toolTimeoutMs } : {}),
        tools: {
          slow_tool: {
            execute: (_args: unknown, opts: unknown) => {
              sawPause = typeof (opts as { pauseDeadline?: unknown })
                .pauseDeadline;
              return new Promise((resolve) => {
                timer = setTimeout(() => resolve({ done: true }), 400);
              });
            },
          },
        },
      },
    );
    try {
      return { result: await resultPromise, sawPause };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };
  const unbounded = await run(undefined);
  assertEqual(
    unbounded.sawPause,
    "undefined",
    "a deadline guarded the call although the caller set none",
  );
  assertEqual(
    unbounded.result.toolExecutions[0]?.error,
    undefined,
    "the unbounded call did not run to its end",
  );
  const capped = await run(50);
  assertEqual(
    capped.sawPause,
    "function",
    "the caller's own toolTimeoutMs did not guard the call",
  );
  assert(
    /timed out/i.test(capped.result.toolExecutions[0]?.error ?? ""),
    "the caller's own toolTimeoutMs did not cut the slow tool off",
  );
});

await test("toolDispatch.recordToolTiming: each call carries its own start and end", async () => {
  const waits = (ms: number) => ({
    execute: async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { waited: ms };
    },
  });
  const { resultPromise } = runAgenticLoop(
    dispatchAdapter(
      [
        { id: "call_quick", name: "quick", args: {} },
        { id: "call_slow", name: "slow", args: {} },
        { id: "call_ghost", name: "ghost_tool", args: {} },
      ],
      { recordToolTiming: true },
    ),
    [],
    { tools: { quick: waits(10), slow: waits(300) } },
  );
  const result = await resultPromise;
  const spent = (id: string): number => {
    const e = result.toolExecutions.find((x) => x.id === id);
    return e?.startTime instanceof Date && e.endTime instanceof Date
      ? e.endTime.getTime() - e.startTime.getTime()
      : Number.NaN;
  };
  const quick = spent("call_quick");
  const slow = spent("call_slow");
  assert(
    quick >= 0 && quick < 200 && slow >= 280,
    `the two calls recorded ${quick} ms and ${slow} ms; each must carry its own time`,
  );
  assert(
    Number.isFinite(spent("call_ghost")),
    "a refused call was recorded without its times",
  );
});

await test("toolDispatch.validateInput: the validated input is what the call's record and tool result carry", async () => {
  const seenByAdapter: unknown[] = [];
  const base = dispatchAdapter(
    [{ id: "call_ok", name: "book", args: { seats: "2" } }],
    {
      validateInput: async (_tool, args) => ({
        input: { seats: Number(args.seats) },
      }),
    },
  );
  const { resultPromise } = runAgenticLoop(
    {
      ...base,
      buildToolResultMessages: (conversation, _step, toolResults) => {
        seenByAdapter.push(...toolResults.map((r) => r.args));
        return conversation;
      },
    },
    [],
    { tools: { book: { execute: async () => ({ booked: true }) } } },
  );
  const result = await resultPromise;
  assertEqual(
    JSON.stringify(result.toolExecutions[0]?.input),
    JSON.stringify({ seats: 2 }),
    "the execution record carries the raw input, not the validated one",
  );
  assertEqual(
    JSON.stringify(seenByAdapter),
    JSON.stringify([{ seats: 2 }]),
    "the tool result handed to the adapter carries the raw input",
  );
});

await test("toolDispatch.validateInput: a hook that throws refuses that call and the turn goes on", async () => {
  let ran = 0;
  const rejected: string[] = [];
  const { resultPromise } = runAgenticLoop(
    dispatchAdapter(
      [
        { id: "call_bad", name: "book", args: { seats: "boom" } },
        { id: "call_ok", name: "book", args: { seats: "2" } },
      ],
      {
        validateInput: async (_tool, args) => {
          if (args.seats === "boom") {
            throw new Error("validator fixture failure");
          }
          return { input: args };
        },
        onRejectedCall: (_name, error) => rejected.push(error),
        bareFailurePayload: true,
      },
    ),
    [],
    {
      tools: {
        book: {
          execute: async () => {
            ran++;
            return { booked: true };
          },
        },
      },
    },
  );
  const result = await resultPromise;
  assertEqual(
    result.finishReason,
    "stop",
    "a throwing validator ended the turn instead of refusing one call",
  );
  assertEqual(ran, 1, "the call after the refused one did not run");
  const refused = result.toolExecutions.find((e) => e.id === "call_bad");
  assertEqual(
    JSON.stringify(refused?.output),
    JSON.stringify({ error: "Tool book: input validation threw" }),
    "the refused call's payload is not a bare { error } with the refusal",
  );
  assertEqual(
    JSON.stringify(rejected),
    JSON.stringify(["Tool book: input validation threw"]),
    "onRejectedCall was not told about the call the throwing validator refused",
  );
});

await test("toolDispatch.recordToolTiming: tool results and the breaker's refusal carry times too", async () => {
  const seenByAdapter: Array<{ id: string; timed: boolean }> = [];
  const base = makeHydrationAdapter({
    toolCallsByStep: [
      [{ id: "call_1", name: "bad_tool", args: {} }],
      [{ id: "call_2", name: "bad_tool", args: {} }],
      [],
    ],
  });
  const { resultPromise } = runAgenticLoop(
    {
      ...base,
      toolFailureBreaker: { maxRetries: 1 },
      toolDispatch: { recordToolTiming: true },
      buildToolResultMessages: (conversation, _step, toolResults) => {
        seenByAdapter.push(
          ...toolResults.map((r) => ({
            id: r.id,
            timed: r.startTime instanceof Date && r.endTime instanceof Date,
          })),
        );
        return conversation;
      },
    },
    [],
    {
      tools: {
        bad_tool: {
          execute: async () => {
            throw new Error("fixture failure");
          },
        },
      },
    },
  );
  const result = await resultPromise;
  const refusedByBreaker = result.toolExecutions.find((e) => e.id === "call_2");
  assert(
    typeof refusedByBreaker?.error === "string" &&
      refusedByBreaker.error.includes("TOOL_PERMANENTLY_FAILED"),
    "precondition: the second call was not refused by the breaker",
  );
  assert(
    refusedByBreaker?.startTime instanceof Date &&
      refusedByBreaker.endTime instanceof Date,
    "the breaker's refusal was recorded without its times",
  );
  assertEqual(
    JSON.stringify(seenByAdapter),
    JSON.stringify([
      { id: "call_1", timed: true },
      { id: "call_2", timed: true },
    ]),
    "a tool result reached the adapter without its times",
  );
});

await test("toolDispatch.validateInput: a refused call counts against the failure breaker like a failed one", async () => {
  let validated = 0;
  const base = makeHydrationAdapter({
    toolCallsByStep: [
      [{ id: "call_1", name: "book", args: { seats: "two" } }],
      [{ id: "call_2", name: "book", args: { seats: "two" } }],
      [],
    ],
  });
  const { resultPromise } = runAgenticLoop(
    {
      ...base,
      toolFailureBreaker: { maxRetries: 1 },
      toolDispatch: {
        validateInput: async (_tool, args) => {
          validated++;
          return { input: args, error: "seats must be a number" };
        },
      },
    },
    [],
    { tools: { book: { execute: async () => ({ booked: true }) } } },
  );
  const result = await resultPromise;
  assertEqual(
    validated,
    1,
    "the breaker did not stop the second call before it was validated again",
  );
  const second = result.toolExecutions.find((e) => e.id === "call_2");
  assert(
    typeof second?.error === "string" &&
      second.error.includes("TOOL_PERMANENTLY_FAILED") &&
      second.error.includes("seats must be a number"),
    "the refused call was not counted by the breaker with its reason",
  );
});

await test("ownsStepRetry: the engine does not retry a step whose adapter retries its own request", async () => {
  const run = async (ownsStepRetry: boolean) => {
    let calls = 0;
    const adapter: AgenticLoopAdapter<FakeConversation> = {
      ...fakeAdapter([
        {
          text: "recovered",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 },
          rawStopReason: "end_turn",
          raw: undefined,
        },
      ]),
      ...(ownsStepRetry ? { ownsStepRetry: true } : {}),
      executeStep: async () => {
        calls++;
        if (calls === 1) {
          throw Object.assign(new Error("rate limited"), {
            statusCode: 429,
            retryAfterMs: 0,
          });
        }
        return {
          text: "recovered",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 },
          rawStopReason: "end_turn",
          raw: undefined,
        };
      },
    };
    const { resultPromise } = runAgenticLoop(adapter, { turns: [] }, {});
    const failed = await resultPromise.then(
      () => false,
      () => true,
    );
    return { calls, failed };
  };
  const engineRetries = await run(false);
  assertEqual(
    JSON.stringify(engineRetries),
    JSON.stringify({ calls: 2, failed: false }),
    "precondition: without the flag the engine no longer retries a 429",
  );
  const adapterRetries = await run(true);
  assertEqual(
    JSON.stringify(adapterRetries),
    JSON.stringify({ calls: 1, failed: true }),
    "the engine retried a step whose adapter owns the retry",
  );
});

await runSuite();
