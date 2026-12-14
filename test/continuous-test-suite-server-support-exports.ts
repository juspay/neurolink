#!/usr/bin/env tsx
/**
 * The names a separate server builds on are importable from the package's
 * public entry point, through the `exports` map of `package.json`.
 *
 * A server that owns the HTTP APIs may use only public entry points: no deep
 * imports, no patches against `dist/`. Each name below was once reachable only
 * by a deep import, so a refactor that drops one from the root barrel would
 * break that server without failing anything here. This suite is the thing
 * that fails.
 *
 * The package is imported by its own name (`@juspay/neurolink`), which Node
 * resolves through the `exports` map, the way a consumer's import is resolved.
 *
 * Offline: nothing is called that reaches a provider.
 *
 * Run: pnpm run test:server-support-exports
 */
import { fileURLToPath } from "node:url";
import { assert, assertEqual, defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh();
const { test, runSuite } = defineSuite("Server-support exports", {
  offline: true,
});

type ExpectedKind = "function" | "class" | "string" | "number" | "object";

/** Every name a server needs from the root entry point, and what it is. */
const ROOT_EXPORTS: Record<string, ExpectedKind> = {
  // Speech
  listConfiguredSTTProviders: "function",
  getSTTProviderDescriptor: "function",
  fileModeStreamOptions: "function",
  isCorrectionEnabled: "function",
  rewriteTranscript: "function",
  MAX_AUDIO_BYTES: "number",
  // Providers and models
  OPENAI_COMPAT_CATALOG: "object",
  getAllModels: "function",
  ProviderHealthChecker: "class",
  isDecisionProviderConfigured: "function",
  describeDecisionProviderKeys: "function",
  unsupportedDecisionQuestion: "function",
  estimateTokens: "function",
  // Agents, tasks, workflows, memory
  runIsolatedAgent: "function",
  continueAgent: "function",
  stopAgent: "function",
  continueIsolatedAgent: "function",
  stopIsolatedAgent: "function",
  spawnDelegate: "function",
  collectDelegates: "function",
  TaskManager: "class",
  runWorkflowWithStreaming: "function",
  SESSION_ONLY_USER_ID: "string",
  // Telemetry
  withSpan: "function",
  tracers: "object",
};

const isClass = (value: unknown): boolean =>
  typeof value === "function" &&
  /^class[\s{]/.test(Function.prototype.toString.call(value));

function kindOf(value: unknown): string {
  if (isClass(value)) {
    return "class";
  }
  return value === null ? "null" : typeof value;
}

const root: Record<string, unknown> = await import("@juspay/neurolink");

await test("the package name resolves to the built root entry through the exports map", () => {
  const resolved = fileURLToPath(import.meta.resolve("@juspay/neurolink"));
  const expected = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  assertEqual(
    resolved,
    expected,
    "@juspay/neurolink did not resolve to dist/index.js",
  );
});

for (const [name, expected] of Object.entries(ROOT_EXPORTS)) {
  await test(`${name} is exported from the root entry as a ${expected}`, () => {
    assert(name in root, `${name} is not exported from the root entry`);
    assertEqual(
      kindOf(root[name]),
      expected,
      `${name} is exported, but not as a ${expected}`,
    );
  });
}

await test("continueAgent and stopAgent are the isolated-agent functions", () => {
  assert(
    root.continueAgent === root.continueIsolatedAgent,
    "continueAgent is not continueIsolatedAgent",
  );
  assert(
    root.stopAgent === root.stopIsolatedAgent,
    "stopAgent is not stopIsolatedAgent",
  );
});

await test("the exported values are the ones the SDK itself uses", () => {
  const catalog = root.OPENAI_COMPAT_CATALOG;
  assert(
    Array.isArray(catalog) && catalog.length > 0,
    "OPENAI_COMPAT_CATALOG is not a non-empty list",
  );
  assertEqual(
    root.MAX_AUDIO_BYTES,
    50 * 1024 * 1024,
    "MAX_AUDIO_BYTES is not the engine's 50 MiB ceiling",
  );
  assertEqual(
    root.SESSION_ONLY_USER_ID,
    "session-only",
    "SESSION_ONLY_USER_ID changed",
  );
  const tracers = root.tracers;
  assert(
    typeof tracers === "object" && tracers !== null && "sdk" in tracers,
    "tracers has no sdk tracer",
  );
});

await runSuite();
