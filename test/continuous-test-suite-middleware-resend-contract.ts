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
 * The recorder itself has no public surface yet and is covered by
 * continuous-test-suite-middleware-replay-recorder.ts.
 *
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-middleware-resend-contract.ts
 */

import assert from "node:assert/strict";
import type {
  GenerateOptions,
  NeuroLinkMiddleware,
  StreamOptions,
  StreamResult,
} from "../src/lib/types/index.js";
import { defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  mockOpenAICredentials,
  startMockChatServer,
  type MockChatServer,
} from "./helpers/mockChatServer.js";
import { MiddlewareFactory, NeuroLink } from "../dist/index.js";

assertDistFresh();

process.env.NEUROLINK_SKIP_MCP = "true";

const { test, runSuite } = defineSuite("Middleware resend contract", {
  offline: true,
});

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

await runSuite();
