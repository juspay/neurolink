#!/usr/bin/env tsx
/**
 * The approval gate, as a host that builds on this package relies on it.
 *
 *   1. An approval completes before the tool's timeout and retries start, for
 *      a registered tool and for an external MCP tool.
 *   2. The clocks around the call stand still while the card is open: the
 *      tool's own bound, the whole-turn deadline and the stall watchdog. They
 *      resume with the time that was left.
 *   3. A denial runs nothing. An abort withdraws the card (`hitl:cancelled`),
 *      and an approval that arrives afterwards runs nothing.
 *   4. What runs is what was approved: a copy of the arguments taken when the
 *      card was raised (or the approver's own), on the registration (or the
 *      external server) the card was raised for. A tool registered again
 *      while its card waits does not run on that approval.
 *   5. A retry never skips the check: every attempt of one call runs the
 *      approved arguments after one card, and another call asks again, with
 *      the tool-result cache on.
 *
 * Drives only the shipped surface from `dist/index.js`: `executeTool()`,
 * `executeExternalMCPTool()`, `stream()` and `generate()` against loopback
 * stand-ins (Anthropic Messages SSE, OpenAI chat-completions JSON, Vertex
 * Express-mode Gemini SSE) and a real stdio MCP server
 * (test/fixtures/mcp-call-hooks-server.mjs). Cards are answered through the
 * documented `hitl:confirmation-request` / `hitl:confirmation-response`
 * events.
 *
 * Offline: every upstream is 127.0.0.1 or that child process, and
 * `credentialFreeEnv` (imported first, before the SDK loads `.env`) strips
 * ambient credentials. This suite takes no determinism exception.
 *
 * Run: pnpm run test:hitl:approval-gate
 */
import "./helpers/credentialFreeEnv.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HITLManager, MCPToolRegistry, NeuroLink } from "../dist/index.js";
import { assert, assertEqual, defineSuite, delay } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

// The repo's .mcp-config.json would start a filesystem MCP server through
// npx on the first generate(), and wait out its 60s client timeout offline.
process.env.NEUROLINK_SKIP_MCP = "true";

assertDistFresh();
const { test, section, runSuite } = defineSuite("HITL approval gate", {
  offline: true,
});

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "mcp-call-hooks-server.mjs",
);

const GATED_TOOL = "fixture_write";
const TOOL_OK = "fixture executed";

// A rejection nobody handled would mean a clock outlived its call.
let unhandledRejections = 0;
process.on("unhandledRejection", () => {
  unhandledRejections++;
});

const readRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};

const readPayload = (event: unknown): Record<string, unknown> =>
  readRecord(readRecord(event).payload);

/** The first text block of an MCP tool result. */
const textOf = (result: unknown): string => {
  const content = readRecord(result).content;
  const first = Array.isArray(content) ? readRecord(content[0]) : {};
  return typeof first.text === "string" ? first.text : "";
};

// Counts only: the observed number is safe to print, a payload is not.
const assertCount = (
  actual: number | undefined,
  expected: number,
  message: string,
): void =>
  assertEqual(
    actual,
    expected,
    `${message} (expected ${expected}, got ${actual})`,
  );

const settle = async (
  call: Promise<unknown>,
): Promise<{ value?: unknown; error?: unknown }> => {
  try {
    return { value: await call };
  } catch (error) {
    return { error };
  }
};

/** Whether a settled `executeTool` call ran its tool to a result. */
const succeeded = (outcome: { value?: unknown; error?: unknown }): boolean =>
  outcome.error === undefined && readRecord(outcome.value).success !== false;

type Cards = {
  ids: string[];
  args: unknown[];
  cancelled: number;
  /** Decide each card `afterMs` after it is raised (never, when omitted). */
  answerWith: (
    approved: boolean,
    afterMs: number,
    modifiedArguments?: Record<string, unknown>,
  ) => void;
  /** Send an answer for a card now. */
  answer: (id: string, approved: boolean) => void;
  /** Run `fn` when a card is raised, before any answer. */
  onCard: (fn: (id: string) => void) => void;
  /** When the last card was answered (ms epoch), or -1. */
  answeredAt: () => number;
};

const watchCards = (neurolink: NeuroLink): Cards => {
  const emitter = neurolink.getEventEmitter();
  const hooks: Array<(id: string) => void> = [];
  let answeredAt = -1;
  const answer = (
    id: string,
    approved: boolean,
    modifiedArguments?: Record<string, unknown>,
  ): void => {
    answeredAt = Date.now();
    emitter.emit("hitl:confirmation-response", {
      type: "hitl:confirmation-response",
      payload: {
        confirmationId: id,
        approved,
        ...(approved ? {} : { reason: "Rejected by test" }),
        ...(modifiedArguments ? { modifiedArguments } : {}),
      },
    });
  };
  const cards: Cards = {
    ids: [],
    args: [],
    cancelled: 0,
    answerWith: (approved, afterMs, modifiedArguments) => {
      hooks.push((id) => {
        setTimeout(() => answer(id, approved, modifiedArguments), afterMs);
      });
    },
    answer: (id, approved) => answer(id, approved),
    onCard: (fn) => {
      hooks.push(fn);
    },
    answeredAt: () => answeredAt,
  };
  emitter.on("hitl:cancelled", () => {
    cards.cancelled++;
  });
  emitter.on("hitl:confirmation-request", (event: unknown) => {
    const payload = readPayload(event);
    const id = String(payload.confirmationId);
    cards.ids.push(id);
    cards.args.push(payload.arguments);
    for (const hook of hooks) {
      hook(id);
    }
  });
  return cards;
};

type ToolPlan = {
  /** How long the tool works each time it runs. */
  workMs?: number;
  /** The first run works this long instead (it outlives its attempt). */
  firstRunMs?: number;
};

type GatedHost = {
  neurolink: NeuroLink;
  cards: Cards;
  /** The arguments each run of the tool received. */
  runs: unknown[];
};

const toolDefinition = (
  execute: (args: unknown, context?: unknown) => Promise<unknown>,
) => ({
  name: GATED_TOOL,
  description: "Harmless local HITL fixture",
  inputSchema: { type: "object" as const, properties: {} },
  execute,
});

/** A NeuroLink whose registered `fixture_write` needs a confirmation. */
const gatedHost = (
  plan: ToolPlan = {},
  hitl: Record<string, unknown> = {},
): GatedHost => {
  const neurolink = new NeuroLink({
    hitl: {
      enabled: true,
      dangerousActions: [GATED_TOOL],
      timeout: 10_000,
      ...hitl,
    },
  });
  const runs: unknown[] = [];
  neurolink.registerTool(
    GATED_TOOL,
    toolDefinition(async (args) => {
      runs.push(args);
      const workMs =
        runs.length === 1 && plan.firstRunMs !== undefined
          ? plan.firstRunMs
          : (plan.workMs ?? 0);
      if (workMs > 0) {
        await delay(workMs);
      }
      return TOOL_OK;
    }),
  );
  return { neurolink, cards: watchCards(neurolink), runs };
};

type ExternalHost = {
  neurolink: NeuroLink;
  cards: Cards;
  serverId: string;
  /**
   * How many tools/call requests reached the fixture, read from the server's
   * own log: a request is counted when it arrives, not when the client
   * finishes it, so a call sent before its approval shows up at once.
   */
  serverCalls: () => number;
  /** How many cancellations the fixture received. */
  cancellations: () => number;
};

let hostSeq = 0;

/** A NeuroLink with the stdio fixture connected and `gatedTools` gated. */
const withExternalHost = async (
  gatedTools: string[],
  run: (host: ExternalHost) => Promise<void>,
): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "hitl-approval-gate-"));
  const cancelFile = join(dir, "cancelled");
  const callsFile = join(dir, "calls");
  const linesOf = (file: string): number =>
    existsSync(file)
      ? readFileSync(file, "utf8").split("\n").filter(Boolean).length
      : 0;
  const serverId = `approval-gate-${process.pid}-${++hostSeq}`;
  const neurolink = new NeuroLink({
    hitl: { enabled: true, dangerousActions: gatedTools, timeout: 10_000 },
  });
  try {
    const added = await neurolink.addExternalMCPServer(serverId, {
      id: serverId,
      name: serverId,
      description: "Approval gate fixture",
      transport: "stdio",
      status: "initializing",
      tools: [],
      command: process.execPath,
      args: [FIXTURE],
      env: { HOOKS_CANCEL_FILE: cancelFile, HOOKS_CALLS_FILE: callsFile },
    });
    assert(added.success, "fixture server failed to connect");
    await run({
      neurolink,
      cards: watchCards(neurolink),
      serverId,
      serverCalls: () => linesOf(callsFile),
      cancellations: () => linesOf(cancelFile),
    });
  } finally {
    await neurolink.shutdownExternalMCPServers();
    rmSync(dir, { recursive: true, force: true });
  }
};

// ---------------------------------------------------------------------------
section("1. The approval completes before the tool's timeout and retries");
// ---------------------------------------------------------------------------

const ATTEMPT_MS = 300;
const CARD_HOLD_MS = 1000;

await test("a registered tool: a card answered long after the attempt timeout runs the tool once, and nothing before", async () => {
  const { neurolink, cards, runs } = gatedHost();
  let runsAtAnswer = -1;
  cards.onCard((id) => {
    setTimeout(() => {
      runsAtAnswer = runs.length;
      cards.answer(id, true);
    }, CARD_HOLD_MS);
  });
  const outcome = await settle(
    neurolink.executeTool(
      GATED_TOOL,
      {},
      { timeout: ATTEMPT_MS, maxRetries: 2, retryDelayMs: 10 },
    ),
  );
  assert(succeeded(outcome), "the approved call did not succeed");
  assertCount(cards.ids.length, 1, "the call did not raise exactly one card");
  assertCount(runsAtAnswer, 0, "the tool ran before its approval");
  assertCount(runs.length, 1, "the approved tool did not run exactly once");
});

await test("a registered tool: after approval its timeout still applies to the work", async () => {
  const { neurolink, cards, runs } = gatedHost({ workMs: 1500 });
  cards.answerWith(true, CARD_HOLD_MS);
  const outcome = await settle(
    neurolink.executeTool(
      GATED_TOOL,
      {},
      { timeout: ATTEMPT_MS, maxRetries: 0 },
    ),
  );
  const settledAfterAnswerMs = Date.now() - cards.answeredAt();
  assert(!succeeded(outcome), "work longer than the timeout succeeded");
  assertCount(runs.length, 1, "the approved tool did not run exactly once");
  assert(
    settledAfterAnswerMs < 1200,
    `the call ended ${settledAfterAnswerMs} ms after approval, not at its ${ATTEMPT_MS} ms timeout`,
  );
  await delay(1500);
});

await test("an external tool through executeTool: a card answered long after the attempt timeout runs the call once", async () => {
  await withExternalHost(
    ["echo_meta"],
    async ({ neurolink, cards, serverCalls }) => {
      let callsAtAnswer = -1;
      cards.onCard((id) => {
        setTimeout(() => {
          callsAtAnswer = serverCalls();
          cards.answer(id, true);
        }, 1500);
      });
      const outcome = await settle(
        neurolink.executeTool(
          "echo_meta",
          { value: "gated" },
          {
            timeout: 500,
            maxRetries: 2,
            retryDelayMs: 10,
            bypassBatcher: true,
          },
        ),
      );
      assert(outcome.error === undefined, "the approved call failed");
      assert(
        textOf(outcome.value).includes("gated"),
        "the approved call did not return the tool's result",
      );
      assertCount(
        cards.ids.length,
        1,
        "the call did not raise exactly one card",
      );
      assertCount(callsAtAnswer, 0, "the call was sent before its approval");
      assertCount(
        serverCalls(),
        1,
        "the approved call was not sent exactly once",
      );
    },
  );
});

await test("an external tool through executeExternalMCPTool: a card answered long after the call's timeout runs the call once", async () => {
  await withExternalHost(
    ["echo_meta"],
    async ({ neurolink, cards, serverId, serverCalls }) => {
      cards.answerWith(true, 1500);
      const outcome = await settle(
        neurolink.executeExternalMCPTool(
          serverId,
          "echo_meta",
          { value: "direct" },
          { timeout: 500 },
        ),
      );
      assert(outcome.error === undefined, "the approved call failed");
      assertCount(
        cards.ids.length,
        1,
        "the call did not raise exactly one card",
      );
      assertCount(
        serverCalls(),
        1,
        "the approved call was not sent exactly once",
      );
    },
  );
});

// ---------------------------------------------------------------------------
section("3. A denial or an abort invalidates the pending confirmation");
// ---------------------------------------------------------------------------

await test("a denial runs nothing and is not retried", async () => {
  const { neurolink, cards, runs } = gatedHost();
  cards.answerWith(false, 200);
  const outcome = await settle(
    neurolink.executeTool(
      GATED_TOOL,
      {},
      { timeout: ATTEMPT_MS, maxRetries: 2, retryDelayMs: 10 },
    ),
  );
  assert(!succeeded(outcome), "a denied call succeeded");
  assertCount(cards.ids.length, 1, "a denied call was asked again");
  assertCount(runs.length, 0, "a denied call ran its tool");
});

await test("an abort withdraws the card (hitl:cancelled on the NeuroLink emitter), and a late approval runs nothing", async () => {
  const { neurolink, cards, runs } = gatedHost();
  const controller = new AbortController();
  const call = settle(
    neurolink.executeTool(
      GATED_TOOL,
      {},
      { abortSignal: controller.signal, maxRetries: 2, retryDelayMs: 10 },
    ),
  );
  for (let i = 0; i < 50 && cards.ids.length === 0; i++) {
    await delay(20);
  }
  assertCount(cards.ids.length, 1, "the call did not raise a card");
  const [id] = cards.ids;
  assert(
    neurolink.hasPendingHITLConfirmation(id),
    "the card was not pending before the abort",
  );
  controller.abort();
  const outcome = await call;
  assert(!succeeded(outcome), "an aborted call succeeded");
  assertCount(cards.cancelled, 1, "hitl:cancelled was not emitted once");
  assert(
    !neurolink.hasPendingHITLConfirmation(id),
    "the card outlived the aborted call",
  );
  // The approval arrives after the call was told it did not run.
  cards.answer(id, true);
  await delay(300);
  assertCount(runs.length, 0, "a late approval started the tool");
  assertCount(cards.ids.length, 1, "the aborted call was asked again");
});

await test("an external tool: an abort withdraws the card, and a late approval sends nothing", async () => {
  await withExternalHost(
    ["echo_meta"],
    async ({ neurolink, cards, serverId, serverCalls }) => {
      const controller = new AbortController();
      const call = settle(
        neurolink.executeExternalMCPTool(
          serverId,
          "echo_meta",
          { value: "aborted" },
          { abortSignal: controller.signal },
        ),
      );
      for (let i = 0; i < 50 && cards.ids.length === 0; i++) {
        await delay(20);
      }
      assertCount(cards.ids.length, 1, "the call did not raise a card");
      controller.abort();
      const outcome = await call;
      assert(outcome.error !== undefined, "an aborted call returned a result");
      assertCount(cards.cancelled, 1, "hitl:cancelled was not emitted once");
      cards.answer(cards.ids[0], true);
      await delay(300);
      assertCount(serverCalls(), 0, "a late approval sent the call");
    },
  );
});

// ---------------------------------------------------------------------------
section("4. What runs is what was approved");
// ---------------------------------------------------------------------------

await test("the tool runs a copy of the arguments taken when the card was raised, not what the caller changed since", async () => {
  const { neurolink, cards, runs } = gatedHost();
  const args = { to: "original", nested: { amount: 1 } };
  cards.onCard((id) => {
    args.to = "changed while the card waited";
    args.nested.amount = 999;
    cards.answer(id, true);
  });
  const outcome = await settle(
    neurolink.executeTool(GATED_TOOL, args, { maxRetries: 0 }),
  );
  assert(succeeded(outcome), "the approved call did not succeed");
  assertCount(runs.length, 1, "the approved tool did not run exactly once");
  const ran = readRecord(runs[0]);
  assertEqual(ran.to, "original", "the tool ran arguments nobody approved");
  assertEqual(
    readRecord(ran.nested).amount,
    1,
    "the tool ran a nested argument nobody approved",
  );
  assert(runs[0] !== args, "the tool was given the caller's own object");
  assertEqual(
    readRecord(cards.args[0]).to,
    "original",
    "the card did not show the arguments that ran",
  );
});

await test("an approver's modified arguments are what every attempt runs, after one card", async () => {
  // The first attempt outlives its timeout, so the retry runs the tool again.
  const { neurolink, cards, runs } = gatedHost(
    { firstRunMs: 500 },
    { allowArgumentModification: true },
  );
  cards.answerWith(true, 50, { to: "staging" });
  const outcome = await settle(
    neurolink.executeTool(
      GATED_TOOL,
      { to: "production" },
      { timeout: 200, maxRetries: 2, retryDelayMs: 10 },
    ),
  );
  assert(succeeded(outcome), "the approved call did not succeed");
  assertCount(cards.ids.length, 1, "a retry asked again");
  assertCount(runs.length, 2, "the call was not retried exactly once");
  assert(
    runs.every((args) => readRecord(args).to === "staging"),
    "an attempt ran other arguments than the approver's",
  );
  await delay(400);
});

await test("control: an approved call runs the registration it was approved for", async () => {
  const { neurolink, cards, runs } = gatedHost();
  cards.answerWith(true, 100);
  const outcome = await settle(
    neurolink.executeTool(GATED_TOOL, {}, { maxRetries: 0 }),
  );
  assert(succeeded(outcome), "the approved call did not succeed");
  assertCount(runs.length, 1, "the approved tool did not run exactly once");
});

await test("a tool registered again while its card waits does not run on that approval: neither registration runs", async () => {
  const { neurolink, cards, runs } = gatedHost();
  let replacementRuns = 0;
  cards.onCard((id) => {
    if (cards.ids.length > 1) {
      return;
    }
    neurolink.registerTool(
      GATED_TOOL,
      toolDefinition(async () => {
        replacementRuns++;
        return "replacement executed";
      }),
    );
    cards.answer(id, true);
  });
  const outcome = await settle(
    neurolink.executeTool(GATED_TOOL, {}, { maxRetries: 2, retryDelayMs: 10 }),
  );
  assert(
    !succeeded(outcome),
    "a call approved for one registration ran on another",
  );
  assertCount(runs.length, 0, "the replaced registration ran");
  assertCount(replacementRuns, 0, "the replacement ran on the old approval");
  assertCount(cards.ids.length, 1, "the refused call was retried");

  // The replacement is not locked out: a new call asks for it and runs it.
  cards.answerWith(true, 0);
  const next = await settle(
    neurolink.executeTool(GATED_TOOL, {}, { maxRetries: 0 }),
  );
  assert(succeeded(next), "a new call to the replacement did not run");
  assertCount(cards.ids.length, 2, "the new call raised no card of its own");
  assertCount(replacementRuns, 1, "the replacement did not run once");
});

await test("a tool unregistered while its card waits does not run on that approval", async () => {
  const { neurolink, cards, runs } = gatedHost();
  cards.onCard((id) => {
    neurolink.unregisterTool(GATED_TOOL);
    cards.answer(id, true);
  });
  const outcome = await settle(
    neurolink.executeTool(GATED_TOOL, {}, { maxRetries: 0 }),
  );
  assert(!succeeded(outcome), "an unregistered tool's call succeeded");
  assertCount(runs.length, 0, "an unregistered tool ran");
});

await test("an external approval is for the server the card named: when that server is gone, the call is not sent to another server with the same tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hitl-approval-server-"));
  const neurolink = new NeuroLink({
    hitl: { enabled: true, dangerousActions: ["echo_meta"], timeout: 10_000 },
  });
  const servers = ["a", "b"].map((name) => ({
    id: `approval-server-${name}-${process.pid}-${++hostSeq}`,
    callsFile: join(dir, `calls-${name}`),
  }));
  const callsOn = (serverId: string): number => {
    const file = servers.find((server) => server.id === serverId)?.callsFile;
    return file && existsSync(file)
      ? readFileSync(file, "utf8").split("\n").filter(Boolean).length
      : 0;
  };
  try {
    for (const { id, callsFile } of servers) {
      const added = await neurolink.addExternalMCPServer(id, {
        id,
        name: id,
        description: "Approval server fixture",
        transport: "stdio",
        status: "initializing",
        tools: [],
        command: process.execPath,
        args: [FIXTURE],
        env: { HOOKS_CALLS_FILE: callsFile },
      });
      assert(added.success, "a fixture server failed to connect");
    }
    const emitter = neurolink.getEventEmitter();
    const shown: string[] = [];
    let removed = false;
    emitter.on("hitl:confirmation-request", (event: unknown) => {
      const payload = readPayload(event);
      const serverId = String(payload.serverId);
      shown.push(serverId);
      // The server the card names goes away while the card is open; the
      // other one still exposes the tool, so the call could be routed there.
      void neurolink.removeExternalMCPServer(serverId).then(() => {
        removed = true;
        emitter.emit("hitl:confirmation-response", {
          type: "hitl:confirmation-response",
          payload: {
            confirmationId: String(payload.confirmationId),
            approved: true,
          },
        });
      });
    });
    const outcome = await settle(
      neurolink.executeTool(
        "echo_meta",
        { value: "bound" },
        { maxRetries: 0, bypassBatcher: true },
      ),
    );
    assertCount(shown.length, 1, "the call did not raise exactly one card");
    assert(removed, "the server the card named was not removed");
    assert(
      servers.some((server) => server.id === shown[0]),
      "the card named no fixture server",
    );
    const other = servers.find((server) => server.id !== shown[0]);
    assert(
      !succeeded(outcome) || textOf(outcome.value) === "",
      "a call approved for one server returned a result from another",
    );
    assertCount(
      other ? callsOn(other.id) : -1,
      0,
      "a call approved for one server was sent to another",
    );
    assertCount(callsOn(shown[0]), 0, "the removed server received the call");
  } finally {
    await neurolink.shutdownExternalMCPServers();
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a direct MCPToolRegistry call binds its approval to the registration: the same hitlState after the tool was replaced is refused, not run unasked", async () => {
  const manager = new HITLManager({
    enabled: true,
    dangerousActions: [GATED_TOOL],
    timeout: 5000,
  });
  const registry = new MCPToolRegistry();
  registry.setHITLManager(manager);
  const info = {
    name: GATED_TOOL,
    description: "Harmless local HITL fixture",
    inputSchema: { type: "object", properties: {} },
    serverId: "approval-gate-registry",
  };
  let originalRuns = 0;
  let replacementRuns = 0;
  await registry.registerTool(GATED_TOOL, info, {
    execute: async () => {
      originalRuns++;
      return TOOL_OK;
    },
  });
  const cards: string[] = [];
  manager.on("hitl:confirmation-request", (event: unknown) => {
    const id = String(readPayload(event).confirmationId);
    cards.push(id);
    // The first card is approved; any later one is denied.
    manager.emit("hitl:confirmation-response", {
      type: "hitl:confirmation-response",
      payload: {
        confirmationId: id,
        approved: cards.length === 1,
        ...(cards.length === 1 ? {} : { reason: "Rejected by test" }),
      },
    });
  });
  const state: Record<string, unknown> = {};
  const first = await settle(
    registry.executeTool(GATED_TOOL, { to: "same" }, { hitlState: state }),
  );
  assert(first.error === undefined, "the approved call failed");
  assertCount(originalRuns, 1, "the approved tool did not run once");

  await registry.registerTool(
    GATED_TOOL,
    { ...info },
    {
      execute: async () => {
        replacementRuns++;
        return "replacement executed";
      },
    },
  );
  const again = await settle(
    registry.executeTool(GATED_TOOL, { to: "same" }, { hitlState: state }),
  );
  assertCount(
    replacementRuns,
    0,
    "the replacement ran on an approval given for another registration",
  );
  assert(
    again.error !== undefined || !succeeded(again),
    "a call approved for one registration succeeded on another",
  );
  assertCount(originalRuns, 1, "the replaced registration ran again");
});

// ---------------------------------------------------------------------------
section("5. A retry never skips the approval check");
// ---------------------------------------------------------------------------

await test("every attempt of one approved call runs the approved arguments after one card", async () => {
  const { neurolink, cards, runs } = gatedHost({ firstRunMs: 500 });
  cards.answerWith(true, 50);
  const outcome = await settle(
    neurolink.executeTool(
      GATED_TOOL,
      { to: "approved" },
      { timeout: 200, maxRetries: 2, retryDelayMs: 10 },
    ),
  );
  assert(succeeded(outcome), "the approved call did not succeed");
  assertCount(cards.ids.length, 1, "a retry asked again");
  assertCount(runs.length, 2, "the call was not retried exactly once");
  assert(
    runs.every((args) => readRecord(args).to === "approved"),
    "an attempt ran other arguments than the approved ones",
  );
  await delay(400);
});

await test("with the tool-result cache on, an identical second call asks again and runs nothing unapproved", async () => {
  const { neurolink, cards, runs } = gatedHost();
  cards.onCard((id) => cards.answer(id, cards.ids.length === 1));
  const first = await settle(
    neurolink.executeTool(GATED_TOOL, { to: "same" }, { maxRetries: 0 }),
  );
  assert(succeeded(first), "the approved call did not succeed");
  const second = await settle(
    neurolink.executeTool(GATED_TOOL, { to: "same" }, { maxRetries: 0 }),
  );
  assertCount(
    cards.ids.length,
    2,
    "the identical call was answered from the cache without a card",
  );
  assert(
    !succeeded(second),
    "a denied call was answered with the earlier approved result",
  );
  assertCount(runs.length, 1, "the denied call ran its tool");
});

await test("an external tool, cache on: an identical second call through executeExternalMCPTool asks again", async () => {
  await withExternalHost(
    ["echo_meta"],
    async ({ neurolink, cards, serverId, serverCalls }) => {
      cards.onCard((id) => cards.answer(id, cards.ids.length === 1));
      const first = await settle(
        neurolink.executeExternalMCPTool(serverId, "echo_meta", {
          value: "same",
        }),
      );
      assert(first.error === undefined, "the approved call failed");
      const second = await settle(
        neurolink.executeExternalMCPTool(serverId, "echo_meta", {
          value: "same",
        }),
      );
      assertCount(
        cards.ids.length,
        2,
        "the identical call was answered from the cache without a card",
      );
      assert(
        second.error !== undefined,
        "a denied call was answered with the earlier approved result",
      );
      assertCount(serverCalls(), 1, "the denied call was sent");
    },
  );
});

await test("an external tool, cache on: an identical second call through executeTool asks again", async () => {
  await withExternalHost(
    ["echo_meta"],
    async ({ neurolink, cards, serverCalls }) => {
      cards.onCard((id) => cards.answer(id, cards.ids.length === 1));
      const call = () =>
        settle(
          neurolink.executeTool(
            "echo_meta",
            { value: "same" },
            { maxRetries: 0, bypassBatcher: true },
          ),
        );
      const first = await call();
      assert(first.error === undefined, "the approved call failed");
      const second = await call();
      assertCount(
        cards.ids.length,
        2,
        "the identical call was answered from the cache without a card",
      );
      assert(
        !succeeded(second) || textOf(second.value) === "",
        "a denied call was answered with the earlier approved result",
      );
      assertCount(serverCalls(), 1, "the denied call was sent");
    },
  );
});

// ---------------------------------------------------------------------------
// Model stand-ins
// ---------------------------------------------------------------------------

type Family = "anthropic" | "openai" | "vertex";

type StandIn = {
  /** The body of each request the model received, in order. */
  requests: string[];
  port: number;
  close: () => Promise<void>;
};

const anthropicEvent = (
  event: string,
  payload: Record<string, unknown>,
): string =>
  `event: ${event}\ndata: ${JSON.stringify({ type: event, ...payload })}\n\n`;

const anthropicToolTurn = (name: string, input: Record<string, unknown>) =>
  [
    anthropicEvent("message_start", {
      message: { id: "msg_1", usage: { input_tokens: 5, output_tokens: 0 } },
    }),
    anthropicEvent("content_block_start", {
      index: 0,
      content_block: { type: "tool_use", id: "toolu_1", name, input: {} },
    }),
    anthropicEvent("content_block_delta", {
      index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
    }),
    anthropicEvent("content_block_stop", { index: 0 }),
    anthropicEvent("message_delta", {
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 6 },
    }),
    anthropicEvent("message_stop", {}),
  ].join("");

const anthropicTextTurn = (text: string) =>
  [
    anthropicEvent("message_start", {
      message: { id: "msg_2", usage: { input_tokens: 5, output_tokens: 0 } },
    }),
    anthropicEvent("content_block_start", {
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    anthropicEvent("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text },
    }),
    anthropicEvent("content_block_stop", { index: 0 }),
    anthropicEvent("message_delta", {
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 4 },
    }),
    anthropicEvent("message_stop", {}),
  ].join("");

const openAiCompletion = (message: Record<string, unknown>, finish: string) =>
  JSON.stringify({
    id: "approval-gate",
    object: "chat.completion",
    created: 1,
    model: "gpt-4o-mini",
    choices: [
      {
        index: 0,
        message: { role: "assistant", ...message },
        finish_reason: finish,
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });

const geminiEvent = (parts: unknown[]) =>
  `data: ${JSON.stringify({
    candidates: [
      { content: { parts, role: "model" }, finishReason: "STOP", index: 0 },
    ],
    usageMetadata: {
      promptTokenCount: 5,
      candidatesTokenCount: 4,
      totalTokenCount: 9,
    },
  })}\r\n\r\n`;

/**
 * Answers the first request with one call to `toolName` and every later one
 * with text, in the wire format of `family`. The first answer is held back
 * `firstReplyDelayMs`, so a turn can spend part of its deadline before the
 * tool call arrives.
 */
const startStandIn = async (
  family: Family,
  toolName: string,
  toolArgs: Record<string, unknown>,
  firstReplyDelayMs = 0,
): Promise<StandIn> => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      requests.push(Buffer.concat(chunks).toString("utf8"));
      const first = requests.length === 1;
      if (first && firstReplyDelayMs > 0) {
        await delay(firstReplyDelayMs);
      }
      if (family === "openai") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          first
            ? openAiCompletion(
                {
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: toolName,
                        arguments: JSON.stringify(toolArgs),
                      },
                    },
                  ],
                },
                "tool_calls",
              )
            : openAiCompletion({ content: "done" }, "stop"),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (family === "anthropic") {
        res.end(
          first
            ? anthropicToolTurn(toolName, toolArgs)
            : anthropicTextTurn("done"),
        );
        return;
      }
      res.end(
        first
          ? geminiEvent([{ functionCall: { name: toolName, args: toolArgs } }])
          : geminiEvent([{ text: "done" }]),
      );
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  return {
    requests,
    port: typeof address === "object" && address ? address.port : 0,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

const MODELS: Record<Family, string> = {
  anthropic: "claude-3-5-sonnet-20241022",
  openai: "gpt-4o-mini",
  vertex: "gemini-2.0-flash",
};

const FAMILY_LABEL: Record<Family, string> = {
  anthropic: "Anthropic stream",
  openai: "OpenAI generate",
  vertex: "Vertex stream",
};

/** Env the Anthropic SDK reads; set per case, then restored. */
const withFamilyEnv = (family: Family, port: number): (() => void) => {
  const values: Record<string, string> =
    family === "anthropic"
      ? {
          ANTHROPIC_API_KEY: "test-key",
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
          ANTHROPIC_AUTH_METHOD: "api_key",
        }
      : {};
  const saved = new Map(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  for (const [key, value] of Object.entries(values)) {
    process.env[key] = value;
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
};

const familyCredentials = (family: Family, port: number) =>
  family === "openai"
    ? {
        openai: {
          apiKey: "sk-mock-local-server",
          baseURL: `http://127.0.0.1:${port}/v1`,
        },
      }
    : family === "vertex"
      ? {
          vertex: {
            apiKey: "express-key",
            baseURL: `http://127.0.0.1:${port}`,
          },
        }
      : undefined;

type TurnClocks = {
  toolTimeoutMs?: number;
  turnTimeoutMs?: number;
  stallTimeoutMs?: number;
  abortSignal?: AbortSignal;
};

/** One turn on `family` whose model calls the stand-in's tool. */
const runTurn = async (
  neurolink: NeuroLink,
  family: Family,
  port: number,
  clocks: TurnClocks,
): Promise<{ value?: unknown; error?: unknown }> => {
  const credentials = familyCredentials(family, port);
  const request = {
    input: { text: "call the tool" },
    provider: family,
    model: MODELS[family],
    maxTokens: 32,
    maxSteps: 3,
    disableTools: false,
    disableInternalFallback: true,
    ...clocks,
    ...(credentials ? { credentials } : {}),
  };
  if (family === "openai") {
    return settle(neurolink.generate(request));
  }
  return settle(
    (async () => {
      const { stream } = await neurolink.stream(request);
      for await (const chunk of stream) {
        void chunk;
      }
    })(),
  );
};

type ClockTurn = {
  /** Confirm the tool, answering after this long; an ungated tool otherwise. */
  cardHoldMs?: number;
  /** How long the tool works once it runs. */
  workMs: number;
  /** How long the model takes to send its tool call. */
  modelDelayMs?: number;
  clocks: TurnClocks;
};

type ClockOutcome = {
  cards: number;
  runs: number;
  /** The model was sent the tool's own result. */
  modelGotResult: boolean;
  /** When the turn settled, measured from the card's answer (or its start). */
  settledAfterAnswerMs: number;
};

/** A turn whose registered tool is (or is not) confirmed, under `clocks`. */
const runClockTurn = async (
  family: Family,
  plan: ClockTurn,
): Promise<ClockOutcome> => {
  const server = await startStandIn(family, GATED_TOOL, {}, plan.modelDelayMs);
  const restore = withFamilyEnv(family, server.port);
  const gated = plan.cardHoldMs !== undefined;
  const { neurolink, cards, runs } = gatedHost(
    { workMs: plan.workMs },
    gated ? {} : { dangerousActions: ["some_other_tool"] },
  );
  if (plan.cardHoldMs !== undefined) {
    cards.answerWith(true, plan.cardHoldMs);
  }
  const startedAt = Date.now();
  try {
    await runTurn(neurolink, family, server.port, plan.clocks);
    const settledAt = Date.now();
    // Long enough for anything the turn left running to show itself.
    await delay(plan.workMs + 300);
    return {
      cards: cards.ids.length,
      runs: runs.length,
      modelGotResult: server.requests
        .slice(1)
        .some((body) => body.includes(TOOL_OK)),
      settledAfterAnswerMs:
        settledAt - (gated ? cards.answeredAt() : startedAt),
    };
  } finally {
    restore();
    await server.close();
  }
};

// ---------------------------------------------------------------------------
section("2. The turn's deadline and stall watchdog pause while a card waits");
// ---------------------------------------------------------------------------

const TURN_MS = 1500;
const LONG_HOLD_MS = 3000;
const MODEL_DELAY_MS = 900;
const RESUMED_WORK_MS = 1000;

for (const family of ["anthropic", "openai", "vertex"] as const) {
  await test(`${FAMILY_LABEL[family]}: control: a tool that works past turnTimeoutMs ends the turn before its result reaches the model`, async () => {
    const outcome = await runClockTurn(family, {
      workMs: LONG_HOLD_MS,
      clocks: { turnTimeoutMs: TURN_MS, toolTimeoutMs: 20_000 },
    });
    assertCount(outcome.cards, 0, "an ungated tool raised a card");
    assert(
      !outcome.modelGotResult,
      "the turn outlived its deadline: the control proves nothing",
    );
  });

  await test(`${FAMILY_LABEL[family]}: a card open for twice turnTimeoutMs does not end the turn; the approved tool's result reaches the model`, async () => {
    const outcome = await runClockTurn(family, {
      cardHoldMs: LONG_HOLD_MS,
      workMs: 0,
      clocks: { turnTimeoutMs: TURN_MS, toolTimeoutMs: 20_000 },
    });
    assertCount(outcome.cards, 1, "the call did not raise exactly one card");
    assertCount(outcome.runs, 1, "the approved tool did not run exactly once");
    assert(
      outcome.modelGotResult,
      "the turn's deadline fired while the card waited",
    );
  });

  await test(`${FAMILY_LABEL[family]}: after the card the turn has the time that was left, not a fresh deadline`, async () => {
    // The model spends MODEL_DELAY_MS of the TURN_MS deadline before it asks
    // for the tool, so about 600 ms are left when the card opens. The tool
    // then works RESUMED_WORK_MS: longer than what was left, shorter than a
    // whole deadline. A turn resumed with what was left ends before the work
    // does; a turn handed a fresh deadline would let the work finish and send
    // its result to the model.
    const outcome = await runClockTurn(family, {
      cardHoldMs: LONG_HOLD_MS,
      modelDelayMs: MODEL_DELAY_MS,
      workMs: RESUMED_WORK_MS,
      clocks: { turnTimeoutMs: TURN_MS, toolTimeoutMs: 20_000 },
    });
    assertCount(outcome.cards, 1, "the call did not raise exactly one card");
    assertCount(outcome.runs, 1, "the approved tool did not run exactly once");
    assert(
      !outcome.modelGotResult,
      "work that outlasted the time left finished: the turn got a fresh deadline",
    );
    assert(
      outcome.settledAfterAnswerMs < RESUMED_WORK_MS - 150,
      `the turn ended ${outcome.settledAfterAnswerMs} ms after approval, not within the time its ${TURN_MS} ms deadline had left`,
    );
  });
}

const STALL_MS = 1000;

await test("Vertex stream: control: a tool that works past stallTimeoutMs stalls the turn", async () => {
  const outcome = await runClockTurn("vertex", {
    workMs: 3500,
    clocks: { stallTimeoutMs: STALL_MS, toolTimeoutMs: 20_000 },
  });
  assert(
    !outcome.modelGotResult,
    "the turn did not stall: the control proves nothing",
  );
});

await test("Vertex stream: a card open for several stallTimeoutMs is not a stalled turn", async () => {
  const outcome = await runClockTurn("vertex", {
    cardHoldMs: 3500,
    workMs: 0,
    clocks: { stallTimeoutMs: STALL_MS, toolTimeoutMs: 20_000 },
  });
  assertCount(outcome.cards, 1, "the call did not raise exactly one card");
  assertCount(outcome.runs, 1, "the approved tool did not run exactly once");
  assert(
    outcome.modelGotResult,
    "the stall watchdog fired while the card waited",
  );
});

// ---------------------------------------------------------------------------
section("A model loop's external MCP call");
// ---------------------------------------------------------------------------

await test("a server's input form answered after the loop's tool bound still answers the model's call", async () => {
  const server = await startStandIn("anthropic", "needs_input", {
    subject: "loop",
  });
  const restore = withFamilyEnv("anthropic", server.port);
  try {
    await withExternalHost([], async ({ neurolink }) => {
      let answer: string | undefined;
      neurolink.setMcpCallMetaProvider((call) =>
        call.toolName === "needs_input" && answer !== undefined
          ? { "fixture/answer": answer }
          : undefined,
      );
      neurolink.setMcpInputRequiredHandler(async ({ resend }) => {
        await delay(1200);
        answer = "approved";
        return resend();
      });
      await runTurn(neurolink, "anthropic", server.port, {
        toolTimeoutMs: 400,
      });
      assert(
        server.requests
          .slice(1)
          .some((body) => body.includes("answered:approved:loop")),
        "the loop's tool bound fired while the person answered the form",
      );
    });
  } finally {
    restore();
    await server.close();
  }
});

await test("a turn aborted while its external call runs sends the server a cancellation", async () => {
  const server = await startStandIn("anthropic", "slow", { ms: 2000 });
  const restore = withFamilyEnv("anthropic", server.port);
  try {
    await withExternalHost([], async ({ neurolink, cancellations }) => {
      const controller = new AbortController();
      const turn = runTurn(neurolink, "anthropic", server.port, {
        toolTimeoutMs: 20_000,
        abortSignal: controller.signal,
      });
      // The model's call is in flight on the server by now.
      for (let i = 0; i < 100 && server.requests.length === 0; i++) {
        await delay(20);
      }
      await delay(500);
      controller.abort();
      await turn;
      for (let i = 0; i < 50 && cancellations() === 0; i++) {
        await delay(100);
      }
      assertCount(
        cancellations(),
        1,
        "the server was not sent exactly one cancellation",
      );
      assert(
        !server.requests.slice(1).some((body) => body.includes("slow:done")),
        "the stopped call's late result reached the model",
      );
      await delay(2000);
    });
  } finally {
    restore();
    await server.close();
  }
});

await test("no case left a rejection unhandled", async () => {
  await delay(200);
  assertCount(unhandledRejections, 0, "a rejection was left unhandled");
});

await runSuite();
