#!/usr/bin/env tsx
/**
 * Events emitted during a turn carry the turn's `context.sessionId`, so a
 * listener on an instance that serves concurrent turns can tell them apart.
 *
 * Before this, `tool:start`, `tool:end`, `generation:start`, `generation:end`
 * and the stream events had no session id: two turns on one instance emitted
 * indistinguishable events on the one emitter.
 *
 * Drives only the shipped surface from `dist/index.js`: `generate()` and
 * `stream()` against loopback OpenAI-wire stand-ins, a tool registered with
 * `registerTool`, and listeners on `getEventEmitter()`. Each concurrent turn
 * has its own stand-in, whose scripted tool call names the turn in its
 * arguments, so every tool event can be matched to the turn that caused it.
 *
 * Offline: every upstream is 127.0.0.1, and `credentialFreeEnv` (imported
 * first) strips ambient credentials. This suite takes no determinism
 * exception.
 *
 * Run: pnpm run test:event-session-id
 */
import "./helpers/credentialFreeEnv.js";
import { NeuroLink } from "../dist/index.js";
import { assert, assertEqual, defineSuite, delay } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  chatCompletion,
  mockOpenAICredentials,
  startScriptedChatServer,
  startScriptedStreamingChatServer,
  type ScriptedReply,
} from "./helpers/mockChatServer.js";

// The repo's .mcp-config.json would start an MCP server through npx on the
// first generate(), and wait out its client timeout offline.
process.env.NEUROLINK_SKIP_MCP = "true";

assertDistFresh();
const { test, runSuite } = defineSuite("Event session id", { offline: true });

type Payload = Record<string, unknown>;
type Seen = { event: string; payload: unknown };

const EVENTS = [
  "generation:start",
  "generation:end",
  "tool:start",
  "tool:end",
  "stream:start",
  "stream:chunk",
  "stream:complete",
  "response:start",
  "message",
];

const isRecord = (value: unknown): value is Payload =>
  typeof value === "object" && value !== null;

/** A turn that calls `mark_turn` once with the turn's own marker, then answers. */
const turnScript = (marker: string): ScriptedReply[] => [
  chatCompletion({
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: `call_${marker}`,
        type: "function",
        function: { name: "mark_turn", arguments: JSON.stringify({ marker }) },
      },
    ],
  }),
  chatCompletion({ content: `done ${marker}` }),
];

function newInstance(): { neurolink: NeuroLink; seen: Seen[] } {
  const neurolink = new NeuroLink();
  neurolink.registerTool("mark_turn", {
    name: "mark_turn",
    description: "Records which turn called it",
    inputSchema: {
      type: "object" as const,
      properties: { marker: { type: "string" } },
      required: ["marker"],
    },
    // Slow enough that the two concurrent turns are both inside the tool.
    execute: async (args: unknown) => {
      await delay(80);
      return { marked: isRecord(args) ? args.marker : undefined };
    },
  });
  const seen: Seen[] = [];
  const emitter = neurolink.getEventEmitter();
  for (const event of EVENTS) {
    emitter.on(event, (payload: unknown) => seen.push({ event, payload }));
  }
  return { neurolink, seen };
}

const records = (seen: Seen[], event: string): Payload[] =>
  seen
    .filter((entry) => entry.event === event)
    .map((entry) => entry.payload)
    .filter(isRecord);

/** The marker a tool:start event's input carries. */
function markerOf(payload: Payload): string | undefined {
  const input = payload.input;
  if (isRecord(input) && typeof input.marker === "string") {
    return input.marker;
  }
  return undefined;
}

/** The marker the tool echoed back in a tool:end event's result. */
function resultMarkerOf(payload: Payload): string | undefined {
  const result = payload.result;
  const data = isRecord(result) ? result.data : undefined;
  return isRecord(data) && typeof data.marked === "string"
    ? data.marked
    : undefined;
}

/**
 * Asserts every `mark_turn` tool:start and tool:end event belongs to the
 * session of the turn that caused it. A tool:start is matched by the marker in
 * its input; a tool:end carries no input, so it is matched to its tool:start
 * by `executionId`, and the marker its result echoes must agree. Every event
 * must be attributable, and both turns must be seen, so an empty or partial
 * match cannot pass.
 */
function assertToolEventsAttributed(
  seen: Seen[],
  expected: Record<string, string>,
  what: string,
): void {
  const ofTool = (event: string): Payload[] =>
    records(seen, event).filter((payload) => payload.toolName === "mark_turn");
  const starts = ofTool("tool:start");
  const ends = ofTool("tool:end");
  const markers = Object.keys(expected).sort().join(",");
  for (const [event, payloads] of [
    ["tool:start", starts],
    ["tool:end", ends],
  ] as const) {
    assertEqual(
      payloads.length,
      Object.keys(expected).length,
      `${event} was not emitted once per ${what}`,
    );
  }
  const startMarker = new Map<unknown, string>();
  for (const payload of starts) {
    const marker = markerOf(payload);
    if (marker === undefined) {
      throw new Error("a tool:start event carried no tool input");
    }
    assert(
      typeof payload.executionId === "string",
      "a tool:start event has no executionId",
    );
    assertEqual(
      payload.sessionId,
      expected[marker],
      `a tool:start event carries another ${what}'s session id`,
    );
    startMarker.set(payload.executionId, marker);
  }
  assertEqual(
    [...startMarker.values()].sort().join(","),
    markers,
    `tool:start events do not cover every ${what}`,
  );
  const endMarkers: string[] = [];
  for (const payload of ends) {
    const marker = startMarker.get(payload.executionId);
    if (marker === undefined) {
      throw new Error("a tool:end event matches no tool:start by executionId");
    }
    assertEqual(
      resultMarkerOf(payload),
      marker,
      "a tool:end event's result is not its own call's",
    );
    assertEqual(
      payload.sessionId,
      expected[marker],
      `a tool:end event carries another ${what}'s session id`,
    );
    endMarkers.push(marker);
  }
  assertEqual(
    endMarkers.sort().join(","),
    markers,
    `tool:end events do not cover every ${what}`,
  );
}

await test("two concurrent generate() turns on one instance emit events with their own session id", async () => {
  const serverA = await startScriptedChatServer(turnScript("A"));
  const serverB = await startScriptedChatServer(turnScript("B"));
  const { neurolink, seen } = newInstance();
  try {
    const run = (
      server: typeof serverA,
      sessionId: string,
    ): ReturnType<NeuroLink["generate"]> =>
      neurolink.generate({
        input: { text: "mark this turn" },
        provider: "openai",
        model: "gpt-4o-mini",
        credentials: mockOpenAICredentials(server),
        context: { sessionId },
        disableInternalFallback: true,
      });
    const [a, b] = await Promise.all([
      run(serverA, "session-a"),
      run(serverB, "session-b"),
    ]);
    assertEqual(a.content, "done A", "turn A did not finish with its answer");
    assertEqual(b.content, "done B", "turn B did not finish with its answer");

    const expected: Record<string, string> = {
      A: "session-a",
      B: "session-b",
    };
    assertToolEventsAttributed(seen, expected, "turn");

    for (const event of ["generation:start", "generation:end"]) {
      const payloads = records(seen, event);
      assert(payloads.length >= 2, `${event} was not emitted for both turns`);
      assertEqual(
        [...new Set(payloads.map((payload) => payload.sessionId))]
          .sort()
          .join(","),
        "session-a,session-b",
        `${event} events do not carry the two session ids`,
      );
    }
  } finally {
    await serverA.close();
    await serverB.close();
    await neurolink.dispose();
  }
});

await test("two concurrent stream() turns on one instance emit tool events with their own session id", async () => {
  const serverA = await startScriptedChatServer(turnScript("A"));
  const serverB = await startScriptedChatServer(turnScript("B"));
  const { neurolink, seen } = newInstance();
  try {
    const run = async (
      server: typeof serverA,
      sessionId: string,
    ): Promise<string> => {
      const result = await neurolink.stream({
        input: { text: "mark this turn" },
        provider: "openai",
        model: "gpt-4o-mini",
        credentials: mockOpenAICredentials(server),
        context: { sessionId },
        disableInternalFallback: true,
      });
      let text = "";
      for await (const chunk of result.stream) {
        const piece: unknown = chunk;
        if (isRecord(piece) && typeof piece.content === "string") {
          text += piece.content;
        }
      }
      return text;
    };
    const [a, b] = await Promise.all([
      run(serverA, "stream-a"),
      run(serverB, "stream-b"),
    ]);
    assert(a.includes("done A"), "stream A did not finish with its answer");
    assert(b.includes("done B"), "stream B did not finish with its answer");

    const expected: Record<string, string> = { A: "stream-a", B: "stream-b" };
    assertToolEventsAttributed(seen, expected, "stream");
  } finally {
    await serverA.close();
    await serverB.close();
    await neurolink.dispose();
  }
});

await test("stream() events carry the session id while the caller reads the stream", async () => {
  const server = await startScriptedStreamingChatServer([
    chatCompletion({ content: "streamed answer" }),
  ]);
  const { neurolink, seen } = newInstance();
  try {
    const result = await neurolink.stream({
      input: { text: "say something" },
      provider: "openai",
      model: "gpt-4o-mini",
      credentials: mockOpenAICredentials(server),
      context: { sessionId: "session-stream" },
      disableTools: true,
      disableInternalFallback: true,
    });
    let text = "";
    for await (const chunk of result.stream) {
      const piece: unknown = chunk;
      if (isRecord(piece) && typeof piece.content === "string") {
        text += piece.content;
      }
    }
    assert(text.includes("streamed answer"), "the stream had no text");
    const chunks = records(seen, "stream:chunk");
    assert(chunks.length > 0, "no stream:chunk event was emitted");
    assert(
      chunks.every((payload) => payload.sessionId === "session-stream"),
      "a stream:chunk event does not carry the stream's session id",
    );
    const starts = records(seen, "stream:start");
    assert(starts.length > 0, "no stream:start event was emitted");
    assert(
      starts.every((payload) => payload.sessionId === "session-stream"),
      "a stream:start event does not carry the stream's session id",
    );
  } finally {
    await server.close();
    await neurolink.dispose();
  }
});

await test("a turn with no session id adds none, and string payloads stay strings", async () => {
  const server = await startScriptedChatServer(turnScript("N"));
  const { neurolink, seen } = newInstance();
  try {
    const result = await neurolink.generate({
      input: { text: "mark this turn" },
      provider: "openai",
      model: "gpt-4o-mini",
      credentials: mockOpenAICredentials(server),
      disableInternalFallback: true,
    });
    assertEqual(result.content, "done N", "the turn did not finish");
    for (const event of ["tool:start", "tool:end", "generation:start"]) {
      const payloads = records(seen, event);
      assert(payloads.length > 0, `${event} was not emitted`);
      assert(
        payloads.every((payload) => !("sessionId" in payload)),
        `${event} gained a session id the turn never had`,
      );
    }
    const messages = seen.filter((entry) => entry.event === "message");
    assert(messages.length > 0, "no message event was emitted");
    assert(
      messages.every((entry) => typeof entry.payload === "string"),
      "a message event is no longer a string",
    );
  } finally {
    await server.close();
    await neurolink.dispose();
  }
});

await runSuite();
