#!/usr/bin/env tsx
import "dotenv/config";

/**
 * Middleware resend contract, step 1: the recorder.
 *
 * Determinism exception to the end-to-end rule (neurolink/e2e-tests-only).
 * The record is reachable only through the internal
 * `getMiddlewareReplayRecords`, which no package entry point exports, and no
 * call that a live provider can be made to answer shows what a layer's
 * `transformParams` changed. What is asserted is a fixed table of inputs and
 * outputs (a removed tool, a replaced tool, a set choice, a cleared sampling
 * field, an empty stop list, duplicate names) against the exact record, which
 * a model call cannot present on demand. Every import below comes from `src/`;
 * nothing comes from `dist/`, so there is one module graph and the logger spy
 * watches the logger the code under test uses. One case also bundles the same
 * source file with esbuild under the browser build's `node:util` and
 * `async_hooks` shims, because the equality the recorder uses must hold in the
 * browser bundle too; that bundled copy is used only inside that case.
 *
 * The end-to-end half (registration, byte-identical bodies, and the replay on
 * generate()'s schema resend) lives in
 * continuous-test-suite-middleware-resend-contract.ts.
 *
 * Run: pnpm exec tsx test/continuous-test-suite-middleware-replay-recorder.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  MiddlewareReplayRecord,
  NeuroLinkMiddleware,
} from "../src/lib/types/index.js";
import {
  getMiddlewareReplayRecords,
  runWithMiddlewareReplay,
  wrapLanguageModel,
} from "../src/lib/middleware/wrapLanguageModel.js";
import { logger } from "../src/lib/utils/logger.js";
import { defineSuite } from "./helpers/harness.js";

const { test, runSuite } = defineSuite("Middleware replay recorder", {
  offline: true,
});

type Tool = NonNullable<LanguageModelV3CallOptions["tools"]>[number];

const tool = (name: string, description = name): Tool => ({
  type: "function",
  name,
  description,
  inputSchema: { type: "object", properties: {} },
});

const BASE: LanguageModelV3CallOptions = {
  prompt: [{ role: "user", content: "hi" }],
  temperature: 0.7,
  tools: [tool("a"), tool("b"), tool("c")],
};

/** A model that records the params it was given and then rejects. */
const failingModel = (
  seen: LanguageModelV3CallOptions[],
  error: unknown,
): LanguageModelV3 => ({
  specificationVersion: "v3",
  provider: "fake",
  modelId: "fake-model",
  supportedUrls: {},
  doGenerate: async (params) => {
    seen.push(params);
    throw error;
  },
  doStream: async (params) => {
    seen.push(params);
    throw error;
  },
});

const optedIn = (
  id: string,
  transform: (p: LanguageModelV3CallOptions) => LanguageModelV3CallOptions,
): NeuroLinkMiddleware => ({
  specificationVersion: "v3",
  metadata: { id, name: id, schemaResend: "replay-transform" },
  transformParams: async ({ params }) => transform(params),
});

async function failWith(
  middleware: NeuroLinkMiddleware[],
  params: LanguageModelV3CallOptions = BASE,
  kind: "generate" | "stream" = "generate",
): Promise<{
  error: unknown;
  seen: LanguageModelV3CallOptions[];
}> {
  const seen: LanguageModelV3CallOptions[] = [];
  const error = new Error("rejected");
  const model = wrapLanguageModel({
    model: failingModel(seen, error),
    middleware,
  });
  try {
    if (kind === "generate") {
      await model.doGenerate(params);
    } else {
      await model.doStream(params);
    }
  } catch (caught) {
    assert.equal(caught, error, "the original error must escape unchanged");
    return { error: caught, seen };
  }
  throw new Error("the call was expected to reject");
}

const recordOf = (error: unknown, id: string): MiddlewareReplayRecord => {
  const record = getMiddlewareReplayRecords(error)?.get(id);
  assert.ok(record, `no record for layer ${id}`);
  return record;
};

for (const kind of ["generate", "stream"] as const) {
  await test(`${kind}: removing, replacing, setting a choice and clearing temperature is recorded`, async () => {
    const replacement = tool("b", "changed");
    const added = tool("d");
    const { error, seen } = await failWith(
      [
        optedIn("edit", (p) => {
          const { temperature: _dropped, ...rest } = p;
          return {
            ...rest,
            tools: [tool("a"), replacement, tool("c"), added].filter(
              (t) => t.name !== "c",
            ),
            toolChoice: { type: "tool", toolName: "a" },
          };
        }),
      ],
      BASE,
      kind,
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0].temperature, undefined, "the edit must still apply");
    assert.deepEqual(recordOf(error, "edit"), {
      layerId: "edit",
      tools: { added: [added], removed: ["c"], replaced: [replacement] },
      toolChoice: { kind: "set", value: { type: "tool", toolName: "a" } },
      sampling: { temperature: { kind: "cleared" } },
    });
  });
}

await test("a cleared tool choice, set sampling and an empty stop list are recorded", async () => {
  const input: LanguageModelV3CallOptions = {
    ...BASE,
    toolChoice: { type: "auto" },
    stopSequences: ["x"],
    topP: 0.5,
  };
  const { error } = await failWith(
    [
      optedIn("edit", (p) => {
        const { toolChoice: _choice, ...rest } = p;
        return {
          ...rest,
          stopSequences: [],
          topP: 0.9,
          seed: 7,
          maxOutputTokens: 100,
          presencePenalty: 0.1,
          frequencyPenalty: 0.2,
        };
      }),
    ],
    input,
  );
  const record = recordOf(error, "edit");
  assert.deepEqual(record.toolChoice, { kind: "cleared" });
  assert.deepEqual(record.sampling, {
    stopSequences: { kind: "set", value: [] },
    topP: { kind: "set", value: 0.9 },
    seed: { kind: "set", value: 7 },
    maxOutputTokens: { kind: "set", value: 100 },
    presencePenalty: { kind: "set", value: 0.1 },
    frequencyPenalty: { kind: "set", value: 0.2 },
  });
});

await test("an empty stop list set on a call that had none counts", async () => {
  const { error } = await failWith([
    optedIn("edit", (p) => ({ ...p, stopSequences: [] })),
  ]);
  assert.deepEqual(recordOf(error, "edit").sampling, {
    stopSequences: { kind: "set", value: [] },
  });
});

await test("equal values and tool reorders are not changes", async () => {
  const { error } = await failWith([
    optedIn("same", (p) => ({
      ...p,
      temperature: 0.7,
      stopSequences: undefined,
      tools: [tool("c"), tool("a"), tool("b")],
    })),
  ]);
  assert.deepEqual(recordOf(error, "same"), {
    layerId: "same",
    tools: { added: [], removed: [], replaced: [] },
    sampling: {},
  });
});

await test("duplicate tool names in the output give no record and a warning", async () => {
  const warnings: unknown[][] = [];
  const original = logger.warn;
  logger.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    const { error } = await failWith([
      optedIn("fine", (p) => ({ ...p, temperature: 0.1 })),
      optedIn("dup", (p) => ({ ...p, tools: [tool("a"), tool("a", "again")] })),
    ]);
    assert.equal(getMiddlewareReplayRecords(error)?.get("dup"), undefined);
    assert.ok(
      getMiddlewareReplayRecords(error)?.get("fine"),
      "another layer keeps its record",
    );
  } finally {
    logger.warn = original;
  }
  assert.ok(
    warnings.some((args) => args.map(String).join(" ").includes("dup")),
    "expected a warning naming the layer",
  );
});

await test("a layer that did not opt in leaves no record and sees its params untouched", async () => {
  const { error, seen } = await failWith([
    {
      specificationVersion: "v3",
      metadata: { id: "plain", name: "plain" },
      transformParams: async ({ params }) => ({ ...params, temperature: 0 }),
    } satisfies NeuroLinkMiddleware,
  ]);
  assert.equal(getMiddlewareReplayRecords(error), undefined);
  assert.equal(seen[0].temperature, 0);
});

await test("each layer is compared with its own input, in chain order", async () => {
  const { error } = await failWith([
    optedIn("first", (p) => ({ ...p, temperature: 0.1 })),
    optedIn("second", (p) => ({ ...p, temperature: 0.1, topP: 0.4 })),
  ]);
  assert.deepEqual(recordOf(error, "first").sampling, {
    temperature: { kind: "set", value: 0.1 },
  });
  assert.deepEqual(
    recordOf(error, "second").sampling,
    { topP: { kind: "set", value: 0.4 } },
    "the second layer's input already carried the first layer's temperature",
  );
});

await test("the record belongs to the call whose error escaped", async () => {
  const errors = [new Error("first"), new Error("second")];
  let call = 0;
  const model: LanguageModelV3 = {
    ...failingModel([], errors[0]),
    doGenerate: async () => {
      throw errors[call++];
    },
  };
  let n = 0;
  const retrier: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "retrier", name: "retrier" },
    wrapGenerate: async ({ doGenerate }) => {
      try {
        return await doGenerate();
      } catch {
        return await doGenerate();
      }
    },
  };
  // The retrier is the outer layer, so each retry runs the edit again.
  const chain: NeuroLinkMiddleware[] = [
    retrier,
    optedIn("edit", (p) => ({ ...p, temperature: ++n / 10 })),
  ];
  const wrapped = wrapLanguageModel({ model, middleware: chain });
  await assert.rejects(
    async () => await wrapped.doGenerate(BASE),
    (caught) => {
      assert.equal(caught, errors[1]);
      return true;
    },
  );
  assert.deepEqual(recordOf(errors[0], "edit").sampling, {
    temperature: { kind: "set", value: 0.1 },
  });
  assert.deepEqual(recordOf(errors[1], "edit").sampling, {
    temperature: { kind: "set", value: 0.2 },
  });
});

await test("non-object rejections and unknown errors are tolerated", async () => {
  assert.equal(getMiddlewareReplayRecords("nope"), undefined);
  assert.equal(getMiddlewareReplayRecords(undefined), undefined);
  assert.equal(getMiddlewareReplayRecords(new Error("fresh")), undefined);
  const model = wrapLanguageModel({
    model: {
      ...failingModel([], "x"),
      doGenerate: async () => {
        throw "plain string";
      },
    },
    middleware: [optedIn("edit", (p) => ({ ...p, temperature: 0.2 }))],
  });
  await assert.rejects(
    async () => await model.doGenerate(BASE),
    (caught) => {
      assert.equal(caught, "plain string");
      return true;
    },
  );
});

/**
 * wrapLanguageModel as scripts/build-browser.mjs bundles it: `node:util` is
 * replaced by that script's own `isDeepStrictEqual` shim line, read from the
 * script so the test follows the shim if it changes. The logger is stubbed;
 * nothing here asserts on it.
 */
type RecorderModule = {
  wrapLanguageModel: typeof wrapLanguageModel;
  getMiddlewareReplayRecords: typeof getMiddlewareReplayRecords;
  runWithMiddlewareReplay: typeof runWithMiddlewareReplay;
};
const browserBuildOfRecorder = async (): Promise<RecorderModule> => {
  const script = readFileSync(
    fileURLToPath(new URL("../scripts/build-browser.mjs", import.meta.url)),
    "utf8",
  );
  const shim = /^export const isDeepStrictEqual = .*$/m.exec(script)?.[0];
  assert.ok(shim, "the browser build no longer shims isDeepStrictEqual");
  const asyncHooksShim = /^export const AsyncLocalStorage = .*$/m.exec(
    script,
  )?.[0];
  assert.ok(
    asyncHooksShim,
    "the browser build no longer shims AsyncLocalStorage",
  );
  const result = await build({
    entryPoints: [
      fileURLToPath(
        new URL("../src/lib/middleware/wrapLanguageModel.ts", import.meta.url),
      ),
    ],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    logLevel: "silent",
    plugins: [
      {
        name: "browser-build-stubs",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^(node:)?util$/ }, () => ({
            path: "util",
            namespace: "browser-shim",
          }));
          pluginBuild.onResolve({ filter: /^(node:)?async_hooks$/ }, () => ({
            path: "async_hooks",
            namespace: "browser-shim",
          }));
          pluginBuild.onResolve({ filter: /\/utils\/logger\.js$/ }, () => ({
            path: "logger",
            namespace: "browser-shim",
          }));
          pluginBuild.onLoad(
            { filter: /.*/, namespace: "browser-shim" },
            (args) => ({
              contents:
                args.path === "util"
                  ? shim
                  : args.path === "async_hooks"
                    ? asyncHooksShim
                    : "const noop = () => {};\nexport const logger = { warn: noop, debug: noop, info: noop, error: noop, always: noop, shouldLog: () => false };",
              loader: "js",
            }),
          );
        },
      },
    ],
  });
  const code = result.outputFiles[0].text;
  const loaded: RecorderModule = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );
  return loaded;
};

await test("key order is not a change, in the browser build too", async () => {
  const reordered = (p: LanguageModelV3CallOptions) => ({
    ...p,
    toolChoice: { toolName: "a", type: "tool" as const },
    tools: (p.tools ?? []).map((t) =>
      t.type === "function"
        ? {
            inputSchema: { properties: {}, type: "object" as const },
            description: t.description,
            name: t.name,
            type: t.type,
          }
        : t,
    ),
  });
  const input: LanguageModelV3CallOptions = {
    ...BASE,
    toolChoice: { type: "tool", toolName: "a" },
  };
  for (const [label, recorder] of [
    ["node", { wrapLanguageModel, getMiddlewareReplayRecords }],
    ["browser", await browserBuildOfRecorder()],
  ] as const) {
    const error = new Error(`rejected (${label})`);
    const model = recorder.wrapLanguageModel({
      model: failingModel([], error),
      middleware: [optedIn("order", reordered)],
    });
    await assert.rejects(async () => await model.doGenerate(input));
    assert.deepEqual(
      recorder.getMiddlewareReplayRecords(error)?.get("order"),
      {
        layerId: "order",
        tools: { added: [], removed: [], replaced: [] },
        sampling: {},
      },
      `${label}: a reordered tool or tool choice was recorded as a change`,
    );
  }
});

await test("a record keeps what its layer set, whatever an inner layer later mutates", async () => {
  const { error, seen } = await failWith([
    optedIn("outer", (p) => ({
      ...p,
      stopSequences: ["outer"],
      toolChoice: { type: "tool", toolName: "a" },
      tools: [...(p.tools ?? []), tool("d")],
    })),
    {
      specificationVersion: "v3",
      metadata: { id: "mutator", name: "mutator" },
      transformParams: async ({ params }) => {
        params.stopSequences?.push("inner");
        if (params.toolChoice?.type === "tool") {
          params.toolChoice.toolName = "b";
        }
        for (const t of params.tools ?? []) {
          if (t.type === "function" && t.name === "d") {
            t.description = "mutated";
          }
        }
        return params;
      },
    } satisfies NeuroLinkMiddleware,
  ]);
  assert.deepEqual(seen[0].stopSequences, ["outer", "inner"]);
  assert.deepEqual(recordOf(error, "outer"), {
    layerId: "outer",
    tools: { added: [tool("d")], removed: [], replaced: [] },
    toolChoice: { kind: "set", value: { type: "tool", toolName: "a" } },
    sampling: { stopSequences: { kind: "set", value: ["outer"] } },
  });
});

await test("a retained error rethrown by a later call reports only that call's layers", async () => {
  const retained = new Error("retained");
  const model = failingModel([], retained);
  const a = optedIn("A", (p) => ({ ...p, temperature: 0.1 }));
  const b = optedIn("B", (p) => ({ ...p, topP: 0.3 }));
  const layers = () =>
    [...(getMiddlewareReplayRecords(retained)?.keys() ?? [])].sort();

  await assert.rejects(
    async () =>
      await wrapLanguageModel({ model, middleware: [a, b] }).doGenerate(BASE),
  );
  assert.deepEqual(layers(), ["A", "B"]);

  await assert.rejects(
    async () =>
      await wrapLanguageModel({ model, middleware: [a] }).doGenerate(BASE),
  );
  assert.deepEqual(layers(), ["A"], "B did not run in the second call");

  const plain: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: { id: "plain", name: "plain" },
    transformParams: async ({ params }) => params,
  };
  await assert.rejects(
    async () =>
      await wrapLanguageModel({ model, middleware: [plain] }).doStream(BASE),
  );
  assert.deepEqual(layers(), [], "no opted-in layer ran in the third call");
});

await test("an in-place transform is recorded and still sent", async () => {
  const input = structuredClone({ ...BASE, toolChoice: { type: "auto" } });
  const { error, seen } = await failWith(
    [
      optedIn("inplace", (p) => {
        p.temperature = 0;
        const tools = p.tools ?? [];
        tools.splice(
          tools.findIndex((t) => t.name === "b"),
          1,
        );
        tools.push(tool("d"));
        p.toolChoice = { type: "required" };
        p.stopSequences = ["s"];
        return p;
      }),
    ],
    input as LanguageModelV3CallOptions,
  );
  assert.equal(seen[0], input, "the edited object itself is sent");
  assert.equal(seen[0].temperature, 0);
  assert.deepEqual(recordOf(error, "inplace"), {
    layerId: "inplace",
    tools: { added: [tool("d")], removed: ["b"], replaced: [] },
    toolChoice: { kind: "set", value: { type: "required" } },
    sampling: {
      temperature: { kind: "set", value: 0 },
      stopSequences: { kind: "set", value: ["s"] },
    },
  });
});

const GUIDE = readFileSync(
  fileURLToPath(new URL("../docs/custom-middleware-guide.md", import.meta.url)),
  "utf8",
);

await test("an opted-in layer that edits fields the replay cannot carry is warned about", async () => {
  const warnings: string[] = [];
  const original = logger.warn;
  logger.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const { error } = await failWith([
      optedIn("timeout-edit", (p) => ({
        ...p,
        temperature: 0.1,
        providerOptions: { neurolink: { timeoutMs: 5 } },
      })),
      optedIn("sampling-only", (p) => ({ ...p, topP: 0.5 })),
    ]);
    assert.ok(
      getMiddlewareReplayRecords(error)?.get("timeout-edit"),
      "the layer keeps its record for what can be replayed",
    );
  } finally {
    logger.warn = original;
  }
  const named = warnings.filter((w) => w.includes("timeout-edit"));
  assert.equal(named.length, 1, "expected one warning naming the layer");
  assert.match(
    named[0] ?? "",
    /providerOptions/,
    "the warning names the field",
  );
  assert.ok(
    !warnings.some((w) => w.includes("sampling-only")),
    "a layer that edits only replayable fields is not warned about",
  );
  assert.match(
    GUIDE,
    /providerOptions[^\n]*headers[^\n]*abortSignal[^\n]*responseFormat[^\n]*do not survive the resend/,
    "the guide says those edits do not survive the resend",
  );
});

await test("the browser build runs an opted-in layer again instead of replaying", async () => {
  const browser = await browserBuildOfRecorder();
  let calls = 0;
  const layer: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: {
      id: "browser-layer",
      name: "b",
      schemaResend: "replay-transform",
    },
    transformParams: async ({ params }) => {
      calls += 1;
      return { ...params, temperature: 0.4 };
    },
  };
  const seen: LanguageModelV3CallOptions[] = [];
  const base: LanguageModelV3 = {
    ...failingModel(seen, new Error("unused")),
    doGenerate: async (params) => {
      seen.push(params);
      return {
        content: [],
        finishReason: "stop",
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
        warnings: [],
      } as never;
    },
  };
  const model = browser.wrapLanguageModel({ model: base, middleware: [layer] });
  const records = new Map<string, MiddlewareReplayRecord>([
    [
      "browser-layer",
      {
        layerId: "browser-layer",
        tools: { added: [], removed: [], replaced: [] },
        sampling: { temperature: { kind: "set", value: 0.9 } },
      },
    ],
  ]);
  await browser.runWithMiddlewareReplay(base, records, () =>
    model.doGenerate(BASE),
  );
  assert.equal(calls, 1, "transformParams must run in the browser build");
  assert.equal(seen[0]?.temperature, 0.4, "the layer's own edit was sent");
  assert.match(
    GUIDE,
    /Node only; in the browser build the layer runs again on the resend, as before/,
    "the guide states the browser limit",
  );
});

await test("the guide and the JSDoc name duplicate input names as well as duplicate output", async () => {
  const jsdoc = readFileSync(
    fileURLToPath(new URL("../src/lib/types/middleware.ts", import.meta.url)),
    "utf8",
  );
  for (const [label, text] of [
    ["guide", GUIDE],
    ["JSDoc", jsdoc],
  ] as const) {
    assert.match(
      text,
      /duplicate (tool )?names in (its|the layer's) input or (its )?output/,
      `${label}: duplicate input names are not documented`,
    );
  }
});

await test("a shared-node providerOptions graph is classified in linear time and still recorded", async () => {
  // Depth 22 with shared children: 23 distinct objects, 2^22 paths.
  type Node = { left?: Node; right?: Node; leaf?: number };
  let node: Node = { leaf: 1 };
  for (let depth = 0; depth < 22; depth++) {
    node = { left: node, right: node };
  }
  const started = performance.now();
  const { error } = await failWith([
    {
      specificationVersion: "v3",
      metadata: { id: "telemetry", name: "telemetry" },
      transformParams: async ({ params }) => ({
        ...params,
        providerOptions: { telemetry: node },
      }),
    },
    optedIn("dag-cooler", (p) => ({ ...p, temperature: 0.2 })),
  ]);
  const elapsed = performance.now() - started;
  assert.deepEqual(recordOf(error, "dag-cooler").sampling, {
    temperature: { kind: "set", value: 0.2 },
  });
  assert.ok(elapsed < 200, `the opted-in call took ${Math.round(elapsed)} ms`);
});

await test("the unreplayed-fields warning is logged once per layer", async () => {
  const warnings: string[] = [];
  const original = logger.warn;
  logger.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    for (let call = 0; call < 2; call++) {
      await failWith([
        optedIn("timeout-twice", (p) => ({
          ...p,
          providerOptions: { neurolink: { timeoutMs: 7 } },
        })),
      ]);
    }
  } finally {
    logger.warn = original;
  }
  const named = warnings.filter((w) => w.includes("timeout-twice"));
  assert.equal(named.length, 1, "expected one warning for two calls");
  assert.match(named[0] ?? "", /not carried to a schema resend/);
});

await test("a throwing getter in toolChoice drops the record or the replay and runs the layer normally", async () => {
  const hostile = () =>
    Object.defineProperty({ type: "tool" }, "toolName", {
      enumerable: true,
      get() {
        throw new Error("getter refused");
      },
    }) as LanguageModelV3CallOptions["toolChoice"];
  let calls = 0;
  const layer: NeuroLinkMiddleware = {
    specificationVersion: "v3",
    metadata: {
      id: "getter-layer",
      name: "g",
      schemaResend: "replay-transform",
    },
    transformParams: async ({ params }) => {
      calls += 1;
      return { ...params, toolChoice: { type: "auto" }, temperature: 0.3 };
    },
  };
  // Recording: the call succeeds, keeps no record, and sends the layer's edit.
  const seen: LanguageModelV3CallOptions[] = [];
  const error = new Error("rejected after the send");
  const model = wrapLanguageModel({
    model: failingModel(seen, error),
    middleware: [layer],
  });
  await assert.rejects(
    async () => await model.doGenerate({ ...BASE, toolChoice: hostile() }),
    (caught: unknown) => caught === error,
    "the getter must not replace the provider's error",
  );
  assert.equal(seen[0]?.temperature, 0.3, "the layer's edit was sent");
  assert.equal(
    getMiddlewareReplayRecords(error)?.get("getter-layer"),
    undefined,
    "no record for a layer whose input could not be compared",
  );
  // Replay: a record cannot be applied to such an input; the layer runs.
  const base = failingModel([], new Error("replayed"));
  const wrapped = wrapLanguageModel({ model: base, middleware: [layer] });
  const records = new Map<string, MiddlewareReplayRecord>([
    [
      "getter-layer",
      {
        layerId: "getter-layer",
        tools: { added: [], removed: [], replaced: [] },
        toolChoice: { kind: "set", value: { type: "required" } },
        sampling: {},
      },
    ],
  ]);
  calls = 0;
  await assert.rejects(
    async () =>
      await runWithMiddlewareReplay(base, records, () =>
        wrapped.doGenerate({ ...BASE, toolChoice: hostile() }),
      ),
    /replayed/,
  );
  assert.equal(calls, 1, "the layer must run normally");
});

await runSuite();
