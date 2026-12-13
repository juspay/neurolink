#!/usr/bin/env tsx
import "./helpers/credentialFreeEnv.js";
import "./helpers/emptyWorkingDirectory.js";
import "dotenv/config";

/**
 * Continuous Test Suite — Amazon SageMaker generate().
 *
 * SageMaker has no live endpoint in CI. These cases were written while its
 * generate() ran on the native generate loop, to pin what a caller could see
 * before it moved onto the shared loop engine. It runs on the engine now, and
 * each case still holds: a change to any of them is a change callers notice.
 *
 * Pinned elsewhere, not repeated here
 * (continuous-test-suite-sagemaker-streaming.ts): tool-result replay, usage
 * added up across steps, the JSON schema on the wire, and a caller's abort.
 *
 * Tool events (`tool:start` / `tool:end`) for a tool that ran and for a call
 * that was refused are pinned in that suite too, since the fix that made
 * SageMaker raise them.
 *
 * Not pinned anywhere: "no tool timeout unless one is set". The shared
 * engine's default is five minutes, so only a tool that runs longer than that
 * could tell the two loops apart. The case below pins the half that can be
 * seen: a cap the caller sets is applied.
 *
 * Everything drives `new NeuroLink().generate()` from `../dist/index.js`, with
 * no imports out of `src/` and nothing stubbed. The provider's real AWS SDK
 * client is redirected at a local server through the public
 * `credentials.sagemaker.endpoint` option.
 *
 * Run: npx tsx test/continuous-test-suite-sagemaker-generate.ts
 *      pnpm run test:sagemaker-generate
 */

import { createServer, type Server } from "node:http";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import type { Socket } from "node:net";
import { z } from "zod";
import { assert, defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import { serveEmptyModelRegistry } from "./helpers/emptyModelRegistry.js";

assertDistFresh();

// Offline: the SageMaker client is redirected to a loopback server, never AWS.
const { test, runSuite } = defineSuite("SageMaker generate", {
  offline: true,
});

// Building a provider reads the model registry; without this it fetches the
// public file from GitHub.
const modelRegistry = await serveEmptyModelRegistry();
process.env.MODEL_CONFIG_URL = modelRegistry.url;

// Registered BEFORE NeuroLink is imported, so its tracers bind to this
// provider. Only the trace case below reads the exporter.
const spanExporter = new InMemorySpanExporter();
new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(spanExporter)],
}).register();

const { NeuroLink, tool } = await import("../dist/index.js");

type Reply = { body: Record<string, unknown>; delayMs?: number };

type StandIn = {
  /** Each request body, as text, in the order it arrived. */
  bodies: string[];
  port: number;
  close: () => Promise<void>;
};

/** Local stand-in for the SageMaker runtime endpoint. */
async function startStandIn(
  reply: (requestIndex: number) => Reply,
): Promise<StandIn> {
  const bodies: string[] = [];
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server: Server = createServer((req, res) => {
    let requestBody = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      requestBody += chunk;
    });
    req.on("end", () => {
      bodies.push(requestBody);
      const { body, delayMs } = reply(bodies.length - 1);
      const send = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (delayMs) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          send();
        }, delayMs);
        timers.add(timer);
      } else {
        send();
      }
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    bodies,
    port: typeof address === "object" && address ? address.port : 0,
    close: async () => {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** An endpoint reply that asks for tool calls, with optional text beside them. */
function toolCallReply(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  content: string | null = null,
): Reply {
  return {
    body: {
      choices: [
        {
          message: {
            role: "assistant",
            content,
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: "function",
              function: {
                name: call.name,
                arguments: JSON.stringify(call.args),
              },
            })),
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    },
  };
}

/**
 * A reply that finishes on "tool_calls" with no call and no text.
 *
 * The provider reads the finish reason from the TOP of the response body, not
 * from `choices[0]`, and reads an empty `generated_text` as "no text field" and
 * falls back to the whole body as text. So this mixed shape (empty text in
 * `choices`, finish reason at the top) is the only one that reaches the
 * re-ask. A plain OpenAI-shaped or TGI-shaped endpoint does not.
 */
function emptyToolCallsFinish(): Reply {
  return {
    body: {
      choices: [{ message: { role: "assistant", content: "" } }],
      finish_reason: "tool_calls",
      usage: { prompt_tokens: 7, completion_tokens: 0 },
    },
  };
}

/** An endpoint reply that answers with text. */
function textReply(text: string, delayMs?: number): Reply {
  return {
    body: {
      generated_text: text,
      usage: { prompt_tokens: 11, completion_tokens: 5 },
    },
    ...(delayMs ? { delayMs } : {}),
  };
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

// No AWS credentials in the environment: `credentials.sagemaker` has to be
// enough on its own, and an ambient key would hide it when it is not.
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

/**
 * Whether a request carries the shared engine's failure shape,
 * `{ error, status: "failed" }`. The conversation is sent as text inside the
 * JSON body, so its quotes arrive escaped; they are unescaped before the look.
 */
const carriesFailedStatus = (requestBody: string): boolean =>
  /"status"\s*:\s*"failed"/.test(requestBody.replace(/\\+"/g, '"'));

type Sdk = InstanceType<typeof NeuroLink>;
type GenerateOptions = Parameters<Sdk["generate"]>[0];

/** One generate() call against a stand-in, with the env and server cleaned up. */
async function withEndpoint<T>(
  reply: (requestIndex: number) => Reply,
  run: (ctx: {
    sdk: Sdk;
    server: StandIn;
    generate: (options: Record<string, unknown>) => ReturnType<Sdk["generate"]>;
  }) => Promise<T>,
): Promise<T> {
  const server = await startStandIn(reply);
  const restoreEnv = withoutAwsEnv();
  const sdk = new NeuroLink();
  try {
    return await run({
      sdk,
      server,
      generate: (options) =>
        sdk.generate({
          provider: "sagemaker",
          model: "test-endpoint",
          disableInternalFallback: true,
          maxSteps: 5,
          credentials: credentialsFor(server.port),
          ...options,
        } as unknown as GenerateOptions),
    });
  } finally {
    await sdk.shutdown();
    restoreEnv();
    await server.close();
  }
}

const lookup = (counter: { calls: number }) =>
  tool({
    description: "look a value up",
    inputSchema: z.object({ key: z.string() }),
    execute: async () => {
      counter.calls++;
      return "LOOKUP_RESULT";
    },
  });

await test("generate(): middleware wraps the model once per step", async () => {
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
  await withEndpoint(
    (i) =>
      i === 0
        ? toolCallReply([{ id: "call_1", name: "lookup", args: { key: "a" } }])
        : textReply("wrapped twice"),
    async ({ server, generate }) => {
      const result = await generate({
        input: { text: "look it up" },
        tools: { lookup: lookup(counter) },
        middleware: {
          middleware: [probe],
          enabledMiddleware: ["pin-per-step"],
        },
      });
      assert(
        server.bodies.length === 2 && counter.calls === 1,
        "precondition: the turn was not one tool step and one answer step",
      );
      assert(
        result.content === "wrapped twice",
        "the wrapped turn lost its answer",
      );
      assert(
        seen.wraps.length === 2 &&
          seen.wraps.every((w) => w === "wrapGenerate"),
        `wrapGenerate ran ${seen.wraps.filter((w) => w === "wrapGenerate").length} times and wrapStream ${seen.wraps.filter((w) => w === "wrapStream").length} times over two steps`,
      );
      assert(
        seen.transforms.length === 2 &&
          seen.transforms.every((type) => type === "generate"),
        `transformParams ran ${seen.transforms.length} times, not once per step as a generate call`,
      );
    },
  );
});

await test("generate(): tool input is checked against the tool's schema, and a date string reaches the tool as a Date", async () => {
  const received: unknown[] = [];
  await withEndpoint(
    (i) =>
      i === 0
        ? toolCallReply([
            {
              id: "call_ok",
              name: "book",
              args: { when: "2026-01-02T03:04:05.000Z", seats: 2 },
            },
          ])
        : i === 1
          ? toolCallReply([
              {
                id: "call_bad",
                name: "book",
                args: { when: "2026-01-02T03:04:05.000Z", seats: "two" },
              },
            ])
          : textReply("booked"),
    async ({ server, generate }) => {
      const result = await generate({
        input: { text: "book two seats" },
        tools: {
          book: tool({
            description: "book seats",
            inputSchema: z.object({ when: z.date(), seats: z.number() }),
            execute: async (input: unknown) => {
              received.push(input);
              return "BOOKED";
            },
          }),
        },
      });
      assert(
        server.bodies.length === 3,
        `precondition: the turn took ${server.bodies.length} requests, not three`,
      );
      assert(
        received.length === 1,
        `the tool ran ${received.length} times; only the valid call may reach it`,
      );
      const when = (received[0] as { when?: unknown }).when;
      assert(
        when instanceof Date &&
          when.toISOString() === "2026-01-02T03:04:05.000Z",
        "the date string did not reach the tool as the matching Date",
      );
      assert(
        (server.bodies[2] ?? "").includes(
          "input did not match the tool's schema",
        ),
        "the rejected call was not reported back to the endpoint as a schema mismatch",
      );
      assert(
        result.content === "booked",
        "the turn did not finish after the rejected call",
      );
    },
  );
});

await test("generate(): a call to a tool that does not exist returns its error to the endpoint, with no status field", async () => {
  // The tool:start / tool:end pair for a rejected call is pinned in the
  // SageMaker streaming suite.
  const counter = { calls: 0 };
  await withEndpoint(
    (i) =>
      i === 0
        ? toolCallReply([
            { id: "call_ghost", name: "ghost_tool", args: { city: "lisbon" } },
          ])
        : textReply("no such tool"),
    async ({ server, generate }) => {
      const result = await generate({
        input: { text: "weather in lisbon" },
        tools: { lookup: lookup(counter) },
      });
      assert(
        server.bodies.length === 2 && counter.calls === 0,
        "precondition: the unknown call did not come back as one error step",
      );
      const second = server.bodies[1] ?? "";
      assert(
        second.includes("Tool not found: ghost_tool") &&
          second.includes("call_ghost"),
        "the rejected call did not go back to the endpoint with its error and call id",
      );
      assert(
        !carriesFailedStatus(second),
        "the rejected call went back with a status field beside its error",
      );
      assert(
        result.content === "no such tool",
        "the turn did not go on after the rejected call",
      );
    },
  );
});

await test("generate(): a tool-calls finish with no call and no text is re-asked once with tools off", async () => {
  const counter = { calls: 0 };
  await withEndpoint(
    (i) =>
      i === 0 ? emptyToolCallsFinish() : textReply("answer after the re-ask"),
    async ({ server, generate }) => {
      const result = await generate({
        input: { text: "look it up" },
        tools: { lookup: lookup(counter) },
      });
      assert(
        server.bodies.length === 2,
        `an empty tool-calls finish took ${server.bodies.length} requests, not the original and one re-ask`,
      );
      const first = JSON.parse(server.bodies[0] ?? "{}") as Record<
        string,
        unknown
      >;
      const second = JSON.parse(server.bodies[1] ?? "{}") as Record<
        string,
        unknown
      >;
      console.log(
        `    [diagnostic] tool_choice first=${JSON.stringify(first.tool_choice)} second=${JSON.stringify(second.tool_choice)} keys=${Object.keys(second).join(",")}`,
      );
      assert(
        second.tool_choice === "none" && first.tool_choice !== "none",
        "the re-ask did not go out with tool_choice none",
      );
      assert(counter.calls === 0, "a tool ran on a turn that named none");
      assert(
        result.content === "answer after the re-ask",
        "the re-ask's answer is not the turn's answer",
      );
    },
  );
});

await test("generate(): a toolTimeoutMs the caller sets cuts a slow tool off and the turn goes on", async () => {
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await withEndpoint(
      (i) =>
        i === 0
          ? toolCallReply([{ id: "call_slow", name: "slow", args: {} }])
          : textReply("went on without it"),
      async ({ server, generate }) => {
        const startedAt = Date.now();
        const result = await generate({
          input: { text: "run the slow tool" },
          toolTimeoutMs: 300,
          tools: {
            slow: tool({
              description: "takes too long",
              inputSchema: z.object({}),
              execute: () =>
                new Promise<string>((resolve) => {
                  timer = setTimeout(() => {
                    finished = true;
                    resolve("SLOW_DONE");
                  }, 5_000);
                }),
            }),
          },
        });
        const elapsed = Date.now() - startedAt;
        assert(
          server.bodies.length === 2,
          `precondition: the turn took ${server.bodies.length} requests, not two`,
        );
        assert(
          !finished && elapsed < 4_000,
          `the slow tool was not cut off: the turn took ${elapsed} ms`,
        );
        assert(
          /timed out/i.test(server.bodies[1] ?? "") &&
            !(server.bodies[1] ?? "").includes("SLOW_DONE"),
          "the cut-off tool was not reported back to the endpoint as a timeout",
        );
        assert(
          result.content === "went on without it",
          "the turn did not go on after the tool timed out",
        );
      },
    );
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
});

await test("generate(): a tool that throws goes back to the endpoint as its error, with no status field", async () => {
  await withEndpoint(
    (i) =>
      i === 0
        ? toolCallReply([{ id: "call_boom", name: "explode", args: {} }])
        : textReply("it failed"),
    async ({ server, generate }) => {
      const result = await generate({
        input: { text: "run the tool" },
        tools: {
          explode: tool({
            description: "always fails",
            inputSchema: z.object({}),
            execute: async (): Promise<string> => {
              throw new Error("fixture tool failure");
            },
          }),
        },
      });
      assert(
        server.bodies.length === 2,
        `precondition: the turn took ${server.bodies.length} requests, not two`,
      );
      const second = server.bodies[1] ?? "";
      console.log(
        `    [diagnostic] second request: ${second.slice(0, 900).replace(/\s+/g, " ")}`,
      );
      assert(
        second.includes("fixture tool failure") && second.includes("call_boom"),
        "the failed tool did not go back to the endpoint with its error and call id",
      );
      assert(
        !carriesFailedStatus(second),
        "the failed tool went back with a status field beside its error",
      );
      assert(
        result.content === "it failed",
        "the turn did not go on after the tool failed",
      );
    },
  );
});

await test("generate(): the answer is the last step's text, not every step's text joined", async () => {
  const counter = { calls: 0 };
  await withEndpoint(
    (i) =>
      i === 0
        ? toolCallReply(
            [{ id: "call_1", name: "lookup", args: { key: "a" } }],
            "Let me look that up. ",
          )
        : textReply("The value was found."),
    async ({ server, generate }) => {
      const result = await generate({
        input: { text: "look it up" },
        tools: { lookup: lookup(counter) },
      });
      assert(
        server.bodies.length === 2 && counter.calls === 1,
        "precondition: the turn was not one tool step and one answer step",
      );
      assert(
        result.content === "The value was found.",
        `the answer is ${(result.content ?? "").length} characters long, not the last step's 20`,
      );
    },
  );
});

await test("generate(): each tool reports its own duration, not one time for the whole turn", async () => {
  const waits = (ms: number) =>
    tool({
      description: `waits ${ms} ms`,
      inputSchema: z.object({}),
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        return `WAITED_${ms}`;
      },
    });
  await withEndpoint(
    (i) =>
      i === 0
        ? toolCallReply([
            { id: "call_quick", name: "quick", args: {} },
            { id: "call_slow", name: "slow", args: {} },
          ])
        : textReply("both ran"),
    async ({ server, generate }) => {
      const result = await generate({
        input: { text: "run both" },
        tools: { quick: waits(20), slow: waits(600) },
      });
      assert(
        server.bodies.length === 2,
        `precondition: the turn took ${server.bodies.length} requests, not two`,
      );
      const executions = ((result as { toolExecutions?: unknown })
        .toolExecutions ?? []) as Array<{
        toolName?: string;
        name?: string;
        durationMs?: number;
      }>;
      const timeOf = (name: string) =>
        Number(
          executions.find((e) => (e.toolName ?? e.name) === name)?.durationMs,
        );
      const quick = timeOf("quick");
      const slow = timeOf("slow");
      assert(
        quick < 300 && slow >= 550,
        `the two tools recorded ${quick} ms and ${slow} ms; each must record its own time`,
      );
    },
  );
});

await test("generate(): a request that outlives its timeout is thrown as an error, not returned", async () => {
  await withEndpoint(
    () => textReply("too late", 4_000),
    async ({ server, generate }) => {
      const startedAt = Date.now();
      let thrown: unknown;
      let returned = false;
      try {
        await generate({
          input: { text: "hi" },
          disableTools: true,
          timeout: 500,
        });
        returned = true;
      } catch (error) {
        thrown = error;
      }
      const elapsed = Date.now() - startedAt;
      assert(
        server.bodies.length > 0,
        "precondition: the endpoint was never reached",
      );
      assert(!returned, "a timed-out turn returned a result");
      console.log(
        `    [diagnostic] timeout error name=${thrown instanceof Error ? thrown.name : typeof thrown} elapsed=${elapsed}`,
      );
      assert(
        thrown instanceof Error && /timed? ?out/i.test(thrown.message),
        "the error a timed-out turn threw does not say it timed out",
      );
      assert(
        elapsed < 3_500,
        `the turn ended after ${elapsed} ms, not at its 500 ms timeout`,
      );
    },
  );
});

await test("generate(): tool arguments that are not valid JSON stay in the trace in their raw form", async () => {
  const counter = { calls: 0 };
  const MALFORMED = '{"key":"RAW_ARGS_MARKER"';
  spanExporter.reset();
  // A shell that turned input recording off would have telemetry strip tool
  // arguments from spans, correctly, and this case would fail for that
  // reason alone. Pin it on for the case and put the old value back.
  const priorRecordInputs = process.env.NEUROLINK_RECORD_INPUTS;
  process.env.NEUROLINK_RECORD_INPUTS = "true";
  try {
    await withEndpoint(
      (i) =>
        i === 0
          ? {
              body: {
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call_bad_json",
                          type: "function",
                          function: { name: "lookup", arguments: MALFORMED },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              },
            }
          : textReply("could not look it up"),
      async ({ server, generate }) => {
        await generate({
          input: { text: "look it up" },
          tools: { lookup: lookup(counter) },
        });
        assert(
          server.bodies.length === 2 && counter.calls === 0,
          "precondition: the malformed call was not refused as one error step",
        );
        assert(
          (server.bodies[1] ?? "").includes("arguments were not valid JSON"),
          "precondition: the model was not told its arguments were not valid JSON",
        );
      },
    );
  } finally {
    if (priorRecordInputs === undefined) {
      delete process.env.NEUROLINK_RECORD_INPUTS;
    } else {
      process.env.NEUROLINK_RECORD_INPUTS = priorRecordInputs;
    }
  }
  // The raw text also reaches a later step's INPUT, as part of the replayed
  // conversation. What matters here is the OUTPUT of the step that got it.
  const holders = spanExporter.getFinishedSpans().flatMap((span) =>
    Object.entries(span.attributes)
      .filter(
        ([, value]) =>
          typeof value === "string" && value.includes("RAW_ARGS_MARKER"),
      )
      .map(([key]) => key),
  );
  console.log(
    `    [diagnostic] attributes holding the raw arguments: ${[...new Set(holders)].join(", ")}`,
  );
  const recorded = holders.some((key) => /output|completion/i.test(key));
  assert(
    recorded,
    "no span output kept the raw tool arguments the endpoint sent",
  );
});

await modelRegistry.close();

await runSuite();
