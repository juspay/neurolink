#!/usr/bin/env tsx
import "dotenv/config";

/**
 * Continuous Test Suite — direct Anthropic native-loop characterization
 * (Plan 08, Task 8).
 *
 * Pins the observable behaviour of Anthropic's hand-rolled turn loop before it
 * moves onto `runAgenticLoop`, so the migration can be shown to change only
 * what it means to change.
 *
 * Everything drives the shipped surface: `new NeuroLink().stream()` from
 * `../dist/index.js`, no imports out of `src/`, nothing stubbed. The real
 * Anthropic SDK is redirected at a local server via `ANTHROPIC_BASE_URL` and
 * answered with genuine SSE framing, so the SDK's own event parsing runs.
 *
 * Every case sets `disableInternalFallback`. Without it this suite does not
 * characterize Anthropic's loop at all: when a turn ends unsuccessfully
 * NeuroLink falls back to another provider, and whether that fallback
 * succeeds depends entirely on which OTHER providers' credentials happen to
 * be in the environment. That is exactly how the step-cap case came to pass
 * here and fail in CI — locally the fallback to Vertex succeeded on ambient
 * credentials and hid the outcome; in CI it failed with a Vertex
 * configuration error that had nothing to do with Anthropic.
 *
 * Three things are deliberate and load-bearing:
 *
 *  - Env is snapshotted and restored around every case, and `api_key` auth is
 *    pinned with the OAuth variables cleared. An ambient dev-machine OAuth
 *    token would otherwise route construction down a different branch and
 *    silently invalidate the case. The same class of ambient leak turned a
 *    SageMaker suite green locally while it failed in CI.
 *  - The throttle fixture says "synthetic throttle fixture" rather than
 *    anything resembling a real rate-limit message, because the harness
 *    downgrades a failure whose text matches `isExpectedProviderError()` to a
 *    SKIP, which would let a genuine regression pass as green.
 *
 * Run: npx tsx test/continuous-test-suite-anthropic-loop-characterization.ts
 *      pnpm run test:anthropic-loop-characterization
 */

import { createServer, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import { trace } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { jsonSchema } from "../dist/index.js";
import { assert, defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import type { Tool } from "../src/lib/types/index.js";

assertDistFresh();

const { test, section, runSuite } = defineSuite(
  "Anthropic loop characterization",
  // Every case here points ANTHROPIC_BASE_URL at a 127.0.0.1 stand-in, so
  // nothing in this file waits on a network. Without `offline` the harness
  // downgrades a case that exceeds `perTestTimeoutMs` to SKIP and still
  // reports the suite green — and a hang is the exact regression mode of the
  // interrupted-turn cases below: if the whole-stream timer stops being armed,
  // the turn never ends and the suite would go quiet instead of red.
  { offline: true },
);

// Registered BEFORE NeuroLink is imported, so its tracers bind to this
// provider. Only the span-attribute case below reads the exporter; for every
// other case it is an inert extra span processor.
const spanExporter = new InMemorySpanExporter();
new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(spanExporter)],
}).register();

const { NeuroLink } = await import("../dist/index.js");

const MODEL = "claude-3-5-sonnet-20241022";

const TOUCHED_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_METHOD",
  "ANTHROPIC_OAUTH_TOKEN",
  "CLAUDE_OAUTH_TOKEN",
] as const;

function withAnthropicEnv(port: number): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const key of TOUCHED_ENV_VARS) {
    saved[key] = process.env[key];
  }
  process.env.ANTHROPIC_API_KEY = "test-key";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.ANTHROPIC_AUTH_METHOD = "api_key";
  delete process.env.ANTHROPIC_OAUTH_TOKEN;
  delete process.env.CLAUDE_OAUTH_TOKEN;
  return () => {
    for (const key of TOUCHED_ENV_VARS) {
      const prior = saved[key];
      if (prior === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prior;
      }
    }
  };
}

function sse(event: string, payload: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...payload })}\n\n`;
}

/** A turn that emits text and stops. */
function textTurn(text: string): string[] {
  return [
    sse("message_start", {
      message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 0 } },
    }),
    sse("content_block_start", {
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    sse("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text },
    }),
    sse("content_block_stop", { index: 0 }),
    sse("message_delta", {
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 4 },
    }),
    sse("message_stop", {}),
  ];
}

/** A turn that asks for one tool call. */
function toolTurn(
  name: string,
  input: Record<string, unknown>,
  id = "toolu_1",
  leadingText?: string,
): string[] {
  const frames: string[] = [
    sse("message_start", {
      message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 0 } },
    }),
  ];
  let index = 0;
  if (leadingText !== undefined) {
    frames.push(
      sse("content_block_start", {
        index,
        content_block: { type: "text", text: "" },
      }),
      sse("content_block_delta", {
        index,
        delta: { type: "text_delta", text: leadingText },
      }),
      sse("content_block_stop", { index }),
    );
    index++;
  }
  frames.push(
    sse("content_block_start", {
      index,
      content_block: { type: "tool_use", id, name, input: {} },
    }),
    sse("content_block_delta", {
      index,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
    }),
    sse("content_block_stop", { index }),
    sse("message_delta", {
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 6 },
    }),
    sse("message_stop", {}),
  );
  return frames;
}

type StandInCall = { body: Record<string, unknown> };

type StandIn = {
  calls: StandInCall[];
  port: number;
  close: () => Promise<void>;
};

/** Tool names declared to the model on a given request. */
function declaredToolNames(call: StandInCall | undefined): string[] {
  const tools = (call?.body?.tools ?? []) as Array<{ name?: string }>;
  return tools
    .map((t) => t.name)
    .filter((n): n is string => typeof n === "string");
}

/** tool_result blocks carried back to the model on a given request. */
function toolResults(
  call: StandInCall | undefined,
): Array<{ is_error?: boolean; content?: unknown }> {
  const messages = (call?.body?.messages ?? []) as Array<{
    content?: unknown;
  }>;
  const blocks: Array<{ is_error?: boolean; content?: unknown }> = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content as Array<Record<string, unknown>>) {
      if (block?.type === "tool_result") {
        blocks.push(block as { is_error?: boolean; content?: unknown });
      }
    }
  }
  return blocks;
}

async function startStandIn(
  reply: (callIndex: number) => string[],
  holdTerminal = false,
): Promise<StandIn> {
  const calls: StandInCall[] = [];
  const heldResponses = new Set<ServerResponse>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parseBody = (): Record<string, unknown> => {
        try {
          return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          return {};
        }
      };
      calls.push({ body: parseBody() });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const frames = reply(calls.length - 1);
      if (holdTerminal) {
        const terminalIndex = frames.findIndex((frame) =>
          frame.startsWith("event: message_delta"),
        );
        assert(
          terminalIndex > 0,
          "The owned terminal barrier requires a terminal frame",
        );
        // A consumed text chunk does not prove the background parser has not
        // reached a terminal event. Keep that event off the wire until abort.
        heldResponses.add(res);
        res.on("close", () => heldResponses.delete(res));
        for (const frame of frames.slice(0, terminalIndex)) {
          res.write(frame);
        }
        return;
      }
      for (const frame of frames) {
        res.write(frame);
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    calls,
    port: typeof address === "object" && address ? address.port : 0,
    close: () =>
      new Promise<void>((resolve) => {
        for (const response of heldResponses) {
          response.destroy();
        }
        server.close(() => resolve());
      }),
  };
}

function customTool(counter: { calls: number }): Record<string, Tool> {
  return {
    lookup: {
      description: "look a value up",
      inputSchema: jsonSchema({
        type: "object",
        properties: {},
        additionalProperties: true,
      }),
      execute: async () => {
        counter.calls++;
        return { found: true };
      },
    },
  };
}

section("streaming turn shape");

await test("a text-only turn streams its text and stops after one call", async () => {
  const server = await startStandIn(() => textTurn("hello from anthropic"));
  const restore = withAnthropicEnv(server.port);
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "hi" },
      provider: "anthropic",
      disableInternalFallback: true,
      model: MODEL,
      maxTokens: 32,
    });
    let text = "";
    for await (const chunk of result.stream) {
      if ("content" in chunk && typeof chunk.content === "string") {
        text += chunk.content;
      }
    }
    assert(
      text.includes("hello from anthropic"),
      "the streamed text was not surfaced to the consumer",
    );
    assert(
      server.calls.length === 1,
      `a text-only turn should take exactly one call, took ${server.calls.length}`,
    );
  } finally {
    restore();
    await server.close();
  }
});

section("caller-supplied tools");

await test("a caller's own tool is declared and executed, and its result returns to the model", async () => {
  // Bedrock advertised caller tools and then failed every call to them,
  // because declaration and execution resolved from different sources. This
  // pins that Anthropic does not share that split.
  const server = await startStandIn((i) =>
    i === 0 ? toolTurn("lookup", { q: "x" }) : textTurn("done"),
  );
  const restore = withAnthropicEnv(server.port);
  const counter = { calls: 0 };
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "look something up" },
      provider: "anthropic",
      disableInternalFallback: true,
      model: MODEL,
      maxTokens: 32,
      maxSteps: 3,
      disableTools: false,
      tools: customTool(counter),
    });
    let text = "";
    for await (const chunk of result.stream) {
      if ("content" in chunk && typeof chunk.content === "string") {
        text += chunk.content;
      }
    }
    assert(
      declaredToolNames(server.calls[0]).includes("lookup"),
      "the caller's tool was not declared to the model",
    );
    assert(
      server.calls.length === 2,
      `a tool round trip should take exactly two calls, took ${server.calls.length}`,
    );
    assert(
      counter.calls === 1,
      "the caller's tool did not execute exactly once",
    );
    const results = toolResults(server.calls[1]);
    assert(
      results.length === 1 && results[0]?.is_error !== true,
      "a successful tool result was not carried back to the model",
    );
    assert(text.includes("done"), "the final turn's text was not surfaced");
  } finally {
    restore();
    await server.close();
  }
});

section("assistant text preceding a tool call");

await test("text emitted before a tool call survives into the next request", async () => {
  // The same defect found in Bedrock's adapter: text that arrives before the
  // tool_use block must still reach the assistant turn replayed on the next
  // step, or the model stops seeing its own reasoning mid-turn.
  const server = await startStandIn((i) =>
    i === 0
      ? toolTurn("lookup", {}, "toolu_1", "let me check")
      : textTurn("done"),
  );
  const restore = withAnthropicEnv(server.port);
  const counter = { calls: 0 };
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "look something up" },
      provider: "anthropic",
      disableInternalFallback: true,
      model: MODEL,
      maxTokens: 32,
      maxSteps: 3,
      disableTools: false,
      tools: customTool(counter),
    });
    let streamed = "";
    for await (const chunk of result.stream) {
      if ("content" in chunk && typeof chunk.content === "string") {
        streamed += chunk.content;
      }
    }
    assert(
      streamed.includes("let me check"),
      "the pre-tool-call text never reached the consumer",
    );
    const replayed = JSON.stringify(server.calls[1]?.body ?? {});
    assert(
      replayed.includes("let me check"),
      "the pre-tool-call text was dropped from the conversation sent back to the model",
    );
  } finally {
    restore();
    await server.close();
  }
});

section("step cap");

await test("a model that never stops calling tools is bounded by maxSteps", async () => {
  const server = await startStandIn((i) =>
    toolTurn("lookup", { n: i }, `toolu_${i}`),
  );
  const restore = withAnthropicEnv(server.port);
  const counter = { calls: 0 };
  try {
    const nl = new NeuroLink();
    let failed = false;
    try {
      const result = await nl.stream({
        input: { text: "keep going" },
        provider: "anthropic",
        disableInternalFallback: true,
        model: MODEL,
        maxTokens: 32,
        maxSteps: 3,
        disableTools: false,
        tools: customTool(counter),
      });
      for await (const chunk of result.stream) {
        void chunk;
      }
    } catch (error) {
      failed = true;
      // Printed, never interpolated into an assertion message: the harness
      // downgrades a failure whose text matches isExpectedProviderError() to
      // a SKIP, so provider wording must not reach an assert. This turn is
      // bounded identically everywhere, but whether reaching the bound throws
      // has differed between this machine and CI, and the name is what tells
      // them apart.
      const name = error instanceof Error ? error.constructor.name : "unknown";
      const message = error instanceof Error ? error.message : String(error);
      // The message goes to stdout, never into an assertion. Only assertion
      // text is matched by isExpectedProviderError(), so printing it cannot
      // downgrade a real failure to a skip — and the first round's coarse
      // classifier ("tool-resolution" vs "other") returned "other", which
      // ruled out the leading theory without naming the actual cause.
      console.log(`    [diagnostic] step-cap turn threw: kind=${name}`);
      console.log(`    [diagnostic] message: ${message.slice(0, 300)}`);
      const cause = (error as { cause?: unknown })?.cause;
      if (cause !== undefined) {
        const causeMessage =
          cause instanceof Error ? cause.message : String(cause);
        console.log(`    [diagnostic] cause: ${causeMessage.slice(0, 200)}`);
      }
    }
    // Both numbers are recorded rather than asserted against an assumed
    // value: the point of characterizing is to learn what this loop does,
    // and the migration must then reproduce it or say why it differs.
    assert(
      server.calls.length > 0 && server.calls.length <= 5,
      `a maxSteps=3 turn made ${server.calls.length} calls, outside the plausible 1..5 range`,
    );
    assert(
      server.calls.length === 3,
      `maxSteps=3 should bound the turn at 3 calls, but it made ${server.calls.length}`,
    );
    console.log(
      `    [diagnostic] step-cap turn: calls=${server.calls.length} threw=${failed}`,
    );
    assert(!failed, "reaching the step cap should not fail the turn");
  } finally {
    restore();
    await server.close();
  }
});

section("structured output");

await test("a truncated final_result payload survives verbatim instead of collapsing to an empty object", async () => {
  // Load-bearing, and the reason it is pinned here: the loop extracts the
  // terminal structured-output call with `stringifyFinalResultInput`, which
  // returns the RAW accumulated input_json when it does not parse. A payload
  // cut off by the token cap therefore reaches the caller's coercion layer
  // intact and can be repaired into a partial object.
  //
  // The obvious-looking alternative — parse the arguments, then re-stringify
  // them — turns exactly this case into "{}" and loses the whole answer,
  // because a truncated JSON string parses to nothing. Anything that migrates
  // this loop must keep the verbatim path.
  const truncated = '{"title":"a very long answer that was cut off mid-str';
  const server = await startStandIn(() => [
    sse("message_start", {
      message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 0 } },
    }),
    sse("content_block_start", {
      index: 0,
      content_block: {
        type: "tool_use",
        id: "toolu_f",
        name: "final_result",
        input: {},
      },
    }),
    sse("content_block_delta", {
      index: 0,
      delta: { type: "input_json_delta", partial_json: truncated },
    }),
    sse("content_block_stop", { index: 0 }),
    sse("message_delta", {
      delta: { stop_reason: "max_tokens" },
      usage: { output_tokens: 64 },
    }),
    sse("message_stop", {}),
  ]);
  const restore = withAnthropicEnv(server.port);
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "answer in json" },
      provider: "anthropic",
      disableInternalFallback: true,
      model: MODEL,
      maxTokens: 32,
      schema: z.object({ title: z.string() }),
    });
    let text = "";
    for await (const chunk of result.stream) {
      if ("content" in chunk && typeof chunk.content === "string") {
        text += chunk.content;
      }
    }
    console.log(
      `    [diagnostic] structured stream produced: ${text.slice(0, 120)}`,
    );
    assert(
      text.includes("a very long answer that was cut off"),
      "the truncated structured payload did not survive to the consumer",
    );
    assert(
      text.trim() !== "{}",
      "the truncated structured payload collapsed to an empty object",
    );
  } finally {
    restore();
    await server.close();
  }
});

section("retry telemetry");

await test("a native loop turn records the provider attempt count on the active span", async () => {
  // Before this loop moved onto the shared engine it called
  //   withProviderRetry(fn, trace.getActiveSpan() ?? undefined, label)
  // and withProviderRetry writes provider.total_attempts on that span
  // after every completed attempt, retried or not. The engine passed
  // `undefined` in its place, so the attribute stopped being emitted for
  // every native Anthropic turn — invisibly, because nothing asserted on it.
  //
  // One tool step so the turn actually runs on the agentic loop rather than a
  // single-shot call.
  const server = await startStandIn((i) =>
    i === 0 ? toolTurn("lookup", { q: "x" }) : textTurn("done"),
  );
  const restore = withAnthropicEnv(server.port);
  const counter = { calls: 0 };
  spanExporter.reset();
  // The turn runs under a span of the caller's own, so the assertions below
  // can tell this turn's `stream` span from any other span that
  // happens to share the name.
  let callerSpanId = "";
  try {
    const nl = new NeuroLink();
    await trace
      .getTracer("anthropic-loop-characterization")
      .startActiveSpan("caller-turn", async (callerSpan) => {
        callerSpanId = callerSpan.spanContext().spanId;
        try {
          const result = await nl.stream({
            input: { text: "look something up" },
            provider: "anthropic",
            disableInternalFallback: true,
            model: MODEL,
            maxTokens: 32,
            maxSteps: 3,
            disableTools: false,
            tools: customTool(counter),
          });
          for await (const chunk of result.stream) {
            void chunk;
          }
        } finally {
          callerSpan.end();
        }
      });
  } finally {
    restore();
    await server.close();
  }
  const ATTR = "provider.total_attempts";
  const carrying = spanExporter
    .getFinishedSpans()
    .filter((span: ReadableSpan) => span.attributes[ATTR] !== undefined);
  console.log(
    `    [diagnostic] anthropic retry telemetry: toolCalls=${counter.calls} spansWithAttr=${carrying.length} names=${carrying.map((s2: ReadableSpan) => s2.name).join("|")} values=${carrying
      .map((span: ReadableSpan) => String(span.attributes[ATTR]))
      .join(",")}`,
  );
  assert(
    counter.calls === 1,
    "the turn did not run a tool step, so it never reached the agentic loop",
  );
  assert(
    carrying.length > 0,
    "no span carries the provider attempt count, so the loop is not passing one",
  );
  // Named, not merely present. The attribute lands on the turn's own
  // `stream` span — the one NeuroLink opens around the request, which
  // is what `trace.getActiveSpan()` resolves to when the client hands its span
  // to the loop. Pinning the name is what stops this passing on an attribute
  // some unrelated provider path wrote on a different span.
  //
  // The call is wrapped in the test's own `startActiveSpan`, but the attribute
  // does not land on that wrapper: NeuroLink opens `stream` beneath it
  // and the loop is handed that child, so the wrapper stays bare. Parentage is
  // therefore what ties the carrying span to THIS turn: it must be the one
  // `stream` span whose parent is the caller's span, not merely any
  // span of that name.
  assert(
    carrying.length === 1 && carrying[0].name === "stream.attempt",
    "the attempt count was recorded on some span other than the turn's own",
  );
  const root = spanExporter
    .getFinishedSpans()
    .find(
      (span: ReadableSpan) =>
        span.spanContext().spanId === carrying[0].parentSpanContext?.spanId,
    );
  assert(
    root?.name === "stream" && root.parentSpanContext?.spanId === callerSpanId,
    "the span carrying the attempt count is not this caller's turn span",
  );
  // Every step of a clean turn succeeds first try, so each recorded count is 1.
  // Asserting the VALUE and not merely the key's presence keeps a broken
  // attempt counter from passing.
  assert(
    carrying.every((span: ReadableSpan) => span.attributes[ATTR] === 1),
    "a step reported an attempt count other than the single attempt it made",
  );
});

section("step cap vs internal fallback");

await test("fallbackOnMaxSteps: false surfaces a capped turn instead of retrying it", async () => {
  // A step-capped turn produces no text, so the SDK's no-output gate would
  // retry the whole request on the fallback route — spending a second turn
  // to exceed a budget the caller set deliberately. fallbackOnMaxSteps:
  // false marks the cap as the caller's own bound and keeps the turn.
  //
  // The fallback route is pinned back at this same stand-in, so a fired
  // fallback is directly visible as a SECOND capped turn: exactly 3 calls
  // proves the gate never fired (removing the gate clause flips this to 6).
  const server = await startStandIn((i) =>
    toolTurn("lookup", { n: i }, `toolu_${i}`),
  );
  const restore = withAnthropicEnv(server.port);
  // The per-call route below outranks these, but clear them anyway so a
  // developer .env cannot change what a *fired* fallback would do.
  const savedFallbackEnv = {
    provider: process.env.FALLBACK_PROVIDER,
    model: process.env.FALLBACK_MODEL,
  };
  delete process.env.FALLBACK_PROVIDER;
  delete process.env.FALLBACK_MODEL;
  const counter = { calls: 0 };
  let resolvedStopReason: unknown;
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "keep going" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 3,
      disableTools: false,
      tools: customTool(counter),
      fallbackOnMaxSteps: false,
      // Deterministic route: if the gate fires anyway, the retry lands back
      // on this stand-in and doubles the call count.
      fallbackProvider: "anthropic",
      fallbackModel: MODEL,
    });
    for await (const chunk of result.stream) {
      void chunk;
    }
    // metadata is the mutable-reference contract: the loop resolves
    // stopReason onto this same object by the time the stream is drained.
    resolvedStopReason = result.metadata?.stopReason;
  } catch {
    // The call count is what is pinned.
  } finally {
    restore();
    if (savedFallbackEnv.provider !== undefined) {
      process.env.FALLBACK_PROVIDER = savedFallbackEnv.provider;
    }
    if (savedFallbackEnv.model !== undefined) {
      process.env.FALLBACK_MODEL = savedFallbackEnv.model;
    }
    await server.close();
  }
  console.log(
    `    [diagnostic] capped-no-fallback: calls=${server.calls.length} toolExecs=${counter.calls} stopReason=${String(resolvedStopReason)}`,
  );
  assert(
    server.calls.length === 3,
    `a capped turn with fallbackOnMaxSteps:false should stop at 3 calls, made ${server.calls.length}`,
  );
  assert(
    resolvedStopReason === "step-cap",
    "the capped turn should surface stopReason step-cap to the caller",
  );
});

// ---------------------------------------------------------------------------
// generate-path turn-budget semantics (non-streaming doGenerate)
//
// Pins the 2026-09-01 curator/yama incident class: `timeout` alone used to
// bound the ENTIRE multi-step generate loop, so a caller passing
// `{ timeout: 300s, turnTimeoutMs: 40min }` was killed at 300s flat, and the
// kill surfaced as the SDK's generic cancel ("Request was aborted.") logged
// as a provider failure. The three cases below pin the repaired contract:
// turnTimeoutMs owns the whole-turn cap, `timeout` bounds each model call,
// an internal timer's kill carries the timer's own identity, and a genuine
// caller cancel never consults the fallback callback.
// ---------------------------------------------------------------------------

type JsonTurn = {
  delayMs: number;
  message: Record<string, unknown>;
};

/** Non-streaming Messages response that asks for one tool call. */
function jsonToolTurn(name: string, id: string): Record<string, unknown> {
  return {
    id,
    type: "message",
    role: "assistant",
    model: MODEL,
    content: [{ type: "tool_use", id: `${id}_use`, name, input: {} }],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 6 },
  };
}

/** Non-streaming Messages response that answers with text and stops. */
function jsonTextTurn(text: string): Record<string, unknown> {
  return {
    id: "msg_final",
    type: "message",
    role: "assistant",
    model: MODEL,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 4 },
  };
}

/** JSON stand-in for the non-streaming generate path, with per-call delay. */
async function startJsonStandIn(
  reply: (callIndex: number) => JsonTurn,
): Promise<StandIn> {
  const calls: StandInCall[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parseBody = (): Record<string, unknown> => {
        try {
          return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          return {};
        }
      };
      calls.push({ body: parseBody() });
      const turn = reply(calls.length - 1);
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(turn.message));
      }, turn.delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    calls,
    port: typeof address === "object" && address ? address.port : 0,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

section("generate-path turn budget semantics");

await test("an explicit turnTimeoutMs owns the whole-turn cap; timeout stays per-call", async () => {
  // Three model calls of ~1s each under a per-call `timeout` of 2.5s and a
  // turn cap of 30s. The pre-fix behavior armed the 2.5s value over the
  // WHOLE loop and killed the turn mid-call 3.
  const server = await startJsonStandIn((i) =>
    i === 0
      ? { delayMs: 1_000, message: jsonToolTurn("lookup", "msg_1") }
      : i === 1
        ? { delayMs: 1_000, message: jsonToolTurn("lookup", "msg_2") }
        : { delayMs: 1_000, message: jsonTextTurn("budget respected") },
  );
  const restore = withAnthropicEnv(server.port);
  const counter = { calls: 0 };
  try {
    const nl = new NeuroLink();
    const result = await nl.generate({
      input: { text: "do the slow thing" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 5,
      disableTools: false,
      tools: customTool(counter),
      timeout: 2_500,
      turnTimeoutMs: 30_000,
    });
    assert(
      (result.content ?? "").includes("budget respected"),
      "the turn did not run to completion under an explicit turn cap",
    );
    assert(
      server.calls.length === 3,
      `the tool loop should take exactly three calls, took ${server.calls.length}`,
    );
    assert(counter.calls === 2, "the tool did not execute exactly twice");
  } finally {
    restore();
    await server.close();
  }
});

await test("a per-call timeout kill carries the timer's identity, not the SDK cancel shape", async () => {
  // One call that outlives `timeout`. The surfaced error must say what
  // actually happened (the timer fired) — the pre-fix behavior surfaced the
  // Anthropic SDK's generic cancel wording, which reads as a caller abort.
  const server = await startJsonStandIn(() => ({
    delayMs: 3_000,
    message: jsonTextTurn("too late"),
  }));
  const restore = withAnthropicEnv(server.port);
  let thrown: Error | undefined;
  try {
    const nl = new NeuroLink();
    await nl.generate({
      input: { text: "hang" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      timeout: 1_000,
    });
  } catch (error) {
    thrown = error instanceof Error ? error : new Error("non-error thrown");
  } finally {
    restore();
    await server.close();
  }
  assert(thrown !== undefined, "the timer did not end the call at all");
  const text = thrown?.message ?? "";
  assert(
    text.includes("timed out"),
    "the timer's own identity did not surface on the thrown error",
  );
  assert(
    !text.includes("Request was aborted"),
    "the SDK's generic cancel shape leaked through instead of the timer identity",
  );
});

await test("a caller abort never consults the providerFallback callback", async () => {
  // A genuine cancel (the caller's own signal) must bubble as an abort —
  // pre-fix, the SDK's cancel wording was not classified as an abort, so
  // the fallback callback was consulted and the turn re-ran elsewhere.
  const server = await startJsonStandIn(() => ({
    delayMs: 2_500,
    message: jsonTextTurn("should never arrive"),
  }));
  const restore = withAnthropicEnv(server.port);
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 250);
  let fallbackConsulted = 0;
  let thrown = false;
  try {
    const nl = new NeuroLink();
    await nl.generate({
      input: { text: "cancel me" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      timeout: 10_000,
      abortSignal: controller.signal,
      providerFallback: async () => {
        fallbackConsulted++;
        return null;
      },
    });
  } catch {
    thrown = true;
  } finally {
    clearTimeout(abortTimer);
    restore();
    await server.close();
  }
  assert(thrown, "the caller's cancel did not end the turn");
  assert(
    fallbackConsulted === 0,
    `a caller cancel must not consult the fallback callback, consulted ${fallbackConsulted} time(s)`,
  );
});

// ---------------------------------------------------------------------------
// terminal truth: a turn that did NOT finish on its own
//
// The native stream path drains the engine and then reports the turn with
// `mapFinishReason(rawStopReason, …)`. A turn cut short by an abort or a
// deadline never receives a `message_delta`, so `rawStopReason` is undefined
// and that mapping lands on "stop" — the same value a model that answered and
// stopped produces. A caller cannot tell the two apart, which is the whole
// point of `metadata.stopReason`.
//
// These three cases pin the repaired contract: an abort says "aborted", a
// blown `turnTimeoutMs` says "time-limit", and a turn that really did end on
// its own is untouched.
// ---------------------------------------------------------------------------

/** The opening of a text turn: no `message_delta`, no `message_stop`. */
function openingTextFrames(text: string): string[] {
  return [
    sse("message_start", {
      message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 0 } },
    }),
    sse("content_block_start", {
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    sse("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text },
    }),
  ];
}

/**
 * A stand-in that writes an opening burst of SSE frames and then HOLDS the
 * connection open forever.
 *
 * Every "the turn ended before the model did" case needs the interruption to
 * arrive while the SDK is parked waiting for the next event — a server that
 * ends the response first would let the turn finish normally and characterize
 * nothing. `release()` destroys the held sockets so `close()` can resolve.
 */
async function startHoldingStandIn(
  opening: (callIndex: number) => string[],
): Promise<StandIn & { release: () => void }> {
  const calls: StandInCall[] = [];
  const held = new Set<ServerResponse>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parseBody = (): Record<string, unknown> => {
        try {
          return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          return {};
        }
      };
      calls.push({ body: parseBody() });
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of opening(calls.length - 1)) {
        res.write(frame);
      }
      held.add(res);
      res.on("close", () => held.delete(res));
      // Deliberately never `res.end()`.
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const release = () => {
    for (const res of held) {
      res.destroy();
    }
    held.clear();
  };
  return {
    calls,
    port: typeof address === "object" && address ? address.port : 0,
    release,
    close: () =>
      new Promise<void>((resolve) => {
        release();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/**
 * The Langfuse level of every `anthropic.generation` span. A finish reason
 * that is not a normal stop reaches Langfuse only as a WARNING level.
 */
function generationLevels(): string[] {
  return spanExporter
    .getFinishedSpans()
    .filter(
      (span: ReadableSpan) =>
        span.attributes["langfuse.observation.type"] === "generation",
    )
    .map((span: ReadableSpan) =>
      String(span.attributes["langfuse.observation.level"] ?? "DEFAULT"),
    );
}

/**
 * The provider's own finish reason on every generation span, which is what
 * tells a stop the model chose from one the caller or a limit forced.
 */
function generationFinishReasons(): string[] {
  return spanExporter
    .getFinishedSpans()
    .filter(
      (span: ReadableSpan) =>
        span.attributes["langfuse.observation.type"] === "generation",
    )
    .map((span: ReadableSpan) =>
      String(span.attributes["langfuse.observation.metadata.finishReason"]),
    );
}

section("terminal truth for interrupted turns");

await test("a caller abort mid-stream is reported as an aborted turn, not a normal stop", async () => {
  const server = await startHoldingStandIn(() =>
    openingTextFrames("partial answer"),
  );
  const restore = withAnthropicEnv(server.port);
  const controller = new AbortController();
  spanExporter.reset();
  let streamed = "";
  let threw: string | undefined;
  let stopReason: unknown;
  let finishReason: unknown;
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "start talking" },
      provider: "anthropic",
      disableInternalFallback: true,
      model: MODEL,
      maxTokens: 32,
      abortSignal: controller.signal,
    });
    try {
      for await (const chunk of result.stream) {
        if ("content" in chunk && typeof chunk.content === "string") {
          streamed += chunk.content;
          if (
            streamed.includes("partial answer") &&
            !controller.signal.aborted
          ) {
            controller.abort();
          }
        }
      }
    } catch (error) {
      threw = error instanceof Error ? error.constructor.name : "unknown";
    }
    // metadata is the mutable-reference contract: read it after draining.
    stopReason = result.metadata?.stopReason;
    finishReason = result.metadata?.finishReason;
  } finally {
    restore();
    await server.close();
  }
  // The span ends inside the finish promise's continuation.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const finishes = generationLevels();
  console.log(
    `    [diagnostic] abort mid-stream: text=${JSON.stringify(streamed)} stopReason=${String(stopReason)} finishReason=${String(finishReason)} threw=${String(threw)} spanFinish=${finishes.join(",")}`,
  );
  assert(
    streamed.includes("partial answer"),
    "the partial text produced before the abort never reached the consumer",
  );
  assert(
    stopReason === "aborted",
    `an aborted turn must report stopReason "aborted", reported ${String(stopReason)}`,
  );
  assert(
    finishReason === "other",
    `an aborted turn must report finishReason "other", reported ${String(finishReason)}`,
  );
  assert(
    finishes.length === 1 && finishes[0] === "WARNING",
    "the generation span must carry exactly one WARNING level for the aborted turn",
  );
  assert(
    generationFinishReasons().join(",") === "other",
    "the generation span must record the finish reason other for the aborted turn",
  );
});

await test("a turn that outlives turnTimeoutMs is reported as a time limit, not a normal stop", async () => {
  const server = await startHoldingStandIn(() =>
    openingTextFrames("thinking out loud"),
  );
  const restore = withAnthropicEnv(server.port);
  spanExporter.reset();
  let streamed = "";
  let threw: string | undefined;
  let stopReason: unknown;
  let finishReason: unknown;
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "take your time" },
      provider: "anthropic",
      disableInternalFallback: true,
      model: MODEL,
      maxTokens: 32,
      turnTimeoutMs: 200,
    });
    try {
      for await (const chunk of result.stream) {
        if ("content" in chunk && typeof chunk.content === "string") {
          streamed += chunk.content;
        }
      }
    } catch (error) {
      threw = error instanceof Error ? error.constructor.name : "unknown";
    }
    stopReason = result.metadata?.stopReason;
    finishReason = result.metadata?.finishReason;
  } finally {
    restore();
    await server.close();
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  const finishes = generationLevels();
  console.log(
    `    [diagnostic] turnTimeoutMs 200: text=${JSON.stringify(streamed)} stopReason=${String(stopReason)} finishReason=${String(finishReason)} threw=${String(threw)} spanFinish=${finishes.join(",")}`,
  );
  assert(
    stopReason === "time-limit",
    `a turn killed by turnTimeoutMs must report stopReason "time-limit", reported ${String(stopReason)}`,
  );
  assert(
    finishReason === "other",
    `a timed-out turn must report finishReason "other", reported ${String(finishReason)}`,
  );
  assert(
    finishes.length === 1 && finishes[0] === "WARNING",
    "the generation span did not carry exactly one WARNING level for the timed-out turn",
  );
  assert(
    generationFinishReasons().join(",") === "other",
    "the generation span did not record the finish reason other for the timed-out turn",
  );
});

await test("a turn the model ended itself still reports a plain stop", async () => {
  // The regression guard for the two cases above: the interrupted-turn
  // branch must not fire on a turn that reached `message_stop` normally.
  const server = await startStandIn(() => textTurn("all done"));
  const restore = withAnthropicEnv(server.port);
  spanExporter.reset();
  let streamed = "";
  let stopReason: unknown;
  let finishReason: unknown;
  try {
    const nl = new NeuroLink();
    const result = await nl.stream({
      input: { text: "answer briefly" },
      provider: "anthropic",
      disableInternalFallback: true,
      model: MODEL,
      maxTokens: 32,
    });
    for await (const chunk of result.stream) {
      if ("content" in chunk && typeof chunk.content === "string") {
        streamed += chunk.content;
      }
    }
    stopReason = result.metadata?.stopReason;
    finishReason = result.metadata?.finishReason;
  } finally {
    restore();
    await server.close();
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  const finishes = generationLevels();
  console.log(
    `    [diagnostic] clean turn: text=${JSON.stringify(streamed)} stopReason=${String(stopReason)} finishReason=${String(finishReason)} spanFinish=${finishes.join(",")}`,
  );
  assert(
    streamed.includes("all done"),
    "the clean turn's text was not surfaced",
  );
  assert(
    finishReason === "stop",
    `a clean turn must still report finishReason "stop", reported ${String(finishReason)}`,
  );
  assert(
    stopReason === undefined,
    `a clean turn must not claim an interrupted stopReason, claimed ${String(stopReason)}`,
  );
  assert(
    finishes.length === 1 && finishes[0] === "DEFAULT",
    "a clean turn must leave its single generation span at the default level",
  );
  assert(
    generationFinishReasons().join(",") === "end_turn",
    "a clean turn must record its provider stop reason verbatim on the generation span",
  );
});

await test("an abort is graded by what the stream delivered, not by what the consumer read", async () => {
  // Recorded because a reviewer proposed adding a `normalTerminalCompletion`
  // flag so that an abort landing AFTER normal completion would keep "stop"
  // instead of reporting "other". This case pins what the two abort
  // positions actually do, so the question is answerable from a run rather
  // than from reading the guard.
  //
  // Both stand-ins define the same conformant turn. The in-flight fixture
  // holds message_delta/message_stop off the wire until the caller aborts;
  // the post-drain fixture sends them normally. A scoped async iterator may
  // let parsing run ahead of the first consumed chunk, so consumption alone
  // cannot establish that the provider has not delivered its terminal event.
  //
  //  - in-flight: the abort lands on the first content chunk. All of the
  //    model's text still reaches the consumer, but the terminal events were
  //    never parsed — which is why rawFinishReason is absent. The turn is
  //    reported as aborted, and that is the truth: nothing ever said the
  //    model was done.
  //  - post-drain: the abort lands after the stream has fully ended. The
  //    loop has already exited, so it changes nothing retroactively and the
  //    provider's own reason survives.
  //
  // The reviewer's case is the second one, and it already reports "stop"
  // without a flag. What stays open — deliberately not decided here — is
  // whether a turn that was cancelled while its whole answer happened to
  // arrive should read as "aborted"; today it does, and this case is what
  // makes that choice visible if it is ever revisited.
  const observed: Record<string, string> = {};
  for (const position of ["in-flight", "post-drain"] as const) {
    const server = await startStandIn(
      () => textTurn("all done"),
      position === "in-flight",
    );
    const restore = withAnthropicEnv(server.port);
    const controller = new AbortController();
    let streamed = "";
    let threw = false;
    try {
      const nl = new NeuroLink();
      const result = await nl.stream({
        input: { text: "say something short" },
        provider: "anthropic",
        disableInternalFallback: true,
        model: MODEL,
        maxTokens: 32,
        abortSignal: controller.signal,
      });
      try {
        for await (const chunk of result.stream) {
          if ("content" in chunk && typeof chunk.content === "string") {
            streamed += chunk.content;
            if (
              position === "in-flight" &&
              streamed.length > 0 &&
              !controller.signal.aborted
            ) {
              controller.abort();
            }
          }
        }
      } catch {
        threw = true;
      }
      if (position === "post-drain" && !controller.signal.aborted) {
        controller.abort();
      }
      observed[position] =
        `text=${JSON.stringify(streamed)} stopReason=${String(result.metadata?.stopReason)} finishReason=${String(result.metadata?.finishReason)} rawFinishReason=${String(result.metadata?.rawFinishReason)} threw=${threw}`;
      observed[`${position}.stopReason`] = String(result.metadata?.stopReason);
      observed[`${position}.finishReason`] = String(
        result.metadata?.finishReason,
      );
      observed[`${position}.rawFinishReason`] = String(
        result.metadata?.rawFinishReason,
      );
      observed[`${position}.text`] = streamed;
    } finally {
      restore();
      await server.close();
    }
  }
  console.log(`    [diagnostic] in-flight:  ${observed["in-flight"]}`);
  console.log(`    [diagnostic] post-drain: ${observed["post-drain"]}`);

  // Both positions deliver the model's whole answer; that is what makes the
  // difference in grading interesting rather than obvious.
  assert(
    observed["in-flight.text"] === "all done" &&
      observed["post-drain.text"] === "all done",
    `both turns must deliver the full text, delivered ${JSON.stringify(observed["in-flight.text"])} and ${JSON.stringify(observed["post-drain.text"])}`,
  );
  assert(
    observed["in-flight.stopReason"] === "aborted" &&
      observed["in-flight.finishReason"] === "other",
    `an abort mid-stream must report an aborted turn, reported ${observed["in-flight.stopReason"]} / ${observed["in-flight.finishReason"]}`,
  );
  assert(
    observed["in-flight.rawFinishReason"] === "undefined",
    `an abort mid-stream never parsed a terminal event, so no provider reason should survive, but ${observed["in-flight.rawFinishReason"]} did`,
  );
  assert(
    observed["post-drain.stopReason"] === "undefined" &&
      observed["post-drain.finishReason"] === "stop",
    `an abort after the stream ended must not rewrite the turn, reported ${observed["post-drain.stopReason"]} / ${observed["post-drain.finishReason"]}`,
  );
  assert(
    observed["post-drain.rawFinishReason"] === "end_turn",
    `a completed turn must keep the provider's own reason, kept ${observed["post-drain.rawFinishReason"]}`,
  );
});

// ---------------------------------------------------------------------------
// generate() behaviour, pinned when it left the native generate loop.
//
// Anthropic's generate() and stream() both run on the shared loop engine now.
// These cases were written while generate() ran on the older native loop, one
// per behaviour in which the two differed, so the move had to keep each one.
// They still hold: a change to any of them is a change callers notice.
//
// Pinned elsewhere, not repeated here: the context guard
// (continuous-test-suite-anthropic-generate-guard.ts) and a timeout being
// thrown rather than returned (the two turn-budget cases above).
//
// Not pinned anywhere: "no tool timeout unless one is set". The engine's
// default is five minutes, so only a tool that runs longer than that could
// tell the two apart. The case below pins the half that can be seen: a cap
// the caller sets is applied.
// ---------------------------------------------------------------------------

/** A non-streaming Messages response built from content blocks. */
function jsonTurn(
  content: Array<Record<string, unknown>>,
  stopReason: "tool_use" | "end_turn",
): JsonTurn {
  return {
    delayMs: 0,
    message: {
      id: "msg_pin",
      type: "message",
      role: "assistant",
      model: MODEL,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 4 },
    },
  };
}

const toolUse = (
  name: string,
  input: Record<string, unknown>,
  id = "toolu_pin",
): Record<string, unknown> => ({ type: "tool_use", id, name, input });

const textBlock = (text: string): Record<string, unknown> => ({
  type: "text",
  text,
});

/** The text of each tool_result block a request carried back, in order. */
function toolResultTexts(call: StandInCall | undefined): string[] {
  return toolResults(call).map((block) =>
    typeof block.content === "string"
      ? block.content
      : JSON.stringify(block.content ?? null),
  );
}

type GenerateOptions = Parameters<
  InstanceType<typeof NeuroLink>["generate"]
>[0];

section("generate() behaviour pinned before the loop move");

await test("generate(): middleware wraps the model once per step", async () => {
  const server = await startJsonStandIn((i) =>
    i === 0
      ? jsonTurn([toolUse("lookup", {})], "tool_use")
      : jsonTurn([textBlock("wrapped twice")], "end_turn"),
  );
  const restore = withAnthropicEnv(server.port);
  const counter = { calls: 0 };
  const seen = { wraps: [] as string[], transforms: [] as string[] };
  const probe = {
    specificationVersion: "v3" as const,
    metadata: { id: "pin-per-step", name: "Per-step probe" },
    transformParams: async ({
      type,
      params,
    }: {
      type: string;
      params: unknown;
    }) => {
      seen.transforms.push(type);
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
  try {
    const result = await new NeuroLink().generate({
      input: { text: "look it up" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 5,
      disableInternalFallback: true,
      tools: customTool(counter),
      middleware: {
        middleware: [probe],
        enabledMiddleware: ["pin-per-step"],
      },
    } as unknown as GenerateOptions);
    assert(
      server.calls.length === 2 && counter.calls === 1,
      "precondition: the turn was not one tool step and one answer step",
    );
    assert(
      (result.content ?? "") === "wrapped twice",
      "the wrapped turn lost its answer",
    );
    assert(
      seen.wraps.length === 2 && seen.wraps.every((w) => w === "wrapGenerate"),
      `wrapGenerate ran ${seen.wraps.filter((w) => w === "wrapGenerate").length} times and wrapStream ${seen.wraps.filter((w) => w === "wrapStream").length} times over two steps`,
    );
    assert(
      seen.transforms.length === 2 &&
        seen.transforms.every((type) => type === "generate"),
      `transformParams ran ${seen.transforms.length} times, not once per step as a generate call`,
    );
  } finally {
    restore();
    await server.close();
  }
});

await test("generate({ schema }) with no tools forces one synthetic JSON tool and returns its input as the object", async () => {
  const server = await startJsonStandIn(() =>
    jsonTurn([toolUse("json", { answer: 42 })], "tool_use"),
  );
  const restore = withAnthropicEnv(server.port);
  try {
    const result = await new NeuroLink().generate({
      input: { text: "what is the answer" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      disableTools: true,
      disableInternalFallback: true,
      schema: z.object({ answer: z.number() }),
    } as unknown as GenerateOptions);
    assert(
      server.calls.length === 1,
      `a schema-only turn took ${server.calls.length} requests, not one`,
    );
    const names = declaredToolNames(server.calls[0]);
    assert(
      names.length === 1 && names[0] === "json",
      `the request declared ${names.length} tools, not the one synthetic JSON tool`,
    );
    const choice = server.calls[0]?.body?.tool_choice as
      | { type?: string; name?: string }
      | undefined;
    assert(
      choice?.type === "tool" && choice.name === "json",
      "the synthetic JSON tool was not forced with tool_choice",
    );
    assert(
      server.calls[0]?.body?.stream !== true,
      "generate() sent a streaming request",
    );
    assert(
      (result.structuredData as { answer?: number } | undefined)?.answer === 42,
      "the forced tool's input did not come back as structuredData",
    );
    assert(
      (result.content ?? "").includes("42"),
      "the forced tool's input did not come back as the answer text",
    );
  } finally {
    restore();
    await server.close();
  }
});

await test("generate(): tool input is checked against the tool's schema, and a date string reaches the tool as a Date", async () => {
  const server = await startJsonStandIn((i) =>
    i === 0
      ? jsonTurn(
          [toolUse("book", { when: "2026-01-02T03:04:05.000Z", seats: 2 })],
          "tool_use",
        )
      : i === 1
        ? jsonTurn(
            [
              toolUse(
                "book",
                { when: "2026-01-02T03:04:05.000Z", seats: "two" },
                "toolu_bad",
              ),
            ],
            "tool_use",
          )
        : jsonTurn([textBlock("booked")], "end_turn"),
  );
  const restore = withAnthropicEnv(server.port);
  const received: unknown[] = [];
  try {
    const result = await new NeuroLink().generate({
      input: { text: "book two seats" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 5,
      disableInternalFallback: true,
      tools: {
        book: {
          description: "book seats",
          inputSchema: z.object({ when: z.date(), seats: z.number() }),
          execute: async (input: unknown) => {
            received.push(input);
            return { booked: true };
          },
        },
      },
    } as unknown as GenerateOptions);
    assert(
      server.calls.length === 3,
      `precondition: the turn took ${server.calls.length} requests, not three`,
    );
    assert(
      received.length === 1,
      `the tool ran ${received.length} times; only the valid call may reach it`,
    );
    const when = (received[0] as { when?: unknown }).when;
    assert(
      when instanceof Date && when.toISOString() === "2026-01-02T03:04:05.000Z",
      "the date string did not reach the tool as the matching Date",
    );
    const rejected = toolResultTexts(server.calls[2]).at(-1) ?? "";
    assert(
      rejected.includes("input did not match the tool's schema"),
      "the rejected call was not reported back to the model as a schema mismatch",
    );
    assert(
      (result.content ?? "") === "booked",
      "the turn did not finish after the rejected call",
    );
  } finally {
    restore();
    await server.close();
  }
});

await test("generate(): a call to a tool that does not exist raises one tool:start / tool:end(success: false) pair and returns { error } to the model", async () => {
  const server = await startJsonStandIn((i) =>
    i === 0
      ? jsonTurn([toolUse("ghost_tool", { city: "lisbon" })], "tool_use")
      : jsonTurn([textBlock("no such tool")], "end_turn"),
  );
  const restore = withAnthropicEnv(server.port);
  const counter = { calls: 0 };
  const sdk = new NeuroLink();
  const events: Array<[string, Record<string, unknown>]> = [];
  const emitter = sdk.getEventEmitter();
  const onStart = (...args: unknown[]) =>
    events.push(["start", (args[0] ?? {}) as Record<string, unknown>]);
  const onEnd = (...args: unknown[]) =>
    events.push(["end", (args[0] ?? {}) as Record<string, unknown>]);
  emitter.on("tool:start", onStart);
  emitter.on("tool:end", onEnd);
  try {
    await sdk.generate({
      input: { text: "weather in lisbon" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 3,
      disableInternalFallback: true,
      tools: customTool(counter),
    } as unknown as GenerateOptions);
    assert(
      server.calls.length === 2 && counter.calls === 0,
      "precondition: the unknown call did not come back as one error step",
    );
    const ghost = events.filter(([, p]) => p.toolName === "ghost_tool");
    const starts = ghost.filter(([kind]) => kind === "start");
    const ends = ghost.filter(([kind]) => kind === "end");
    assert(
      starts.length === 1 && ends.length === 1,
      `the rejected call raised ${starts.length} tool:start and ${ends.length} tool:end events, not one of each`,
    );
    const end = ends[0]?.[1] ?? {};
    assert(
      end.success === false &&
        end.responseTime === 0 &&
        end.error === "Tool not found: ghost_tool",
      "the rejected call's tool:end did not report the failure",
    );
    const sent = toolResultTexts(server.calls[1]);
    assert(
      sent.length === 1 &&
        sent[0] === JSON.stringify({ error: "Tool not found: ghost_tool" }),
      "the rejected call did not go back to the model as a bare { error } payload",
    );
  } finally {
    emitter.off("tool:start", onStart);
    emitter.off("tool:end", onEnd);
    restore();
    await server.close();
  }
});

await test("generate(): a tool-calls finish with no call and no text is re-asked once with tools off", async () => {
  const server = await startJsonStandIn((i) =>
    i === 0
      ? jsonTurn([], "tool_use")
      : jsonTurn([textBlock("answer after the re-ask")], "end_turn"),
  );
  const restore = withAnthropicEnv(server.port);
  const counter = { calls: 0 };
  try {
    const result = await new NeuroLink().generate({
      input: { text: "look it up" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 5,
      disableInternalFallback: true,
      tools: customTool(counter),
    } as unknown as GenerateOptions);
    assert(
      server.calls.length === 2,
      `an empty tool-calls finish took ${server.calls.length} requests, not the original and one re-ask`,
    );
    const choice = server.calls[1]?.body?.tool_choice as
      | { type?: string }
      | undefined;
    assert(
      choice?.type === "none",
      "the re-ask did not go out with tool_choice none",
    );
    assert(counter.calls === 0, "a tool ran on a turn that named none");
    assert(
      (result.content ?? "") === "answer after the re-ask",
      "the re-ask's answer is not the turn's answer",
    );
  } finally {
    restore();
    await server.close();
  }
});

await test("generate(): a toolTimeoutMs the caller sets cuts a slow tool off and the turn goes on", async () => {
  const server = await startJsonStandIn((i) =>
    i === 0
      ? jsonTurn([toolUse("slow", {})], "tool_use")
      : jsonTurn([textBlock("went on without it")], "end_turn"),
  );
  const restore = withAnthropicEnv(server.port);
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const startedAt = Date.now();
    const result = await new NeuroLink().generate({
      input: { text: "run the slow tool" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 3,
      disableInternalFallback: true,
      toolTimeoutMs: 300,
      tools: {
        slow: {
          description: "takes too long",
          inputSchema: jsonSchema({ type: "object", properties: {} }),
          execute: () =>
            new Promise((resolve) => {
              timer = setTimeout(() => {
                finished = true;
                resolve({ done: true });
              }, 5_000);
            }),
        },
      },
    } as unknown as GenerateOptions);
    const elapsed = Date.now() - startedAt;
    assert(
      server.calls.length === 2,
      `precondition: the turn took ${server.calls.length} requests, not two`,
    );
    assert(
      !finished && elapsed < 4_000,
      `the slow tool was not cut off: the turn took ${elapsed} ms`,
    );
    const sent = toolResultTexts(server.calls[1]);
    assert(
      sent.length === 1 && /timed out/i.test(sent[0] ?? ""),
      "the cut-off tool was not reported back to the model as a timeout",
    );
    assert(
      (result.content ?? "") === "went on without it",
      "the turn did not go on after the tool timed out",
    );
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    restore();
    await server.close();
  }
});

await test("generate(): a tool that throws goes back to the model as { error }, with no status field", async () => {
  const server = await startJsonStandIn((i) =>
    i === 0
      ? jsonTurn([toolUse("explode", {})], "tool_use")
      : jsonTurn([textBlock("it failed")], "end_turn"),
  );
  const restore = withAnthropicEnv(server.port);
  try {
    const result = await new NeuroLink().generate({
      input: { text: "run the tool" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 3,
      disableInternalFallback: true,
      tools: {
        explode: {
          description: "always fails",
          inputSchema: jsonSchema({ type: "object", properties: {} }),
          execute: async () => {
            throw new Error("fixture tool failure");
          },
        },
      },
    } as unknown as GenerateOptions);
    assert(
      server.calls.length === 2,
      `precondition: the turn took ${server.calls.length} requests, not two`,
    );
    const sent = toolResultTexts(server.calls[1]);
    console.log(`    [diagnostic] failed tool payload: ${sent[0]}`);
    console.log(
      `    [diagnostic] is_error: ${String(toolResults(server.calls[1])[0]?.is_error)}`,
    );
    assert(
      sent.length === 1 &&
        sent[0] === JSON.stringify({ error: "fixture tool failure" }),
      "the failed tool did not go back to the model as a bare { error } payload",
    );
    assert(
      (result.content ?? "") === "it failed",
      "the turn did not go on after the tool failed",
    );
  } finally {
    restore();
    await server.close();
  }
});

await test("generate(): the answer is the last step's text, not every step's text joined", async () => {
  const server = await startJsonStandIn((i) =>
    i === 0
      ? jsonTurn(
          [textBlock("Let me look that up. "), toolUse("lookup", {})],
          "tool_use",
        )
      : jsonTurn([textBlock("The value was found.")], "end_turn"),
  );
  const restore = withAnthropicEnv(server.port);
  const counter = { calls: 0 };
  try {
    const result = await new NeuroLink().generate({
      input: { text: "look it up" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 5,
      disableInternalFallback: true,
      tools: customTool(counter),
    } as unknown as GenerateOptions);
    assert(
      server.calls.length === 2 && counter.calls === 1,
      "precondition: the turn was not one tool step and one answer step",
    );
    assert(
      (result.content ?? "") === "The value was found.",
      `the answer is ${(result.content ?? "").length} characters long, not the last step's 20`,
    );
  } finally {
    restore();
    await server.close();
  }
});

await test("generate(): each tool reports its own duration, not one time for the whole turn", async () => {
  const server = await startJsonStandIn((i) =>
    i === 0
      ? jsonTurn(
          [
            toolUse("quick", {}, "toolu_quick"),
            toolUse("slow", {}, "toolu_slow"),
          ],
          "tool_use",
        )
      : jsonTurn([textBlock("both ran")], "end_turn"),
  );
  const restore = withAnthropicEnv(server.port);
  const sdk = new NeuroLink();
  const ends: Array<Record<string, unknown>> = [];
  const emitter = sdk.getEventEmitter();
  const onEnd = (...args: unknown[]) =>
    ends.push((args[0] ?? {}) as Record<string, unknown>);
  emitter.on("tool:end", onEnd);
  const waits = (ms: number) => ({
    description: `waits ${ms} ms`,
    inputSchema: jsonSchema({ type: "object", properties: {} }),
    execute: async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { waited: ms };
    },
  });
  try {
    const result = await sdk.generate({
      input: { text: "run both" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 3,
      disableInternalFallback: true,
      tools: { quick: waits(20), slow: waits(600) },
    } as unknown as GenerateOptions);
    assert(
      server.calls.length === 2,
      `precondition: the turn took ${server.calls.length} requests, not two`,
    );
    const timeOf = (name: string) =>
      Number(ends.find((p) => p.toolName === name)?.responseTime);
    const quick = timeOf("quick");
    const slow = timeOf("slow");
    console.log(
      `    [diagnostic] tool:end responseTime quick=${quick} slow=${slow}; toolExecutions=${JSON.stringify((result as { toolExecutions?: unknown }).toolExecutions)?.slice(0, 400)}`,
    );
    assert(
      quick < 300 && slow >= 550,
      `the two tools reported ${quick} ms and ${slow} ms; each must report its own time`,
    );
  } finally {
    emitter.off("tool:end", onEnd);
    restore();
    await server.close();
  }
});

await test("generate(): a turn whose answer already arrived is returned, not thrown, when the caller's signal fires just after it", async () => {
  // The signal fires inside the middleware, after the final response is back:
  // the turn is complete, so there is nothing left to cancel.
  const server = await startJsonStandIn(() =>
    jsonTurn([textBlock("answer already here")], "end_turn"),
  );
  const restore = withAnthropicEnv(server.port);
  const controller = new AbortController();
  const abortAfterAnswer = {
    specificationVersion: "v3" as const,
    metadata: { id: "abort-after-answer", name: "Abort after answer" },
    wrapGenerate: async ({ doGenerate }: { doGenerate: () => unknown }) => {
      const answer = await doGenerate();
      controller.abort();
      return answer;
    },
  };
  try {
    let thrown: unknown;
    let content: string | undefined;
    try {
      const result = await new NeuroLink().generate({
        input: { text: "say it" },
        provider: "anthropic",
        model: MODEL,
        maxTokens: 32,
        disableTools: true,
        disableInternalFallback: true,
        abortSignal: controller.signal,
        middleware: {
          middleware: [abortAfterAnswer],
          enabledMiddleware: ["abort-after-answer"],
        },
      } as unknown as GenerateOptions);
      content = result.content;
    } catch (error) {
      thrown = error;
    }
    assert(
      server.calls.length === 1 && controller.signal.aborted,
      "precondition: the answer did not arrive before the signal fired",
    );
    assert(
      thrown === undefined,
      "a turn that had already finished was thrown away as cancelled",
    );
    assert(
      content === "answer already here",
      "the finished turn's answer was lost",
    );
  } finally {
    restore();
    await server.close();
  }
});

await test("generate(): a cancel that interrupts the last allowed step's tool throws, it does not return the pre-tool text", async () => {
  const server = await startJsonStandIn(() =>
    jsonTurn(
      [textBlock("Let me look that up."), toolUse("slow", {})],
      "tool_use",
    ),
  );
  const restore = withAnthropicEnv(server.port);
  const controller = new AbortController();
  let toolStarted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const startedAt = Date.now();
    let thrown: unknown;
    let returned = false;
    try {
      await new NeuroLink().generate({
        input: { text: "run the slow tool" },
        provider: "anthropic",
        model: MODEL,
        maxTokens: 32,
        maxSteps: 1,
        disableInternalFallback: true,
        abortSignal: controller.signal,
        tools: {
          slow: {
            description: "takes too long",
            inputSchema: jsonSchema({ type: "object", properties: {} }),
            execute: () =>
              new Promise((resolve) => {
                toolStarted = true;
                setTimeout(() => controller.abort(), 150);
                timer = setTimeout(() => resolve({ done: true }), 5_000);
              }),
          },
        },
      } as unknown as GenerateOptions);
      returned = true;
    } catch (error) {
      thrown = error;
    }
    assert(
      toolStarted && controller.signal.aborted && server.calls.length === 1,
      "precondition: the cancel did not arrive while the only step's tool was running",
    );
    assert(
      !returned && thrown !== undefined,
      "a turn cancelled during its last tool returned a result",
    );
    assert(
      Date.now() - startedAt < 4_000,
      "the cancelled turn waited for the tool instead of ending",
    );
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    restore();
    await server.close();
  }
});

await test("generate(): a cancel that arrives during the re-ask throws, it does not return the earlier empty result", async () => {
  const controller = new AbortController();
  const server = await startJsonStandIn((i) => {
    if (i === 0) {
      return jsonTurn([], "tool_use");
    }
    // The re-ask is in flight: cancel, and answer long after.
    setTimeout(() => controller.abort(), 150);
    return {
      ...jsonTurn([textBlock("too late")], "end_turn"),
      delayMs: 3_000,
    };
  });
  const restore = withAnthropicEnv(server.port);
  const counter = { calls: 0 };
  try {
    const startedAt = Date.now();
    let thrown: unknown;
    let returned = false;
    try {
      await new NeuroLink().generate({
        input: { text: "look it up" },
        provider: "anthropic",
        model: MODEL,
        maxTokens: 32,
        maxSteps: 5,
        disableInternalFallback: true,
        abortSignal: controller.signal,
        tools: customTool(counter),
      } as unknown as GenerateOptions);
      returned = true;
    } catch (error) {
      thrown = error;
    }
    assert(
      server.calls.length === 2 && controller.signal.aborted,
      "precondition: the cancel did not arrive while the re-ask was in flight",
    );
    assert(
      !returned && thrown !== undefined,
      "a turn cancelled during its re-ask returned a result",
    );
    assert(
      Date.now() - startedAt < 2_500,
      "the cancelled turn waited for the re-ask's answer",
    );
  } finally {
    restore();
    await server.close();
  }
});

await test("generate(): a tool that throws with no message still goes back to the model as a failure, and a tool is handed a messages list", async () => {
  const server = await startJsonStandIn((i) =>
    i === 0
      ? jsonTurn(
          [
            toolUse("silent", {}, "toolu_silent"),
            toolUse("probe", {}, "toolu_probe"),
          ],
          "tool_use",
        )
      : jsonTurn([textBlock("done")], "end_turn"),
  );
  const restore = withAnthropicEnv(server.port);
  let seenMessages: unknown = "not-called";
  try {
    const result = await new NeuroLink().generate({
      input: { text: "run both" },
      provider: "anthropic",
      model: MODEL,
      maxTokens: 32,
      maxSteps: 3,
      disableInternalFallback: true,
      tools: {
        silent: {
          description: "fails without saying why",
          inputSchema: jsonSchema({ type: "object", properties: {} }),
          execute: async () => {
            throw new Error();
          },
        },
        probe: {
          description: "reports what it was handed",
          inputSchema: jsonSchema({ type: "object", properties: {} }),
          execute: async (_input: unknown, options: unknown) => {
            seenMessages = (options as { messages?: unknown })?.messages;
            return { ok: true };
          },
        },
      },
    } as unknown as GenerateOptions);
    assert(
      server.calls.length === 2 && (result.content ?? "") === "done",
      "precondition: the turn was not one tool step and one answer step",
    );
    const sent = toolResultTexts(server.calls[1]);
    assert(
      sent.length === 2 &&
        sent[0] === JSON.stringify({ error: "Tool 'silent' failed." }),
      "a tool that threw with no message did not go back to the model as a named failure",
    );
    assert(
      Array.isArray(seenMessages),
      "the tool was not handed a messages list in its options",
    );
  } finally {
    restore();
    await server.close();
  }
});

await runSuite();
