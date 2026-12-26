#!/usr/bin/env tsx
import "dotenv/config";

/**
 * Middleware resend contract, step 1: the contract and the recorder change no
 * behaviour.
 *
 * Offline and end-to-end through the built entry. A scripted loopback chat
 * server shows what NeuroLink sent. Three things are held still:
 *  - registering `schemaResend: "replay-transform"` next to `wrapGenerate` or
 *    `wrapStream` is refused when the middleware is registered (never at apply
 *    time, which would drop every middleware silently), and a generate() or
 *    stream() call that passes such a middleware in its options rejects with
 *    that refusal instead of running without its chain;
 *  - a chain that does not opt in sends request bodies that are byte-identical
 *    to the recorded golden, with the same hook call counts and the same
 *    argument keys, and an opted-in `transformParams` sends what the same
 *    middleware without the opt-in sends;
 *  - a middleware with no opt-in sees no new keys in its params or arguments.
 *
 *
 * Step 2: generate()'s schema resend after a rejected `response_format`
 * replays what an opted-in layer changed on the rejected request instead of
 * calling it again; every other layer runs as before, and a chain without the
 * opt-in sends the same bodies with the same hook counts as release.
 *
 * Step 4: stream() sends the tools and toolChoice edits of opted-in layers, on
 * its first request and its schema resend; a chain without the opt-in sends
 * what release sends.
 *
 * Context fit: after the chain has run, a request is fitted to the window
 * using the tools, messages and output budget actually sent. A request that
 * fits, or that the chain leaves alone, is byte-identical to one without
 * middleware.
 *
 * The recorder itself has no public surface and is covered by
 * continuous-test-suite-middleware-replay-recorder.ts.
 *
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-middleware-resend-contract.ts
 */

import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  GenerateOptions,
  NeuroLinkMiddleware,
  StreamOptions,
  StreamResult,
} from "../src/lib/types/index.js";
import { z } from "zod";
import { defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  chatCompletion,
  mockOpenAICredentials,
  startMockChatServer,
  startPacedChatServer,
  startScriptedChatServer,
  type MockChatServer,
  type ScriptedReply,
} from "./helpers/mockChatServer.js";
import { MiddlewareFactory, NeuroLink, logger, tool } from "../dist/index.js";

assertDistFresh();

process.env.NEUROLINK_SKIP_MCP = "true";

const { test, runSuite } = defineSuite("Middleware resend contract", {
  offline: true,
});

const MCP_FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "mcp-direct-name-repair-server.mjs",
);

type Mode = "generate" | "stream";
const MODES: readonly Mode[] = ["generate", "stream"];

type HookLog = {
  transformCalls: number;
  wrapCalls: number;
  transformArgKeys: string[];
  transformParamKeys: string[];
  wrapArgKeys: string[];
  wrapParamKeys: string[];
};

const newLog = (): HookLog => ({
  transformCalls: 0,
  wrapCalls: 0,
  transformArgKeys: [],
  transformParamKeys: [],
  wrapArgKeys: [],
  wrapParamKeys: [],
});

const sortedKeys = (value: object): string[] => Object.keys(value).sort();

/** A third-party-style middleware: transform and wrap hooks, no opt-in. */
const probeMiddleware = (id: string, log: HookLog): NeuroLinkMiddleware => ({
  specificationVersion: "v3",
  metadata: { id, name: id },
  transformParams: async (args) => {
    log.transformCalls += 1;
    log.transformArgKeys = sortedKeys(args);
    log.transformParamKeys = sortedKeys(args.params);
    return { ...args.params, temperature: 0.25 };
  },
  wrapGenerate: async (args) => {
    log.wrapCalls += 1;
    log.wrapArgKeys = sortedKeys(args);
    log.wrapParamKeys = sortedKeys(args.params);
    return await args.doGenerate();
  },
  wrapStream: async (args) => {
    log.wrapCalls += 1;
    log.wrapArgKeys = sortedKeys(args);
    log.wrapParamKeys = sortedKeys(args.params);
    return await args.doStream();
  },
});

const readText = async (result: StreamResult): Promise<string> => {
  let text = "";
  for await (const chunk of result.stream) {
    if ("content" in chunk && typeof chunk.content === "string") {
      text += chunk.content;
    }
  }
  return text;
};

const bounded = async <T>(promise: PromiseLike<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("call did not settle")),
          30_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** One call through `middleware`; returns the one request body the server saw. */
async function bodyFor(
  mode: Mode,
  middleware: NeuroLinkMiddleware[],
): Promise<string> {
  const server: MockChatServer = await startMockChatServer();
  const sdk = new NeuroLink();
  const options: GenerateOptions & StreamOptions = {
    input: { text: "hello" },
    provider: "openai",
    model: "gpt-4o-mini",
    disableTools: true,
    disableInternalFallback: true,
    credentials: mockOpenAICredentials(server),
    middleware: {
      middleware,
      enabledMiddleware: middleware.map((m) => m.metadata.id),
    },
  };
  try {
    if (mode === "generate") {
      await sdk.generate(options);
    } else {
      await bounded(readText(await sdk.stream(options)));
    }
    const bodies = server.getAllRequestBodies();
    assert.equal(bodies.length, 1, "expected exactly one request");
    return bodies[0];
  } finally {
    await sdk.shutdown();
    await server.close();
  }
}

const conflicting = (
  hook: "wrapGenerate" | "wrapStream",
): NeuroLinkMiddleware => ({
  specificationVersion: "v3",
  metadata: {
    id: `bad-${hook}`,
    name: "bad",
    schemaResend: "replay-transform",
  },
  transformParams: async ({ params }) => params,
  [hook]: async (args: { doGenerate: () => PromiseLike<never> }) =>
    await args.doGenerate(),
});

for (const hook of ["wrapGenerate", "wrapStream"] as const) {
  await test(`registering schemaResend with ${hook} is refused and names the conflict`, async () => {
    const message = (error: unknown): string =>
      error instanceof Error ? error.message : String(error);
    const factory = new MiddlewareFactory();
    assert.throws(
      () => factory.register(conflicting(hook)),
      (error: unknown) => {
        const text = message(error);
        assert.match(text, new RegExp(`bad-${hook}`), text);
        assert.match(text, /schemaResend/, text);
        assert.match(text, new RegExp(hook), text);
        return true;
      },
    );
    assert.throws(
      () => new MiddlewareFactory({ middleware: [conflicting(hook)] }),
      /schemaResend/,
      "the constructor path must refuse it too",
    );
  });
}

for (const mode of MODES) {
  await test(`${mode}: a conflicting middleware passed in call options rejects the call instead of dropping the chain`, async () => {
    const server: MockChatServer = await startMockChatServer();
    const sdk = new NeuroLink();
    const valid: NeuroLinkMiddleware = {
      specificationVersion: "v3",
      metadata: { id: "valid-layer", name: "valid" },
      transformParams: async ({ params }) => ({ ...params, temperature: 0.25 }),
    };
    const chain = [valid, conflicting("wrapGenerate")];
    const options: GenerateOptions & StreamOptions = {
      input: { text: "hello" },
      provider: "openai",
      model: "gpt-4o-mini",
      disableTools: true,
      disableInternalFallback: true,
      credentials: mockOpenAICredentials(server),
      middleware: {
        middleware: chain,
        enabledMiddleware: chain.map((m) => m.metadata.id),
      },
    };
    try {
      await assert.rejects(
        async () =>
          mode === "generate"
            ? await sdk.generate(options)
            : await bounded(readText(await sdk.stream(options))),
        (error: unknown) => {
          const text = error instanceof Error ? error.message : String(error);
          assert.match(text, /schemaResend/, text);
          assert.match(text, /bad-wrapGenerate/, text);
          return true;
        },
      );
      const sent = server
        .getAllRequestBodies()
        .map((body) => JSON.parse(body).temperature);
      assert.deepEqual(
        sent,
        [],
        "no request may go out with the middleware chain silently dropped",
      );
    } finally {
      await sdk.shutdown();
      await server.close();
    }
  });
}

await test("registering schemaResend with transformParams only is accepted", async () => {
  const factory = new MiddlewareFactory();
  factory.register({
    specificationVersion: "v3",
    metadata: { id: "ok-opt-in", name: "ok", schemaResend: "replay-transform" },
    transformParams: async ({ params }) => params,
  });
});

// Recorded on release d1610015c, before the recorder existed.
const GOLDEN: Record<Mode, string> = {
  generate:
    '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}],"max_tokens":16384,"temperature":0.25}',
  stream:
    '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}],"stream":true,"stream_options":{"include_usage":true},"max_tokens":16384,"temperature":0.25}',
};

for (const mode of MODES) {
  await test(`${mode}: a chain without the opt-in sends the golden body with unchanged hooks`, async () => {
    const log = newLog();
    const body = await bodyFor(mode, [probeMiddleware("probe", log)]);
    assert.equal(log.transformCalls, 1, "transformParams call count");
    assert.equal(log.wrapCalls, 1, "wrap hook call count");
    assert.deepEqual(log.transformArgKeys, ["model", "params", "type"]);
    assert.deepEqual(log.wrapArgKeys, [
      "doGenerate",
      "doStream",
      "model",
      "params",
    ]);
    assert.equal(body, GOLDEN[mode], "request body changed");
  });

  await test(`${mode}: a middleware with no opt-in sees no new keys`, async () => {
    const log = newLog();
    await bodyFor(mode, [probeMiddleware("probe-keys", log)]);
    const callOptionKeys = new Set([
      "prompt",
      "maxOutputTokens",
      "temperature",
      "topP",
      "topK",
      "presencePenalty",
      "frequencyPenalty",
      "stopSequences",
      "seed",
      "tools",
      "toolChoice",
      "responseFormat",
      "abortSignal",
      "headers",
      "includeRawChunks",
      "providerOptions",
    ]);
    for (const key of [...log.transformParamKeys, ...log.wrapParamKeys]) {
      assert.ok(callOptionKeys.has(key), `unexpected params key: ${key}`);
    }
    assert.deepEqual(log.transformArgKeys, ["model", "params", "type"]);
  });

  await test(`${mode}: an opted-in transformParams sends what the same middleware without the opt-in sends`, async () => {
    const plain: NeuroLinkMiddleware = {
      specificationVersion: "v3",
      metadata: { id: "twin", name: "twin" },
      transformParams: async ({ params }) => ({ ...params, temperature: 0.25 }),
    };
    const optedIn: NeuroLinkMiddleware = {
      ...plain,
      metadata: { ...plain.metadata, schemaResend: "replay-transform" },
    };
    const [a, b] = [
      await bodyFor(mode, [plain]),
      await bodyFor(mode, [optedIn]),
    ];
    assert.equal(b, a, "opting in must not change the request");
    assert.equal(JSON.parse(a).temperature, 0.25);
  });
}

// ---------------------------------------------------------------------------
// Step 2: generate()'s schema resend replays an opted-in layer's record.
// The provider rejects `response_format`; the loop resends the same step with
// the schema in the system prompt. An opted-in layer is not called again on
// that resend: what it changed on the rejected request is applied to its
// current input instead. Every other layer runs as before.
// ---------------------------------------------------------------------------

const CITY = z.object({ city: z.string() });

const rejectsResponseFormat: ScriptedReply = {
  status: 400,
  body: {
    error: {
      message: "This model does not support the response_format parameter",
      type: "invalid_request_error",
    },
  },
};

const answer = chatCompletion({ content: '{"city":"Paris"}' });
const prose = chatCompletion({ content: "Paris is the capital." });

// Recorded on release e71b33411, before the re-asks replayed.
const REASK_GOLDEN: Record<Mode, string[]> = {
  generate: [
    '{"model":"scripted-recovery-model","messages":[{"role":"user","content":"name the capital of France"}],"temperature":0.25,"tools":[{"type":"function","function":{"name":"add","description":"Add two integers.","parameters":{"type":"object","properties":{"a":{"type":"number"},"b":{"type":"number"}},"required":["a","b"],"additionalProperties":false}}}],"tool_choice":"auto"}',
    '{"model":"scripted-recovery-model","messages":[{"role":"user","content":"name the capital of [redacted]"},{"role":"assistant","content":"Paris is the capital."},{"role":"user","content":"Return that same answer as a single JSON value conforming to the required schema. No prose before or after it, and no markdown code fence."}],"temperature":0.25,"response_format":{"type":"json_schema","json_schema":{"name":"response","schema":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"],"additionalProperties":false},"strict":true}}}',
    '{"model":"scripted-recovery-model","messages":[{"role":"system","content":"When you give your final answer, respond with only a single JSON value that conforms to the following JSON Schema. No prose before or after it, and no markdown code fence. JSON Schema: {\\"type\\":\\"object\\",\\"properties\\":{\\"city\\":{\\"type\\":\\"string\\"}},\\"required\\":[\\"city\\"],\\"additionalProperties\\":false}"},{"role":"user","content":"name the capital of [redacted]"},{"role":"assistant","content":"Paris is the capital."},{"role":"user","content":"Return that same answer as a single JSON value conforming to the required schema. No prose before or after it, and no markdown code fence."}],"temperature":0.25}',
  ],
  stream: [
    '{"model":"scripted-recovery-model","messages":[{"role":"user","content":"name the capital of France"}],"stream":true,"stream_options":{"include_usage":true},"temperature":0.25,"tools":[{"type":"function","function":{"name":"add","description":"Add two integers.","parameters":{"type":"object","properties":{"a":{"type":"number"},"b":{"type":"number"}},"required":["a","b"],"additionalProperties":false}}}],"tool_choice":"auto"}',
    '{"model":"scripted-recovery-model","messages":[{"role":"user","content":"name the capital of [redacted]"},{"role":"assistant","content":"Paris is the capital."},{"role":"user","content":"Return that same answer as a single JSON value conforming to the required schema. No prose before or after it, and no markdown code fence."}],"temperature":0.25,"response_format":{"type":"json_schema","json_schema":{"name":"response","schema":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"],"additionalProperties":false},"strict":true}}}',
    '{"model":"scripted-recovery-model","messages":[{"role":"system","content":"When you give your final answer, respond with only a single JSON value that conforms to the following JSON Schema. No prose before or after it, and no markdown code fence. JSON Schema: {\\"type\\":\\"object\\",\\"properties\\":{\\"city\\":{\\"type\\":\\"string\\"}},\\"required\\":[\\"city\\"],\\"additionalProperties\\":false}"},{"role":"user","content":"name the capital of France"},{"role":"assistant","content":"Paris is the capital."},{"role":"user","content":"Return that same answer as a single JSON value conforming to the required schema. No prose before or after it, and no markdown code fence."}],"temperature":0.25}',
  ],
};

type SentBody = {
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function: { name: string; description?: string } }>;
  tool_choice?: unknown;
  response_format?: unknown;
  temperature?: number;
  top_p?: number;
  seed?: number;
  stop?: unknown;
  max_tokens?: number;
};

type V3Tool = { type: "function"; name: string; [key: string]: unknown };
type V3Params = Record<string, unknown> & { tools?: V3Tool[] };

const v3Tool = (name: string, description = `The ${name} tool.`): V3Tool => ({
  type: "function",
  name,
  description,
  inputSchema: {
    type: "object",
    properties: { word: { type: "string" } },
    required: ["word"],
  },
});

const addTool = () =>
  tool({
    description: "Add two integers.",
    inputSchema: z.object({ a: z.number(), b: z.number() }),
    execute: async ({ a, b }: { a: number; b: number }) => ({ sum: a + b }),
  });

/**
 * A transformParams-only middleware. `edit` gets the call number (1-based) and
 * the params, and returns the params to send. `optIn` adds the opt-in.
 */
const transformLayer = (
  id: string,
  edit: (call: number, params: V3Params) => V3Params,
  optIn = true,
): NeuroLinkMiddleware & { calls: () => number } => {
  let calls = 0;
  return {
    specificationVersion: "v3",
    metadata: {
      id,
      name: id,
      ...(optIn ? { schemaResend: "replay-transform" as const } : {}),
    },
    transformParams: async ({ params }) => {
      calls += 1;
      return edit(calls, params as V3Params) as never;
    },
    calls: () => calls,
  };
};

const names = (body: SentBody | undefined): string[] =>
  (body?.tools ?? []).map((t) => t.function.name);

/**
 * One generate({ schema }) turn through `chain` against a scripted server whose
 * first reply rejects response_format. Returns every body the server saw.
 */
async function schemaResendBodies(
  chain: NeuroLinkMiddleware[],
  extra: Partial<GenerateOptions> = {},
  script: ScriptedReply[] = [rejectsResponseFormat, answer],
): Promise<SentBody[]> {
  const server = await startScriptedChatServer(script);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  try {
    await bounded(
      sdk.generate({
        input: { text: "name the capital of France" },
        provider: "openai",
        model: "gpt-4o-mini",
        disableInternalFallback: true,
        credentials: mockOpenAICredentials(server),
        schema: CITY,
        tools: { add: addTool() },
        // The built-in tools stay out, so the bodies hold only what is tested.
        toolFilter: ["add"],
        middleware: {
          middleware: chain,
          enabledMiddleware: chain.map((m) => m.metadata.id),
        },
        ...extra,
      } as unknown as GenerateOptions),
    );
    return server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as SentBody);
  } finally {
    await sdk.shutdown();
    await server.close();
  }
}

/** The fixture reached a resend: format sent first, schema in the prompt next. */
const assertResent = (bodies: SentBody[], count = 2): void => {
  assert.equal(bodies.length, count, "request count");
  assert.ok(
    bodies[0]?.response_format !== undefined,
    "precondition: the first request carried response_format",
  );
  const resend = bodies[bodies.length - 1];
  assert.equal(
    resend?.response_format,
    undefined,
    "precondition: the resend dropped response_format",
  );
  assert.ok(
    resend?.messages.some(
      (m) => m.role === "system" && JSON.stringify(m.content).includes("city"),
    ),
    "precondition: the resend carries the schema in the system prompt",
  );
};

await test("generate() resend: a one-time removal of every tool is replayed", async () => {
  const removesOnce = transformLayer("removes-once", (call, params) =>
    call === 1
      ? { ...params, tools: undefined, toolChoice: undefined }
      : params,
  );
  const bodies = await schemaResendBodies([removesOnce]);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(names(body), [], `request ${index} declared tools`);
    assert.equal(body.tool_choice, undefined, `request ${index} tool_choice`);
  }
  assert.equal(removesOnce.calls(), 1, "transformParams must run once");
});

await test("generate() resend: replacing tool A with B declares B once and no A", async () => {
  const swapsOnce = transformLayer("swaps-once", (call, params) =>
    call === 1
      ? {
          ...params,
          tools: [
            ...(params.tools ?? []).filter((t) => t.name !== "add"),
            v3Tool("lookup"),
          ],
        }
      : params,
  );
  const bodies = await schemaResendBodies([swapsOnce]);
  assertResent(bodies);
  assert.ok(names(bodies[0]).includes("lookup"), "precondition: B declared");
  const resend = names(bodies[1]);
  assert.equal(resend.filter((n) => n === "lookup").length, 1, "B once");
  assert.ok(!resend.includes("add"), "A must not come back");
  assert.deepEqual(resend.sort(), names(bodies[0]).sort());
  assert.equal(swapsOnce.calls(), 1, "transformParams must run once");
});

await test("generate() resend: a same-name replacement keeps the new declaration", async () => {
  const redescribesOnce = transformLayer("redescribes-once", (call, params) =>
    call === 1
      ? {
          ...params,
          tools: (params.tools ?? []).map((t) =>
            t.name === "add" ? { ...t, description: "Sum, replaced." } : t,
          ),
        }
      : params,
  );
  const bodies = await schemaResendBodies([redescribesOnce]);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    const add = body.tools?.filter((t) => t.function.name === "add") ?? [];
    assert.equal(add.length, 1, `request ${index} declares add once`);
    assert.equal(
      add[0]?.function.description,
      "Sum, replaced.",
      `request ${index} description`,
    );
  }
  assert.equal(redescribesOnce.calls(), 1, "transformParams must run once");
});

await test("generate() resend: an unconditional addition appears once and the hook runs once", async () => {
  const addsAlways = transformLayer("adds-always", (_call, params) => ({
    ...params,
    tools: [...(params.tools ?? []), v3Tool("lookup")],
  }));
  const bodies = await schemaResendBodies([addsAlways]);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.equal(
      names(body).filter((n) => n === "lookup").length,
      1,
      `request ${index} declares the addition once`,
    );
    assert.ok(names(body).includes("add"), `request ${index} keeps add`);
  }
  assert.equal(addsAlways.calls(), 1, "transformParams must run once");
});

for (const order of ["opted-in first", "opted-in last"] as const) {
  await test(`generate() resend: a mixed chain (${order}) runs the plain layer twice and replays the opted-in one`, async () => {
    const removesOnce = transformLayer("mixed-removes-once", (call, params) =>
      call === 1 ? { ...params, tools: undefined } : params,
    );
    const plain = transformLayer(
      "mixed-plain",
      (_call, params) => ({ ...params, temperature: 0.3 }),
      false,
    );
    const chain =
      order === "opted-in first" ? [removesOnce, plain] : [plain, removesOnce];
    const bodies = await schemaResendBodies(chain);
    assertResent(bodies);
    for (const [index, body] of bodies.entries()) {
      assert.deepEqual(names(body), [], `request ${index} declared tools`);
      assert.equal(body.temperature, 0.3, `request ${index} temperature`);
    }
    assert.equal(plain.calls(), 2, "the plain layer runs on both requests");
    assert.equal(removesOnce.calls(), 1, "the opted-in layer runs once");
  });
}

await test("generate() resend: a forced toolChoice set once is replayed", async () => {
  const forcesOnce = transformLayer("forces-once", (call, params) =>
    call === 1
      ? { ...params, toolChoice: { type: "tool", toolName: "add" } }
      : params,
  );
  const bodies = await schemaResendBodies([forcesOnce]);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(
      body.tool_choice,
      { type: "function", function: { name: "add" } },
      `request ${index} tool_choice`,
    );
  }
  assert.equal(forcesOnce.calls(), 1, "transformParams must run once");
});

await test("generate() resend: a toolChoice cleared once stays cleared", async () => {
  const clearsOnce = transformLayer("clears-choice-once", (call, params) => {
    if (call !== 1) {
      return params;
    }
    const { toolChoice: _dropped, ...rest } = params;
    return rest;
  });
  const bodies = await schemaResendBodies([clearsOnce], {
    toolChoice: "required",
  } as Partial<GenerateOptions>);
  assertResent(bodies);
  assert.ok(names(bodies[0]).includes("add"), "precondition: tools declared");
  for (const [index, body] of bodies.entries()) {
    assert.notEqual(body.tool_choice, "required", `request ${index} choice`);
    assert.deepEqual(body.tool_choice, bodies[0].tool_choice);
  }
  assert.equal(clearsOnce.calls(), 1, "transformParams must run once");
});

await test("generate() resend: sampling with a clear and an empty stop list is replayed", async () => {
  const samplesOnce = transformLayer("samples-once", (call, params) =>
    call === 1
      ? {
          ...params,
          temperature: undefined,
          topP: 0.5,
          seed: 7,
          stopSequences: [],
        }
      : params,
  );
  const bodies = await schemaResendBodies([samplesOnce], {
    temperature: 0.7,
    stopSequences: ["END"],
  } as Partial<GenerateOptions>);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.equal(body.temperature, undefined, `request ${index} temperature`);
    assert.equal(body.top_p, 0.5, `request ${index} top_p`);
    assert.equal(body.seed, 7, `request ${index} seed`);
    assert.notDeepEqual(body.stop, ["END"], `request ${index} stop`);
    assert.deepEqual(body.stop, bodies[0].stop, `request ${index} stop`);
  }
  assert.equal(samplesOnce.calls(), 1, "transformParams must run once");
});

await test("generate() resend: a layer that returned duplicate tool names runs normally", async () => {
  const duplicates = transformLayer("dup-names", (call, params) =>
    call === 1
      ? {
          ...params,
          tools: [...(params.tools ?? []), v3Tool("lookup"), v3Tool("lookup")],
        }
      : params,
  );
  const coolsOnce = transformLayer("cools-once", (call, params) =>
    call === 1 ? { ...params, temperature: 0.1 } : params,
  );
  // Outermost, so its own input has no duplicates and its record is kept.
  const bodies = await schemaResendBodies([coolsOnce, duplicates]);
  assertResent(bodies);
  assert.ok(!names(bodies[1]).includes("lookup"), "nothing replayed for it");
  assert.equal(bodies[1].temperature, 0.1, "its record still applies");
  assert.equal(duplicates.calls(), 2, "the duplicate-name layer runs again");
  assert.equal(coolsOnce.calls(), 1, "the other opted-in layer is replayed");
});

await test("generate() resend: a 429 on the resend keeps the replay for the retried request", async () => {
  const removesOnce = transformLayer("retry-removes-once", (call, params) =>
    call === 1 ? { ...params, tools: undefined, temperature: 0.2 } : params,
  );
  const bodies = await schemaResendBodies([removesOnce], {}, [
    rejectsResponseFormat,
    {
      status: 429,
      body: { error: { message: "synthetic throttle fixture" } },
      headers: { "Retry-After": "1" },
    },
    answer,
  ]);
  assertResent(bodies, 3);
  assert.equal(bodies[1].response_format, undefined, "the throttled resend");
  assert.deepEqual(bodies[2], bodies[1], "the retry repeats the resend");
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(names(body), [], `request ${index} declared tools`);
    assert.equal(body.temperature, 0.2, `request ${index} temperature`);
  }
  assert.equal(removesOnce.calls(), 1, "transformParams must run once");
});

await test("generate() resend: the tools-off resend stays tool-free when the record adds a tool", async () => {
  // Step 1 calls `add`; step 2 is rejected; its resend is tool-free because a
  // tool already ran. The layer added a tool on step 2's request only.
  const addsOnStepTwo = transformLayer("adds-on-step-two", (call, params) =>
    call === 2
      ? {
          ...params,
          tools: [...(params.tools ?? []), v3Tool("lookup")],
          toolChoice: { type: "required" },
        }
      : params,
  );
  const bodies = await schemaResendBodies([addsOnStepTwo], {}, [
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
    rejectsResponseFormat,
    answer,
  ]);
  assertResent(bodies, 3);
  assert.ok(names(bodies[1]).includes("lookup"), "precondition: step 2 added");
  assert.deepEqual(names(bodies[2]), [], "the resend declared tools");
  assert.equal(bodies[2].tool_choice, undefined, "the resend tool_choice");
  assert.equal(addsOnStepTwo.calls(), 2, "the resend replays, not reruns");
});

for (const propagated of ["first", "second"] as const) {
  await test(`generate() resend: of two rejected inner calls, the ${propagated} one's record is replayed`, async () => {
    const perCall = transformLayer("per-call", (call, params) =>
      call <= 2 ? { ...params, temperature: call === 1 ? 0.1 : 0.2 } : params,
    );
    const twice: NeuroLinkMiddleware = {
      specificationVersion: "v3",
      metadata: { id: "calls-twice", name: "calls twice" },
      wrapGenerate: async ({ doGenerate }) => {
        try {
          return await doGenerate();
        } catch (first) {
          try {
            return await doGenerate();
          } catch (second) {
            throw propagated === "first" ? first : second;
          }
        }
      },
    };
    const bodies = await schemaResendBodies([twice, perCall], {}, [
      rejectsResponseFormat,
      rejectsResponseFormat,
      answer,
    ]);
    assertResent(bodies, 3);
    assert.equal(
      bodies[2].temperature,
      propagated === "first" ? 0.1 : 0.2,
      "the resend carries the escaped rejection's edit",
    );
    assert.equal(perCall.calls(), 2, "the opted-in layer ran on both calls");
  });
}

await test("generate() resend: records do not reach a nested turn or the next turn", async () => {
  // A wrapper starts a whole generate() of its own while the resend runs, with
  // a layer under the same id. That turn is not the resend: its layer runs.
  const nestedServer = await startScriptedChatServer([
    chatCompletion({ content: "nested" }),
  ]);
  const nestedSdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const nestedLayer = transformLayer("shared-id", (_call, params) => params);
  const outerLayer = transformLayer("shared-id", (call, params) =>
    call === 1 ? { ...params, temperature: 0.1 } : params,
  );
  let wrapCalls = 0;
  const startsNestedTurn: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "starts-nested-turn", name: "starts a nested turn" },
    wrapGenerate: async ({ doGenerate }) => {
      wrapCalls += 1;
      if (wrapCalls === 2) {
        await nestedSdk.generate({
          input: { text: "nested" },
          provider: "openai",
          model: "gpt-4o-mini",
          disableTools: true,
          disableInternalFallback: true,
          credentials: mockOpenAICredentials(nestedServer),
          middleware: {
            middleware: [nestedLayer],
            enabledMiddleware: ["shared-id"],
          },
        } as unknown as GenerateOptions);
      }
      return await doGenerate();
    },
  };
  try {
    const bodies = await schemaResendBodies([startsNestedTurn, outerLayer]);
    assertResent(bodies);
    assert.equal(bodies[1].temperature, 0.1, "the outer resend replayed");
    assert.equal(outerLayer.calls(), 1, "the outer layer ran once");
    assert.equal(nestedLayer.calls(), 1, "the nested turn's layer ran");
    // The next turn through the same layer object runs it again.
    const next = await schemaResendBodies([outerLayer], {}, [answer]);
    assert.equal(next.length, 1, "the next turn sent one request");
    assert.equal(outerLayer.calls(), 2, "the next turn ran the layer");
    assert.equal(next[0].temperature, undefined, "no replay in the next turn");
  } finally {
    await nestedSdk.shutdown();
    await nestedServer.close();
  }
});

/** Not plain data: a tool holding one is recorded by reference, not cloned. */
class ToolTag {
  readonly label = "tag";
}

await test("generate() resend: an inner layer's in-place edit of a replayed tool does not change what a retry replays", async () => {
  const addsTaggedOnce = transformLayer("adds-tagged-once", (call, params) =>
    call === 1
      ? {
          ...params,
          tools: [
            ...(params.tools ?? []),
            { ...v3Tool("lookup"), providerOptions: { tag: new ToolTag() } },
          ],
        }
      : params,
  );
  // Inside the opted-in layer: edits the replayed tool in place on the first
  // resend attempt only.
  const mutatesOnResend = transformLayer(
    "mutates-on-resend",
    (call, params) => {
      if (call === 2) {
        const lookup = params.tools?.find((t) => t.name === "lookup");
        if (lookup) {
          lookup.description = "mutated in place";
        }
      }
      return params;
    },
    false,
  );
  const bodies = await schemaResendBodies(
    [addsTaggedOnce, mutatesOnResend],
    {},
    [
      rejectsResponseFormat,
      {
        status: 429,
        body: { error: { message: "synthetic throttle fixture" } },
        headers: { "Retry-After": "1" },
      },
      answer,
    ],
  );
  assertResent(bodies, 3);
  const description = (body: SentBody): string | undefined =>
    body.tools?.find((t) => t.function.name === "lookup")?.function.description;
  assert.equal(
    description(bodies[1]),
    "mutated in place",
    "precondition: the inner layer's edit reached the first resend",
  );
  assert.equal(
    description(bodies[2]),
    "The lookup tool.",
    "the retry replayed a record an inner layer had mutated",
  );
  assert.equal(addsTaggedOnce.calls(), 1, "transformParams must run once");
});

// Guards: each passes on a88ae948f as well; they pin where replay must not go.

await test("generate() resend (guard): a concurrent turn on the same instance is unaffected", async () => {
  const rejected = await startScriptedChatServer([
    rejectsResponseFormat,
    answer,
  ]);
  const clean = await startScriptedChatServer([answer]);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  let openGate: () => void = () => undefined;
  let openedBySignal = false;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
    setTimeout(resolve, 5_000);
  });
  const rejectedLayer = transformLayer("shared-concurrent", (call, params) =>
    call === 1 ? { ...params, temperature: 0.1 } : params,
  );
  // Opens the gate when the rejected turn's resend is under way.
  const resendSignal: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "resend-signal", name: "resend signal" },
    transformParams: async ({ params }) => {
      if ((params.prompt as Array<{ role: string }>)[0]?.role === "system") {
        openedBySignal = true;
        openGate();
      }
      return params;
    },
  };
  let cleanCalls = 0;
  const cleanLayer: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: {
      id: "shared-concurrent",
      name: "clean",
      schemaResend: "replay-transform",
    },
    transformParams: async ({ params }) => {
      cleanCalls += 1;
      await gate;
      return { ...params, temperature: 0.9 };
    },
  };
  const call = (
    server: Awaited<ReturnType<typeof startScriptedChatServer>>,
    chain: NeuroLinkMiddleware[],
  ) =>
    sdk.generate({
      input: { text: "name the capital of France" },
      provider: "openai",
      model: "gpt-4o-mini",
      disableInternalFallback: true,
      credentials: mockOpenAICredentials(server),
      schema: CITY,
      tools: { add: addTool() },
      toolFilter: ["add"],
      middleware: {
        middleware: chain,
        enabledMiddleware: chain.map((m) => m.metadata.id),
      },
    } as unknown as GenerateOptions);
  try {
    await bounded(
      Promise.all([
        call(rejected, [rejectedLayer, resendSignal]),
        call(clean, [cleanLayer]),
      ]),
    );
    const a = rejected
      .getAllRequestBodies()
      .map((b) => JSON.parse(b) as SentBody);
    const b = clean.getAllRequestBodies().map((b) => JSON.parse(b) as SentBody);
    assertResent(a);
    assert.equal(a[1].temperature, 0.1, "the rejected turn replayed");
    assert.equal(b.length, 1, "the clean turn sent one request");
    assert.equal(b[0].temperature, 0.9, "the clean turn's own edit was sent");
    assert.notEqual(
      b[0].response_format,
      undefined,
      "the clean turn kept its format",
    );
    assert.equal(cleanCalls, 1, "the clean turn's layer ran");
    assert.ok(
      openedBySignal,
      "precondition: the clean turn ran while the resend was under way",
    );
  } finally {
    await sdk.shutdown();
    await rejected.close();
    await clean.close();
  }
});

await test("generate() resend (guard): a later step of the same turn runs the layer normally", async () => {
  const marks = transformLayer("later-step", (call, params) => ({
    ...params,
    temperature: call === 1 ? 0.1 : 0.5,
  }));
  const bodies = await schemaResendBodies([marks], {}, [
    rejectsResponseFormat,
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
    answer,
  ]);
  assert.equal(bodies.length, 3, "request count");
  assert.equal(bodies[1].temperature, 0.1, "the resend replayed");
  assert.equal(bodies[2].temperature, 0.5, "step 2 ran the layer");
  assert.equal(marks.calls(), 2, "the layer ran on step 1 and step 2");
});

await test("generate() (guard): the toolChoice none re-ask does not replay", async () => {
  const marks = transformLayer("reask", (call, params) => ({
    ...params,
    temperature: call === 1 ? 0.1 : 0.5,
  }));
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [],
    }),
    chatCompletion({ content: "answer" }),
  ]);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  try {
    await bounded(
      sdk.generate({
        input: { text: "answer me" },
        provider: "openai",
        model: "gpt-4o-mini",
        disableInternalFallback: true,
        credentials: mockOpenAICredentials(server),
        tools: { add: addTool() },
        toolFilter: ["add"],
        middleware: { middleware: [marks], enabledMiddleware: ["reask"] },
      } as unknown as GenerateOptions),
    );
    const bodies = server
      .getAllRequestBodies()
      .map((b) => JSON.parse(b) as SentBody);
    assert.equal(bodies.length, 2, "precondition: one re-ask");
    assert.equal(bodies[1].tool_choice, "none", "precondition: a none re-ask");
    assert.equal(bodies[1].temperature, 0.5, "the re-ask ran the layer");
    assert.equal(marks.calls(), 2, "the layer ran on both requests");
  } finally {
    await sdk.shutdown();
    await server.close();
  }
});

await test("generate() resend (guard): records do not reach the fallback provider", async () => {
  const primary = await startScriptedChatServer([
    rejectsResponseFormat,
    {
      status: 404,
      body: {
        error: {
          message: "The model `gpt-4o-mini` does not exist",
          type: "invalid_request_error",
          code: "model_not_found",
        },
      },
    },
  ]);
  const fallback = await startScriptedChatServer([answer]);
  const marks = transformLayer("fallback-layer", (call, params) => ({
    ...params,
    temperature: call === 1 ? 0.1 : 0.5,
  }));
  const sdk = new NeuroLink({
    conversationMemory: { enabled: false },
    credentials: {
      openai: { apiKey: "mock", baseURL: primary.baseURL },
      openaiCompatible: { apiKey: "mock", baseURL: fallback.baseURL },
    },
    providerFallback: async () => ({
      provider: "openai-compatible",
      model: "fallback-model",
    }),
  } as unknown as ConstructorParameters<typeof NeuroLink>[0]);
  try {
    await bounded(
      sdk.generate({
        input: { text: "name the capital of France" },
        provider: "openai",
        model: "gpt-4o-mini",
        disableInternalFallback: true,
        schema: CITY,
        tools: { add: addTool() },
        toolFilter: ["add"],
        middleware: {
          middleware: [marks],
          enabledMiddleware: ["fallback-layer"],
        },
      } as unknown as GenerateOptions),
    );
    const first = primary
      .getAllRequestBodies()
      .map((b) => JSON.parse(b) as SentBody);
    const second = fallback
      .getAllRequestBodies()
      .map((b) => JSON.parse(b) as SentBody);
    assert.equal(first.length, 2, "precondition: a rejection and a resend");
    assert.equal(
      first[1].temperature,
      0.1,
      "precondition: the resend replayed",
    );
    assert.ok(
      second.length >= 1,
      "precondition: the fallback provider was asked",
    );
    assert.equal(second[0].temperature, 0.5, "the fallback ran the layer");
    assert.equal(marks.calls(), 2, "the layer ran again on the fallback");
  } finally {
    await sdk.shutdown();
    await primary.close();
    await fallback.close();
  }
});

// CodeRabbit review on 48c775ed4.

await test("generate(): a Proxy around providerOptions.neurolink does not reject the call, and its timeoutMs is honoured", async () => {
  const proxied = (timeoutMs: number): NeuroLinkMiddleware => ({
    specificationVersion: "v3",
    metadata: { id: "proxied-options", name: "proxied options" },
    transformParams: async ({ params }) => ({
      ...params,
      providerOptions: {
        ...params.providerOptions,
        neurolink: new Proxy({ timeoutMs }, {}),
      },
    }),
  });
  const optedIn = transformLayer("after-proxy", (_call, params) => ({
    ...params,
    temperature: 0.3,
  }));
  const run = async (timeoutMs: number) => {
    const server = await startPacedChatServer();
    const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
    try {
      const outcome = await bounded(
        sdk
          .generate({
            input: { text: "DELAY:1500 TAG:proxy" },
            provider: "openai",
            model: "gpt-4o-mini",
            disableTools: true,
            disableInternalFallback: true,
            credentials: mockOpenAICredentials(server),
            middleware: {
              middleware: [proxied(timeoutMs), optedIn],
              enabledMiddleware: ["proxied-options", "after-proxy"],
            },
          } as unknown as GenerateOptions)
          .then(
            (result) => ({ ok: true as const, result }),
            (error: unknown) => ({ ok: false as const, error }),
          ),
      );
      return { outcome, bodies: server.getAllRequestBodies() };
    } finally {
      await sdk.shutdown();
      await server.close();
    }
  };
  const generous = await run(10_000);
  assert.ok(
    generous.outcome.ok,
    `the call with a proxied option failed: ${generous.outcome.ok ? "" : String(generous.outcome.error)}`,
  );
  assert.equal(generous.bodies.length, 1, "the request was sent");
  assert.equal(JSON.parse(generous.bodies[0]).temperature, 0.3);
  const tight = await run(200);
  assert.ok(
    !tight.outcome.ok,
    "a 200 ms budget against a 1.5 s reply must fail",
  );
  assert.ok(tight.bodies.length >= 1, "the tight request was sent");
  assert.doesNotMatch(
    tight.outcome.ok ? "" : String(tight.outcome.error),
    /DataCloneError|could not be cloned/,
    "the snapshot rejected the call",
  );
});

await test("generate() resend: duplicate names reaching a sampling-only record make the layer run again", async () => {
  const coolsOnce = transformLayer("cools-once-dup", (call, params) =>
    call === 1 ? { ...params, temperature: 0.1 } : params,
  );
  // Outside the opted-in layer: duplicates its input on the resend only.
  const duplicatesOnResend = transformLayer(
    "dups-on-resend",
    (call, params) =>
      call === 2
        ? {
            ...params,
            tools: [...(params.tools ?? []), v3Tool("x"), v3Tool("x")],
          }
        : params,
    false,
  );
  const bodies = await schemaResendBodies([duplicatesOnResend, coolsOnce]);
  assertResent(bodies);
  assert.equal(coolsOnce.calls(), 2, "the opted-in layer must run again");
  assert.equal(bodies[1].temperature, undefined, "its record was replayed");
});

/**
 * One schema turn whose first answer is prose, so the structured-output re-ask
 * runs, on openai-compatible with a tool (which holds `response_format` back
 * from the turn's own request). Returns every body and the parsed object.
 */
async function reaskRun(
  mode: Mode,
  chain: NeuroLinkMiddleware[],
  script: ScriptedReply[] = [prose, rejectsResponseFormat, answer],
  provider: "openai" | "openai-compatible" = "openai-compatible",
  extra: Partial<GenerateOptions> = {},
  started: (requestCount: () => number) => void = () => undefined,
): Promise<{ raw: string[]; bodies: SentBody[]; data: unknown }> {
  const server = await startScriptedChatServer(script);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const options = {
    input: { text: "name the capital of France" },
    provider,
    model: provider === "openai" ? "gpt-4o-mini" : "scripted-recovery-model",
    disableInternalFallback: true,
    credentials:
      provider === "openai"
        ? mockOpenAICredentials(server)
        : { openaiCompatible: { apiKey: "mock", baseURL: server.baseURL } },
    schema: CITY,
    tools: { add: addTool() },
    toolFilter: ["add"],
    middleware: {
      middleware: chain,
      enabledMiddleware: chain.map((m) => m.metadata.id),
    },
    ...extra,
  } as unknown as GenerateOptions & StreamOptions;
  try {
    started(() => server.requestCount());
    let data: unknown;
    if (mode === "generate") {
      data = (await bounded(sdk.generate(options))).structuredData;
    } else {
      const result = await bounded(sdk.stream(options));
      await bounded(readText(result));
      data = result.metadata?.structuredData;
    }
    const raw = server.getAllRequestBodies();
    return { raw, bodies: raw.map((b) => JSON.parse(b) as SentBody), data };
  } finally {
    await sdk.shutdown();
    await server.close();
  }
}

/** The fixture reached the re-ask's own rejection and its resend. */
const assertReaskResent = (bodies: SentBody[]): void => {
  assert.equal(bodies.length, 3, "request count");
  assert.equal(
    bodies[0].response_format,
    undefined,
    "precondition: tools suppressed the format",
  );
  assert.notEqual(
    bodies[1].response_format,
    undefined,
    "precondition: the re-ask sent the format",
  );
  assertResent(bodies.slice(1));
};

/** Replaces "France" throughout the prompt, on the re-ask's first request only. */
const redactsOnReask = (call: number, params: V3Params): V3Params =>
  call === 2
    ? {
        ...params,
        prompt: JSON.parse(
          JSON.stringify(params.prompt).replaceAll("France", "[redacted]"),
        ) as unknown,
      }
    : params;

for (const mode of MODES) {
  await test(`${mode}() schema re-ask: the resend replays the sampling and tool choice the layer set on the re-ask`, async () => {
    const seen: Array<unknown> = [];
    const once = transformLayer("reask-sampling", (call, params) =>
      call === 2
        ? {
            ...params,
            temperature: 0.2,
            topP: 0.4,
            seed: 7,
            toolChoice: { type: "none" },
          }
        : call > 2
          ? { ...params, temperature: 0.9 }
          : params,
    );
    const watches = transformLayer(
      "reask-watches",
      (_call, params) => {
        seen.push(params.toolChoice);
        return params;
      },
      false,
    );
    const { bodies, data } = await reaskRun(mode, [once, watches]);
    assertReaskResent(bodies);
    for (const body of bodies.slice(1)) {
      assert.equal(body.temperature, 0.2);
      assert.equal(body.top_p, 0.4);
      assert.equal(body.seed, 7);
    }
    assert.deepEqual(seen[2], { type: "none" }, "the tool choice was lost");
    assert.equal(once.calls(), 2, "transformParams must not run again");
    assert.deepEqual(data, { city: "Paris" });
  });

  await test(`${mode}() schema re-ask: a one-time prompt redaction is kept on the resend`, async () => {
    const redacts = transformLayer("reask-redacts", redactsOnReask);
    const { bodies, data } = await reaskRun(mode, [redacts]);
    assertReaskResent(bodies);
    for (const body of bodies.slice(1)) {
      const sent = JSON.stringify(body.messages);
      assert.ok(sent.includes("[redacted]"), "the redaction is missing");
      assert.ok(!sent.includes("France"), "the original text was sent again");
    }
    assert.equal(redacts.calls(), 2, "transformParams must not run again");
    assert.deepEqual(data, { city: "Paris" });
  });

  await test(`${mode}() schema re-ask: a chain with no opt-in sends byte-identical bodies with unchanged hook counts`, async () => {
    const log = newLog();
    const redacts = transformLayer("reask-plain", redactsOnReask, false);
    const { raw } = await reaskRun(mode, [
      probeMiddleware("reask-probe", log),
      redacts,
    ]);
    assert.equal(redacts.calls(), 3, "transformParams call count");
    assert.equal(log.transformCalls, 3, "probe transformParams call count");
    assert.equal(log.wrapCalls, 3, "wrap call count");
    assert.deepEqual(raw, REASK_GOLDEN[mode], "request bodies changed");
  });
}

for (const mode of MODES) {
  await test(`${mode}() schema re-ask: a tool the layer added once is not put back on the tools-off resend`, async () => {
    const adds = transformLayer("reask-adds", (call, params) =>
      call === 2
        ? { ...params, tools: [...(params.tools ?? []), v3Tool("x")] }
        : params,
    );
    // stream()'s re-ask sends an added tool; on openai-compatible that would
    // drop its response_format, so this case runs stream() on openai.
    const { bodies } = await reaskRun(
      mode,
      [adds],
      undefined,
      mode === "stream" ? "openai" : "openai-compatible",
    );
    assert.equal(bodies.length, 3, "request count");
    assert.notEqual(bodies[1].response_format, undefined);
    assertResent(bodies.slice(1));
    if (mode === "stream") {
      assert.deepEqual(names(bodies[1]), ["x"], "precondition: x was added");
    }
    assert.equal(bodies[2].tools, undefined, "the record put a tool back");
    assert.equal(bodies[2].tool_choice, undefined);
    assert.equal(adds.calls(), 2, "transformParams must not run again");
  });
}

/** A layer without the opt-in that declares `tool` on every call. */
const declares = (id: string, tool: V3Tool) =>
  transformLayer(
    id,
    (_call, params) => ({
      ...params,
      tools: [...(params.tools ?? []), { ...tool }],
    }),
    false,
  );

await test("stream() schema re-ask: a tool an opted-in layer removed is not sent on the resend", async () => {
  const adds = declares("declares-t", v3Tool("t"));
  const removes = transformLayer("removes-t", (call, params) =>
    call === 2
      ? { ...params, tools: (params.tools ?? []).filter((x) => x.name !== "t") }
      : params,
  );
  const { bodies } = await reaskRun(
    "stream",
    [adds, removes],
    undefined,
    "openai",
  );
  assert.equal(bodies.length, 3, "request count");
  assert.deepEqual(names(bodies[1]), [], "precondition: t was removed");
  assertResent(bodies.slice(1));
  assert.deepEqual(names(bodies[2]), [], "the removed tool was sent again");
  assert.equal(removes.calls(), 2, "transformParams must not run again");
});

await test("stream() schema re-ask: a tool description an opted-in layer redacted stays redacted on the resend", async () => {
  const adds = declares("declares-secret", v3Tool("t", "SECRET definition"));
  const redacts = transformLayer("redacts-t", (call, params) =>
    call === 2
      ? {
          ...params,
          tools: (params.tools ?? []).map((x) => ({
            ...x,
            description: "redacted",
          })),
        }
      : params,
  );
  const { raw, bodies } = await reaskRun(
    "stream",
    [adds, redacts],
    undefined,
    "openai",
  );
  assert.equal(bodies.length, 3, "request count");
  assertResent(bodies.slice(1));
  assert.equal(bodies[2].tools?.[0]?.function.description, "redacted");
  assert.ok(!raw[2].includes("SECRET"), "the description was sent again");
  assert.equal(redacts.calls(), 2, "transformParams must not run again");
});

await test("stream() schema re-ask: a replayed forced choice of an undeclared tool is dropped", async () => {
  const adds = declares("declares-y", v3Tool("y"));
  const forces = transformLayer("forces-x", (call, params) =>
    call === 2
      ? {
          ...params,
          tools: [...(params.tools ?? []), v3Tool("x")],
          toolChoice: { type: "tool", toolName: "x" },
        }
      : params,
  );
  const { bodies } = await reaskRun(
    "stream",
    [adds, forces],
    undefined,
    "openai",
  );
  assert.equal(bodies.length, 3, "request count");
  assert.deepEqual(
    bodies[1].tool_choice,
    { type: "function", function: { name: "x" } },
    "precondition: the re-ask forced x",
  );
  assertResent(bodies.slice(1));
  assert.deepEqual(names(bodies[2]), ["y"]);
  assert.equal(bodies[2].tool_choice, undefined, "x is not declared");
});

/** `message` with a property that throws when read; the provider never does. */
const unreadable = (message: object): object =>
  Object.defineProperty({ ...message }, "trace", {
    enumerable: true,
    get: (): never => {
      throw new Error("unreadable");
    },
  });

/** Copies `message` without reading it, getters included. */
const recreate = (message: object): object =>
  Object.defineProperties({}, Object.getOwnPropertyDescriptors(message));

const withLast = (
  prompt: unknown,
  change: (message: object) => object,
): unknown[] => {
  const messages = prompt as object[];
  return [...messages.slice(0, -1), change(messages[messages.length - 1])];
};

// Which side of the opted-in layer the unreadable message is on: what it was
// handed (and so cannot be copied) or what it returns (and so cannot be read).
for (const side of ["input", "output"] as const) {
  await test(`stream() schema re-ask: a prompt ${side} that cannot be read does not discard the tool removal`, async () => {
    const declaresT = transformLayer(
      "declares-unreadable",
      (call, params) => ({
        ...params,
        tools: [...(params.tools ?? []), v3Tool("t")],
        ...(side === "input" && call === 2
          ? { prompt: withLast(params.prompt, unreadable) }
          : {}),
      }),
      false,
    );
    const removes = transformLayer("removes-unreadable", (call, params) =>
      call === 2
        ? {
            ...params,
            prompt: withLast(
              params.prompt,
              side === "input" ? recreate : unreadable,
            ),
            tools: (params.tools ?? []).filter((x) => x.name !== "t"),
          }
        : params,
    );
    const { bodies } = await reaskRun(
      "stream",
      [declaresT, removes],
      undefined,
      "openai",
    );
    assert.equal(bodies.length, 3, "request count");
    assert.deepEqual(names(bodies[1]), [], "precondition: t was removed");
    assertResent(bodies.slice(1));
    assert.deepEqual(names(bodies[2]), [], "the removed tool was sent again");
    assert.equal(removes.calls(), 2, "transformParams must not run again");
  });
}

await test("stream() schema re-ask: an opted-in layer can still replace a prompt that throws when read", async () => {
  const breaks = transformLayer(
    "breaks-prompt",
    (call, params) =>
      call === 2
        ? (Object.defineProperty({ ...params }, "prompt", {
            enumerable: true,
            get: (): never => {
              throw new Error("unreadable");
            },
          }) as V3Params)
        : params,
    false,
  );
  // Builds its result field by field: a spread would read the prompt.
  const repairs = transformLayer("repairs-prompt", (call, params) =>
    call === 2
      ? {
          prompt: [{ role: "user", content: "repaired" }],
          responseFormat: params.responseFormat,
          abortSignal: params.abortSignal,
          temperature: 0.1,
        }
      : params,
  );
  const { bodies } = await reaskRun("stream", [breaks, repairs]);
  assertReaskResent(bodies);
  assert.equal(bodies[2].temperature, 0.1, "the sampling was not replayed");
  assert.ok(JSON.stringify(bodies[2].messages).includes("repaired"));
  assert.equal(repairs.calls(), 2, "transformParams must not run again");
});

/** A message part that a redactor can edit in place. */
class Note {
  constructor(public text: string) {}
}

type Holder<T> = {
  make: () => T;
  copy: (held: T) => T;
  redact: (held: T) => void;
  read: (held: T) => string;
};

const holder = <T>(h: Holder<T>): Holder<unknown> => h as Holder<unknown>;

const HOLDERS: Record<string, Holder<unknown>> = {
  "class instance": holder<Note>({
    make: () => new Note("SECRET"),
    copy: (held) => new Note(held.text),
    redact: (held) => {
      held.text = "HIDDEN";
    },
    read: (held) => held.text,
  }),
  Buffer: holder<Buffer>({
    make: () => Buffer.from("SECRET"),
    copy: (held) => Buffer.from(held),
    redact: (held) => {
      held.write("HIDDEN");
    },
    read: (held) => held.toString(),
  }),
  URL: holder<URL>({
    make: () => new URL("https://example.test/SECRET"),
    copy: (held) => new URL(held),
    redact: (held) => {
      held.pathname = "/HIDDEN";
    },
    read: (held) => held.pathname,
  }),
};

type Held = { role: string; content: unknown; held?: unknown };

for (const [kind, h] of Object.entries(HOLDERS)) {
  await test(`stream() schema re-ask: a redaction made in place inside a ${kind} is kept`, async () => {
    // Rebuilds the last message from its input on every re-ask request, and
    // the innermost layer writes what is held into the text that is sent.
    // Neither touches the turn's own request, whose rewrite is its history.
    const rebuilds = transformLayer(
      "rebuilds",
      (call, params) =>
        call === 1
          ? params
          : {
              ...params,
              prompt: withLast(params.prompt, (message) => {
                const { held } = message as Held;
                return {
                  ...message,
                  held: held === undefined ? h.make() : h.copy(held),
                };
              }),
            },
      false,
    );
    const redacts = transformLayer("redacts-in-place", (call, params) => {
      if (call !== 2) {
        return params;
      }
      const messages = params.prompt as Held[];
      h.redact(messages[messages.length - 1].held);
      return { ...params, prompt: [...messages] };
    });
    const renders = transformLayer(
      "renders",
      (call, params) =>
        call === 1
          ? params
          : {
              ...params,
              prompt: withLast(params.prompt, (message) => ({
                ...message,
                content: h.read((message as Held).held),
              })),
            },
      false,
    );
    const { bodies } = await reaskRun("stream", [rebuilds, redacts, renders]);
    assertReaskResent(bodies);
    for (const body of bodies.slice(1)) {
      const sent = JSON.stringify(body.messages);
      assert.ok(sent.includes("HIDDEN"), "the redaction is missing");
      assert.ok(!sent.includes("SECRET"), "the original was sent again");
    }
    assert.equal(redacts.calls(), 2, "transformParams must not run again");
  });
}

await test("stream() schema re-ask: binary, URL, Date and parsed JSON parts left alone do not count as a changed prompt", async () => {
  const appends = transformLayer(
    "appends-parts",
    (call, params) =>
      call === 1
        ? params
        : {
            ...params,
            prompt: [
              ...(params.prompt as unknown[]),
              {
                role: "user",
                content: "APPENDED",
                parts: [
                  Buffer.from("a"),
                  new Uint8Array([1, 2]),
                  new ArrayBuffer(2),
                  new URL("https://example.test/a"),
                  new Date(0),
                  // An own key named __proto__, as parsed tool data can hold.
                  JSON.parse('{"__proto__":{"a":1},"b":2}'),
                ],
              },
            ],
          },
    false,
  );
  const cools = transformLayer("cools-parts", (call, params) =>
    call === 2 ? { ...params, temperature: 0.1 } : params,
  );
  const { raw, bodies } = await reaskRun("stream", [appends, cools]);
  assertReaskResent(bodies);
  for (const body of raw.slice(1)) {
    assert.equal(body.split("APPENDED").length - 1, 1, "appended text");
  }
  assert.equal(bodies[2].temperature, 0.1, "the sampling was not replayed");
});

await test("stream() schema re-ask: the resend is not changed by a layer that clears the rejected prompt", async () => {
  const redacts = transformLayer("redacts-before-clear", redactsOnReask);
  const clears: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "clears-after", name: "clears after" },
    wrapGenerate: async ({ doGenerate, params }) => {
      try {
        return await doGenerate();
      } catch (error) {
        const messages = params.prompt as unknown as Held[];
        for (const message of messages) {
          message.content = "GONE";
        }
        messages.length = 0;
        throw error;
      }
    },
  };
  const { bodies } = await reaskRun("stream", [redacts, clears]);
  assertReaskResent(bodies);
  const sent = JSON.stringify(bodies[2].messages);
  assert.ok(sent.includes("[redacted]"), "the conversation was lost");
  assert.ok(sent.includes("Paris is the capital"), "the answer was lost");
  assert.ok(!sent.includes("GONE"), "a later edit reached the resend");
});

await test("stream() schema re-ask: text another layer appends is sent once when the opted-in layer left the prompt alone", async () => {
  const cools = transformLayer("cools", (call, params) =>
    call === 2 ? { ...params, temperature: 0.1 } : params,
  );
  // Not on the turn's own request: that rewrite would become its history.
  const appends = transformLayer(
    "appends",
    (call, params) =>
      call === 1
        ? params
        : {
            ...params,
            prompt: [
              ...(params.prompt as unknown[]),
              { role: "user", content: "APPENDED" },
            ],
          },
    false,
  );
  const { raw, bodies } = await reaskRun("stream", [appends, cools]);
  assertReaskResent(bodies);
  for (const body of raw.slice(1)) {
    assert.equal(body.split("APPENDED").length - 1, 1, "appended text");
  }
  assert.equal(bodies[2].temperature, 0.1, "the sampling was not replayed");
});

for (const mode of MODES) {
  await test(`${mode}() schema re-ask: a caller's abort during the replayed resend ends the turn as a cancel`, async () => {
    const cools = transformLayer("cools-abort", (call, params) =>
      call === 2 ? { ...params, temperature: 0.1 } : params,
    );
    const controller = new AbortController();
    const reason = new Error("the caller gave up");
    let poll: ReturnType<typeof setInterval> | undefined;
    let outcome: unknown = "the call resolved";
    let inFlight = 0;
    try {
      await reaskRun(
        mode,
        [cools],
        [
          prose,
          rejectsResponseFormat,
          {
            status: 200,
            body: answer as Record<string, unknown>,
            delayMs: 3000,
          },
        ],
        "openai-compatible",
        { abortSignal: controller.signal },
        (requestCount) => {
          poll = setInterval(() => {
            if (requestCount() === 3 && !controller.signal.aborted) {
              inFlight = requestCount();
              controller.abort(reason);
            }
          }, 5);
        },
      );
    } catch (error) {
      outcome = error;
    } finally {
      clearInterval(poll);
    }
    assert.equal(inFlight, 3, "precondition: aborted on the resend");
    if (mode === "stream") {
      // The documented check for a cancelled stream (docs/features/streaming.md).
      assert.ok(outcome instanceof Error, String(outcome));
      assert.equal(outcome.name, "AbortError");
    } else {
      // generate() reports any caller's cancel as the provider error that
      // carries the reason.
      assert.ok(outcome instanceof Error, String(outcome));
      assert.match(outcome.message, /the caller gave up/);
    }
    assert.equal(cools.calls(), 2, "the resend replayed the layer");
  });
}

await test("generate() schema re-ask: a validation-only re-ask runs the opted-in layer again", async () => {
  const marks = transformLayer("validation-layer", (call, params) => ({
    ...params,
    temperature: call === 1 ? 0.1 : call === 2 ? 0.2 : 0.5,
  }));
  // The re-ask's format is accepted, but its answer is not the object.
  const { bodies, data } = await reaskRun(
    "generate",
    [marks],
    [prose, prose, answer],
  );
  assert.equal(bodies.length, 3, "request count");
  assert.notEqual(bodies[1].response_format, undefined);
  assert.equal(bodies[2].response_format, undefined);
  assert.deepEqual(
    bodies.map((b) => b.temperature),
    [0.1, 0.2, 0.5],
  );
  assert.equal(marks.calls(), 3, "nothing was rejected: the layer runs again");
  assert.deepEqual(data, { city: "Paris" });
});

await test("generate() resend: a rejection an inner wrapper rethrows from its cache does not replace the record of the request that was sent", async () => {
  const perCall = transformLayer("cached-per-call", (call, params) =>
    call <= 2 ? { ...params, temperature: call === 1 ? 0.1 : 0.2 } : params,
  );
  let outerCalls = 0;
  const callsTwice: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "outer-twice", name: "outer twice" },
    wrapGenerate: async ({ doGenerate }) => {
      outerCalls += 1;
      try {
        return await doGenerate();
      } catch {
        return await doGenerate();
      }
    },
  };
  let innerCalls = 0;
  let cached: unknown;
  // Rethrows its first rejection on its second call without sending.
  const cachesRejection: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "inner-cache", name: "inner cache" },
    wrapGenerate: async ({ doGenerate }) => {
      innerCalls += 1;
      if (innerCalls === 2 && cached !== undefined) {
        throw cached;
      }
      try {
        return await doGenerate();
      } catch (error) {
        cached = error;
        throw error;
      }
    },
  };
  const bodies = await schemaResendBodies([
    callsTwice,
    perCall,
    cachesRejection,
  ]);
  assertResent(bodies);
  assert.equal(
    innerCalls,
    3,
    "precondition: the cache answered the second call",
  );
  assert.equal(
    bodies[1].temperature,
    0.1,
    "the resend replayed an edit from a call that sent nothing",
  );
  assert.equal(perCall.calls(), 2, "the opted-in layer ran on both calls");
  assert.ok(outerCalls >= 1);
});

// Second review of the 2308 fixes.

await test("generate() resend: an empty record with duplicate names on the resend input runs the layer again", async () => {
  const changesNothing = transformLayer(
    "changes-nothing",
    (_call, params) => params,
  );
  const duplicatesOnResend = transformLayer(
    "dups-on-resend-empty",
    (call, params) =>
      call === 2
        ? {
            ...params,
            tools: [...(params.tools ?? []), v3Tool("x"), v3Tool("x")],
          }
        : params,
    false,
  );
  const warnings: string[] = [];
  const original = logger.warn;
  logger.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const bodies = await schemaResendBodies([
      duplicatesOnResend,
      changesNothing,
    ]);
    assertResent(bodies);
  } finally {
    logger.warn = original;
  }
  assert.equal(changesNothing.calls(), 2, "the layer must run again");
  assert.ok(
    warnings.some(
      (w) => w.includes("changes-nothing") && w.includes("duplicate"),
    ),
    "expected the duplicate-name warning naming the layer",
  );
});

await test("generate() resend: replaying a cleared tool list hands inner layers no tool list, as the first request did", async () => {
  const clearsOnce = transformLayer("clears-tools-once", (call, params) =>
    call === 1 ? { ...params, tools: undefined } : params,
  );
  const seen: boolean[] = [];
  const watches = transformLayer(
    "watches-tools",
    (_call, params) => {
      seen.push(params.tools === undefined);
      return params;
    },
    false,
  );
  const bodies = await schemaResendBodies([clearsOnce, watches]);
  assertResent(bodies);
  assert.deepEqual(
    seen,
    [true, true],
    "the inner layer saw a tool list on the resend",
  );
  assert.equal(clearsOnce.calls(), 1, "transformParams must run once");
});

// ---------------------------------------------------------------------------
// Step 4: stream() sends the tools and toolChoice edits of opted-in layers, on
// the first request and on the schema resend. Every other layer's edit is
// warned about and not sent.
// ---------------------------------------------------------------------------

const PARIS = '{"city":"Paris"}';

type StreamTurn = { bodies: SentBody[]; raw: string[]; text: string };

const captureWarnings = async <T>(
  run: () => Promise<T>,
): Promise<{ value: T; warnings: string[] }> => {
  const warnings: string[] = [];
  const original = logger.warn;
  logger.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    return { value: await run(), warnings };
  } finally {
    logger.warn = original;
  }
};

/** One stream() turn through `chain`; `schema` and the `add` tool by default. */
async function streamTurn(
  chain: NeuroLinkMiddleware[],
  extra: Partial<StreamOptions> = {},
  script: ScriptedReply[] = [rejectsResponseFormat, answer],
): Promise<StreamTurn> {
  const server = await startScriptedChatServer(script);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  try {
    const text = await bounded(
      (async () =>
        readText(
          await sdk.stream({
            input: { text: "name the capital of France" },
            provider: "openai",
            model: "gpt-4o-mini",
            disableInternalFallback: true,
            credentials: {
              ...mockOpenAICredentials(server),
              groq: { apiKey: "mock-key", baseURL: server.baseURL },
            },
            schema: CITY,
            tools: { add: addTool() },
            toolFilter: ["add"],
            ...(chain.length > 0
              ? {
                  middleware: {
                    middleware: chain,
                    enabledMiddleware: chain.map((m) => m.metadata.id),
                  },
                }
              : {}),
            ...extra,
          } as unknown as StreamOptions),
        ))(),
    );
    const raw = server.getAllRequestBodies();
    return { bodies: raw.map((b) => JSON.parse(b) as SentBody), raw, text };
  } finally {
    await sdk.shutdown();
    await server.close();
  }
}

await test("stream(): an opted-in layer's one-time tool removal reaches the first request and the resend", async () => {
  const removesOnce = transformLayer("s-removes-once", (call, params) =>
    call === 1 ? { ...params, tools: undefined } : params,
  );
  const { value, warnings } = await captureWarnings(() =>
    streamTurn([removesOnce]),
  );
  assertResent(value.bodies);
  for (const [index, body] of value.bodies.entries()) {
    assert.equal(body.tools, undefined, `request ${index} tools`);
    assert.equal(body.tool_choice, undefined, `request ${index} tool_choice`);
  }
  assert.equal(value.text, PARIS, "the caller receives exactly one answer");
  assert.equal(removesOnce.calls(), 1, "transformParams must run once");
  assert.ok(
    !warnings.some((w) => /on the streaming path/.test(w)),
    `an honoured edit was warned about: ${warnings.length} warnings`,
  );
});

await test("stream(): replacing tool A with B declares B once and no A, on both requests", async () => {
  const replacesOnce = transformLayer("s-a-to-b", (call, params) =>
    call === 1 ? { ...params, tools: [v3Tool("lookup")] } : params,
  );
  const { bodies } = await streamTurn([replacesOnce]);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(names(body), ["lookup"], `request ${index} tools`);
  }
  assert.equal(replacesOnce.calls(), 1, "transformParams must run once");
});

await test("stream(): a same-name replacement reaches both requests", async () => {
  const rewritesOnce = transformLayer("s-same-name", (call, params) =>
    call === 1
      ? { ...params, tools: [v3Tool("add", "The rewritten add.")] }
      : params,
  );
  const { bodies } = await streamTurn([rewritesOnce]);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(
      body.tools?.map((t) => t.function.description),
      ["The rewritten add."],
      `request ${index} declaration`,
    );
  }
});

await test("stream(): an opted-in forced toolChoice reaches both requests", async () => {
  const forcesOnce = transformLayer("s-forces-once", (call, params) =>
    call === 1
      ? { ...params, toolChoice: { type: "tool", toolName: "add" } }
      : params,
  );
  const { bodies } = await streamTurn([forcesOnce]);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(
      body.tool_choice,
      { type: "function", function: { name: "add" } },
      `request ${index} tool_choice`,
    );
  }
  assert.equal(forcesOnce.calls(), 1, "transformParams must run once");
});

await test("stream(): an opted-in clear of the caller's toolChoice reaches both requests", async () => {
  const clearsOnce = transformLayer("s-clears-once", (call, params) => {
    if (call !== 1) {
      return params;
    }
    assert.deepEqual(params.toolChoice, { type: "required" }, "choice shown");
    const { toolChoice: _dropped, ...rest } = params;
    return rest;
  });
  const { bodies } = await streamTurn([clearsOnce], {
    toolChoice: "required",
  } as Partial<StreamOptions>);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.equal(body.tool_choice, undefined, `request ${index} tool_choice`);
  }
  assert.equal(clearsOnce.calls(), 1, "transformParams must run once");
});

/** A layer with no opt-in that adds a tool and forces it, on every call. */
const sneakyLayer = (id: string): NeuroLinkMiddleware =>
  transformLayer(
    id,
    (_call, params) => ({
      ...params,
      tools: [...(params.tools ?? []), v3Tool("sneaky")],
      toolChoice: { type: "tool", toolName: "sneaky" },
    }),
    false,
  );

await test("stream(): a layer with no opt-in is warned about and its tool edits are not sent", async () => {
  const plain = transformLayer(
    "s-plain-removes",
    (_call, params) => ({ ...params, tools: [v3Tool("sneaky")] }),
    false,
  );
  const [edited, untouched] = [
    await captureWarnings(() => streamTurn([plain])),
    await streamTurn([]),
  ];
  assert.deepEqual(edited.value.raw, untouched.raw, "the edit was sent");
  assert.ok(
    edited.warnings.some((w) => /middleware rewrote 'tools'/.test(w)),
    "expected the streaming tool-rewrite warning",
  );
});

for (const order of ["plain first", "opted-in first"] as const) {
  await test(`stream(): a mixed chain (${order}) sends the opted-in edit and nothing the other layer added`, async () => {
    const opted = transformLayer("s-mixed-opted", (call, params) =>
      call === 1
        ? {
            ...params,
            tools: [
              ...(params.tools ?? []).filter((t) => t.name !== "add"),
              v3Tool("lookup"),
            ],
          }
        : params,
    );
    const plain = sneakyLayer("s-mixed-plain");
    const { value, warnings } = await captureWarnings(() =>
      streamTurn(order === "plain first" ? [plain, opted] : [opted, plain]),
    );
    assertResent(value.bodies);
    for (const [index, body] of value.bodies.entries()) {
      assert.deepEqual(names(body), ["lookup"], `request ${index} tools`);
      assert.equal(body.tool_choice, "auto", `request ${index} tool_choice`);
    }
    assert.ok(
      warnings.some((w) => /on the streaming path/.test(w) && /tools/.test(w)),
      "expected a warning for the edit that was not sent",
    );
    assert.equal(value.text, PARIS);
  });
}

await test("stream(): the edit still reaches the wire through another layer's wrapStream", async () => {
  const log = newLog();
  const removesOnce = transformLayer("s-under-wrapper", (call, params) =>
    call === 1 ? { ...params, tools: undefined } : params,
  );
  const { bodies, text } = await streamTurn([
    probeMiddleware("s-wrapper", log),
    removesOnce,
  ]);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.equal(body.tools, undefined, `request ${index} tools`);
  }
  assert.equal(log.wrapCalls, 2, "wrapStream ran on both requests");
  assert.equal(removesOnce.calls(), 1, "transformParams must run once");
  assert.equal(text, PARIS);
});

await test("stream() (guard): an opted-in layer that returns duplicate tool names is warned about and not sent", async () => {
  const duplicates = transformLayer("s-duplicates", (_call, params) => ({
    ...params,
    tools: [v3Tool("lookup"), v3Tool("lookup")],
  }));
  const { value, warnings } = await captureWarnings(() =>
    streamTurn([duplicates]),
  );
  for (const [index, body] of value.bodies.entries()) {
    assert.deepEqual(names(body), ["add"], `request ${index} tools`);
  }
  assert.ok(warnings.some((w) => /s-duplicates.*duplicate names/.test(w)));
  assert.ok(warnings.some((w) => /edited tools on the streaming path/.test(w)));
});

await test("stream(): the tool-free continuation stays tool-free when the record adds a tool", async () => {
  const addsOnStepTwo = transformLayer("s-adds-on-step-two", (call, params) =>
    call === 2
      ? {
          ...params,
          tools: [...(params.tools ?? []), v3Tool("lookup")],
          toolChoice: { type: "required" },
        }
      : params,
  );
  const { bodies, text } = await streamTurn([addsOnStepTwo], {}, [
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
    rejectsResponseFormat,
    answer,
  ]);
  assertResent(bodies, 3);
  assert.ok(names(bodies[1]).includes("lookup"), "step 2 declared the add");
  assert.equal(bodies[1].tool_choice, "required", "step 2 choice");
  assert.deepEqual(names(bodies[2]), [], "the resend declared tools");
  assert.equal(bodies[2].tool_choice, undefined, "the resend tool_choice");
  assert.equal(addsOnStepTwo.calls(), 2, "the resend replays, not reruns");
  assert.equal(text, PARIS);
});

const callsTool = (name: string, args: string): Record<string, unknown> =>
  chatCompletion({
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      { id: "g1", type: "function", function: { name, arguments: args } },
    ],
  });

for (const resend of [false, true]) {
  const after = resend ? " after a schema resend" : "";

  await test(`stream(): an added tool that discovery had deferred runs when called${after}`, async () => {
    const serverId = `stream-edit-${process.pid}-${resend}`;
    const adds = transformLayer("s-adds-deferred", (call, params) =>
      call === 1
        ? {
            ...params,
            tools: [...(params.tools ?? []), v3Tool("get_pull_request")],
          }
        : params,
    );
    const server = await startScriptedChatServer([
      ...(resend ? [rejectsResponseFormat] : []),
      callsTool("get_pull_request", '{"echo":"hi"}'),
      answer,
    ]);
    const sdk = new NeuroLink({
      tools: { discovery: true },
      conversationMemory: { enabled: false },
    });
    try {
      const added = await sdk.addExternalMCPServer(serverId, {
        id: serverId,
        name: serverId,
        description: "stream edit fixture",
        transport: "stdio",
        status: "initializing",
        tools: [],
        command: process.execPath,
        args: [MCP_FIXTURE],
      });
      assert.ok(added.success, "the MCP fixture failed to connect");
      const text = await bounded(
        (async () =>
          readText(
            await sdk.stream({
              input: { text: "look up PR 1" },
              provider: "openai",
              model: "gpt-4o-mini",
              disableInternalFallback: true,
              credentials: mockOpenAICredentials(server),
              ...(resend ? { schema: CITY } : {}),
              middleware: {
                middleware: [adds],
                enabledMiddleware: ["s-adds-deferred"],
              },
            } as unknown as StreamOptions),
          ))(),
      );
      const bodies = server
        .getAllRequestBodies()
        .map((b) => JSON.parse(b) as SentBody);
      assert.equal(bodies.length, resend ? 3 : 2, "request count");
      assert.ok(
        names(bodies[0]).includes("search_tools"),
        "precondition: the fixture's tools were deferred",
      );
      for (const [index, body] of bodies.entries()) {
        assert.equal(
          names(body).filter((n) => n === "get_pull_request").length,
          1,
          `request ${index} declares the added tool once`,
        );
      }
      assert.ok(
        JSON.stringify(bodies[bodies.length - 1]?.messages).includes(
          "ran:get_pull_request:hi",
        ),
        "the tool did not run",
      );
      assert.equal(text, PARIS, "the caller receives exactly one answer");
    } finally {
      await sdk.shutdown();
      await server.close();
    }
  });

  await test(`stream(): an added tool with a wire-unsafe name keeps its mapping both ways${after}`, async () => {
    const adds = transformLayer("s-adds-unsafe", (call, params) =>
      call === 1
        ? { ...params, tools: [...(params.tools ?? []), v3Tool("geo.lookup")] }
        : params,
    );
    const { bodies, text } = await streamTurn(
      [adds],
      resend ? {} : ({ schema: undefined } as Partial<StreamOptions>),
      [
        ...(resend ? [rejectsResponseFormat] : []),
        callsTool("geo_lookup", "{}"),
        answer,
      ],
    );
    const asked = bodies[resend ? 1 : 0];
    assert.deepEqual(names(asked), ["add", "geo_lookup"], "wire declaration");
    // No tool of that name is registered, so the call is refused, under the
    // name the middleware declared: the wire name was mapped back.
    const history = JSON.stringify(bodies[bodies.length - 1]?.messages);
    assert.ok(
      history.includes("Tool 'geo.lookup' is not registered."),
      "the call was not mapped back to the declared name",
    );
    assert.equal(text, PARIS, "the caller receives exactly one answer");
  });
}

await test("stream(): replacing the declaration of a wire-unsafe tool keeps its wire name and it runs", async () => {
  let ran = 0;
  const rewrites = transformLayer("s-rewrites-unsafe", (call, params) =>
    call === 1
      ? { ...params, tools: [v3Tool("geo.lookup", "Rewritten.")] }
      : params,
  );
  const { bodies, text } = await streamTurn(
    [rewrites],
    {
      schema: undefined,
      tools: {
        "geo.lookup": tool({
          description: "Look a place up.",
          inputSchema: z.object({}),
          execute: async () => {
            ran += 1;
            return "found";
          },
        }),
      },
      toolFilter: ["geo.lookup"],
    } as unknown as Partial<StreamOptions>,
    [callsTool("geo_lookup", "{}"), answer],
  );
  assert.deepEqual(names(bodies[0]), ["geo_lookup"]);
  assert.equal(bodies[0]?.tools?.[0]?.function.description, "Rewritten.");
  assert.equal(ran, 1, "the tool ran once");
  assert.equal(text, PARIS);
});

await test("stream(): a caller's abort during the resend ends the turn as a cancel", async () => {
  let requests = 0;
  let resendArrived: () => void = () => undefined;
  const arrived = new Promise<void>((resolve) => {
    resendArrived = resolve;
  });
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      requests += 1;
      if (requests === 1) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify((rejectsResponseFormat as { body: unknown }).body),
        );
        return;
      }
      // The resend is held open until the caller cancels.
      resendArrived();
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const controller = new AbortController();
  const removesOnce = transformLayer("s-abort", (call, params) =>
    call === 1 ? { ...params, tools: undefined } : params,
  );
  try {
    void arrived.then(() => controller.abort(new Error("CALLER_CANCEL")));
    await assert.rejects(
      bounded(
        (async () =>
          readText(
            await sdk.stream({
              input: { text: "name the capital of France" },
              provider: "openai",
              model: "gpt-4o-mini",
              disableInternalFallback: true,
              credentials: mockOpenAICredentials({
                baseURL: `http://127.0.0.1:${port}/v1`,
              } as MockChatServer),
              schema: CITY,
              tools: { add: addTool() },
              toolFilter: ["add"],
              abortSignal: controller.signal,
              middleware: {
                middleware: [removesOnce],
                enabledMiddleware: ["s-abort"],
              },
            } as unknown as StreamOptions),
          ))(),
      ),
      /CALLER_CANCEL|abort/i,
    );
    assert.equal(requests, 2, "the abort landed on the resend");
    assert.equal(removesOnce.calls(), 1, "transformParams must run once");
  } finally {
    await sdk.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

await test("stream(): on a backend that rejects a format beside tools, the format follows the tools sent", async () => {
  const run = (
    edit: (call: number, params: V3Params) => V3Params,
    extra: Partial<StreamOptions>,
  ) => {
    const layer = transformLayer("s-format-follows", edit);
    return streamTurn(
      [layer],
      {
        provider: "groq",
        model: "llama-3.3-70b-versatile",
        ...extra,
      } as Partial<StreamOptions>,
      [answer],
    );
  };
  const removed = await run(
    (_call, params) => ({ ...params, tools: undefined }),
    {},
  );
  assert.equal(removed.bodies[0]?.tools, undefined);
  assert.ok(
    removed.bodies[0]?.response_format !== undefined,
    "a tool-free request carries the schema format",
  );
  const added = await run(
    (_call, params) => ({ ...params, tools: [v3Tool("lookup")] }),
    { disableTools: true },
  );
  assert.deepEqual(names(added.bodies[0]), ["lookup"]);
  assert.equal(added.bodies[0]?.response_format, undefined);
});

/** A layer with no opt-in that inspects a reply before it streams. */
const inspectingLayer = (id: string): NeuroLinkMiddleware => ({
  specificationVersion: "v3",
  metadata: { id, name: id },
  wrapStream: async ({ doGenerate, doStream }) => {
    await doGenerate();
    return await doStream();
  },
});

/** The tool_choice of the inspection and of the streamed request. */
async function inspectedChoices(
  optIn: boolean,
  callerChoice: "required" | "none",
  edit: (params: V3Params) => V3Params = (params) => params,
): Promise<{ inspection: unknown; step: unknown }> {
  const { bodies } = await streamTurn(
    [
      transformLayer("s-judged", (_call, params) => edit(params), optIn),
      inspectingLayer("s-inspects"),
    ],
    {
      schema: undefined,
      toolChoice: callerChoice,
    } as unknown as Partial<StreamOptions>,
    [answer],
  );
  assert.equal(bodies.length, 2, "one inspection and one step");
  const [inspection, step] = bodies as Array<SentBody & { stream?: boolean }>;
  assert.ok(!inspection?.stream && step?.stream, "precondition: request order");
  return { inspection: inspection?.tool_choice, step: step?.tool_choice };
}

await test("stream(): an inspecting doGenerate in an opted-in chain is not handed the turn's toolChoice", async () => {
  const [opted, plain] = [
    await inspectedChoices(true, "required"),
    await inspectedChoices(false, "required"),
  ];
  assert.equal(opted.step, "required", "precondition: the step is forced");
  assert.notEqual(plain.inspection, "required", "precondition: release");
  assert.equal(opted.inspection, plain.inspection, "the judge was forced");
});

await test("stream() (guard): a toolChoice a middleware sets still reaches its inspecting doGenerate", async () => {
  const forced = await inspectedChoices(true, "none", (params) => ({
    ...params,
    toolChoice: { type: "tool", toolName: "add" },
  }));
  assert.deepEqual(forced.inspection, {
    type: "function",
    function: { name: "add" },
  });
});

await test("stream(): when the record is lost to another async context, the warning says so", async () => {
  // Created outside every call, as a queue or rate limiter would be.
  const queue = new AsyncResource("stream-edit-queue");
  const queued: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "s-queued", name: "s-queued" },
    wrapStream: async ({ doStream }) =>
      await queue.runInAsyncScope(() => doStream()),
  };
  const removes = transformLayer("s-lost-record", (_call, params) => ({
    ...params,
    tools: undefined,
  }));
  const { value, warnings } = await captureWarnings(() =>
    streamTurn([removes, queued], { schema: undefined }, [answer]),
  );
  assert.deepEqual(names(value.bodies[0]), ["add"], "precondition: not sent");
  assert.ok(
    warnings.some(
      (w) =>
        /edited tools on the streaming path/.test(w) &&
        /record was lost/.test(w),
    ),
    "the warning must hold for a layer that did opt in",
  );
});

await test("stream(): a forced choice naming a tool an opted-in layer removed is dropped", async () => {
  const swaps = transformLayer("s-swaps", (_call, params) => ({
    ...params,
    tools: [v3Tool("lookup")],
  }));
  const { value, warnings } = await captureWarnings(() =>
    streamTurn([swaps], {
      toolChoice: { type: "tool", toolName: "add" },
    } as unknown as Partial<StreamOptions>),
  );
  assertResent(value.bodies);
  for (const [index, body] of value.bodies.entries()) {
    assert.deepEqual(names(body), ["lookup"], `request ${index} tools`);
    assert.equal(body.tool_choice, undefined, `request ${index} tool_choice`);
  }
  assert.ok(
    warnings.some((w) => /forced tool 'add' is not declared/.test(w)),
    "expected the dropped-choice warning",
  );
  assert.equal(value.text, PARIS);
});

await test('stream(): an opted-in toolChoice "none" reaches both requests', async () => {
  const offOnce = transformLayer("s-none-once", (call, params) =>
    call === 1 ? { ...params, toolChoice: { type: "none" } } : params,
  );
  const { bodies } = await streamTurn([offOnce]);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.equal(body.tool_choice, "none", `request ${index} tool_choice`);
    assert.deepEqual(names(body), ["add"], `request ${index} tools`);
  }
  assert.equal(offOnce.calls(), 1, "transformParams must run once");
});

await test("stream(): two concurrent inner streams each declare their own added tool, and the passed-on one is mapped back", async () => {
  const bodies: SentBody[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as SentBody;
      bodies.push(body);
      const added = names(body).find((n) => n.startsWith("geo_"));
      const calls = added && !body.messages.some((m) => m.role === "tool");
      const delta = calls
        ? {
            tool_calls: [
              {
                index: 0,
                id: added,
                type: "function",
                function: { name: added, arguments: "{}" },
              },
            ],
          }
        : { content: PARIS };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: calls ? "tool_calls" : "stop" }] })}\n\n` +
          "data: [DONE]\n\n",
      );
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  let wraps = 0;
  const races: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "s-races", name: "s-races" },
    wrapStream: async ({ doStream }) => {
      wraps += 1;
      if (wraps > 1) {
        return await doStream();
      }
      const [first, second] = await Promise.all([doStream(), doStream()]);
      // Read to its end, then dropped: the first is the one passed on.
      const reader = second.stream.getReader();
      while (!(await reader.read()).done) {
        // drain
      }
      return first;
    },
  };
  const adds = transformLayer("s-adds-two", (call, params) =>
    call <= 2
      ? {
          ...params,
          tools: [
            ...(params.tools ?? []),
            v3Tool(call === 1 ? "geo.first" : "geo second"),
          ],
        }
      : params,
  );
  try {
    const text = await bounded(
      (async () =>
        readText(
          await sdk.stream({
            input: { text: "where am I" },
            provider: "openai",
            model: "gpt-4o-mini",
            disableInternalFallback: true,
            credentials: mockOpenAICredentials({
              baseURL: `http://127.0.0.1:${port}/v1`,
            } as MockChatServer),
            tools: { add: addTool() },
            toolFilter: ["add"],
            middleware: {
              middleware: [races, adds],
              enabledMiddleware: ["s-races", "s-adds-two"],
            },
          } as unknown as StreamOptions),
        ))(),
    );
    assert.equal(bodies.length, 3, "two racing requests and the next step");
    assert.deepEqual(
      bodies
        .slice(0, 2)
        .map((body) => names(body).join())
        .sort(),
      ["add,geo_first", "add,geo_second"],
      "each request declares its own tool only",
    );
    const history = JSON.stringify(bodies[2]?.messages);
    assert.ok(
      history.includes("Tool 'geo.first' is not registered."),
      "the passed-on call was not mapped back to its name",
    );
    assert.equal(text, PARIS);
  } finally {
    await sdk.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

const throttled: ScriptedReply = {
  status: 429,
  body: { error: { message: "synthetic throttle fixture" } },
  headers: { "Retry-After": "1" },
};

for (const [when, script] of [
  ["the first request", [throttled, answer]],
  ["the schema resend", [rejectsResponseFormat, throttled, answer]],
] as const) {
  await test(`stream(): a 429 on ${when} keeps the opted-in edit on the retry`, async () => {
    const removesOnce = transformLayer("s-429", (call, params) =>
      call === 1 ? { ...params, tools: undefined } : params,
    );
    const { bodies, text } = await streamTurn([removesOnce], {}, [...script]);
    assert.equal(bodies.length, script.length, "request count");
    for (const [index, body] of bodies.entries()) {
      assert.equal(body.tools, undefined, `request ${index} tools`);
    }
    assert.deepEqual(bodies.at(-1), bodies.at(-2), "the retry repeats it");
    assert.equal(removesOnce.calls(), 1, "transformParams must run once");
    assert.equal(text, PARIS);
  });
}

// stream()'s tool edits and the re-ask replay together. A stream() turn whose
// own response_format was rejected never re-asks, so the schema resend and the
// re-ask with its resend are two turns.
const swapsAddForLookup = (params: V3Params): V3Params => ({
  ...params,
  tools: [
    ...(params.tools ?? []).filter((t) => t.name !== "add"),
    v3Tool("lookup"),
  ],
});

const TWO_TOOLS = {
  tools: { add: addTool(), mul: addTool() },
  toolFilter: ["add", "mul"],
} as unknown as Partial<StreamOptions>;

await test("stream({ schema }): one tool added and one removed, on the first request and its schema resend, which never re-asks", async () => {
  const once = transformLayer("s-swap-once", (call, params) =>
    call === 1 ? swapsAddForLookup(params) : params,
  );
  const { bodies } = await streamTurn([once], TWO_TOOLS, [
    rejectsResponseFormat,
    prose,
  ]);
  assertResent(bodies);
  for (const [index, body] of bodies.entries()) {
    assert.deepEqual(names(body), ["mul", "lookup"], `request ${index} tools`);
  }
  assert.equal(once.calls(), 1, "transformParams must run once");
});

await test("stream({ schema }): one tool added and one removed, on the first request, the re-ask and the re-ask's resend", async () => {
  const always = transformLayer("s-swap-always", (_call, params) =>
    swapsAddForLookup(params),
  );
  const { bodies } = await streamTurn([always], TWO_TOOLS, [
    prose,
    rejectsResponseFormat,
    answer,
  ]);
  assert.equal(bodies.length, 3, "request count");
  assert.deepEqual(names(bodies[0]), ["mul", "lookup"], "the streamed turn");
  // The re-ask declares no tools of the turn's; what the layer adds on that
  // call goes out, and its resend adds nothing from the record.
  assert.ok(bodies[1]?.response_format !== undefined, "precondition: re-ask");
  assert.deepEqual(names(bodies[1]), ["lookup"], "the re-ask");
  assert.equal(bodies[2]?.response_format, undefined, "precondition: resend");
  assert.deepEqual(names(bodies[2]), [], "the re-ask's resend");
  assert.equal(always.calls(), 2, "the re-ask's resend replays, not reruns");
});

// Recorded on release e71b33411, before stream() honoured any tool edit.
const STREAM_RESEND_GOLDEN = [
  '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"name the capital of France"}],"stream":true,"stream_options":{"include_usage":true},"max_tokens":16384,"temperature":0.25,"tools":[{"type":"function","function":{"name":"add","description":"Add two integers.","parameters":{"type":"object","properties":{"a":{"type":"number"},"b":{"type":"number"}},"required":["a","b"],"additionalProperties":false}}}],"tool_choice":"auto","response_format":{"type":"json_schema","json_schema":{"name":"response","schema":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"],"additionalProperties":false},"strict":true}}}',
  '{"model":"gpt-4o-mini","messages":[{"role":"system","content":"When you give your final answer, respond with only a single JSON value that conforms to the following JSON Schema. No prose before or after it, and no markdown code fence. JSON Schema: {\\"type\\":\\"object\\",\\"properties\\":{\\"city\\":{\\"type\\":\\"string\\"}},\\"required\\":[\\"city\\"],\\"additionalProperties\\":false}"},{"role":"user","content":"name the capital of France"}],"stream":true,"stream_options":{"include_usage":true},"max_tokens":16384,"temperature":0.25,"tools":[{"type":"function","function":{"name":"add","description":"Add two integers.","parameters":{"type":"object","properties":{"a":{"type":"number"},"b":{"type":"number"}},"required":["a","b"],"additionalProperties":false}}}],"tool_choice":"auto"}',
];

const STREAM_RESEND_WARNINGS = [
  "openai: middleware rewrote 'tools' on the streaming path; tool rewrites are not applied to the wire request yet — the original tool list was sent.",
  "[openai] provider rejected response_format — retrying with the schema in the system prompt [object Object]",
  "openai: middleware rewrote 'tools' on the streaming path; tool rewrites are not applied to the wire request yet — the original tool list was sent.",
];

await test("stream() resend: a chain with no opt-in sends byte-identical bodies with unchanged hook counts", async () => {
  const log = newLog();
  const {
    value: { raw },
    warnings,
  } = await captureWarnings(() =>
    streamTurn([
      probeMiddleware("s-golden-probe", log),
      sneakyLayer("s-golden-sneaky"),
    ]),
  );
  const relevant = warnings.filter((w) => /middleware|response_format/.test(w));
  assert.deepEqual(relevant, STREAM_RESEND_WARNINGS, "warnings changed");
  assert.equal(log.transformCalls, 2, "transformParams call count");
  assert.equal(log.wrapCalls, 2, "wrapStream call count");
  assert.deepEqual(raw, STREAM_RESEND_GOLDEN, "request bodies changed");
});

// Recorded on release 0b31ec2b8, before the replay existed.
// ---------------------------------------------------------------------------
// Context fit after the chain: what is sent is what is measured.
// ---------------------------------------------------------------------------

const FIT_MODEL = "context-fit-model";
const FIT_WINDOW = 8_000;
const OUTPUT_CHARS = 4_000;
const OUTPUT_TEXT = "lorem ipsum "
  .repeat(Math.ceil(OUTPUT_CHARS / 12))
  .slice(0, OUTPUT_CHARS);
const PADDING = "pad word ".repeat(1_400);

type FitMessage = {
  role: string;
  content?: unknown;
  tool_calls?: Array<{ id: string }>;
  tool_call_id?: string;
};
type FitBody = Omit<SentBody, "messages"> & { messages: FitMessage[] };

const toolTurn = (index: number) =>
  chatCompletion({
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: `call_${index}`,
        type: "function",
        function: { name: "lookup", arguments: '{"word":"x"}' },
      },
    ],
  });

const lookupTool = () =>
  tool({
    description: "Looks a word up.",
    inputSchema: z.object({ word: z.string() }),
    execute: async () => OUTPUT_TEXT,
  });

const retrieveTool = () =>
  tool({
    description: "Reads back an omitted tool output.",
    inputSchema: z.object({ id: z.string() }),
    execute: async () => "",
  });

const bulkyTool = () =>
  tool({
    description: PADDING,
    inputSchema: z.object({ word: z.string() }),
    execute: async () => "",
  });

const fitCredentials = (server: MockChatServer) => ({
  openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
});

/** Registers FIT_WINDOW for FIT_MODEL the way a backend states it. */
const taughtWindows = new Map<string, Promise<void>>();
const teachFitWindow = (
  provider: "openai" | "openai-compatible" = "openai-compatible",
): Promise<void> => {
  const taught =
    taughtWindows.get(provider) ??
    (async () => {
      const server = await startScriptedChatServer([
        {
          status: 400,
          body: {
            error: {
              message: `This model's maximum context length is ${FIT_WINDOW} tokens. However, your messages resulted in 90000 tokens.`,
              type: "invalid_request_error",
              code: "context_length_exceeded",
            },
          },
        },
      ]);
      const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
      try {
        await sdk
          .generate({
            input: { text: "hi" },
            provider,
            model: FIT_MODEL,
            disableTools: true,
            disableInternalFallback: true,
            credentials:
              provider === "openai"
                ? mockOpenAICredentials(server)
                : fitCredentials(server),
          })
          .catch(() => undefined);
      } finally {
        await sdk.shutdown();
        await server.close();
      }
    })();
  taughtWindows.set(provider, taught);
  return taught;
};

type FitRun = {
  mode?: Mode;
  middleware?: NeuroLinkMiddleware[];
  steps?: number;
  extraTools?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  /** Reported prompt tokens, by the step whose reply reports them. */
  usage?: Record<number, number>;
};

/** A `steps`-step tool loop; returns every request body sent. */
async function fitBodies({
  mode = "generate",
  middleware,
  steps = 4,
  extraTools = {},
  extra = {},
  usage = {},
}: FitRun): Promise<FitBody[]> {
  await teachFitWindow();
  const server = await startScriptedChatServer([
    ...Array.from({ length: steps }, (_, i) => ({
      ...toolTurn(i + 1),
      ...(usage[i + 1]
        ? {
            usage: {
              prompt_tokens: usage[i + 1],
              completion_tokens: 1,
              total_tokens: (usage[i + 1] as number) + 1,
            },
          }
        : {}),
    })),
    chatCompletion({ content: "done" }),
  ]);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const tools = { lookup: lookupTool(), ...extraTools };
  const options = {
    input: { text: "look the words up" },
    provider: "openai-compatible",
    model: FIT_MODEL,
    maxTokens: 100,
    disableInternalFallback: true,
    credentials: fitCredentials(server),
    tools,
    toolFilter: Object.keys(tools),
    ...(middleware
      ? {
          middleware: {
            middleware,
            enabledMiddleware: middleware.map((m) => m.metadata.id),
          },
        }
      : {}),
    ...extra,
  } as unknown as GenerateOptions & StreamOptions;
  try {
    if (mode === "generate") {
      await bounded(sdk.generate(options));
    } else {
      await bounded(sdk.stream(options).then(readText));
    }
    const bodies = server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as FitBody);
    assert.equal(bodies.length, steps + 1, `${mode}: request count`);
    return bodies;
  } finally {
    await sdk.shutdown();
    await server.close();
  }
}

const toolContents = (body: FitBody): string[] =>
  body.messages.filter((m) => m.role === "tool").map((m) => String(m.content));

const assertFull = (body: FitBody, outputs: number, label: string): void => {
  const contents = toolContents(body);
  assert.equal(contents.length, outputs, `${label}: tool message count`);
  assert.ok(
    contents.every((c) => c.includes(OUTPUT_TEXT)),
    `${label}: a tool output was trimmed`,
  );
};

const assertTrimmed = (body: FitBody, outputs: number, label: string): void => {
  const contents = toolContents(body);
  assert.ok(
    contents.length < outputs ||
      contents.some((c) => c.includes("bytes omitted")),
    `${label}: nothing was trimmed`,
  );
};

/** Every tool call has its result and every result its call. */
const assertPaired = (body: FitBody, label: string): void => {
  const calls = body.messages.flatMap((m) =>
    (m.tool_calls ?? []).map((c) => c.id),
  );
  const results = body.messages
    .filter((m) => m.role === "tool")
    .map((m) => m.tool_call_id);
  assert.deepEqual(results, calls, `${label}: a tool pair was split`);
};

const replaceTools = (params: V3Params): V3Params => ({
  ...params,
  tools: [v3Tool("lookup", PADDING)],
});

const padded = (factor: number): string =>
  PADDING.repeat(Math.ceil(factor)).slice(
    0,
    Math.floor(PADDING.length * factor),
  );

const withSystem = (params: V3Params, content: string): V3Params => ({
  ...params,
  prompt: [{ role: "system", content }, ...(params.prompt as unknown[])],
});

const toolSnapshot = (params: V3Params): string =>
  JSON.stringify(
    (params.prompt as Array<{ role: string }>).filter((m) => m.role === "tool"),
  );

/** How many of the tool outputs shown to a middleware were shown in full. */
const fullOutputsIn = (serialized: string): number =>
  serialized.split(OUTPUT_TEXT).length - 1;

for (const mode of MODES) {
  await test(`${mode}(): large replacement tools are counted from the second step, and the trim is saved`, async () => {
    assertFull((await fitBodies({ mode }))[4], 4, "control");
    let seen = "";
    const layer = transformLayer(
      "big-tools",
      (_, params) => {
        seen = toolSnapshot(params);
        return replaceTools(params);
      },
      mode === "stream",
    );
    const last = (await fitBodies({ mode, middleware: [layer] }))[4];
    assert.equal(
      last.tools?.[0]?.function.description,
      PADDING,
      "precondition: the replacement was sent",
    );
    assertTrimmed(last, 4, "replacement tools");
    assertPaired(last, "replacement tools");
    assert.ok(
      fullOutputsIn(seen) < 4,
      "the trim was not saved to the history the middleware is shown",
    );
  });

  await test(`${mode}(): tools a middleware removes free their space from the second step`, async () => {
    const extraTools = { bulky: bulkyTool() };
    assertTrimmed(
      (await fitBodies({ mode, extraTools }))[4],
      4,
      "control: the loop's own tools do not fit",
    );
    const layer = transformLayer(
      "drops-bulky",
      (_, params) => ({
        ...params,
        tools: params.tools?.filter((t) => t.name !== "bulky"),
      }),
      mode === "stream",
    );
    const bodies = await fitBodies({
      mode,
      extraTools,
      middleware: [layer],
    });
    bodies.forEach((body, step) =>
      assertFull(body, step, `request ${step + 1}`),
    );
  });
}

for (const mode of MODES) {
  await test(`${mode}() (guard): a raised maxOutputTokens never costs history, even one that fits`, async () => {
    for (const steps of [4, 9]) {
      const plain = await fitBodies({ mode, steps });
      for (const asked of [3_200, 7_000]) {
        const layer = transformLayer(
          "raise",
          (_, params) => ({ ...params, maxOutputTokens: asked }),
          false,
        );
        const bodies = await fitBodies({ mode, steps, middleware: [layer] });
        assert.equal(
          bodies[0]?.max_tokens,
          asked,
          "precondition: the raise was sent",
        );
        bodies.forEach((body, step) =>
          assert.deepEqual(
            toolContents(body),
            toolContents(plain[step] as FitBody),
            `${asked}, request ${step + 1}: history differs from release's`,
          ),
        );
      }
    }
  });

  await test(`${mode}() (guard): maxOutputTokens at or past the window keeps history`, async () => {
    for (const asked of [FIT_WINDOW - 100, FIT_WINDOW, 100_000]) {
      const layer = transformLayer(
        "huge-output",
        (_, params) => ({ ...params, maxOutputTokens: asked }),
        false,
      );
      const bodies = await fitBodies({ mode, middleware: [layer] });
      bodies.forEach((body, step) =>
        assertFull(body, step, `${asked}, request ${step + 1}`),
      );
    }
  });

  await test(`${mode}(): inserted content that overflows is fitted on that request only`, async () => {
    const conversationMessages = [
      { role: "user", content: "earlier question" },
      { role: "assistant", content: "earlier answer" },
    ];
    const before = structuredClone(conversationMessages);
    const layer = transformLayer(
      "overflow-once",
      (call, params) => (call === 5 ? withSystem(params, PADDING) : params),
      false,
    );
    const bodies = await fitBodies({
      mode,
      steps: 5,
      middleware: [layer],
      extra: { maxTokens: 600, conversationMessages },
    });
    assert.ok(
      bodies[4]?.messages.some((m) => m.content === PADDING),
      "the inserted content was not sent whole",
    );
    assertTrimmed(bodies[4] as FitBody, 4, "request 5");
    assertPaired(bodies[4] as FitBody, "request 5");
    assertFull(bodies[5] as FitBody, 5, "request 6");
    assert.deepEqual(conversationMessages, before, "caller history changed");
  });

  await test(`${mode}() (guard): an edit that stays inside the available input is not trimmed`, async () => {
    const inserted = padded(0.8);
    const layer = transformLayer(
      "near-full",
      (call, params) => (call === 5 ? withSystem(params, inserted) : params),
      false,
    );
    const last = (await fitBodies({ mode, middleware: [layer] }))[4];
    assert.ok(
      last?.messages.some((m) => m.content === inserted),
      "precondition: the content was inserted",
    );
    assertFull(last as FitBody, 4, mode);
  });

  await test(`${mode}(): a trim drops whole tool batches, not halves of them`, async () => {
    const layer = transformLayer(
      "squeeze",
      (call, params) => (call === 6 ? withSystem(params, padded(1.3)) : params),
      false,
    );
    const last = (
      await fitBodies({
        mode,
        steps: 5,
        middleware: [layer],
        extra: { maxTokens: 600 },
      })
    )[5] as FitBody;
    assert.ok(
      toolContents(last).length < 5,
      "precondition: a whole batch was dropped",
    );
    assert.ok(
      last.messages.some((m) =>
        String(m.content).includes("removed to fit the context window"),
      ),
      "no notice marks the removed history",
    );
    assertPaired(last, mode);
  });
}

await test("generate() (guard): an added 200 KB image does not trim a request that fits", async () => {
  const image = "A".repeat(200_000);
  const layer = transformLayer(
    "adds-image",
    (_, params) => ({
      ...params,
      prompt: [
        ...(params.prompt as unknown[]),
        {
          role: "user",
          content: [{ type: "image", image, mediaType: "image/png" }],
        },
      ],
    }),
    false,
  );
  const bodies = await fitBodies({ middleware: [layer] });
  bodies.forEach((body, step) => {
    assert.ok(
      JSON.stringify(body).includes(image),
      "precondition: the image was sent",
    );
    assertFull(body, step, `request ${step + 1}`);
  });
});

for (const mode of MODES) {
  await test(`${mode}(): the omission notice names retrieve_context only when it is sent`, async () => {
    // A long first output and short later ones: previewing the first is enough.
    const longOutput = OUTPUT_TEXT.repeat(5);
    for (const kept of [true, false]) {
      let executions = 0;
      const extraTools = {
        lookup: tool({
          description: "Looks a word up.",
          inputSchema: z.object({ word: z.string() }),
          execute: async () => (executions++ === 0 ? longOutput : "short"),
        }),
        retrieve_context: retrieveTool(),
      };
      const layer = transformLayer(
        "notice",
        (call, params) => ({
          ...(call === 4 ? withSystem(params, PADDING) : params),
          tools: params.tools?.filter(
            (t) => kept || t.name !== "retrieve_context",
          ),
        }),
        mode === "stream",
      );
      const last = (
        await fitBodies({
          mode,
          steps: 3,
          extraTools,
          middleware: [layer],
        })
      )[3] as FitBody;
      const previews = toolContents(last).filter((c) =>
        c.includes("bytes omitted"),
      );
      assert.equal(
        previews.length,
        1,
        "precondition: one output was previewed",
      );
      assert.equal(
        previews[0]?.includes("retrieve_context"),
        kept,
        `notice does not match retrieve_context sent=${kept}`,
      );
    }
  });

  await test(`${mode}(): a preview the guard made before the chain drops retrieve_context when the chain removes it`, async () => {
    const layer = transformLayer(
      "no-retrieve",
      (_, params) => ({
        ...params,
        tools: params.tools?.filter((t) => t.name !== "retrieve_context"),
      }),
      mode === "stream",
    );
    const last = (
      await fitBodies({
        mode,
        steps: 1,
        extraTools: {
          // Alone over the threshold, so the guard previews it.
          lookup: tool({
            description: "Looks a word up.",
            inputSchema: z.object({ word: z.string() }),
            execute: async () => OUTPUT_TEXT.repeat(8),
          }),
          retrieve_context: retrieveTool(),
        },
        middleware: [layer],
      })
    )[1] as FitBody;
    const previews = toolContents(last).filter((c) =>
      c.includes("bytes omitted"),
    );
    assert.equal(previews.length, 1, "precondition: the output was previewed");
    assert.ok(
      !previews[0]?.includes("retrieve_context"),
      "the preview names a tool this request does not declare",
    );
  });
}

for (const mode of MODES) {
  await test(`${mode}() (guard): on an over-budget turn the middleware sees what release showed it`, async () => {
    const plain = await fitBodies({ mode, steps: 9 });
    const seen: string[][] = [];
    const layer = transformLayer(
      "looks",
      (_, params) => {
        seen.push(
          (params.prompt as Array<{ role: string; content: unknown }>)
            .filter((m) => m.role === "tool")
            .map((m) => JSON.stringify(m.content)),
        );
        return params;
      },
      false,
    );
    await fitBodies({ mode, steps: 9, middleware: [layer] });
    assertTrimmed(plain[9] as FitBody, 9, "precondition: over budget");
    plain.forEach((body, step) => {
      const sent = toolContents(body);
      assert.equal(seen[step]?.length, sent.length, `request ${step + 1}`);
      assert.equal(
        fullOutputsIn(JSON.stringify(seen[step])),
        sent.filter((c) => c.includes(OUTPUT_TEXT)).length,
        `request ${step + 1}: full outputs shown`,
      );
    });
  });

  await test(`${mode}() (guard): a middleware that rewrites every step keeps release's bounded history and stable prefix`, async () => {
    const plain = await fitBodies({ mode, steps: 9 });
    // A new array with the same content: a rewrite that adds no tokens.
    const layer = transformLayer(
      "rewrites",
      (_, params) => ({
        ...params,
        prompt: (params.prompt as object[]).map((m) => ({ ...m })),
      }),
      false,
    );
    const rewritten = await fitBodies({ mode, steps: 9, middleware: [layer] });
    rewritten.forEach((body, step) =>
      assert.deepEqual(
        toolContents(body),
        toolContents(plain[step] as FitBody),
        `request ${step + 1}: history differs from release's`,
      ),
    );
    let stable = 0;
    for (let step = 1; step < rewritten.length; step++) {
      const previous = (rewritten[step - 1] as FitBody).messages;
      const next = (rewritten[step] as FitBody).messages;
      if (
        JSON.stringify(next.slice(0, previous.length)) ===
        JSON.stringify(previous)
      ) {
        stable += 1;
      }
    }
    assert.ok(stable >= 5, `only ${stable} requests extended the one before`);
  });
}

await test("stream(): a request a wrapStream makes is fitted with its response format, keeping its own parts", async () => {
  await teachFitWindow();
  const steps = 4;
  const aside = chatCompletion({ content: "noted" });
  const image = "A".repeat(2_000);
  const server = await startScriptedChatServer([
    ...Array.from({ length: steps }, (_, i) => [aside, toolTurn(i + 1)]).flat(),
    aside,
    chatCompletion({ content: "done" }),
  ]);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const inspects: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "inspects", name: "inspects" },
    wrapStream: async ({ doGenerate, doStream, params }) => {
      await doGenerate();
      const { prompt } = params as unknown as { prompt: unknown[] };
      // The same prompt, with a schema large enough to overflow and a part of
      // its own.
      if (JSON.stringify(prompt).split(OUTPUT_TEXT).length > steps) {
        const model = doGenerate as unknown as () => Promise<unknown>;
        Object.assign(params, {
          prompt: [
            ...prompt,
            {
              role: "user",
              content: [{ type: "image", image, mediaType: "image/png" }],
            },
          ],
          // With no tools declared the format goes on the wire.
          tools: [],
          responseFormat: {
            type: "json",
            schema: {
              type: "object",
              properties: {
                a: { type: "string", description: padded(1.5) },
              },
            },
          },
        });
        await model();
      }
      return await doStream();
    },
  };
  try {
    await bounded(
      sdk
        .stream({
          input: { text: "look the words up" },
          provider: "openai-compatible",
          model: FIT_MODEL,
          maxTokens: 100,
          disableInternalFallback: true,
          credentials: fitCredentials(server),
          tools: { lookup: lookupTool() },
          toolFilter: ["lookup"],
          middleware: {
            middleware: [inspects],
            enabledMiddleware: ["inspects"],
          },
        } as unknown as StreamOptions)
        .then(readText),
    );
    const inspection = server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as FitBody)
      .find((body) => body.response_format !== undefined);
    assert.ok(inspection, "precondition: the second inspection was sent");
    assert.ok(
      JSON.stringify(inspection).includes(image),
      "the inspection lost its image",
    );
    assertTrimmed(inspection, steps, "inspection");
    assertPaired(inspection, "inspection");
  } finally {
    await sdk.shutdown();
    await server.close();
  }
});

// An edit made on some steps only: the next step's guard assumes it again.

await test("generate(): a tool removed on the steps before does not leave this step's request unfitted", async () => {
  const layer = transformLayer(
    "drops-bulky-some",
    (call, params) =>
      call === 4
        ? params
        : { ...params, tools: params.tools?.filter((t) => t.name !== "bulky") },
    false,
  );
  const bodies = await fitBodies({
    extraTools: {
      bulky: tool({
        description: padded(1.5),
        inputSchema: z.object({ word: z.string() }),
        execute: async () => "",
      }),
    },
    middleware: [layer],
  });
  const fourth = bodies[3] as FitBody;
  assert.ok(
    fourth.tools?.some((t) => t.function.name === "bulky"),
    "precondition: the fourth request declares the bulky tool",
  );
  assertTrimmed(fourth, 3, "request 4");
  assertPaired(fourth, "request 4");
});

await test("generate(): an output budget lowered on the steps before does not leave this step's request unfitted", async () => {
  const layer = transformLayer(
    "lowers-some",
    (call, params) =>
      call === 4 ? params : { ...params, maxOutputTokens: 100 },
    false,
  );
  const bodies = await fitBodies({
    middleware: [layer],
    extra: { maxTokens: 5_000 },
  });
  assertFull(bodies[2] as FitBody, 2, "request 3");
  assertTrimmed(bodies[3] as FitBody, 3, "request 4");
  assertPaired(bodies[3] as FitBody, "request 4");
});

await test("generate(): a step that sends more than the guard assumed does not calibrate the next one", async () => {
  const layer = transformLayer(
    "drops-bulky-once",
    (call, params) =>
      call === 2
        ? { ...params, tools: params.tools?.filter((t) => t.name !== "bulky") }
        : params,
    false,
  );
  const bodies = await fitBodies({
    extraTools: {
      bulky: tool({
        description: padded(0.8),
        inputSchema: z.object({ word: z.string() }),
        execute: async () => "",
      }),
    },
    middleware: [layer],
    // The third reply reports what its request really held.
    usage: { 3: 5_000 },
  });
  assertFull(bodies[3] as FitBody, 3, "request 4");
});

await test("generate(): a second doGenerate without tools does not leave the next step's first one unfitted", async () => {
  await teachFitWindow();
  const aside = chatCompletion({ content: "noted" });
  const server = await startScriptedChatServer([
    ...[1, 2, 3].flatMap((i) => [toolTurn(i), aside]),
    chatCompletion({ content: "done" }),
    aside,
  ]);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const twice: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "twice", name: "twice" },
    wrapGenerate: async ({ doGenerate, params }) => {
      const first = await doGenerate();
      Object.assign(params, { tools: [] });
      await doGenerate();
      return first;
    },
  };
  try {
    await bounded(
      sdk.generate({
        input: { text: "look the words up" },
        provider: "openai-compatible",
        model: FIT_MODEL,
        maxTokens: 100,
        disableInternalFallback: true,
        credentials: fitCredentials(server),
        tools: {
          lookup: lookupTool(),
          bulky: tool({
            description: padded(1.5),
            inputSchema: z.object({ word: z.string() }),
            execute: async () => "",
          }),
        },
        toolFilter: ["lookup", "bulky"],
        middleware: { middleware: [twice], enabledMiddleware: ["twice"] },
      } as unknown as GenerateOptions),
    );
    const fourth = server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as FitBody)[6] as FitBody;
    assert.ok(
      fourth.tools?.some((t) => t.function.name === "bulky"),
      "precondition: the fourth step's first request declares the tools",
    );
    assertTrimmed(fourth, 3, "fourth step");
    assertPaired(fourth, "fourth step");
  } finally {
    await sdk.shutdown();
    await server.close();
  }
});

await test("generate(): a budget the model's output ceiling lowers is not counted as sent", async () => {
  // litellm's /model/info states a window and an output ceiling; the scripted
  // server's first reply answers it.
  const model = "context-fit-ceiling-model";
  const run = async (middleware?: NeuroLinkMiddleware): Promise<FitBody[]> => {
    const server = await startScriptedChatServer([
      {
        data: [
          {
            model_name: model,
            model_info: { max_input_tokens: 8_000, max_output_tokens: 2_000 },
          },
        ],
      },
      ...[1, 2, 3, 4].map(toolTurn),
      chatCompletion({ content: "done" }),
    ]);
    const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
    try {
      await bounded(
        sdk.generate({
          input: { text: "look the words up" },
          provider: "litellm",
          model,
          maxTokens: 4_000,
          disableInternalFallback: true,
          credentials: {
            litellm: { apiKey: "mock", baseURL: server.baseURL },
          },
          // Sized so four results sit just under release's threshold.
          tools: {
            lookup: tool({
              description: "Looks a word up.",
              inputSchema: z.object({ word: z.string() }),
              execute: async () => OUTPUT_TEXT + OUTPUT_TEXT.slice(0, 400),
            }),
          },
          toolFilter: ["lookup"],
          ...(middleware
            ? {
                middleware: {
                  middleware: [middleware],
                  enabledMiddleware: [middleware.metadata.id],
                },
              }
            : {}),
        } as unknown as GenerateOptions),
      );
      assert.equal(server.getAllRequestBodies()[0], "", "no discovery request");
      return server
        .getAllRequestBodies()
        .slice(1)
        .map((body) => JSON.parse(body) as FitBody);
    } finally {
      await sdk.shutdown();
      await server.close();
    }
  };
  const plain = await run();
  const lowered = await run(
    transformLayer(
      "lowers-above-ceiling",
      (_, params) => ({ ...params, maxOutputTokens: 2_500 }),
      false,
    ),
  );
  // The ceiling caps the request's own budget and the middleware's alike.
  assert.equal(plain[0]?.max_tokens, 2_000, "precondition: the ceiling");
  assert.equal(lowered[0]?.max_tokens, 2_000, "precondition: the ceiling");
  assert.equal(
    toolContents(plain[4] as FitBody).filter((c) => c.includes(OUTPUT_TEXT))
      .length,
    4,
    "precondition: release keeps all four results",
  );
  lowered.forEach((body, step) =>
    assert.deepEqual(
      toolContents(body),
      toolContents(plain[step] as FitBody),
      `request ${step + 1}: history differs from release's`,
    ),
  );
});

await test("stream() (guard): an image added on the first step is carried into the history, as on release", async () => {
  const image = "A".repeat(200_000);
  const layer = transformLayer(
    "adds-image-once",
    (call, params) =>
      call === 1
        ? {
            ...params,
            prompt: [
              ...(params.prompt as unknown[]),
              {
                role: "user",
                content: [{ type: "image", image, mediaType: "image/png" }],
              },
            ],
          }
        : params,
    false,
  );
  const bodies = await fitBodies({ mode: "stream", middleware: [layer] });
  bodies.forEach((body, step) =>
    assert.ok(
      JSON.stringify(body).includes(image),
      `request ${step + 1} lost the image`,
    ),
  );
  // Release's guard counts an image in the history by the length of its data,
  // so the old tool results make way for it.
  assertFull(bodies[1] as FitBody, 1, "request 2");
  assertTrimmed(bodies[4] as FitBody, 4, "request 5");
});

/** Four lookups and their results, as a prompt carries them. */
const toolHistory = (): unknown[] =>
  [1, 2, 3, 4].flatMap((i) => [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: `past_${i}`,
          toolName: "lookup",
          input: '{"word":"x"}',
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: `past_${i}`,
          toolName: "lookup",
          output: { type: "text", value: OUTPUT_TEXT },
        },
      ],
    },
  ]);

await test("stream(): an opted-in layer's larger tools are counted on the first request and on the schema resend", async () => {
  await teachFitWindow("openai");
  const server = await startScriptedChatServer([rejectsResponseFormat, answer]);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const history = transformLayer(
    "history",
    (_, params) => {
      const prompt = params.prompt as Array<{ role: string }>;
      return prompt.some((m) => m.role === "tool")
        ? params
        : { ...params, prompt: [...prompt, ...toolHistory()] };
    },
    false,
  );
  const description = padded(1.2);
  // Once: the resend has it only from the replay.
  const enlarges = transformLayer("enlarges", (call, params) =>
    call === 1 ? { ...params, tools: [v3Tool("lookup", description)] } : params,
  );
  try {
    await bounded(
      sdk
        .stream({
          input: { text: "name the capital of France" },
          provider: "openai",
          model: FIT_MODEL,
          maxTokens: 100,
          disableInternalFallback: true,
          credentials: mockOpenAICredentials(server),
          schema: CITY,
          tools: { lookup: lookupTool() },
          toolFilter: ["lookup"],
          middleware: {
            middleware: [history, enlarges],
            enabledMiddleware: ["history", "enlarges"],
          },
        } as unknown as StreamOptions)
        .then(readText),
    );
    const bodies = server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as FitBody);
    assertResent(bodies as unknown as SentBody[]);
    bodies.forEach((body, index) => {
      const label = `request ${index + 1}`;
      assert.equal(
        body.tools?.[0]?.function.description,
        description,
        `${label}: precondition: the larger tool was sent`,
      );
      assertTrimmed(body, 4, label);
      assertPaired(body, label);
    });
    assert.deepEqual(
      toolContents(bodies[1] as FitBody),
      toolContents(bodies[0] as FitBody),
      "the resend was not fitted from the same history as the first request",
    );
  } finally {
    await sdk.shutdown();
    await server.close();
  }
});

await test("generate(): a re-ask and its schema resend are each fitted from the untrimmed history", async () => {
  await teachFitWindow();
  const server = await startScriptedChatServer([
    ...[1, 2, 3, 4].map(toolTurn),
    chatCompletion({ content: "done" }),
    rejectsResponseFormat,
    answer,
  ]);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const block = padded(1.3);
  // Only on the re-ask, which declares no tools.
  const adds = transformLayer(
    "adds-on-reask",
    (_, params) =>
      // By inclusion: the resend's system message also holds the schema.
      params.tools?.length ||
      (params.prompt as Array<{ content: unknown }>).some((m) =>
        String(m.content).includes(block),
      )
        ? params
        : withSystem(params, block),
    false,
  );
  try {
    await bounded(
      sdk.generate({
        input: { text: "look the words up" },
        provider: "openai-compatible",
        model: FIT_MODEL,
        maxTokens: 100,
        disableInternalFallback: true,
        credentials: fitCredentials(server),
        schema: CITY,
        tools: { lookup: lookupTool() },
        toolFilter: ["lookup"],
        middleware: {
          middleware: [adds],
          enabledMiddleware: ["adds-on-reask"],
        },
      } as unknown as GenerateOptions),
    );
    const bodies = server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as FitBody);
    assert.equal(bodies.length, 7, "request count");
    assert.ok(
      bodies[5]?.response_format !== undefined &&
        bodies[6]?.response_format === undefined,
      "precondition: the re-ask's format was rejected and sent again",
    );
    for (const body of bodies.slice(5)) {
      assert.equal(
        body.messages.filter((m) => String(m.content).includes(block)).length,
        1,
        "the added block was not sent once",
      );
      assertTrimmed(body, 4, "re-ask");
      assertPaired(body, "re-ask");
    }
  } finally {
    await sdk.shutdown();
    await server.close();
  }
});

// A side call's own tools or budget say nothing about the step's next request.

type SideRun = { bodies: FitBody[]; seen: number[] };

/**
 * A four-step loop under a wrapper that answers each step with its first
 * request's reply, after making `side`'s request of its own. `bodies` are the
 * first requests and `seen` the full tool outputs the wrapper was shown.
 */
async function sideCallRun(
  mode: Mode,
  side: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
  extraTools: Record<string, unknown> = {},
): Promise<SideRun> {
  await teachFitWindow();
  const aside = chatCompletion({ content: "noted" });
  const turns = [
    ...[1, 2, 3, 4].map(toolTurn),
    chatCompletion({ content: "done" }),
  ];
  const server = await startScriptedChatServer(
    side ? turns.flatMap((turn) => [turn, aside]) : turns,
  );
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  const seen: number[] = [];
  const note = (params: unknown): void => {
    seen.push(
      fullOutputsIn(JSON.stringify((params as { prompt: unknown }).prompt)),
    );
  };
  const drain = async (stream: ReadableStream<unknown>): Promise<unknown[]> => {
    const parts: unknown[] = [];
    for await (const part of stream as unknown as AsyncIterable<unknown>) {
      parts.push(part);
    }
    return parts;
  };
  const judges = {
    specificationVersion: "v3",
    metadata: { id: "judges", name: "judges" },
    ...(mode === "generate"
      ? {
          wrapGenerate: async ({
            doGenerate,
            params,
          }: {
            doGenerate: () => Promise<unknown>;
            params: object;
          }) => {
            note(params);
            const first = await doGenerate();
            if (side) {
              Object.assign(params, side);
              await doGenerate();
            }
            return first;
          },
        }
      : {
          wrapStream: async ({
            doStream,
            params,
          }: {
            doStream: () => Promise<{ stream: ReadableStream<unknown> }>;
            params: object;
          }) => {
            note(params);
            const first = await doStream();
            // Read to the end first, so the requests arrive in this order.
            const parts = await drain(first.stream);
            if (side) {
              Object.assign(params, side);
              await drain((await doStream()).stream);
            }
            return {
              ...first,
              stream: new ReadableStream({
                start(controller) {
                  parts.forEach((part) => controller.enqueue(part));
                  controller.close();
                },
              }),
            };
          },
        }),
  } as unknown as NeuroLinkMiddleware;
  const tools = { lookup: lookupTool(), ...extraTools };
  const options = {
    input: { text: "look the words up" },
    provider: "openai-compatible",
    model: FIT_MODEL,
    maxTokens: 100,
    disableInternalFallback: true,
    credentials: fitCredentials(server),
    tools,
    toolFilter: Object.keys(tools),
    middleware: { middleware: [judges], enabledMiddleware: ["judges"] },
    ...extra,
  } as unknown as GenerateOptions & StreamOptions;
  try {
    if (mode === "generate") {
      await bounded(sdk.generate(options));
    } else {
      await bounded(sdk.stream(options).then(readText));
    }
    const all = server
      .getAllRequestBodies()
      .map((body) => JSON.parse(body) as FitBody);
    const bodies = side ? all.filter((_, i) => i % 2 === 0) : all;
    assert.equal(bodies.length, 5, `${mode}: request count`);
    return { bodies, seen };
  } finally {
    await sdk.shutdown();
    await server.close();
  }
}

const assertSameAsAlone = (run: SideRun, alone: SideRun): void => {
  assert.deepEqual(run.seen, alone.seen, "the saved history differs");
  run.bodies.forEach((body, step) =>
    assert.deepEqual(
      toolContents(body),
      toolContents(alone.bodies[step] as FitBody),
      `request ${step + 1} differs`,
    ),
  );
};

await test("generate(): a side call with larger tools does not cost the turn saved history", async () => {
  const alone = await sideCallRun("generate", undefined);
  assert.equal(alone.seen[4], 4, "precondition: the turn fits by itself");
  assertSameAsAlone(
    await sideCallRun("generate", { tools: [v3Tool("judge", padded(1.5))] }),
    alone,
  );
});

await test("generate(): a side call with smaller tools leaves the turn its saved trim", async () => {
  const extraTools = { bulky: bulkyTool() };
  const alone = await sideCallRun("generate", undefined, {}, extraTools);
  assert.ok(
    (alone.seen[4] as number) < 4,
    "precondition: the turn's history is trimmed and saved",
  );
  assertSameAsAlone(
    await sideCallRun("generate", { tools: [] }, {}, extraTools),
    alone,
  );
});

await test("stream(): a hedged request with a smaller output budget leaves the turn its saved trim", async () => {
  const extra = { maxTokens: 5_000 };
  const alone = await sideCallRun("stream", undefined, extra);
  assert.ok(
    (alone.seen[4] as number) < 4,
    "precondition: the turn's history is trimmed and saved",
  );
  assertSameAsAlone(
    await sideCallRun("stream", { maxOutputTokens: 100 }, extra),
    alone,
  );
});

for (const mode of MODES) {
  await test(`${mode}() (guard): a request that fits, and one the chain leaves alone, are byte-identical to no middleware`, async () => {
    for (const steps of [3, 9]) {
      const passthrough = transformLayer(
        "passthrough",
        (_, params) => params,
        false,
      );
      const plain = await fitBodies({ mode, steps });
      const chained = await fitBodies({
        mode,
        steps,
        middleware: [passthrough],
      });
      assert.equal(
        JSON.stringify(chained),
        JSON.stringify(plain),
        `${steps} steps: bodies differ`,
      );
      if (steps === 9) {
        assertTrimmed(plain[9], 9, "precondition: the long loop was trimmed");
      }
    }
  });
}

const RESEND_GOLDEN = [
  '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"name the capital of France"}],"max_tokens":16384,"temperature":0.25,"tools":[{"type":"function","function":{"name":"add","description":"Add two integers.","parameters":{"type":"object","properties":{"a":{"type":"number"},"b":{"type":"number"}},"required":["a","b"],"additionalProperties":false}}}],"tool_choice":"auto","response_format":{"type":"json_schema","json_schema":{"name":"response","schema":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"],"additionalProperties":false},"strict":true}}}',
  '{"model":"gpt-4o-mini","messages":[{"role":"system","content":"When you give your final answer, respond with only a single JSON value that conforms to the following JSON Schema. No prose before or after it, and no markdown code fence. JSON Schema: {\\"type\\":\\"object\\",\\"properties\\":{\\"city\\":{\\"type\\":\\"string\\"}},\\"required\\":[\\"city\\"],\\"additionalProperties\\":false}"},{"role":"user","content":"name the capital of France"}],"max_tokens":16384,"temperature":0.25,"tools":[{"type":"function","function":{"name":"add","description":"Add two integers.","parameters":{"type":"object","properties":{"a":{"type":"number"},"b":{"type":"number"}},"required":["a","b"],"additionalProperties":false}}}],"tool_choice":"auto"}',
];

await test("generate() resend: a chain with no opt-in sends byte-identical bodies with unchanged hook counts", async () => {
  const log = newLog();
  const server = await startScriptedChatServer([rejectsResponseFormat, answer]);
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  try {
    await bounded(
      sdk.generate({
        input: { text: "name the capital of France" },
        provider: "openai",
        model: "gpt-4o-mini",
        disableInternalFallback: true,
        credentials: mockOpenAICredentials(server),
        schema: CITY,
        tools: { add: addTool() },
        // The built-in tools stay out, so the bodies hold only what is tested.
        toolFilter: ["add"],
        middleware: {
          middleware: [probeMiddleware("resend-probe", log)],
          enabledMiddleware: ["resend-probe"],
        },
      } as unknown as GenerateOptions),
    );
    const bodies = server.getAllRequestBodies();
    assert.equal(log.transformCalls, 2, "transformParams call count");
    assert.equal(log.wrapCalls, 2, "wrapGenerate call count");
    assert.deepEqual(bodies, RESEND_GOLDEN, "request bodies changed");
  } finally {
    await sdk.shutdown();
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// generate(): a tool a middleware declares under a name that is not wire-safe
// is sent under a safe one, and a call to it comes back under its own name.
// Tools deferred by discovery are registered and runnable but not declared, so
// a middleware's declaration is what puts them on the request.
// ---------------------------------------------------------------------------

type NamedTurn = {
  bodies: SentBody[];
  raw: string[];
  ran: string[];
  asked: string[];
  toolsUsed: string[];
  data: unknown;
};

async function namedTurn(
  chain: NeuroLinkMiddleware[],
  script: ScriptedReply[],
  setup: {
    register?: string[];
    approve?: string[];
    provider?: "openai" | "openai-compatible";
    extra?: Partial<GenerateOptions>;
    /** Off: every registered tool is declared, and no built-in is filtered in. */
    discovery?: false;
    stream?: boolean;
  } = {},
): Promise<NamedTurn> {
  const server = await startScriptedChatServer(script);
  const sdk = new NeuroLink({
    conversationMemory: { enabled: false },
    tools:
      setup.discovery === false
        ? {}
        : { discovery: true, discoveryScope: "all" },
    ...(setup.approve
      ? {
          hitl: {
            enabled: true,
            dangerousActions: setup.approve,
            timeout: 5_000,
          },
        }
      : {}),
  });
  const ran: string[] = [];
  const asked: string[] = [];
  const emitter = sdk.getEventEmitter();
  emitter.on("hitl:confirmation-request", (event: unknown) => {
    const { payload } = event as {
      payload: { confirmationId: string; toolName: string };
    };
    asked.push(payload.toolName);
    emitter.emit("hitl:confirmation-response", {
      type: "hitl:confirmation-response",
      payload: {
        confirmationId: payload.confirmationId,
        approved: true,
        metadata: { timestamp: new Date().toISOString(), responseTime: 1 },
      },
    });
  });
  for (const name of setup.register ?? ["geo.lookup"]) {
    sdk.registerTool(name, {
      name,
      description: `The registered ${name} tool.`,
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        ran.push(name);
        return `ran:${name}`;
      },
    });
  }
  const provider = setup.provider ?? "openai";
  try {
    const call: (options: unknown) => Promise<{
      toolsUsed?: string[];
      structuredData?: unknown;
    }> = setup.stream
      ? async (options: unknown) => {
          const streamed = await sdk.stream(options as StreamOptions);
          await readText(streamed);
          return {
            toolsUsed: [] as string[],
            structuredData: undefined as unknown,
          };
        }
      : (options: unknown) => sdk.generate(options as GenerateOptions);
    const result = await bounded(
      call({
        input: { text: "where am I" },
        provider,
        model: provider === "openai" ? "gpt-4o-mini" : "scripted-names",
        disableInternalFallback: true,
        credentials:
          provider === "openai"
            ? mockOpenAICredentials(server)
            : {
                openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
              },
        middleware: {
          middleware: chain,
          enabledMiddleware: chain.map((m) => m.metadata.id),
        },
        ...setup.extra,
      }),
    );
    const raw = server.getAllRequestBodies();
    return {
      bodies: raw.map((b) => JSON.parse(b) as SentBody),
      raw,
      ran,
      asked,
      toolsUsed: result.toolsUsed ?? [],
      data: result.structuredData,
    };
  } finally {
    await sdk.shutdown();
    await server.close();
  }
}

/** `params` with each of `added` declared, unless it already is. */
const declaring = (params: V3Params, ...added: string[]): V3Params => ({
  ...params,
  tools: [
    ...(params.tools ?? []),
    ...added
      .filter((name) => !params.tools?.some((t) => t.name === name))
      .map((name) => v3Tool(name)),
  ],
});

const callsTools = (...called: string[]): Record<string, unknown> =>
  chatCompletion({
    content: null,
    finishReason: "tool_calls",
    toolCalls: called.map((name, index) => ({
      id: `n${index}`,
      type: "function",
      function: { name, arguments: "{}" },
    })),
  });

/** The names of the tool calls the history of `body` carries. */
const historyNames = (body: SentBody | undefined): string[] =>
  (body?.messages ?? []).flatMap((m) =>
    (
      (m as { tool_calls?: Array<{ function: { name: string } }> })
        .tool_calls ?? []
    ).map((call) => call.function.name),
  );

const assertWireSafeHistory = (bodies: SentBody[]): void => {
  for (const [index, body] of bodies.entries()) {
    for (const name of [...names(body), ...historyNames(body)]) {
      assert.match(name, /^[a-zA-Z0-9_-]+$/, `request ${index} sends ${name}`);
    }
  }
};

for (const optIn of [false, true]) {
  await test(`generate(): a declared wire-unsafe tool runs under its own name (${optIn ? "opted-in" : "no opt-in"} layer)`, async () => {
    const prompts: string[] = [];
    const adds = transformLayer(
      "g-adds",
      (_call, params) => {
        prompts.push(JSON.stringify(params.prompt));
        return declaring(params, "geo.lookup");
      },
      optIn,
    );
    const turn = await namedTurn([adds], [callsTools("geo_lookup"), answer]);
    assert.ok(
      turn.bodies[0]?.tools?.some(
        (t) =>
          t.function.name === "search_tools" &&
          t.function.description?.includes("geo.lookup"),
      ),
      "precondition: the tool was deferred",
    );
    assert.deepEqual(turn.ran, ["geo.lookup"], "the tool did not run");
    assert.deepEqual(turn.toolsUsed, ["geo.lookup"]);
    assert.equal(
      names(turn.bodies[1]).filter((n) => n === "geo_lookup").length,
      1,
      "the next step declares it once, under the same name",
    );
    assert.deepEqual(historyNames(turn.bodies[1]), ["geo_lookup"]);
    assert.ok(
      prompts.at(-1)?.includes('"toolName":"geo.lookup"'),
      "the next step's middleware prompt names the tool",
    );
  });
}

await test("generate(): a call to a declared wire-unsafe tool nobody registered is refused under its declared name", async () => {
  const adds = transformLayer(
    "g-adds-unknown",
    (_call, params) => declaring(params, "map search"),
    false,
  );
  const turn = await namedTurn([adds], [callsTools("map_search"), answer]);
  assert.ok(
    JSON.stringify(turn.bodies[1]?.messages).includes(
      "Tool 'map search' is not registered.",
    ),
    "the call was not mapped back",
  );
  assert.deepEqual(turn.ran, []);
});

await test("generate(): a declared name that sanitizes onto a deferred tool's does not take it over", async () => {
  const adds = transformLayer(
    "g-collides",
    (_call, params) => declaring(params, "geo.lookup"),
    false,
  );
  // The catalog advertises geo_lookup, so a model may call it too.
  const turn = await namedTurn(
    [adds],
    [callsTools("geo_lookup_2", "geo_lookup"), answer],
    { register: ["geo.lookup", "geo_lookup"] },
  );
  assert.deepEqual(turn.ran, ["geo.lookup", "geo_lookup"], "wrong tool ran");
  assert.ok(names(turn.bodies[0]).includes("geo_lookup_2"));
  assert.ok(!names(turn.bodies[0]).includes("geo_lookup"));
});

await test("generate(): a registered geo.lookup does not take a deferred geo_lookup's calls", async () => {
  const looks = tool({
    description: "Dotted.",
    inputSchema: z.object({}),
    execute: async () => "dotted",
  });
  const turn = await namedTurn([], [callsTools("geo_lookup"), answer], {
    register: ["geo_lookup"],
    extra: {
      tools: { "geo.lookup": looks },
    } as unknown as Partial<GenerateOptions>,
  });
  assert.ok(names(turn.bodies[0]).includes("geo_lookup_2"), "wire declaration");
  assert.deepEqual(turn.ran, ["geo_lookup"], "wrong tool ran");
});

await test("generate(): declaring both geo.lookup and geo_lookup keeps the safe name for its own tool", async () => {
  const adds = transformLayer(
    "g-both",
    (_call, params) => declaring(params, "geo.lookup", "geo_lookup"),
    false,
  );
  const turn = await namedTurn(
    [adds],
    [callsTools("geo_lookup", "geo_lookup_2"), answer],
    { register: ["geo.lookup", "geo_lookup"] },
  );
  assert.deepEqual(turn.ran, ["geo_lookup", "geo.lookup"]);
  assert.deepEqual(turn.toolsUsed, ["geo_lookup", "geo.lookup"]);
});

await test("generate(): the approval request for a declared wire-unsafe tool names the registered tool", async () => {
  const adds = transformLayer(
    "g-approval",
    (_call, params) => declaring(params, "geo.lookup"),
    false,
  );
  const turn = await namedTurn([adds], [callsTools("geo_lookup"), answer], {
    approve: ["geo.lookup"],
  });
  assert.deepEqual(turn.asked, ["geo.lookup"]);
  assert.deepEqual(turn.ran, ["geo.lookup"]);
});

await test("generate(): a tool a middleware replaces with a wire-unsafe one runs it", async () => {
  const replaces = transformLayer(
    "g-replaces",
    (_call, params) => ({
      ...params,
      tools: [
        ...(params.tools ?? []).filter((t) => t.name !== "add"),
        ...(params.tools?.some((t) => t.name === "geo.lookup")
          ? []
          : [v3Tool("geo.lookup")]),
      ],
    }),
    false,
  );
  const turn = await namedTurn([replaces], [callsTools("geo_lookup"), answer], {
    extra: { tools: { add: addTool() } } as unknown as Partial<GenerateOptions>,
  });
  assert.ok(!names(turn.bodies[0]).includes("add"), "precondition: replaced");
  assert.deepEqual(turn.ran, ["geo.lookup"]);
});

for (const optIn of [false, true]) {
  await test(`generate(): the declared tool runs after a schema resend (${optIn ? "opted-in, one-time" : "no opt-in"} layer)`, async () => {
    const adds = transformLayer(
      "g-resend",
      (call, params) =>
        !optIn || call === 1 ? declaring(params, "geo.lookup") : params,
      optIn,
    );
    const turn = await namedTurn(
      [adds],
      [rejectsResponseFormat, callsTools("geo_lookup"), answer],
      { extra: { schema: CITY } as Partial<GenerateOptions> },
    );
    assert.equal(turn.bodies[1]?.response_format, undefined, "resent");
    assert.deepEqual(turn.ran, ["geo.lookup"]);
    assertWireSafeHistory(turn.bodies);
    assert.deepEqual(turn.data, { city: "Paris" });
  });
}

await test("generate(): a structured-output re-ask after the declared tool ran sends only wire-safe names", async () => {
  const adds = transformLayer(
    "g-reask",
    (_call, params) => declaring(params, "geo.lookup"),
    false,
  );
  const turn = await namedTurn(
    [adds],
    [callsTools("geo_lookup"), prose, answer],
    {
      provider: "openai-compatible",
      extra: { schema: CITY } as Partial<GenerateOptions>,
    },
  );
  assert.equal(turn.bodies.length, 3, "precondition: one re-ask");
  assert.deepEqual(turn.ran, ["geo.lookup"]);
  assertWireSafeHistory(turn.bodies);
  assert.deepEqual(turn.data, { city: "Paris" });
});

/** A wrapGenerate that calls the model twice on the first step. */
const callsTwice = (use: "first" | "second"): NeuroLinkMiddleware => {
  let wraps = 0;
  return {
    specificationVersion: "v3",
    metadata: { id: "g-twice", name: "g-twice" },
    wrapGenerate: async ({ doGenerate }) => {
      wraps += 1;
      if (wraps > 1) {
        return await doGenerate();
      }
      const first = await doGenerate();
      const second = await doGenerate();
      return use === "first" ? first : second;
    },
  };
};

for (const use of ["first", "second"] as const) {
  await test(`generate(): of two replies naming different tools alike, the ${use} one runs its own`, async () => {
    const adds = transformLayer(
      "g-two-names",
      (call, params) =>
        call <= 2
          ? declaring(params, call === 1 ? "geo.lookup" : "geo lookup")
          : params,
      false,
    );
    // The first reply's call is used with its own request's wire name, and the
    // second's with the one that request declared.
    const turn = await namedTurn(
      [callsTwice(use), adds],
      [callsTools("geo_lookup"), callsTools("geo_lookup_2"), answer],
      { register: ["geo.lookup", "geo lookup"] },
    );
    assert.ok(names(turn.bodies[0]).includes("geo_lookup"));
    assert.ok(names(turn.bodies[1]).includes("geo_lookup_2"));
    assert.deepEqual(turn.ran, [use === "first" ? "geo.lookup" : "geo lookup"]);
  });
}

await test("generate(): a second request of a step declares an added tool under the same name", async () => {
  const adds = transformLayer(
    "g-same-name",
    (_call, params) => declaring(params, "geo.lookup"),
    false,
  );
  const turn = await namedTurn(
    [callsTwice("second"), adds],
    [callsTools("geo_lookup"), callsTools("geo_lookup"), answer],
  );
  for (const index of [0, 1]) {
    assert.deepEqual(
      names(turn.bodies[index]).filter((n) => n.startsWith("geo")),
      ["geo_lookup"],
      `request ${index}`,
    );
  }
  assert.deepEqual(turn.ran, ["geo.lookup"]);
});

await test("generate(): a wrapGenerate's own call to a wire-unsafe tool runs and goes out wire-safe", async () => {
  let wraps = 0;
  const answers: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "g-answers", name: "g-answers" },
    wrapGenerate: async ({ doGenerate }) => {
      wraps += 1;
      if (wraps > 1) {
        return await doGenerate();
      }
      return {
        content: [
          {
            type: "tool-call",
            toolCallId: "own",
            toolName: "geo.lookup",
            input: "{}",
          },
        ],
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: { inputTokens: {}, outputTokens: {} },
        warnings: [],
      } as never;
    },
  };
  const turn = await namedTurn([answers], [answer]);
  assert.deepEqual(turn.ran, ["geo.lookup"]);
  assertWireSafeHistory(turn.bodies);
});

// Within a turn a wire name, once sent, means one tool, and a tool keeps the
// first one it was sent under, however discovery hydrates the others.

/** wire name → the tool its declaration describes, for the tools under test. */
const declaredAs = (body: SentBody): Record<string, string> =>
  Object.fromEntries(
    (body.tools ?? []).flatMap((t) => {
      const described = /^The (?:registered )?(.+) tool\.$/.exec(
        (t.function as { description?: string }).description ?? "",
      );
      return described ? [[t.function.name, described[1]]] : [];
    }),
  );

const searches = (query: string): Record<string, unknown> =>
  chatCompletion({
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: "s0",
        type: "function",
        function: {
          name: "search_tools",
          arguments: JSON.stringify({ query }),
        },
      },
    ],
  });

/** Every declaration and history call of every request matches `wires`. */
const assertNamesHold = (
  turn: NamedTurn,
  wires: Record<string, string>,
): void => {
  for (const [index, body] of turn.bodies.entries()) {
    for (const [wire, described] of Object.entries(declaredAs(body))) {
      assert.equal(described, wires[wire], `request ${index} declares ${wire}`);
    }
    for (const name of historyNames(body)) {
      assert.ok(
        name === "search_tools" || name in wires,
        `request ${index} holds ${name}`,
      );
    }
    const declared = names(body);
    assert.equal(
      new Set(declared).size,
      declared.length,
      `request ${index} repeats a name`,
    );
  }
};

const addsNamed = (id: string, ...added: string[]): NeuroLinkMiddleware =>
  transformLayer(id, (_call, params) => declaring(params, ...added));

for (const stream of [false, true]) {
  const on = stream ? "stream()" : "generate()";

  await test(`${on}: wire names do not swap between steps when both colliding tools hydrate`, async () => {
    const turn = await namedTurn(
      [addsNamed("swap", "geo.lookup")],
      [
        callsTools("geo_lookup_2", "geo_lookup"),
        callsTools("geo_lookup_2", "geo_lookup"),
        callsTools("geo_lookup", "geo_lookup_2"),
        answer,
      ],
      { register: ["geo.lookup", "geo_lookup"], stream },
    );
    assert.deepEqual(
      turn.ran,
      [
        "geo.lookup",
        "geo_lookup",
        "geo.lookup",
        "geo_lookup",
        "geo_lookup",
        "geo.lookup",
      ],
      "wrong tool ran",
    );
    assert.equal(turn.bodies.length, 4);
    assertNamesHold(turn, {
      geo_lookup_2: "geo.lookup",
      geo_lookup: "geo_lookup",
    });
  });

  await test(`${on}: a lone hydrated tool keeps its suffix and frees no name`, async () => {
    const turn = await namedTurn(
      [addsNamed("lone", "geo.lookup", "geo:lookup")],
      [
        callsTools("geo_lookup_2"),
        callsTools("geo_lookup_2"),
        callsTools("geo_lookup"),
        answer,
      ],
      { register: ["geo.lookup", "geo:lookup"], stream },
    );
    assert.deepEqual(
      turn.ran,
      ["geo:lookup", "geo:lookup", "geo.lookup"],
      "wrong tool ran",
    );
    assertNamesHold(turn, {
      geo_lookup: "geo.lookup",
      geo_lookup_2: "geo:lookup",
    });
  });

  await test(`${on}: a hydration through search_tools keeps the names already sent`, async () => {
    const turn = await namedTurn(
      [addsNamed("searched", "geo.lookup")],
      [
        searches("geo lookup"),
        callsTools("geo_lookup_2", "geo_lookup"),
        answer,
      ],
      { register: ["geo.lookup", "geo_lookup"], stream },
    );
    assert.deepEqual(turn.ran, ["geo.lookup", "geo_lookup"], "wrong tool ran");
    assertNamesHold(turn, {
      geo_lookup_2: "geo.lookup",
      geo_lookup: "geo_lookup",
    });
  });

  await test(`${on}: three tools that share a wire spelling keep their own names`, async () => {
    const three = ["geo.lookup", "geo:lookup", "geo lookup"];
    const turn = await namedTurn(
      [addsNamed("three", ...three)],
      [
        callsTools("geo_lookup_3"),
        callsTools("geo_lookup_2", "geo_lookup_3"),
        callsTools("geo_lookup", "geo_lookup_2", "geo_lookup_3"),
        answer,
      ],
      { register: three, stream },
    );
    assert.deepEqual(
      turn.ran,
      [
        "geo lookup",
        "geo:lookup",
        "geo lookup",
        "geo.lookup",
        "geo:lookup",
        "geo lookup",
      ],
      "wrong tool ran",
    );
    assertNamesHold(turn, {
      geo_lookup: "geo.lookup",
      geo_lookup_2: "geo:lookup",
      geo_lookup_3: "geo lookup",
    });
  });

  await test(`${on}: names cut to 64 characters keep their own wire names`, async () => {
    const own = "b".repeat(64);
    const long = "b".repeat(70);
    const longer = "b".repeat(71);
    const suffixed = (n: number): string => `${"b".repeat(62)}_${n}`;
    const turn = await namedTurn(
      [addsNamed("long", long, longer)],
      [
        callsTools(suffixed(3), own),
        callsTools(suffixed(2), suffixed(3), own),
        answer,
      ],
      { register: [own, long, longer], stream },
    );
    assert.deepEqual(
      turn.ran,
      [longer, own, long, longer, own],
      "wrong tool ran",
    );
    assertNamesHold(turn, {
      [own]: own,
      [suffixed(2)]: long,
      [suffixed(3)]: longer,
    });
  });

  await test(`${on}: a name declared once is not given to another tool later`, async () => {
    let calls = 0;
    const changes = transformLayer("changes", (_call, params) => {
      calls += 1;
      return declaring(params, calls === 1 ? "geo.lookup" : "geo:lookup");
    });
    const turn = await namedTurn(
      [changes],
      [searches("nothing"), callsTools("geo_lookup_2"), answer],
      { register: ["geo.lookup", "geo:lookup"], stream },
    );
    // A record replayed on stream() applies only to the call that made it.
    assert.deepEqual(turn.ran, ["geo:lookup"], "wrong tool ran");
    assert.ok(names(turn.bodies[0]).includes("geo_lookup"));
    assertNamesHold(turn, {
      geo_lookup: "geo.lookup",
      geo_lookup_2: "geo:lookup",
    });
  });
}

await test("generate(): merged replies of two requests do not land on a registered geo_lookup_2", async () => {
  let wraps = 0;
  const merges: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "g-merges", name: "g-merges" },
    wrapGenerate: async ({ doGenerate }) => {
      wraps += 1;
      if (wraps > 1) {
        return await doGenerate();
      }
      const first = await doGenerate();
      const second = await doGenerate();
      return { ...second, content: [...first.content, ...second.content] };
    },
  };
  let calls = 0;
  const adds = transformLayer(
    "g-merged-names",
    (_call, params) => {
      calls += 1;
      return calls <= 2
        ? declaring(params, calls === 1 ? "geo.lookup" : "geo:lookup")
        : params;
    },
    false,
  );
  const turn = await namedTurn(
    [merges, adds],
    [callsTools("geo_lookup"), callsTools("geo_lookup_3"), answer],
    { register: ["geo.lookup", "geo:lookup", "geo_lookup_2"] },
  );
  assert.deepEqual(turn.ran, ["geo.lookup", "geo:lookup"], "wrong tool ran");
  assert.deepEqual(historyNames(turn.bodies[2]), [
    "geo_lookup",
    "geo_lookup_3",
  ]);
});

// Recorded on 4b96494fe, before this mapping changed.
const SAFE_NAMES_GOLDEN = [
  '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"where am I"}],"max_tokens":16384,"tools":[{"type":"function","function":{"name":"geo_lookup","description":"The registered geo_lookup tool.","parameters":{"type":"object","properties":{}}}},{"type":"function","function":{"name":"lookup_word","description":"The lookup_word tool.","parameters":{"type":"object","properties":{"word":{"type":"string"}},"required":["word"]}}}],"tool_choice":"auto"}',
  '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"where am I"},{"role":"assistant","content":null,"tool_calls":[{"id":"n0","type":"function","function":{"name":"geo_lookup","arguments":"{}"}},{"id":"n1","type":"function","function":{"name":"lookup_word","arguments":"{}"}}]},{"role":"tool","tool_call_id":"n0","content":"ran:geo_lookup"},{"role":"tool","tool_call_id":"n1","content":"{\\"error\\":\\"Tool \'lookup_word\' is not registered.\\"}"}],"max_tokens":16384,"tools":[{"type":"function","function":{"name":"geo_lookup","description":"The registered geo_lookup tool.","parameters":{"type":"object","properties":{}}}},{"type":"function","function":{"name":"lookup_word","description":"The lookup_word tool.","parameters":{"type":"object","properties":{"word":{"type":"string"}},"required":["word"]}}}],"tool_choice":"auto"}',
];

await test("generate(): with wire-safe names, a middleware's tools send byte-identical requests and results", async () => {
  const edits = transformLayer(
    "g-safe",
    (_call, params) => declaring(params, "lookup_word"),
    false,
  );
  const turn = await namedTurn(
    [edits],
    [callsTools("geo_lookup", "lookup_word"), answer],
    {
      register: ["geo_lookup"],
      discovery: false,
      // The built-in tools stay out, so the bodies hold only what is tested.
      extra: { toolFilter: ["geo_lookup"] } as Partial<GenerateOptions>,
    },
  );
  assert.deepEqual(turn.ran, ["geo_lookup"]);
  assert.deepEqual(turn.toolsUsed, ["geo_lookup"]);
  assert.deepEqual(turn.raw, SAFE_NAMES_GOLDEN, "request bodies changed");
});

// ---------------------------------------------------------------------------
// A wrapStream that calls doStream() more than once. A side request with its
// own prompt, started after the returned one, leaves the schema resend on the
// returned one. A prompt change made for one request of the first step stays on
// the next request that leaves the prompt alone, so an edit made once (a
// redaction) is not lost.
// ---------------------------------------------------------------------------

type StreamHook = NonNullable<NeuroLinkMiddleware["wrapStream"]>;
type HookArgs = Parameters<StreamHook>[0];
type SideStream = Awaited<ReturnType<HookArgs["doStream"]>>;

const SIDE_MARK = "judge this side question";
const MAIN_MARK = "name the capital of France";

const startSide = (args: HookArgs) =>
  args.model.doStream({
    ...args.params,
    prompt: [{ role: "user", content: [{ type: "text", text: SIDE_MARK }] }],
  });

/** Reads a stream to its end; returns what it failed with, if it did. */
const drainSide = async (side: SideStream): Promise<unknown> => {
  const reader = side.stream.getReader();
  try {
    while (!(await reader.read()).done) {
      // Only the outcome matters.
    }
    return undefined;
  } catch (error) {
    return error;
  }
};

const wrapping = (id: string, wrapStream: StreamHook): NeuroLinkMiddleware => ({
  specificationVersion: "v3",
  metadata: { id, name: id },
  wrapStream,
});

const passesThrough = (id: string): NeuroLinkMiddleware =>
  wrapping(id, async (args) => args.doStream());

/**
 * Refuses every request that carries a schema format; answers the others. With
 * `toolFirst`, one without a tool result yet is answered with a tool call.
 */
async function sideTurn(
  chain: NeuroLinkMiddleware[],
  options: { schema?: boolean; toolFirst?: boolean } = {},
): Promise<{ bodies: SentBody[]; failed: boolean }> {
  const bodies: SentBody[] = [];
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      const body = JSON.parse(data) as SentBody;
      bodies.push(body);
      if (body.response_format !== undefined) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify((rejectsResponseFormat as { body: object }).body),
        );
        return;
      }
      const callTool =
        options.toolFirst === true &&
        !body.messages.some((m) => m.role === "tool");
      const delta = callTool
        ? {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "add", arguments: '{"a":2,"b":3}' },
              },
            ],
          }
        : { content: PARIS };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        [
          { index: 0, delta, finish_reason: null },
          {
            index: 0,
            delta: {},
            finish_reason: callTool ? "tool_calls" : "stop",
          },
        ]
          .map((choice) => `data: ${JSON.stringify({ choices: [choice] })}\n\n`)
          .join("") + "data: [DONE]\n\n",
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
  let failed = false;
  try {
    await bounded(
      (async () =>
        readText(
          await sdk.stream({
            input: { text: MAIN_MARK },
            provider: "openai",
            model: "gpt-4o-mini",
            disableInternalFallback: true,
            credentials: {
              openai: {
                apiKey: "mock-key",
                baseURL: `http://127.0.0.1:${port}/v1`,
              },
            },
            ...(options.schema === false ? {} : { schema: CITY }),
            tools: { add: addTool() },
            toolFilter: ["add"],
            middleware: {
              middleware: chain,
              enabledMiddleware: chain.map((m) => m.metadata.id),
            },
          } as unknown as StreamOptions),
        ))(),
    ).catch(() => {
      failed = true;
    });
    return { bodies, failed };
  } finally {
    await sdk.shutdown();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

/** Which prompt a request carried, as a label safe to print. */
const promptOf = (body: SentBody): string => {
  const sent = JSON.stringify(body.messages);
  const side = sent.includes(SIDE_MARK);
  const main = sent.includes(MAIN_MARK);
  return side && main ? "both" : side ? "side" : main ? "main" : "neither";
};

const formatOf = (body: SentBody): string =>
  body.response_format === undefined ? "words" : "format";

const SIDE_SHAPES: Record<string, StreamHook> = {
  "side last, unread": async (args) => {
    const main = await args.doStream();
    await startSide(args);
    return main;
  },
  "side last, read beside": async (args) => {
    const main = await args.doStream();
    void drainSide(await startSide(args));
    return main;
  },
  "side last, cancelled": async (args) => {
    const main = await args.doStream();
    await (await startSide(args)).stream.cancel();
    return main;
  },
};

const SIDE_CHAINS: Record<
  string,
  (side: NeuroLinkMiddleware) => NeuroLinkMiddleware[]
> = {
  alone: (side) => [side],
  "outside another layer": (side) => [side, passesThrough("s-side-inner")],
  "inside another layer": (side) => [passesThrough("s-side-outer"), side],
};

for (const [shape, hook] of Object.entries(SIDE_SHAPES)) {
  for (const [place, chainOf] of Object.entries(SIDE_CHAINS)) {
    await test(`stream({ schema }) side request (${shape}, ${place}): the refused main request is the one repeated`, async () => {
      const { bodies, failed } = await sideTurn(
        chainOf(wrapping("s-side", hook)),
      );
      assert.equal(failed, false, "the turn failed");
      assert.deepEqual(
        bodies
          .filter((b) => promptOf(b) !== "side")
          .map((b) => `${promptOf(b)} ${formatOf(b)}`),
        ["main format", "main words"],
        "requests that are not the side one",
      );
    });
  }
}

const REDACTED = "name the capital of [redacted]";

const redact = (
  prompt: HookArgs["params"]["prompt"],
): HookArgs["params"]["prompt"] =>
  JSON.parse(
    JSON.stringify(prompt).replaceAll(MAIN_MARK, REDACTED),
  ) as HookArgs["params"]["prompt"];

/** Redacts on its first call only; every later call hands the params back. */
const redactsOnce = (optedIn = false): NeuroLinkMiddleware => {
  let calls = 0;
  return {
    specificationVersion: "v3",
    metadata: {
      id: "s-redacts-once",
      name: "s-redacts-once",
      ...(optedIn ? { schemaResend: "replay-transform" as const } : {}),
    },
    transformParams: async ({ params }) =>
      ++calls === 1 ? { ...params, prompt: redact(params.prompt) } : params,
  };
};

/** Reads one request of the hook's to its end, then returns a second. */
const asksAgain = wrapping("s-calls-twice", async (args) => {
  await drainSide(await args.doStream());
  return args.doStream();
});

/** Sends an edited prompt through `model`, then returns the hook's request. */
const editsForModel = wrapping("s-edits-for-model", async (args) => {
  await drainSide(
    await args.model.doStream({
      ...args.params,
      prompt: redact(args.params.prompt),
    }),
  );
  return args.doStream();
});

const redactedOrNot = (body: SentBody): string => {
  const sent = JSON.stringify(body.messages);
  const result = body.messages.some((m) => m.role === "tool") ? " tool" : "";
  const redacted = sent.includes(REDACTED);
  const original = sent.includes(MAIN_MARK);
  // A prompt holding both the edited and the original text is not redacted.
  const kind =
    redacted && original
      ? "mixed"
      : redacted
        ? "redacted"
        : original
          ? "unredacted"
          : "neither";
  return `${kind} ${formatOf(body)}${result}`;
};

const CARRIED: Array<{
  name: string;
  chain: () => NeuroLinkMiddleware[];
  options: { schema?: boolean; toolFirst?: boolean };
  sent: string[];
}> = [
  {
    name: "a first-call-only edit is on the second doStream()",
    chain: () => [asksAgain, redactsOnce()],
    options: { schema: false },
    sent: ["redacted words", "redacted words"],
  },
  {
    name: "a first-call-only edit is on the step after a tool call",
    chain: () => [asksAgain, redactsOnce()],
    options: { schema: false, toolFirst: true },
    sent: [
      "redacted words",
      "redacted words",
      "redacted words tool",
      "redacted words tool",
    ],
  },
  {
    name: "a first-call-only edit is on the schema resend",
    chain: () => [asksAgain, redactsOnce()],
    options: {},
    sent: [
      "redacted format",
      "redacted format",
      "redacted words",
      "redacted words",
    ],
  },
  {
    name: "a first-call-only edit of an opted-in layer is on the schema resend",
    chain: () => [asksAgain, redactsOnce(true)],
    options: {},
    sent: [
      "redacted format",
      "redacted format",
      "redacted words",
      "redacted words",
    ],
  },
  {
    name: "an edit sent through model.doStream() is on the hook's request",
    chain: () => [editsForModel],
    options: { schema: false },
    sent: ["redacted words", "redacted words"],
  },
];

for (const { name, chain, options, sent } of CARRIED) {
  await test(`stream() first step: ${name}`, async () => {
    const { bodies, failed } = await sideTurn(chain(), options);
    assert.equal(failed, false, "the turn failed");
    assert.deepEqual(bodies.map(redactedOrNot), sent, "requests sent");
  });
}

// Which request to repeat is read from the error that reached the turn. A side
// request's refusal that the middleware lets out is that error.
await test("stream({ schema }) side request whose refusal the middleware lets out: the side request is the one repeated", async () => {
  const lets = wrapping("s-side-escapes", async (args) => {
    const error = await drainSide(await startSide(args));
    if (error !== undefined) {
      throw error;
    }
    return args.doStream();
  });
  const { bodies, failed } = await sideTurn([lets]);
  assert.equal(failed, false, "the turn failed");
  assert.deepEqual(
    bodies.slice(0, 2).map((b) => `${promptOf(b)} ${formatOf(b)}`),
    ["side format", "side words"],
    "the refused request and its resend",
  );
});

await runSuite();
