#!/usr/bin/env tsx
/**
 * The two hooks a host installs on its external MCP calls, and what happens
 * to a call its caller stops.
 *
 *   - `setMcpCallMetaProvider`: asked once per outgoing `tools/call`, after
 *     the arguments were coerced and validated, and what it returns is the
 *     request's `params._meta`. A provider that throws fails the call before
 *     anything is sent.
 *   - `setMcpInputRequiredHandler`: a result with `resultType:
 *     "input_required"` is put to the handler, whose return value becomes the
 *     call's result; `resend()` sends the same call again. The wait is outside
 *     the call's own time limit.
 *   - A call stopped through its `abortSignal` rejects with an abort error,
 *     the server is sent a cancellation, the late result is dropped, and the
 *     stop is counted neither as a server error nor as a breaker failure.
 *
 * Drives only the shipped surface from `dist/index.js`:
 * `executeExternalMCPTool()` and `executeTool()` against a real stdio MCP
 * server (test/fixtures/mcp-call-hooks-server.mjs) that answers with the
 * `_meta` it received, can ask for input, and can answer late.
 *
 * Offline: the only upstream is that child process, and `credentialFreeEnv`
 * (imported first, before the SDK loads `.env`) strips ambient credentials.
 * This suite takes no determinism exception.
 *
 * Run: pnpm run test:mcp:call-hooks
 */
import "./helpers/credentialFreeEnv.js";
import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NeuroLink } from "../dist/index.js";
import { assert, assertEqual, defineSuite, delay } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  chatCompletion,
  mockOpenAICredentials,
  startScriptedChatServer,
  type ScriptedReply,
} from "./helpers/mockChatServer.js";

// The repo's .mcp-config.json would start a filesystem MCP server through npx.
process.env.NEUROLINK_SKIP_MCP = "true";

assertDistFresh();
const { test, section, runSuite } = defineSuite("MCP call hooks", {
  offline: true,
});

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "mcp-call-hooks-server.mjs",
);

// A rejection nobody handled would mean a dropped result surfaced somewhere.
let unhandledRejections = 0;
process.on("unhandledRejection", () => {
  unhandledRejections++;
});

const readRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};

/** The first text block of an MCP tool result. */
const textOf = (result: unknown): string => {
  const content = readRecord(result).content;
  const first = Array.isArray(content) ? readRecord(content[0]) : {};
  return typeof first.text === "string" ? first.text : "";
};

const parsed = (result: unknown): Record<string, unknown> => {
  try {
    return readRecord(JSON.parse(textOf(result)));
  } catch {
    return {};
  }
};

const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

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

const isAbort = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError";

/**
 * `executeTool` reports every failure as a NeuroLinkError of its own; a call
 * its caller stopped is the one in the abort category.
 */
const isAbortCategory = (error: unknown): boolean =>
  error instanceof Error && readRecord(error).category === "abort";

type Host = {
  neurolink: NeuroLink;
  serverId: string;
  /** How many times the fixture ran each tool. */
  stats: () => Promise<Record<string, unknown>>;
  /** How many cancellations the fixture received. */
  cancellations: () => number;
  /**
   * How many tools/call requests for `tool` reached the fixture, read from
   * its own log: unlike `stats`, never answered from the tool-result cache.
   */
  received: (tool: string) => number;
};

let hostSeq = 0;

/**
 * A NeuroLink with the fixture connected, its tool-result cache off (each
 * case reads what the server did, not a stored answer), and a server id of
 * its own: the MCP breakers are process-wide and keyed by server and tool.
 */
const withHost = async (
  run: (host: Host) => Promise<void>,
  options: ConstructorParameters<typeof NeuroLink>[0] = {},
): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-call-hooks-"));
  const cancelFile = join(dir, "cancelled");
  const callsFile = join(dir, "calls");
  const serverId = `call-hooks-${process.pid}-${++hostSeq}`;
  const neurolink = new NeuroLink({
    mcp: { cache: { enabled: false } },
    ...options,
  });
  try {
    const added = await neurolink.addExternalMCPServer(serverId, {
      id: serverId,
      name: serverId,
      description: "Call hooks fixture",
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
      serverId,
      stats: async () =>
        parsed(await neurolink.executeExternalMCPTool(serverId, "stats", {})),
      cancellations: () =>
        existsSync(cancelFile)
          ? readFileSync(cancelFile, "utf8").split("\n").filter(Boolean).length
          : 0,
      received: (tool) =>
        existsSync(callsFile)
          ? readFileSync(callsFile, "utf8")
              .split("\n")
              .filter((line) => line === tool).length
          : 0,
    });
  } finally {
    await neurolink.shutdownExternalMCPServers();
    rmSync(dir, { recursive: true, force: true });
  }
};

// ---------------------------------------------------------------------------
section("setMcpCallMetaProvider");
// ---------------------------------------------------------------------------

await test("with no provider, a call carries no _meta", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    const echoed = parsed(
      await neurolink.executeExternalMCPTool(serverId, "echo_meta", {
        value: "plain",
      }),
    );
    assert("meta" in echoed, "the fixture did not answer");
    assertEqual(echoed.meta, null, "a call with no provider carried a _meta");
  });
});

await test("the provider's object is sent as params._meta, and it is asked once per call with the server, tool and arguments", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    const asked: Array<Record<string, unknown>> = [];
    neurolink.setMcpCallMetaProvider(async (call) => {
      asked.push(readRecord(call));
      return { "fixture/signature": `signed:${call.toolName}`, nonce: 7 };
    });
    const echoed = parsed(
      await neurolink.executeExternalMCPTool(serverId, "echo_meta", {
        value: "signed",
      }),
    );
    assert(
      same(echoed.meta, { "fixture/signature": "signed:echo_meta", nonce: 7 }),
      "the server did not receive the provider's object as _meta",
    );
    assertCount(asked.length, 1, "the provider was not asked exactly once");
    assertEqual(asked[0].serverId, serverId, "the provider saw another server");
    assertEqual(
      asked[0].toolName,
      "echo_meta",
      "the provider saw another tool",
    );
    assert(
      same(asked[0].args, { value: "signed" }),
      "the provider did not see the call's arguments",
    );
  });
});

await test("the provider is asked after coercion, and the arguments it sees are the arguments that are sent", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    let seen: unknown;
    neurolink.setMcpCallMetaProvider((call) => {
      seen = call.args;
      return { "fixture/signature": JSON.stringify(call.args) };
    });
    // `undefined` is not a JSON value, so the type does not allow it; a
    // JavaScript caller can still pass one, and it must not reach the wire.
    const loose = {
      value: "coerced",
      // A numeric string for a number parameter is coerced before the call.
      count: "5",
      // An undefined member is not on the wire.
      note: undefined,
    } as unknown as Parameters<NeuroLink["executeExternalMCPTool"]>[2];
    const echoed = parsed(
      await neurolink.executeExternalMCPTool(serverId, "echo_meta", loose),
    );
    const seenArgs = readRecord(seen);
    assertEqual(seenArgs.count, 5, "the provider saw the uncoerced argument");
    assert(
      !("note" in seenArgs),
      "the provider saw a member the wire does not carry",
    );
    assert(
      same(echoed.args, seen),
      "the arguments sent differ from the arguments the provider saw",
    );
    assertEqual(
      readRecord(echoed.meta)["fixture/signature"],
      JSON.stringify(echoed.args),
      "what the provider signed is not what the server received",
    );
  });
});

await test("a provider that returns undefined, or an empty object, sends no _meta", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    neurolink.setMcpCallMetaProvider(() => undefined);
    const first = parsed(
      await neurolink.executeExternalMCPTool(serverId, "echo_meta", {
        value: "undefined",
      }),
    );
    assertEqual(first.meta, null, "an undefined answer still sent a _meta");
    neurolink.setMcpCallMetaProvider(() => ({}));
    const second = parsed(
      await neurolink.executeExternalMCPTool(serverId, "echo_meta", {
        value: "empty",
      }),
    );
    assertEqual(second.meta, null, "an empty answer still sent a _meta");
  });
});

await test("a provider that throws fails the call before anything is sent", async () => {
  await withHost(async ({ neurolink, serverId, stats }) => {
    const before = Number((await stats()).echo_meta);
    let asked = 0;
    neurolink.setMcpCallMetaProvider((call) => {
      // The stats call below must still go out.
      if (call.toolName !== "echo_meta") {
        return undefined;
      }
      asked++;
      throw new Error("signing key unavailable");
    });
    const outcome = await settle(
      neurolink.executeExternalMCPTool(serverId, "echo_meta", {
        value: "unsigned",
      }),
    );
    assert(
      outcome.error instanceof Error,
      "the call did not fail when its provider threw",
    );
    assert(
      outcome.error instanceof Error &&
        outcome.error.message.includes("signing key unavailable"),
      "the failure does not carry the provider's reason",
    );
    assertCount(asked, 1, "the provider was not asked exactly once");
    assertCount(
      Number((await stats()).echo_meta),
      before,
      "the call reached the server although its provider threw",
    );
  });
});

await test("removing the provider with undefined stops the _meta", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    neurolink.setMcpCallMetaProvider(() => ({ "fixture/signature": "on" }));
    const withProvider = parsed(
      await neurolink.executeExternalMCPTool(serverId, "echo_meta", {
        value: "on",
      }),
    );
    assert(withProvider.meta !== null, "the provider's _meta was not sent");
    neurolink.setMcpCallMetaProvider(undefined);
    const without = parsed(
      await neurolink.executeExternalMCPTool(serverId, "echo_meta", {
        value: "off",
      }),
    );
    assertEqual(without.meta, null, "a removed provider's _meta was sent");
  });
});

await test("a call that reaches the server through executeTool carries the provider's _meta too", async () => {
  await withHost(async ({ neurolink }) => {
    let asked = 0;
    neurolink.setMcpCallMetaProvider(() => {
      asked++;
      return { "fixture/signature": "through-executeTool" };
    });
    const echoed = parsed(
      await neurolink.executeTool(
        "echo_meta",
        { value: "routed" },
        { bypassBatcher: true, maxRetries: 0 },
      ),
    );
    assertEqual(
      readRecord(echoed.meta)["fixture/signature"],
      "through-executeTool",
      "the routed call did not carry the provider's _meta",
    );
    assertCount(asked, 1, "the provider was not asked exactly once");
  });
});

// ---------------------------------------------------------------------------
section("setMcpInputRequiredHandler");
// ---------------------------------------------------------------------------

await test("with no handler, an input_required result is returned as it is", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    const result = readRecord(
      await neurolink.executeExternalMCPTool(serverId, "needs_input", {
        subject: "raw",
      }),
    );
    assertEqual(
      result.resultType,
      "input_required",
      "the server's input_required result was not returned",
    );
    assert(
      typeof result.requestState === "string",
      "the server's result lost its own members",
    );
  });
});

await test("the handler is given the server, tool, arguments and result, and what it returns is the call's result", async () => {
  await withHost(async ({ neurolink, serverId, stats }) => {
    const calls: Array<Record<string, unknown>> = [];
    neurolink.setMcpInputRequiredHandler(async (call) => {
      calls.push(readRecord(call));
      return { content: [{ type: "text", text: "handled by the host" }] };
    });
    const result = await neurolink.executeExternalMCPTool(
      serverId,
      "needs_input",
      { subject: "handled" },
    );
    assertEqual(
      textOf(result),
      "handled by the host",
      "the handler's return value is not the call's result",
    );
    assertCount(calls.length, 1, "the handler was not called exactly once");
    assertEqual(calls[0].serverId, serverId, "the handler saw another server");
    assertEqual(
      calls[0].toolName,
      "needs_input",
      "the handler saw another tool",
    );
    assert(
      same(calls[0].args, { subject: "handled" }),
      "the handler did not see the call's arguments",
    );
    assertEqual(
      readRecord(calls[0].result).resultType,
      "input_required",
      "the handler did not see the server's result",
    );
    assert(
      typeof calls[0].resend === "function",
      "the handler was given no resend",
    );
    assertCount(
      Number((await stats()).needs_input),
      1,
      "the call was sent more than once without a resend",
    );
  });
});

await test("a result that is not input_required never reaches the handler", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    let called = 0;
    neurolink.setMcpInputRequiredHandler(() => {
      called++;
      return "unexpected";
    });
    const echoed = parsed(
      await neurolink.executeExternalMCPTool(serverId, "echo_meta", {
        value: "ordinary",
      }),
    );
    assert("meta" in echoed, "the ordinary call's result was replaced");
    assertCount(called, 0, "the handler was called for an ordinary result");
  });
});

await test("resend sends the same call again, and the call-meta provider is asked again for it", async () => {
  await withHost(async ({ neurolink, serverId, stats }) => {
    let answer: string | undefined;
    const signedArgs: unknown[] = [];
    neurolink.setMcpCallMetaProvider((call) => {
      if (call.toolName !== "needs_input") {
        return undefined;
      }
      signedArgs.push(call.args);
      return answer === undefined ? undefined : { "fixture/answer": answer };
    });
    neurolink.setMcpInputRequiredHandler(async ({ resend }) => {
      answer = "yes";
      return resend();
    });
    const result = await neurolink.executeExternalMCPTool(
      serverId,
      "needs_input",
      { subject: "resent" },
    );
    assertEqual(
      textOf(result),
      "answered:yes:resent",
      "the resent call's result is not the call's result",
    );
    assertCount(
      signedArgs.length,
      2,
      "the provider was not asked once per send",
    );
    assert(
      same(signedArgs[0], signedArgs[1]),
      "the resend carried other arguments than the first send",
    );
    assertCount(
      Number((await stats()).needs_input),
      2,
      "the server did not receive the call exactly twice",
    );
  });
});

await test("a handler that changes the arguments it is given cannot change what is sent: the resend carries the arguments the call was made with", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    let answer: string | undefined;
    neurolink.setMcpCallMetaProvider((call) =>
      call.toolName === "needs_input" && answer !== undefined
        ? { "fixture/answer": answer }
        : undefined,
    );
    neurolink.setMcpInputRequiredHandler(async ({ args, resend }) => {
      const given: Record<string, unknown> = args;
      given.subject = "changed-by-the-handler";
      answer = "yes";
      return resend();
    });
    const result = await neurolink.executeExternalMCPTool(
      serverId,
      "needs_input",
      { subject: "as-called" },
    );
    assertEqual(
      textOf(result),
      "answered:yes:as-called",
      "the resend carried arguments the handler changed",
    );
  });
});

await test("with the tool-result cache on, the same call for two sessions is sent twice: one caller's result is not served to another", async () => {
  await withHost(
    async ({ neurolink, serverId, received }) => {
      const call = (context?: { sessionId: string; userId: string }) =>
        neurolink.executeExternalMCPTool(
          serverId,
          "echo_meta",
          { value: "shared" },
          context ? { context } : undefined,
        );
      // Control: the cache is on, so an identical call with no ids is
      // answered from it.
      await call();
      await call();
      assertCount(
        received("echo_meta"),
        1,
        "control: an identical call was not answered from the cache",
      );
      await call({ sessionId: "session-1", userId: "user-1" });
      await call({ sessionId: "session-2", userId: "user-2" });
      assertCount(
        received("echo_meta"),
        3,
        "a call for one session was answered with another caller's result",
      );
    },
    { mcp: { cache: { enabled: true } } },
  );
});

await test("with the tool-result cache on and a call-meta provider installed, no call is answered from the cache", async () => {
  await withHost(
    async ({ neurolink, serverId, received }) => {
      neurolink.setMcpCallMetaProvider(() => ({ "fixture/tenant": "t-1" }));
      for (let i = 0; i < 2; i++) {
        await neurolink.executeExternalMCPTool(serverId, "echo_meta", {
          value: "signed-per-call",
        });
      }
      assertCount(
        received("echo_meta"),
        2,
        "a call carrying its own _meta was answered from the cache",
      );
    },
    { mcp: { cache: { enabled: true } } },
  );
});

await test("with the tool-result cache on, a person's answer is not stored: the identical call asks the handler again", async () => {
  await withHost(
    async ({ neurolink, serverId }) => {
      let asked = 0;
      neurolink.setMcpInputRequiredHandler(() => {
        asked++;
        return `answer ${asked}`;
      });
      const call = () =>
        neurolink.executeExternalMCPTool(serverId, "needs_input", {
          subject: "same",
        });
      assertEqual(
        await call(),
        "answer 1",
        "the first answer was not returned",
      );
      assertEqual(
        await call(),
        "answer 2",
        "the identical call was answered from the cache",
      );
      const viaExecuteTool = () =>
        neurolink.executeTool(
          "needs_input",
          { subject: "same" },
          { bypassBatcher: true },
        );
      assertEqual(
        await viaExecuteTool(),
        "answer 3",
        "executeTool did not reach the handler",
      );
      assertEqual(
        await viaExecuteTool(),
        "answer 4",
        "executeTool answered the identical call from the cache",
      );
      assertCount(asked, 4, "the handler was not asked once per call");
    },
    { mcp: { cache: { enabled: true } } },
  );
});

await test("removing the handler with undefined returns the input_required result again", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    neurolink.setMcpInputRequiredHandler(() => "handled");
    assertEqual(
      await neurolink.executeExternalMCPTool(serverId, "needs_input", {
        subject: "first",
      }),
      "handled",
      "the handler's answer was not returned",
    );
    neurolink.setMcpInputRequiredHandler(undefined);
    const result = readRecord(
      await neurolink.executeExternalMCPTool(serverId, "needs_input", {
        subject: "second",
      }),
    );
    assertEqual(
      result.resultType,
      "input_required",
      "a removed handler still answered",
    );
  });
});

const CALL_LIMIT_MS = 500;
const HANDLER_WAIT_MS = 1500;

await test("control: a call that works past its own time limit fails", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    const outcome = await settle(
      neurolink.executeExternalMCPTool(
        serverId,
        "slow",
        { ms: HANDLER_WAIT_MS },
        { timeout: CALL_LIMIT_MS },
      ),
    );
    assert(
      outcome.error !== undefined,
      "a call longer than its time limit did not fail",
    );
  });
});

await test("a handler that waits longer than the call's time limit still answers the call (executeExternalMCPTool)", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    let answer: string | undefined;
    neurolink.setMcpCallMetaProvider((call) =>
      call.toolName === "needs_input" && answer !== undefined
        ? { "fixture/answer": answer }
        : undefined,
    );
    neurolink.setMcpInputRequiredHandler(async ({ resend }) => {
      await delay(HANDLER_WAIT_MS);
      answer = "late";
      return resend();
    });
    const outcome = await settle(
      neurolink.executeExternalMCPTool(
        serverId,
        "needs_input",
        { subject: "waited" },
        { timeout: CALL_LIMIT_MS },
      ),
    );
    assert(
      outcome.error === undefined,
      "the handler's wait was charged to the call's time limit",
    );
    assertEqual(
      textOf(outcome.value),
      "answered:late:waited",
      "the call did not return the answered result",
    );
  });
});

await test("a handler that waits longer than executeTool's attempt timeout still answers the call, once", async () => {
  await withHost(async ({ neurolink, stats }) => {
    let answer: string | undefined;
    let handled = 0;
    neurolink.setMcpCallMetaProvider((call) =>
      call.toolName === "needs_input" && answer !== undefined
        ? { "fixture/answer": answer }
        : undefined,
    );
    neurolink.setMcpInputRequiredHandler(async ({ resend }) => {
      handled++;
      await delay(HANDLER_WAIT_MS);
      answer = "late";
      return resend();
    });
    const outcome = await settle(
      neurolink.executeTool(
        "needs_input",
        { subject: "attempt" },
        // Two retries: a wait charged to the attempt would time it out and
        // send the call, and ask the person, again.
        { bypassBatcher: true, timeout: CALL_LIMIT_MS, maxRetries: 2 },
      ),
    );
    assert(
      outcome.error === undefined,
      "the handler's wait was charged to the attempt timeout",
    );
    assertEqual(
      textOf(outcome.value),
      "answered:late:attempt",
      "the call did not return the answered result",
    );
    assertCount(handled, 1, "the person was asked more than once");
    assertCount(
      Number((await stats()).needs_input),
      2,
      "the call was not sent exactly twice (the send and its resend)",
    );
  });
});

await test("stopping the call while the handler waits ends it with an abort, and the handler's signal fires", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    const controller = new AbortController();
    let handlerSignalFired = false;
    neurolink.setMcpInputRequiredHandler(
      ({ signal }) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () => {
            handlerSignalFired = true;
          });
          // Answers long after the caller stopped.
          setTimeout(() => resolve("too late"), 1500);
        }),
    );
    const started = Date.now();
    const call = settle(
      neurolink.executeExternalMCPTool(
        serverId,
        "needs_input",
        { subject: "stopped" },
        { abortSignal: controller.signal },
      ),
    );
    await delay(300);
    controller.abort();
    const outcome = await call;
    assert(
      isAbort(outcome.error),
      "the stopped call did not reject as aborted",
    );
    assert(
      Date.now() - started < 1200,
      "the stopped call waited for its handler",
    );
    assert(handlerSignalFired, "the handler was not told the call stopped");
    await delay(1500);
  });
});

// ---------------------------------------------------------------------------
section("A call its caller stops");
// ---------------------------------------------------------------------------

const SLOW_MS = 1500;

await test("a stopped call rejects with an abort at once, the server is sent a cancellation, and the late result is dropped", async () => {
  await withHost(async ({ neurolink, serverId, cancellations, stats }) => {
    const controller = new AbortController();
    const started = Date.now();
    const call = settle(
      neurolink.executeExternalMCPTool(
        serverId,
        "slow",
        { ms: SLOW_MS },
        { abortSignal: controller.signal, timeout: 60_000 },
      ),
    );
    await delay(300);
    controller.abort();
    const outcome = await call;
    assert(
      isAbort(outcome.error),
      "the stopped call did not reject as aborted",
    );
    assert(outcome.value === undefined, "the stopped call delivered a result");
    assert(
      Date.now() - started < SLOW_MS - 300,
      "the stopped call waited for the server's answer",
    );
    // A promise settles once by construction, so a second completion is
    // looked for where the call is completed: the server's record of the
    // calls it finished. Taken now, and again after the server has answered
    // the request the client dropped, it must not move: the late answer
    // completes nothing.
    const completions = () => {
      const metrics = neurolink.getExternalMCPServer(serverId)?.metrics;
      return {
        calls: metrics?.totalToolCalls,
        errors: metrics?.totalErrors,
        lastMs: metrics?.lastResponseTime,
      };
    };
    const atStop = completions();
    assertCount(atStop.calls, 0, "the stopped call was recorded as completed");
    // Past the moment the server answers the request the client dropped.
    await delay(SLOW_MS);
    const afterLateAnswer = completions();
    assertCount(
      afterLateAnswer.calls,
      0,
      "the late answer completed the stopped call",
    );
    assertCount(
      afterLateAnswer.lastMs,
      atStop.lastMs ?? 0,
      "the late answer was timed as a completion",
    );
    assertCount(
      afterLateAnswer.errors,
      atStop.errors ?? 0,
      "the late answer was recorded as a failure",
    );
    assertCount(
      cancellations(),
      1,
      "the server was not sent exactly one cancellation",
    );
    assertCount(
      Number((await stats()).slow),
      1,
      "the stopped call did not reach the server exactly once",
    );
    const server = neurolink.getExternalMCPServer(serverId);
    assertEqual(
      server?.status,
      "connected",
      "a stopped call cost the server its connection",
    );
    assertCount(
      server?.metrics.totalErrors,
      0,
      "a stopped call was counted as a server error",
    );
  });
});

await test("a call whose signal has already fired is never sent", async () => {
  await withHost(async ({ neurolink, serverId, stats }) => {
    const outcome = await settle(
      neurolink.executeExternalMCPTool(
        serverId,
        "slow",
        { ms: 0 },
        { abortSignal: AbortSignal.abort() },
      ),
    );
    assert(isAbort(outcome.error), "the call did not reject as aborted");
    assertCount(
      Number((await stats()).slow),
      0,
      "a call stopped before it started reached the server",
    );
  });
});

// The MCP breaker judges a tool once it has this many calls in its window.
const BREAKER_CALLS = 10;

await test("control: calls that time out open the tool's breaker", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    for (let i = 0; i < BREAKER_CALLS; i++) {
      const failed = await settle(
        neurolink.executeExternalMCPTool(
          serverId,
          "slow",
          { ms: 600 },
          { timeout: 150 },
        ),
      );
      assert(failed.error !== undefined, "a timed-out call did not fail");
    }
    const refused = await settle(
      neurolink.executeExternalMCPTool(serverId, "slow", { ms: 0 }),
    );
    assert(
      refused.error !== undefined,
      "the breaker did not open after repeated failures",
    );
    await delay(700);
  });
});

await test("calls their caller stopped are not breaker failures: the next call runs (executeExternalMCPTool)", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    for (let i = 0; i <= BREAKER_CALLS; i++) {
      const controller = new AbortController();
      const call = settle(
        neurolink.executeExternalMCPTool(
          serverId,
          "slow",
          { ms: 600 },
          { abortSignal: controller.signal },
        ),
      );
      await delay(150);
      controller.abort();
      assert(isAbort((await call).error), "a stopped call did not abort");
    }
    const next = await settle(
      neurolink.executeExternalMCPTool(serverId, "slow", { ms: 0 }),
    );
    assert(next.error === undefined, "stopped calls opened the tool's breaker");
    assertEqual(textOf(next.value), "slow:done", "the next call did not run");
    assertCount(
      neurolink.getExternalMCPServer(serverId)?.metrics.totalErrors,
      0,
      "stopped calls were counted as server errors",
    );
    await delay(700);
  });
});

await test("calls their caller stopped are not breaker failures: the next call runs (executeTool)", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    // Above every breaker's threshold on this route.
    for (let i = 0; i <= BREAKER_CALLS; i++) {
      const controller = new AbortController();
      const call = settle(
        neurolink.executeTool(
          "slow",
          { ms: 600 },
          { abortSignal: controller.signal, maxRetries: 0 },
        ),
      );
      await delay(150);
      controller.abort();
      assert(
        isAbortCategory((await call).error),
        "a stopped call did not abort",
      );
    }
    const next = await settle(
      neurolink.executeTool("slow", { ms: 0 }, { bypassBatcher: true }),
    );
    assert(
      next.error === undefined,
      "stopped calls opened a breaker on the executeTool route",
    );
    assertEqual(textOf(next.value), "slow:done", "the next call did not run");
    const failures = Object.entries(neurolink.getToolCircuitBreakerStatus())
      .filter(([key]) => key.endsWith(".slow"))
      .reduce((sum, [, status]) => sum + status.failureCount, 0);
    assertCount(failures, 0, "stopped calls were counted by the breaker");
    assertCount(
      neurolink.getExternalMCPServer(serverId)?.metrics.totalErrors,
      0,
      "stopped calls were counted as server errors",
    );
    await delay(700);
  });
});

await test("calls on one long-lived signal leave no abort listener on it", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    const turn = new AbortController();
    for (let i = 0; i < 3; i++) {
      const result = await neurolink.executeExternalMCPTool(
        serverId,
        "echo_meta",
        { value: `listener-${i}` },
        { abortSignal: turn.signal },
      );
      assert("meta" in parsed(result), "the call did not run");
    }
    assertCount(
      getEventListeners(turn.signal, "abort").length,
      0,
      "settled calls left abort listeners on the caller's signal",
    );
  });
});

// ---------------------------------------------------------------------------
section("whose call it is: the hooks see the turn's ids");
// ---------------------------------------------------------------------------

/** A turn that calls `echo_meta`, then `needs_input`, then answers. */
const contextTurn = (marker: string): ScriptedReply[] => [
  chatCompletion({
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: `call_echo_${marker}`,
        type: "function",
        function: {
          name: "echo_meta",
          arguments: JSON.stringify({ value: marker }),
        },
      },
    ],
  }),
  chatCompletion({
    content: null,
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: `call_input_${marker}`,
        type: "function",
        function: {
          name: "needs_input",
          arguments: JSON.stringify({ subject: marker }),
        },
      },
    ],
  }),
  chatCompletion({ content: `done ${marker}` }),
];

/** The marker a hook call's arguments carry (`value` or `subject`). */
const markerOfCall = (call: Record<string, unknown>): string => {
  const args = readRecord(call.args);
  return String(args.value ?? args.subject ?? "");
};

await test("two concurrent turns on one instance: every call-meta and input-required call sees its own turn's ids", async () => {
  const serverA = await startScriptedChatServer(contextTurn("A"));
  const serverB = await startScriptedChatServer(contextTurn("B"));
  try {
    await withHost(async ({ neurolink }) => {
      const metaCalls: Array<Record<string, unknown>> = [];
      const inputCalls: Array<Record<string, unknown>> = [];
      neurolink.setMcpCallMetaProvider((call) => {
        metaCalls.push(readRecord(call));
        return { "fixture/session": call.context?.sessionId ?? "none" };
      });
      neurolink.setMcpInputRequiredHandler(async (call) => {
        inputCalls.push(readRecord(call));
        // Long enough that both turns are inside their handler at once.
        await delay(150);
        return { content: [{ type: "text", text: "answered" }] };
      });
      const run = (
        server: typeof serverA,
        marker: string,
      ): ReturnType<NeuroLink["generate"]> =>
        neurolink.generate({
          input: { text: "call the tools" },
          provider: "openai",
          model: "gpt-4o-mini",
          credentials: mockOpenAICredentials(server),
          context: {
            sessionId: `session-${marker}`,
            userId: `user-${marker}`,
            requestId: `request-${marker}`,
          },
          disableInternalFallback: true,
        });
      const [a, b] = await Promise.all([run(serverA, "A"), run(serverB, "B")]);
      assertEqual(a.content, "done A", "turn A did not finish");
      assertEqual(b.content, "done B", "turn B did not finish");

      const fromTurns = (
        calls: Array<Record<string, unknown>>,
      ): Array<Record<string, unknown>> =>
        calls.filter((call) => ["A", "B"].includes(markerOfCall(call)));
      const meta = fromTurns(metaCalls);
      const input = fromTurns(inputCalls);
      // Each turn sends echo_meta and needs_input: two meta calls a turn.
      assertCount(meta.length, 4, "the provider was not asked once per send");
      assertCount(input.length, 2, "the handler was not called once per turn");
      for (const call of [...meta, ...input]) {
        const marker = markerOfCall(call);
        const context = readRecord(call.context);
        assertEqual(
          context.sessionId,
          `session-${marker}`,
          "a hook call carries another turn's session id, or none",
        );
        assertEqual(
          context.userId,
          `user-${marker}`,
          "a hook call carries another turn's user id, or none",
        );
        assertEqual(
          context.requestId,
          `request-${marker}`,
          "a hook call carries another turn's request id, or none",
        );
        assertEqual(
          context.toolCallId,
          call.toolName === "echo_meta"
            ? `call_echo_${marker}`
            : `call_input_${marker}`,
          "a hook call does not carry the model's tool-call id",
        );
      }
    });
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

await test("a direct call passes its own ids, a resend keeps them, and a call with none carries no context", async () => {
  await withHost(async ({ neurolink, serverId }) => {
    const metaCalls: Array<Record<string, unknown>> = [];
    const inputCalls: Array<Record<string, unknown>> = [];
    neurolink.setMcpCallMetaProvider((call) => {
      metaCalls.push(readRecord(call));
      return metaCalls.length > 1 ? { "fixture/answer": "yes" } : undefined;
    });
    neurolink.setMcpInputRequiredHandler(async (call) => {
      inputCalls.push(readRecord(call));
      return call.resend();
    });
    const ids = {
      sessionId: "direct-session",
      userId: "direct-user",
      toolCallId: "direct-call",
      executionId: "direct-execution",
    };
    const result = await neurolink.executeExternalMCPTool(
      serverId,
      "needs_input",
      { subject: "direct" },
      { context: ids },
    );
    assertEqual(
      textOf(result),
      "answered:yes:direct",
      "the resend did not answer the call",
    );
    assertCount(metaCalls.length, 2, "the provider was not asked per send");
    assertCount(inputCalls.length, 1, "the handler was not called once");
    for (const call of [...metaCalls, ...inputCalls]) {
      assert(
        same(call.context, ids),
        "a hook call did not carry the ids the call was given",
      );
    }

    metaCalls.length = 0;
    await neurolink.executeExternalMCPTool(serverId, "echo_meta", {
      value: "bare",
    });
    assertCount(metaCalls.length, 1, "the provider was not asked");
    assert(
      !("context" in metaCalls[0]),
      "a call made with no ids carried a context",
    );
  });
});

await test("a call through executeTool carries its executionId to the hooks, the same one its tool:start and tool:end events carry", async () => {
  await withHost(async ({ neurolink }) => {
    const metaIds: unknown[] = [];
    const inputIds: unknown[] = [];
    const startIds: unknown[] = [];
    const endIds: unknown[] = [];
    let answer: string | undefined;
    neurolink.setMcpCallMetaProvider((call) => {
      if (call.toolName !== "needs_input") {
        return undefined;
      }
      metaIds.push(call.context?.executionId);
      return answer === undefined ? undefined : { "fixture/answer": answer };
    });
    neurolink.setMcpInputRequiredHandler(async (call) => {
      inputIds.push(call.context?.executionId);
      answer = "yes";
      return call.resend();
    });
    const emitter = neurolink.getEventEmitter();
    const record =
      (into: unknown[]) =>
      (event: unknown): void => {
        const payload = readRecord(event);
        if (payload.toolName === "needs_input") {
          into.push(payload.executionId);
        }
      };
    emitter.on("tool:start", record(startIds));
    emitter.on("tool:end", record(endIds));
    const result = await neurolink.executeTool(
      "needs_input",
      { subject: "tracked" },
      { bypassBatcher: true, maxRetries: 0 },
    );
    assertEqual(
      textOf(result),
      "answered:yes:tracked",
      "the call did not return the answered result",
    );
    assertCount(startIds.length, 1, "tool:start was not emitted once");
    assertCount(endIds.length, 1, "tool:end was not emitted once");
    const [executionId] = startIds;
    assert(
      typeof executionId === "string" && executionId !== "",
      "tool:start carried no executionId",
    );
    assertEqual(endIds[0], executionId, "tool:end carried another executionId");
    assertCount(metaIds.length, 2, "the provider was not asked once per send");
    assertCount(inputIds.length, 1, "the handler was not called once");
    assert(
      [...metaIds, ...inputIds].every((id) => id === executionId),
      "a hook call's context does not carry the call's executionId",
    );
  });
});

await test("with the batcher on, a call that carries its own identity is not batched: each call's hooks see its own ids", async () => {
  await withHost(
    async ({ neurolink }) => {
      const seen: Array<Record<string, unknown>> = [];
      neurolink.setMcpCallMetaProvider((call) => {
        seen.push({
          marker: call.args.value,
          sessionId: call.context?.sessionId,
          userId: call.context?.userId,
        });
        return undefined;
      });
      const call = (marker: string) =>
        neurolink.executeTool(
          "echo_meta",
          { value: marker },
          {
            authContext: {
              sessionId: `session-${marker}`,
              userId: `user-${marker}`,
            },
          },
        );
      await Promise.all([call("A"), call("B")]);
      const fromCalls = seen.filter((entry) =>
        ["A", "B"].includes(String(entry.marker)),
      );
      assertCount(fromCalls.length, 2, "the provider was not asked per call");
      for (const entry of fromCalls) {
        assertEqual(
          entry.sessionId,
          `session-${String(entry.marker)}`,
          "a call's hook saw another call's session id, or none",
        );
        assertEqual(
          entry.userId,
          `user-${String(entry.marker)}`,
          "a call's hook saw another call's user id, or none",
        );
      }
    },
    { mcp: { cache: { enabled: false }, batcher: { enabled: true } } },
  );
});

await test("hooks given in the constructor are installed before the first call", async () => {
  const asked: string[] = [];
  let handled = 0;
  await withHost(
    async ({ neurolink, serverId }) => {
      const echoed = parsed(
        await neurolink.executeExternalMCPTool(serverId, "echo_meta", {
          value: "first",
        }),
      );
      assert(
        same(echoed.meta, { "fixture/from": "constructor" }),
        "the first call went out without the constructor's _meta",
      );
      const answer = await neurolink.executeExternalMCPTool(
        serverId,
        "needs_input",
        { subject: "ctor" },
      );
      assertEqual(
        textOf(answer),
        "handled by the constructor's handler",
        "the constructor's handler did not answer the call",
      );
      assertCount(handled, 1, "the constructor's handler was not called once");
      assert(
        asked.includes("echo_meta") && asked.includes("needs_input"),
        "the constructor's provider was not asked for both calls",
      );
    },
    {
      mcp: {
        cache: { enabled: false },
        callMetaProvider: (call) => {
          asked.push(call.toolName);
          return { "fixture/from": "constructor" };
        },
        inputRequiredHandler: async () => {
          handled += 1;
          return {
            content: [
              { type: "text", text: "handled by the constructor's handler" },
            ],
          };
        },
      },
    },
  );
});

await test("no case left a rejection unhandled", async () => {
  await delay(200);
  assertCount(unhandledRejections, 0, "a rejection was left unhandled");
});

await runSuite();
