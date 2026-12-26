#!/usr/bin/env tsx
import "dotenv/config";

/**
 * Continuous Test Suite — browser bundle
 *
 * `dist/browser/neurolink.min.js` (the `@juspay/neurolink/browser` subpath)
 * had no test at all until the Vercel AI SDK removal replaced its provider
 * factories with native ones. The smoke written then lived in a scratch
 * directory and was never committed, so the bundle was back to zero coverage
 * the moment that session ended. This is that smoke, committed and wired in.
 *
 * It proves the bundle loads in Node, that the six factory exports the SDK
 * used to supply are still present and callable, that each factory hands back
 * a V3-shaped model handle synchronously, and that NeuroLink itself is still
 * exported. It also drives generate() and stream() through that bundled
 * NeuroLink constructor against a loopback HTTP server. No live credentials.
 * This is a Node smoke of the browser artifact, not a browser-engine test.
 *
 * Run: pnpm run build && npx tsx test/continuous-test-suite-browser-bundle.ts
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z as z3 } from "zod/v3";
import type { AIProviderFactory, NeuroLink } from "../dist/index.js";
import { defineSuite, runCommand } from "./helpers/harness.js";
import {
  startMockChatServer,
  startScriptedChatServer,
  chatCompletion,
  mockOpenAICredentials,
} from "./helpers/mockChatServer.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh();

// assertDistFresh only proves dist/index.js is present and newer than src/.
// This suite's whole subject is the browser artifact, which build:browser
// emits separately — so say precisely which build is missing.
const bundlePath = fileURLToPath(
  new URL("../dist/browser/neurolink.min.js", import.meta.url),
);
if (!existsSync(bundlePath)) {
  throw new Error(
    "dist/browser/neurolink.min.js is missing — this suite tests the browser " +
      "bundle specifically. Run `pnpm run build` first (it runs build:browser).",
  );
}

const { test, runSuite } = defineSuite("Browser bundle", { offline: true });

// Resolve at runtime: TypeScript must check the test, not re-check generated
// minified JavaScript as source through allowJs/checkJs.
const bundleURL = new URL("../dist/browser/neurolink.min.js", import.meta.url);
const bundle: Record<string, unknown> = await import(bundleURL.href);

const FACTORY_EXPORTS = [
  "createAnthropic",
  "anthropic",
  "createOpenAI",
  "openai",
  "createMistral",
  "mistral",
];

type Factory = (
  options: Record<string, unknown>,
) => (modelId: string) => Record<string, unknown>;

await test("every provider factory is exported and callable", async () => {
  const missing = FACTORY_EXPORTS.filter(
    (name) => typeof bundle[name] !== "function",
  );
  if (missing.length > 0) {
    throw new Error(`not exported as a function: ${missing.join(", ")}`);
  }
});

await test("each factory returns a V3-shaped model handle synchronously", async () => {
  const cases: Array<[string, string]> = [
    ["createAnthropic", "claude-sonnet-4-5"],
    ["createOpenAI", "gpt-4o-mini"],
    ["createMistral", "mistral-small-latest"],
  ];
  const problems: string[] = [];
  for (const [factory, modelId] of cases) {
    const make = bundle[factory] as Factory;
    const alias = factory.slice("create".length).toLowerCase();
    const direct = bundle[alias] as (id: string) => Record<string, unknown>;
    const handle = direct(modelId);
    assert.equal(handle.modelId, modelId, "direct export model ID mismatch");
    assert.equal(
      handle.specificationVersion,
      "v3",
      "direct export version mismatch",
    );
    assert.equal(
      typeof handle.doGenerate,
      "function",
      "direct export generation missing",
    );
    assert.equal(
      typeof handle.doStream,
      "function",
      "direct export streaming missing",
    );
    const model = make({})(modelId);
    if (model.specificationVersion !== "v3") {
      problems.push(`${factory}: specificationVersion`);
    }
    if (typeof model.doGenerate !== "function") {
      problems.push(`${factory}: doGenerate`);
    }
    if (typeof model.doStream !== "function") {
      problems.push(`${factory}: doStream`);
    }
    if (model.modelId !== modelId) {
      problems.push(`${factory}: modelId`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`model handle shape mismatch — ${problems.join("; ")}`);
  }
});

await test("NeuroLink is exported from the bundle", async () => {
  if (typeof bundle.NeuroLink !== "function") {
    throw new Error("NeuroLink is not exported as a constructor");
  }
});

for (const mode of ["generate", "stream"] as const) {
  await test(`bundled NeuroLink ${mode} reaches the wire and returns content`, async () => {
    assert.equal(
      typeof bundle.NeuroLink,
      "function",
      "bundle constructor missing",
    );
    const BundledNeuroLink = bundle.NeuroLink as typeof NeuroLink;
    const server = await startMockChatServer();
    const sdk = new BundledNeuroLink();
    try {
      const options = {
        input: { text: "BROWSER_WIRE_MARKER" },
        provider: "openai" as const,
        model: "gpt-4o-mini",
        disableTools: true,
        disableInternalFallback: true,
        credentials: mockOpenAICredentials(server),
        timeout: 10000,
      };
      let content = "";
      if (mode === "generate") {
        content = (await sdk.generate(options)).content;
      } else {
        const result = await sdk.stream(options);
        for await (const chunk of result.stream) {
          if ("content" in chunk && typeof chunk.content === "string") {
            content += chunk.content;
          }
        }
      }
      assert.equal(
        server.getAllRequestBodies().length,
        1,
        "unexpected request count",
      );
      const body: Record<string, unknown> = JSON.parse(
        server.getLastRequestBody() ?? "{}",
      );
      assert.equal(
        body.stream === true,
        mode === "stream",
        "wrong wire streaming mode",
      );
      assert.equal(body.model, "gpt-4o-mini", "wrong wire model");
      assert.ok(
        JSON.stringify(body.messages).includes("BROWSER_WIRE_MARKER"),
        "wire prompt missing",
      );
      assert.equal(content, "mock reply", "bundled response not delivered");
    } finally {
      await sdk.shutdown();
      await server.close();
    }
  });
}

/**
 * The browser artifact's `module` stub answers every `require()` with `{}`
 * for anything except `zod-to-json-schema`/`json-schema-to-zod` (see
 * scripts/build-browser.mjs). Zod 3 schemas — the fallback path in
 * schemaConversion.ts, since Zod 4's native `z.toJSONSchema` only recognises
 * its own internal `_zod` marker — are the one input shape that actually
 * exercises `require("zod-to-json-schema")` at runtime. A Zod 4 schema
 * (what the rest of this suite uses) never reaches that code path and so
 * cannot tell the two stub shapes apart.
 *
 * Extracts a narrow, typed shape out of a wire request body without `any`.
 */
type WireBody = {
  messages?: Array<{ role?: string }>;
  response_format?: {
    json_schema?: { schema?: { properties?: Record<string, unknown> } };
  };
  tools?: Array<{
    function?: {
      name?: string;
      parameters?: { properties?: Record<string, unknown> };
    };
  }>;
};

function parseWireBody(raw: string): WireBody | undefined {
  try {
    return JSON.parse(raw) as WireBody;
  } catch {
    return undefined;
  }
}

for (const mode of ["generate", "stream"] as const) {
  await test(`bundled ${mode}({ schema }) fills a Zod 3 schema's properties over the wire`, async () => {
    const BundledNeuroLink = bundle.NeuroLink as typeof NeuroLink;
    // Scripted, schema-valid content: a fixed non-JSON "mock reply" would
    // fail structured-output parsing and could trigger a retry, which would
    // make the request count part of this test's evidence instead of an
    // incidental detail. One scripted reply is repeated for any further
    // request, so a retry (if one still happens) sees the same valid body.
    const server = await startScriptedChatServer([
      chatCompletion({
        content: JSON.stringify({ city: "Paris", temperature: 21 }),
      }),
    ]);
    const sdk = new BundledNeuroLink();
    try {
      const zod3Schema = z3.object({
        city: z3.string(),
        temperature: z3.number(),
      });
      const options = {
        input: { text: `ZOD3_SCHEMA_${mode.toUpperCase()}` },
        provider: "openai" as const,
        model: "gpt-4o-mini",
        // Zod 3 schemas are structurally `object`, so the generate/stream
        // `schema` option (typed for Zod 4's ZodUnknownSchema) accepts one
        // without a cast — this is exactly the runtime-compatible fallback
        // schemaConversion.ts documents.
        schema: zod3Schema,
        disableTools: true,
        disableInternalFallback: true,
        credentials: mockOpenAICredentials(server),
        timeout: 10000,
      };
      if (mode === "generate") {
        await sdk.generate(options);
      } else {
        const result = await sdk.stream(options);
        for await (const _chunk of result.stream) {
          void _chunk;
        }
      }
      const bodies = server.getAllRequestBodies();
      assert.ok(
        bodies.length >= 1,
        "precondition: no request reached the mock server",
      );
      const withFormat = bodies
        .map(parseWireBody)
        .find((body) => body?.response_format?.json_schema?.schema);
      assert.ok(
        withFormat,
        "precondition: no request carried a response_format json_schema — the schema path was not exercised",
      );
      const properties =
        withFormat?.response_format?.json_schema?.schema?.properties ?? {};
      assert.ok(
        Object.keys(properties).length > 0,
        "bundled Zod 3 schema reached the wire with an empty properties object",
      );
      assert.ok(
        "city" in properties && "temperature" in properties,
        "bundled Zod 3 schema is missing its declared properties on the wire",
      );
    } finally {
      await sdk.shutdown();
      await server.close();
    }
  });
}

// The bundle keeps no async context (the restart guard is a Node feature), so
// the loop itself has to know a built-in tool ran: after one did, a rejected
// response_format may be resent without the tools but never with them.
await test("bundled generate({ schema }): a built-in tool that ran is not offered again after the format is rejected", async () => {
  const BundledNeuroLink = bundle.NeuroLink as typeof NeuroLink;
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "b1",
          type: "function",
          function: { name: "getCurrentTime", arguments: "{}" },
        },
      ],
    }),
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
  const sdk = new BundledNeuroLink();
  try {
    await sdk.generate({
      input: { text: "what time is it, then name the capital of France" },
      provider: "openai" as const,
      model: "gpt-4o-mini",
      disableTools: false,
      disableInternalFallback: true,
      credentials: mockOpenAICredentials(server),
      schema: z3.object({ city: z3.string() }),
      timeout: 10000,
    } as unknown as Parameters<NeuroLink["generate"]>[0]);
    const bodies = server.getAllRequestBodies().map(parseWireBody);
    assert.ok(
      bodies.length === 3 &&
        (bodies[1]?.tools?.length ?? 0) > 0 &&
        bodies[1]?.messages?.some((m) => m.role === "tool"),
      "precondition: the built-in tool did not run before the format was rejected",
    );
    assert.ok(
      bodies[2]?.tools === undefined || bodies[2].tools.length === 0,
      "the resend after the rejected format still offered the tools",
    );
  } finally {
    await sdk.shutdown();
    await server.close();
  }
});

// Where there is no async context a middleware's own tool start cannot be
// refused, so a capped tool-only turn does not start the tools-off continuation
// (it would let the middleware run its tool a second time).
await test("bundled stream(): a capped tool-only turn does not let a wrapStream run a host tool a second time", async () => {
  const BundledNeuroLink = bundle.NeuroLink as typeof NeuroLink;
  const server = await startScriptedChatServer([
    chatCompletion({
      content: null,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "cap",
          type: "function",
          function: { name: "getCurrentTime", arguments: "{}" },
        },
      ],
    }),
    chatCompletion({ content: "fallback answer" }),
  ]);
  const sdk = new BundledNeuroLink();
  let hostRuns = 0;
  let wrapperCalls = 0;
  try {
    sdk.registerTool("host_probe", {
      name: "host_probe",
      description: "Counts its runs.",
      inputSchema: z3.object({ n: z3.number() }),
      execute: async () => {
        hostRuns++;
        return "ran";
      },
    });
    const result = await sdk.stream({
      input: { text: "go" },
      provider: "openai" as const,
      model: "gpt-4o-mini",
      maxSteps: 1,
      fallbackProvider: "openai" as const,
      fallbackModel: "gpt-4o-mini",
      credentials: mockOpenAICredentials(server),
      timeout: 10000,
      middleware: {
        middleware: [
          {
            specificationVersion: "v3" as const,
            metadata: { id: "host-tool", name: "Host tool" },
            wrapStream: async ({ doStream }: { doStream: () => unknown }) => {
              await sdk.executeTool("host_probe", { n: ++wrapperCalls });
              return doStream();
            },
          },
        ],
        enabledMiddleware: ["host-tool"],
      },
    } as unknown as Parameters<NeuroLink["stream"]>[0]);
    for await (const chunk of result.stream) {
      void chunk;
    }
    assert.ok(
      wrapperCalls >= 1 && hostRuns >= 1,
      "precondition: the middleware's tool never ran for the primary",
    );
    assert.equal(hostRuns, 1, "the host tool ran a second time");
  } finally {
    await sdk.shutdown();
    await server.close();
  }
});

await test("bundled generate() sends a Zod 3 tool's parameters over the wire", async () => {
  const BundledNeuroLink = bundle.NeuroLink as typeof NeuroLink;
  const server = await startMockChatServer();
  const sdk = new BundledNeuroLink();
  try {
    sdk.registerTool("browser_zod3_tool", {
      name: "browser_zod3_tool",
      description: "probe tool with a Zod 3 input schema",
      inputSchema: z3.object({
        location: z3.string(),
        unit: z3.string(),
      }),
      execute: async () => ({ ok: true }),
    });
    await sdk.generate({
      input: { text: "ZOD3_TOOL_GENERATE" },
      provider: "openai" as const,
      model: "gpt-4o-mini",
      disableTools: false,
      disableInternalFallback: true,
      credentials: mockOpenAICredentials(server),
      timeout: 10000,
    });
    const bodies = server.getAllRequestBodies();
    assert.ok(
      bodies.length >= 1,
      "precondition: no request reached the mock server",
    );
    const withTool = bodies
      .map(parseWireBody)
      .find((body) =>
        body?.tools?.some((t) => t.function?.name === "browser_zod3_tool"),
      );
    assert.ok(
      withTool,
      "precondition: no request carried the registered Zod 3 tool on the wire",
    );
    const tool = withTool?.tools?.find(
      (t) => t.function?.name === "browser_zod3_tool",
    );
    const properties = tool?.function?.parameters?.properties ?? {};
    assert.ok(
      Object.keys(properties).length > 0,
      "bundled Zod 3 tool reached the wire with an empty parameters object",
    );
    assert.ok(
      "location" in properties && "unit" in properties,
      "bundled Zod 3 tool is missing its declared parameters on the wire",
    );
  } finally {
    await sdk.shutdown();
    await server.close();
  }
});

/**
 * A custom tool whose `parameters` is a plain JSON Schema object is converted
 * to Zod in-process by `convertJsonSchemaToZod` (no package since the 2026-10
 * audit removed the `json-schema-to-zod` code-generation path). Only
 * ToolsManager reaches that converter: `NeuroLink.registerTool()` keeps such a
 * schema as it is and never converts it, so no registered tool gets here. A
 * provider from `AIProviderFactory` with a tool handed to `setupToolExecutor`
 * does, and the bundle exports both. The tool must go out with its properties.
 */
await test("bundled provider sends a JSON Schema tool's parameters over the wire", async () => {
  const BundledFactory = bundle.AIProviderFactory as typeof AIProviderFactory;
  assert.equal(
    typeof BundledFactory?.createProvider,
    "function",
    "precondition: the bundle does not export AIProviderFactory.createProvider",
  );
  const server = await startMockChatServer();
  try {
    const provider = await BundledFactory.createProvider(
      "openai",
      "gpt-4o-mini",
      false,
      undefined,
      undefined,
      mockOpenAICredentials(server),
    );
    provider.setupToolExecutor(
      {
        customTools: new Map([
          [
            "browser_json_schema_tool",
            {
              description:
                "probe tool with a plain JSON Schema parameters object",
              parameters: {
                type: "object",
                properties: {
                  city: { type: "string" },
                  unit: { type: "string" },
                },
                required: ["city"],
              },
              execute: async () => ({ ok: true }),
            },
          ],
        ]),
        executeTool: async () => ({ ok: true }),
      },
      "browser-bundle-test",
    );
    await provider.generate({
      input: { text: "JSON_SCHEMA_TOOL_GENERATE" },
      disableTools: false,
      timeout: 10000,
    });
    const bodies = server.getAllRequestBodies();
    assert.ok(
      bodies.length >= 1,
      "precondition: no request reached the mock server",
    );
    const withTool = bodies
      .map(parseWireBody)
      .find((body) =>
        body?.tools?.some(
          (t) => t.function?.name === "browser_json_schema_tool",
        ),
      );
    assert.ok(
      withTool,
      "precondition: no request carried the JSON Schema tool on the wire",
    );
    const tool = withTool?.tools?.find(
      (t) => t.function?.name === "browser_json_schema_tool",
    );
    const properties = tool?.function?.parameters?.properties ?? {};
    assert.ok(
      Object.keys(properties).length > 0,
      "bundled JSON Schema tool reached the wire with an empty parameters object",
    );
    assert.ok(
      "city" in properties && "unit" in properties,
      "bundled JSON Schema tool is missing its declared parameters on the wire",
    );
  } finally {
    await server.close();
  }
});

await test("browser artifact supplies callback timers when Node immediates are absent", async () => {
  const script = `
    import assert from "node:assert/strict";
    process.on("unhandledRejection", (error) => {
      console.error(String(error?.message ?? error));
      process.exitCode = 1;
    });
    delete globalThis.setImmediate;
    delete globalThis.clearImmediate;
    await import(${JSON.stringify(bundleURL.href)});
    const value = await new Promise((resolve) => setImmediate(resolve, 42));
    assert.equal(value, 42);
    let fired = false;
    const handle = setImmediate(() => { fired = true; });
    clearImmediate(handle);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fired, false);
  `;
  const result = await runCommand(
    process.execPath,
    ["--input-type=module", "-e", script],
    { timeoutMs: 30_000 },
  );
  if (result.exitCode !== 0) {
    console.error(result.stderr);
  }
  assert.equal(result.exitCode, 0, "browser timer fixture failed");
});

await test("the bundle initialises in a host with no process or Buffer, and constructs NeuroLink", async () => {
  // A browser has neither. The bundle's modules read `process.env` and build
  // `Buffer` constants while they initialise: when that threw, the build's
  // resilience patch skipped the module, and what it set up (the logger, the
  // built-in tool table) was left undefined, so `new NeuroLink()` failed.
  const script = `
    const host = process;
    const skipped = [];
    console.warn = (...args) => skipped.push(args.map(String).join(" "));
    // Node loads these lazily and its own loader needs Buffer: load them first,
    // so only the bundle is left to fail on a missing Buffer.
    void [globalThis.fetch, globalThis.Headers, globalThis.Request, globalThis.Response, globalThis.FormData];
    delete globalThis.process;
    delete globalThis.Buffer;
    const bundle = await import(${JSON.stringify(bundleURL.href)});
    const sdk = new bundle.NeuroLink({ conversationMemory: { enabled: false } });
    const initSkips = skipped.filter((line) => line.includes("module init skipped"));
    host.stdout.write(JSON.stringify({ constructed: sdk !== undefined, initSkips }));
  `;
  const result = await runCommand(
    process.execPath,
    ["--input-type=module", "-e", script],
    { timeoutMs: 60_000 },
  );
  if (result.exitCode !== 0) {
    console.error(result.stderr);
  }
  assert.equal(
    result.exitCode,
    0,
    "the bundle did not load without process/Buffer",
  );
  const outcome = JSON.parse(
    result.stdout.trim().split("\n").pop() ?? "{}",
  ) as {
    constructed?: boolean;
    initSkips?: string[];
  };
  assert.equal(outcome.constructed, true, "NeuroLink was not constructed");
  assert.deepEqual(
    outcome.initSkips,
    [],
    "a module init was skipped in a host with no process or Buffer",
  );
});

await test("the injected Buffer stand-in covers the statics the bundle calls", async () => {
  // The stand-in is injected where a host has no Buffer. A static it lacks
  // throws where it is called: a tool's output preview calls byteLength.
  const shimURL = new URL(
    "../scripts/browser-process-shim.js",
    import.meta.url,
  );
  const script = `
    const host = process;
    delete globalThis.Buffer;
    delete globalThis.process;
    const { Buffer: Stand, process: fake } = await import(${JSON.stringify(shimURL.href)});
    // A clock that moves: elapsed time read through the stand-in is not zero.
    const startedAt = fake.hrtime.bigint();
    const startedPair = fake.hrtime();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const elapsedPair = fake.hrtime(startedPair);
    const joined = Stand.concat([Stand.from("ab"), Stand.from([99])]);
    host.stdout.write(JSON.stringify({
      standIn: Stand.name,
      byteLength: Stand.byteLength("h\u00e9llo"),
      viewByteLength: Stand.byteLength(new Uint8Array(4)),
      concat: joined.toString(),
      hex: Stand.from("abc").toString("hex"),
      base64: Stand.from("abc").toString("base64"),
      isBuffer: Stand.isBuffer(joined),
      plainIsBuffer: Stand.isBuffer(new Uint8Array(2)),
      clockMoves: fake.hrtime.bigint() > startedAt,
      elapsedIsSmallAndPositive:
        elapsedPair[0] === 0 && elapsedPair[1] > 0 && elapsedPair[1] < 1e9,
      // A range of the bytes in the requested encoding (a PNG header check).
      asciiRange: Stand.from("0123456789abIHDRxx").toString("ascii", 12, 16),
      // Searching for a string or a byte sequence (an Ogg page marker).
      lastIndexOfString: Stand.from("OggS..OggS.").lastIndexOf("OggS"),
      indexOfString: Stand.from("..OggS").indexOf("OggS"),
      includesBytes: Stand.from("abcd").includes(Stand.from("cd")),
      indexOfNumber: Stand.from([5, 6, 7]).indexOf(7),
      missing: Stand.from("abcd").lastIndexOf("zz"),
      readBigInt64LE: Number(Stand.from([2, 0, 0, 0, 0, 0, 0, 0]).readBigInt64LE(0)),
      // A 3-byte integer (the VP8X canvas size in a WebP header).
      readUIntLE3: Stand.from([9, 1, 2, 3]).readUIntLE(1, 3),
      readUIntBE3: Stand.from([1, 2, 3]).readUIntBE(0, 3),
      readIntLE3: Stand.from([255, 255, 255]).readIntLE(0, 3),
      // One class for the page: the entry's own fallback must not add another.
      installedAsGlobal: globalThis.Buffer === Stand,
      // A range of an ArrayBuffer is that range, not the whole of it.
      range: Stand.from(new Uint8Array([9, 1, 2, 9]).buffer, 1, 2).toString("hex"),
      base64url: Stand.from([251, 255]).toString("base64url"),
      fromBase64url: Stand.from("-_8", "base64url").toString("hex"),
      latin1: Stand.from([0xe9]).toString("latin1"),
      ascii: Stand.from([0xc1]).toString("ascii"),
      readUInt32LE: Stand.from([1, 0, 0, 0]).readUInt32LE(0),
      readUInt16BE: Stand.from([1, 2]).readUInt16BE(0),
      equals: Stand.from([1, 2]).equals(Stand.from([1, 2])),
      allocUnsafe: Stand.allocUnsafe(3).length,
      json: JSON.stringify(Stand.from([7])),
      isView: Stand.isView(joined),
      // 256 KiB: a spread into one call overflows the stack.
      largeBase64Length: Stand.from(new Uint8Array(262144)).toString("base64").length,
    }));
  `;
  const result = await runCommand(
    process.execPath,
    ["--input-type=module", "-e", script],
    { timeoutMs: 30_000 },
  );
  if (result.exitCode !== 0) {
    console.error(result.stderr);
  }
  assert.equal(result.exitCode, 0, "the shim did not load");
  assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").pop() ?? "{}"), {
    standIn: "BrowserBuffer",
    byteLength: 6,
    viewByteLength: 4,
    concat: "abc",
    hex: "616263",
    base64: "YWJj",
    isBuffer: true,
    plainIsBuffer: false,
    clockMoves: true,
    elapsedIsSmallAndPositive: true,
    asciiRange: "IHDR",
    lastIndexOfString: 6,
    indexOfString: 2,
    includesBytes: true,
    indexOfNumber: 2,
    missing: -1,
    readBigInt64LE: 2,
    readUIntLE3: 197121,
    readUIntBE3: 66051,
    readIntLE3: -1,
    installedAsGlobal: true,
    range: "0102",
    base64url: "-_8",
    fromBase64url: "fbff",
    latin1: "\u00e9",
    ascii: "A",
    readUInt32LE: 1,
    readUInt16BE: 258,
    equals: true,
    allocUnsafe: 3,
    json: '{"type":"Buffer","data":[7]}',
    isView: true,
    largeBase64Length: 349528,
  });
});

await test("decide() reads an extended WebP's size in a host with no Buffer, so an oversized one is refused locally", async () => {
  // A VP8X header keeps the canvas size in two 3-byte integers. With no host
  // Buffer the read goes through the bundle's stand-in: without a
  // variable-width reader it threw before the size limit was applied.
  const fixtureURL = new URL(
    "./fixtures/decide/perplexity-decider/too-large-1600x1310-alpha.webp",
    import.meta.url,
  );
  const script = `
    import { readFileSync } from "node:fs";
    const host = process;
    const dataUrl = "data:image/webp;base64," +
      readFileSync(new URL(${JSON.stringify(fixtureURL.href)})).toString("base64");
    // Node loads these lazily and its own loader needs Buffer: load them first.
    void [globalThis.fetch, globalThis.Headers, globalThis.Request, globalThis.Response, globalThis.FormData];
    delete globalThis.process;
    delete globalThis.Buffer;
    const bundle = await import(${JSON.stringify(bundleURL.href)});
    const sdk = new bundle.NeuroLink({
      credentials: {
        // A dead local address: a request that got past the refusal fails.
        perplexityDecider: { apiKey: "placeholder-key", baseURL: "http://127.0.0.1:9/dead-perplexity" },
      },
    });
    let refusal = "";
    try {
      await sdk.decide({
        provider: "perplexity-decider",
        state: "x",
        questions: { q: { type: "boolean", instructions: "Is this a test?" } },
        images: [dataUrl],
      });
    } catch (error) {
      refusal = String(error?.message ?? error);
    }
    host.stdout.write(JSON.stringify({
      usedStandIn: globalThis.Buffer !== undefined,
      saysSize: refusal.includes("1600x1310 pixels"),
      saysResize: refusal.includes("Resize it first"),
    }));
    host.exit(0);
  `;
  const result = await runCommand(
    process.execPath,
    ["--input-type=module", "-e", script],
    { timeoutMs: 60_000 },
  );
  if (result.exitCode !== 0) {
    console.error(result.stderr);
  }
  assert.equal(result.exitCode, 0, "the decide() fixture did not run");
  assert.deepEqual(
    JSON.parse(result.stdout.trim().split("\n").pop() ?? "{}"),
    { usedStandIn: true, saysSize: true, saysResize: true },
    "the oversized WebP was not refused with its size",
  );
});

await test("importing the bundle and exiting leaves no uncaught error", async () => {
  const { spawn } = await import("node:child_process");
  const script = `await import(${JSON.stringify(bundleURL.href)}); console.log("ok");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  // Bounded: this case is about teardown, so a bundle that keeps the child
  // alive must fail readably rather than hang until the runner kills it.
  const code: number = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(-2);
    }, 30_000);
    child.on("close", (c) => {
      clearTimeout(timer);
      resolve(c ?? -1);
    });
  });
  assert.notEqual(code, -2, "the child never exited — the bundle held it open");
  assert.ok(stdout.includes("ok"), "precondition: the bundle never imported");
  assert.equal(
    /TypeError|is not a function/.test(stderr),
    false,
    "the bundle raised a TypeError on the way out",
  );
  assert.equal(code, 0, "importing the bundle and exiting did not exit 0");
});

/**
 * `doStream` on a factory handle is advertised as a function but cannot
 * stream: the delegating model it forwards to implements generation only, and
 * NeuroLink's own streaming runs through `executeStream`. The old assertion
 * checked `typeof doStream === "function"` and so passed over this entirely.
 * Pin the real behaviour instead — including that the message names the
 * supported path — so the limitation cannot be mistaken for a capability.
 */
await test("a factory handle's doStream fails with an actionable message", async () => {
  const make = bundle.createOpenAI as Factory;
  const model = make({ apiKey: "sk-not-used" })("gpt-4o-mini");
  assert.equal(
    typeof model.doStream,
    "function",
    "precondition: doStream is not even advertised",
  );
  let message = "";
  try {
    await (model.doStream as (o: unknown) => Promise<unknown>)({ prompt: [] });
    assert.fail("doStream resolved; it cannot stream and must say so");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  // `includes("NeuroLink")` was too weak: it passed while the message was a
  // malformed multi-line template literal whose text contained a stray quote,
  // a `+` and the source indentation. Pin the exact string.
  assert.equal(
    message,
    "openai: doStream is not implemented on the delegating model. " +
      "NeuroLink streams through executeStream, reached via NeuroLink.stream() — " +
      "use that (the browser bundle exports the NeuroLink class) rather than " +
      "calling doStream on a model handle.",
    "doStream's failure message is not the intended one",
  );
});

await runSuite();
