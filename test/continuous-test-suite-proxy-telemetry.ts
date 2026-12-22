#!/usr/bin/env tsx
/**
 * Determinism exception (CLAUDE.md rule 15): delayed and partially successful
 * filesystem writes, recorded upstream stream faults, and terminal-frame close
 * races cannot be produced on demand with a live provider. Fixtures drive the
 * real HTTP application and built analyze CLI in an isolated home. Every
 * provider response is recorded; the installed proxy is never a test target.
 */
import "./helpers/proxyTestIsolation.js";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assert, assertEqual, defineSuite, runCLI } from "./helpers/harness.js";
import {
  __proxyLifecycleTestHooks,
  configureProxyLifecycleLogger,
  flushProxyLifecycleEvents,
  getProxyLifecycleLoggerSnapshot,
  logProxyLifecycleEvent,
  persistProxyLifecycleAcceptance,
  resetProxyLifecycleLoggerForTests,
} from "../src/lib/proxy/proxyLifecycle.js";
import {
  initRequestLogger,
  cleanupLogsAt,
  logRequest,
  logBodyCapture,
  getRequestLoggerSnapshot,
  flushRequestLogs,
  __requestLoggerTestHooks,
} from "../src/lib/proxy/requestLogger.js";
import { createProxyStartApp } from "../src/cli/commands/proxy.js";
import { getProxyActivitySnapshot } from "../src/lib/proxy/proxyActivity.js";
import { ProxyRuntimeConfigStore } from "../src/lib/proxy/runtimeConfig.js";
import { tokenStore } from "../src/lib/auth/tokenStore.js";

import { __bodyCaptureWorkerTestHooks } from "../src/lib/proxy/bodyCaptureWorker.js";

process.env.NEUROLINK_PROXY_BODY_CAPTURE = "true"; // body capture is opt-in
await __bodyCaptureWorkerTestHooks.reset(
  new URL("../dist/proxy/bodyCaptureWorkerEntry.js", import.meta.url),
);

const { test, runSuite } = defineSuite("Proxy Telemetry Accuracy", {
  offline: true,
});
const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
/**
 * Wait for asynchronous fixture bookkeeping with a bounded, failure-reporting deadline.
 */
async function eventually(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!predicate() && Date.now() < deadline) {
    await pause(5);
  }
  assert(predicate(), "terminal bookkeeping did not settle");
}
async function withWriter(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-writer-"));
  resetProxyLifecycleLoggerForTests();
  configureProxyLifecycleLogger({
    enabled: true,
    logDir: dir,
    flushIntervalMs: 10_000,
  });
  try {
    await run(dir);
  } finally {
    await flushProxyLifecycleEvents();
    resetProxyLifecycleLoggerForTests();
    await rm(dir, { recursive: true, force: true });
  }
}
function enqueue(id = "one") {
  logProxyLifecycleEvent({
    event: "request_accepted",
    requestId: id,
    method: "POST",
    path: "/v1/messages",
  });
}
/**
 * Read records from one isolated fixture journal using its generated daily filename.
 */
async function lines(
  dir: string,
  prefix: string,
): Promise<Array<Record<string, unknown>>> {
  const file = join(
    dir,
    `${prefix}-${new Date().toISOString().slice(0, 10)}.jsonl`,
  );
  return (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

await test("offline analysis and the account ledger price 1-hour cache writes at the 1h rate", async () => {
  const { calculateCost } = await import("../src/lib/utils/pricing.js");
  const { analyzeProxyLogs } =
    await import("../src/lib/proxy/proxyAnalysis.js");
  const { readAccountUsage, resetAccountLedgerCache } =
    await import("../src/lib/proxy/accountLedger.js");
  const date = "2026-01-15";
  const row = (requestId: string, oneHour?: number) => ({
    timestamp: `${date}T00:00:05.000Z`,
    requestId,
    method: "POST",
    path: "/v1/messages",
    model: "claude-sonnet-4-6",
    provider: "anthropic",
    account: "one-hour@fixture",
    accountType: "oauth",
    responseStatus: 200,
    responseTimeMs: 10,
    inputTokens: 1_000,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheCreationTokens: 300_000,
    inputIncludesCachedTokens: false,
    ...(oneHour === undefined ? {} : { cacheCreation1hTokens: oneHour }),
  });
  const usage = {
    input: 1_000,
    output: 100,
    total: 301_100,
    cacheCreationTokens: 300_000,
  };
  // claude-sonnet-4-6 is priced from its manifest entry, the path that used
  // to drop the 1h rate: 100k of the 300k writes at 6.0/MTok, not 3.75.
  const split = calculateCost("anthropic", "claude-sonnet-4-6", {
    ...usage,
    cacheCreation1hTokens: 100_000,
  });
  const unsplit = calculateCost("anthropic", "claude-sonnet-4-6", usage);
  assert(split > unsplit, "fixture: the 1h share must change the price");

  const root = await mkdtemp(join(tmpdir(), "neurolink-1h-cost-"));
  const prevHome = process.env.HOME;
  try {
    const logsDir = join(root, ".neurolink", "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, `proxy-${date}.jsonl`),
      [row("one-hour-split", 100_000)]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    const report = await analyzeProxyLogs({
      logsDir,
      since: `${date}T00:00:00Z`,
      until: `${date}T00:01:00Z`,
    });
    assertEqual(
      report.cache.estimatedCostUsd,
      Number(split.toFixed(6)),
      "offline analysis must price the 1h share at the 1h rate",
    );

    process.env.HOME = root;
    resetAccountLedgerCache();
    const totals = (await readAccountUsage(date)).get(
      "anthropic:one-hour@fixture",
    );
    assert(totals !== undefined, "the ledger must report the fixture account");
    const ledgerCost = totals?.costUsd ?? Number.NaN;
    assert(
      Math.abs(ledgerCost - split) < 1e-9,
      `the ledger must price the 1h share at the 1h rate (got ${ledgerCost}, want ${split})`,
    );
  } finally {
    if (prevHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = prevHome;
    }
    resetAccountLedgerCache();
    await rm(root, { recursive: true, force: true });
  }
});

await test("an unreported cache breakdown is not counted as a cache miss", async () => {
  // A turn whose provider reported no cache breakdown is unknown, not a miss.
  // Counting it in the hit-rate denominator drags every measured cache rate
  // down by however many such turns arrive — the distortion the observed flags
  // exist to remove. Driven through the real analyzer over a real log file, so
  // the record shape and the reader must actually agree.
  const { analyzeProxyLogs } =
    await import("../src/lib/proxy/proxyAnalysis.js");
  const dir = await mkdtemp(join(tmpdir(), "cache-observation-"));
  try {
    const stamp = new Date();
    const day = stamp.toISOString().slice(0, 10);
    const row = (
      requestId: string,
      cacheReadTokens: number | null,
      observed: boolean | undefined,
    ) =>
      JSON.stringify({
        timestamp: stamp.toISOString(),
        requestId,
        method: "POST",
        path: "/v1/messages",
        model: "gpt-5.6-sol",
        provider: "openai",
        stream: false,
        toolCount: 0,
        account: "fixture",
        accountType: "oauth",
        responseStatus: 200,
        responseTimeMs: 10,
        inputTokens: 1000,
        outputTokens: 10,
        cacheReadTokens,
        cacheCreationTokens: 0,
        inputIncludesCachedTokens: true,
        ...(observed === undefined
          ? {}
          : { cacheReadTokensObserved: observed }),
      });
    await writeFile(
      join(dir, `proxy-${day}.jsonl`),
      [
        // Two turns that genuinely reported: one hit, one real miss => 50%.
        row("hit", 900, true),
        row("miss", 0, true),
        // Two that reported nothing must land in neither half of the ratio.
        row("silent-a", null, false),
        row("silent-b", null, false),
      ].join("\n") + "\n",
      "utf8",
    );

    const report = await analyzeProxyLogs({ logsDir: dir, since: "24h" });
    assertEqual(
      report.cache.requestsWithCacheObservation,
      2,
      "only turns with a reported breakdown belong in the denominator",
    );
    assertEqual(
      report.cache.requestsWithCacheRead,
      1,
      "exactly one turn reported a cache read",
    );
    assertEqual(
      report.cache.requestHitRate,
      0.5,
      "two silent turns must not halve the measured hit rate",
    );
    assertEqual(
      report.cache.requestsWithUsage,
      4,
      "all four turns still count as carrying usage",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("an unknown cached portion is refused a price, not charged as zero cache", async () => {
  // Codex reports input inclusive of cached tokens. With the cached portion
  // unknown, subtracting a defaulted 0 charges those tokens at full input rate
  // AND reports zero cache savings as if that were a measurement. Refusing to
  // price is the honest outcome; a wrong number is worse than no number.
  const { __requestLoggerTestHooks } =
    await import("../src/lib/proxy/requestLogger.js");
  const annotate = __requestLoggerTestHooks.annotateRequestPricing;
  const base = () => ({
    timestamp: new Date().toISOString(),
    requestId: "codex-pricing",
    method: "POST",
    path: "/backend-api/codex/responses",
    model: "gpt-5.6-sol",
    provider: "openai" as const,
    stream: false,
    toolCount: 0,
    account: "fixture",
    accountType: "oauth" as const,
    responseStatus: 200,
    responseTimeMs: 10,
    inputTokens: 1000,
    outputTokens: 10,
    inputIncludesCachedTokens: true,
  });

  // Unknown cached portion: not priceable.
  const unobserved = {
    ...base(),
    cacheReadTokensObserved: false,
    cacheCreationTokensObserved: false,
  } as unknown as Parameters<typeof annotate>[0];
  annotate(unobserved);
  assertEqual(
    unobserved.pricingStatus,
    "usage_incomplete",
    "an unknown cached portion must not be priced as an empty cache",
  );
  assertEqual(
    unobserved.apiEquivalentCostUsd,
    null,
    "a turn that cannot be priced must carry no cost",
  );

  // A genuinely reported zero is a measurement, and still prices.
  const reportedZero = {
    ...base(),
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokensObserved: true,
    cacheCreationTokensObserved: true,
  } as unknown as Parameters<typeof annotate>[0];
  annotate(reportedZero);
  assert(
    reportedZero.pricingStatus !== "usage_incomplete",
    "a reported zero is an observation and must still price",
  );

  // And a reported cache read still prices, with savings recorded.
  const reportedHit = {
    ...base(),
    cacheReadTokens: 800,
    cacheCreationTokens: 0,
    cacheReadTokensObserved: true,
    cacheCreationTokensObserved: true,
  } as unknown as Parameters<typeof annotate>[0];
  annotate(reportedHit);
  assert(
    reportedHit.pricingStatus !== "usage_incomplete",
    "a reported cache read must still price",
  );
  assert(
    (reportedHit.apiEquivalentCacheSavingsUsd ?? 0) > 0,
    "a real cache read must record a saving",
  );
});

await test("a fallback leg that never succeeds is reported once, and again on recovery", async () => {
  // The counters already recorded every attempt and every failure; nothing read
  // them back, so a leg that stopped serving surfaced only when someone queried
  // telemetry by hand while traffic fell through to a leg that bills elsewhere.
  const { recordFallbackAttempt, __fallbackLegHealthTestHooks: hooks } =
    await import("../src/lib/proxy/proxyTracer.js");
  hooks.reset();
  try {
    const fail = (provider: string, model: string) =>
      recordFallbackAttempt({
        provider,
        model,
        status: "failure",
        errorMessage: "quota rejected",
        durationMs: 1,
      });
    const succeed = (provider: string, model: string) =>
      recordFallbackAttempt({
        provider,
        model,
        status: "success",
        durationMs: 1,
      });

    // One short of the threshold stays quiet: ordinary rotation and brief
    // cooldowns must not trip it.
    for (let i = 0; i < hooks.threshold - 1; i++) {
      fail("codex", "gpt-5.6-sol");
    }
    assertEqual(
      hooks.streakOf("codex/gpt-5.6-sol"),
      hooks.threshold - 1,
      "every consecutive failure must count",
    );
    assert(
      !hooks.isReported("codex/gpt-5.6-sol"),
      "a leg below the threshold must not be reported",
    );

    // Crossing it reports, and staying dead does not report again.
    fail("codex", "gpt-5.6-sol");
    assert(
      hooks.isReported("codex/gpt-5.6-sol"),
      "crossing the threshold must report the leg",
    );
    for (let i = 0; i < 50; i++) {
      fail("codex", "gpt-5.6-sol");
    }
    assert(
      hooks.isReported("codex/gpt-5.6-sol"),
      "a leg stays reported while it stays dead, without repeating the alert",
    );

    // A second leg is tracked independently: one dead leg must not mask another.
    for (let i = 0; i < hooks.threshold; i++) {
      fail("vertex", "claude-opus-5-5");
    }
    assert(
      hooks.isReported("vertex/claude-opus-5-5"),
      "a second leg going dark must still be reported",
    );

    // Any success clears the streak and re-arms the alert.
    succeed("codex", "gpt-5.6-sol");
    assertEqual(
      hooks.streakOf("codex/gpt-5.6-sol"),
      0,
      "a success must clear the failure streak",
    );
    assert(
      !hooks.isReported("codex/gpt-5.6-sol"),
      "a recovered leg must be re-armed so a later outage reports again",
    );
    assert(
      hooks.isReported("vertex/claude-opus-5-5"),
      "one leg recovering must not clear another leg's state",
    );
  } finally {
    hooks.reset();
  }
});

await test("caller-supplied fallback models cannot grow leg-health state without bound", async () => {
  // Four call sites key on the configured chain, but the auto-provider path
  // records `auto-provider/<requested model>`, and the requested model is
  // whatever the client asked for. A client failing requests under varying
  // model names would otherwise mint a map entry per name for the lifetime of
  // the process.
  const { recordFallbackAttempt, __fallbackLegHealthTestHooks: hooks } =
    await import("../src/lib/proxy/proxyTracer.js");
  hooks.reset();
  try {
    for (let i = 0; i < hooks.maxTrackedLegs * 3; i++) {
      recordFallbackAttempt({
        provider: "auto-provider",
        model: `attacker-chosen-model-${i}`,
        status: "failure",
        errorMessage: "upstream refused",
        durationMs: 1,
      });
    }
    assert(
      hooks.trackedCount() <= hooks.maxTrackedLegs,
      `leg-health state must stay bounded, saw ${hooks.trackedCount()}`,
    );

    // Eviction is by recency, not insertion, so a leg that keeps failing is
    // never dropped in favour of a stale one.
    for (let i = 0; i < hooks.threshold; i++) {
      recordFallbackAttempt({
        provider: "codex",
        model: "gpt-5.6-sol",
        status: "failure",
        errorMessage: "quota rejected",
        durationMs: 1,
      });
      for (let j = 0; j < 4; j++) {
        recordFallbackAttempt({
          provider: "auto-provider",
          model: `churn-${i}-${j}`,
          status: "failure",
          durationMs: 1,
        });
      }
    }
    assertEqual(
      hooks.streakOf("codex/gpt-5.6-sol"),
      hooks.threshold,
      "an actively failing leg must survive eviction pressure",
    );
    assert(
      hooks.isReported("codex/gpt-5.6-sol"),
      "an actively failing leg must still be reported under churn",
    );
  } finally {
    hooks.reset();
  }
});

await test("a fallback leg is only marked reported once the report is out", async () => {
  // The alert is marked-then-logged nowhere: a throwing logger is swallowed by
  // recordFallbackAttempt's catch, so marking first would silence the leg for
  // the lifetime of the process — the exact outcome this mechanism prevents.
  const { recordFallbackAttempt, __fallbackLegHealthTestHooks: hooks } =
    await import("../src/lib/proxy/proxyTracer.js");
  const { logger } = await import("../src/lib/utils/logger.js");
  hooks.reset();
  const originalAlways = logger.always;
  let throwNext = true;
  let reports = 0;
  try {
    logger.always = ((message: string): void => {
      if (typeof message === "string" && message.includes("is not serving")) {
        reports += 1;
        if (throwNext) {
          throwNext = false;
          throw new Error("log sink unavailable");
        }
      }
    }) as typeof logger.always;

    for (let i = 0; i < hooks.threshold; i++) {
      recordFallbackAttempt({
        provider: "vertex",
        model: "claude-opus-5-5",
        status: "failure",
        errorMessage: "credentials rejected",
        durationMs: 1,
      });
    }
    assertEqual(reports, 1, "the threshold crossing must attempt a report");
    assert(
      !hooks.isReported("vertex/claude-opus-5-5"),
      "a report that threw must not leave the leg marked as reported",
    );

    recordFallbackAttempt({
      provider: "vertex",
      model: "claude-opus-5-5",
      status: "failure",
      errorMessage: "credentials rejected",
      durationMs: 1,
    });
    assertEqual(
      reports,
      2,
      "a failed report must be retried on the next failure",
    );
    assert(
      hooks.isReported("vertex/claude-opus-5-5"),
      "a report that succeeded must mark the leg so it is not repeated",
    );
  } finally {
    logger.always = originalAlways;
    hooks.reset();
  }
});

await test("a late successful append is never retried while its original write is pending", async () => {
  await withWriter(async (dir) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    __proxyLifecycleTestHooks.setAppendFileForTests(async (...args) => {
      calls += 1;
      await gate;
      return appendFile(...args);
    });
    enqueue();
    const draining = flushProxyLifecycleEvents();
    await pause(2_100);
    assertEqual(calls, 1, "a pending append was replayed");
    assertEqual(
      getProxyLifecycleLoggerSnapshot().writeTimeouts,
      1,
      "slow write was not visible",
    );
    assertEqual(
      getProxyLifecycleLoggerSnapshot().written,
      0,
      "pending write was reported as confirmed",
    );
    release();
    await draining;
    assertEqual(
      (await lines(dir, "proxy-lifecycle")).length,
      1,
      "late write duplicated a record",
    );
    assertEqual(
      getProxyLifecycleLoggerSnapshot().written,
      1,
      "late completion was not confirmed",
    );
  });
});

await test("an ambiguous append failure retains uncertainty without replaying a committed prefix", async () => {
  await withWriter(async (dir) => {
    let calls = 0;
    __proxyLifecycleTestHooks.setAppendFileForTests(async (...args) => {
      calls += 1;
      await appendFile(...args);
      throw Object.assign(new Error("recorded write fault"), { code: "EIO" });
    });
    enqueue();
    await flushProxyLifecycleEvents();
    assertEqual(calls, 1, "uncertain append was replayed");
    assertEqual(
      (await lines(dir, "proxy-lifecycle")).length,
      1,
      "uncertain write duplicated a record",
    );
    assertEqual(
      getProxyLifecycleLoggerSnapshot().unconfirmedWrites,
      1,
      "uncertain result was hidden",
    );
    assertEqual(
      getProxyLifecycleLoggerSnapshot().written,
      0,
      "uncertain result was claimed as confirmed",
    );
  });
});

await test("a definite open failure can recover without duplicate records", async () => {
  await withWriter(async (dir) => {
    let calls = 0;
    __proxyLifecycleTestHooks.setAppendFileForTests(async (...args) => {
      if (++calls === 1) {
        throw Object.assign(new Error("recorded open fault"), {
          code: "EACCES",
        });
      }
      return appendFile(...args);
    });
    enqueue();
    await flushProxyLifecycleEvents();
    assertEqual(
      (await lines(dir, "proxy-lifecycle")).length,
      1,
      "recovered write was not unique",
    );
    assertEqual(
      getProxyLifecycleLoggerSnapshot().writeRetries,
      1,
      "retry accounting was wrong",
    );
  });
});

await test("a flush deadline preserves ownership and pending counters", async () => {
  await withWriter(async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    __proxyLifecycleTestHooks.setAppendFileForTests(async (...args) => {
      await gate;
      return appendFile(...args);
    });
    enqueue();
    let timedOut = false;
    try {
      await flushProxyLifecycleEvents(10);
    } catch {
      timedOut = true;
    }
    assert(timedOut, "flush did not honor its deadline");
    assertEqual(
      getProxyLifecycleLoggerSnapshot().inFlight,
      1,
      "flush discarded a pending write",
    );
    release();
    await flushProxyLifecycleEvents();
  });
  let release = () => {};
  const operation = new Promise<void>((resolve) => {
    release = resolve;
  });
  __requestLoggerTestHooks.trackLogOperation(operation);
  try {
    await flushRequestLogs(10);
  } catch {
    /* expected deadline */
  }
  assertEqual(
    __requestLoggerTestHooks.pendingOperationCount(),
    1,
    "request flush forgot an unsettled operation",
  );
  release();
  await flushRequestLogs();
});

await test("queue pressure is counted without replaying or interleaving metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-pressure-"));
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  initRequestLogger(true, dir);
  const before = getRequestLoggerSnapshot().requests;
  __requestLoggerTestHooks.setAppendFileForTests(async (...args) => {
    calls += 1;
    await gate;
    if (calls === 1) {
      throw Object.assign(new Error("recorded write fault"), { code: "EIO" });
    }
    return writeFile(...args);
  });
  try {
    const writes = Array.from({ length: 4_100 }, (_, index) =>
      logRequest({
        timestamp: new Date().toISOString(),
        requestId: `pressure-${index}`,
        method: "POST",
        path: "/v1/messages",
        model: "fixture",
        stream: false,
        toolCount: 0,
        account: "fixture",
        accountType: "oauth",
        responseStatus: 200,
        responseTimeMs: 1,
      }),
    );
    await pause(10);
    const pending = getRequestLoggerSnapshot().requests;
    assertEqual(calls, 1, "concurrent metadata writes were not serialized");
    assertEqual(pending.inFlight, 1, "active write count was wrong");
    assertEqual(pending.pending, 4_095, "queued records were not visible");
    assertEqual(
      pending.dropped - before.dropped,
      4,
      "queue overflow was hidden",
    );
    release();
    await Promise.all(writes);
    // This case checks 4,096 real appends and exact queue accounting, not the
    // production shutdown latency budget. Drain them even on a busy CI disk.
    await flushRequestLogs(60_000);
    const after = getRequestLoggerSnapshot().requests;
    assertEqual(
      after.written - before.written,
      4_095,
      "confirmed records were miscounted",
    );
    assertEqual(
      after.unconfirmedWrites - before.unconfirmedWrites,
      1,
      "failed append uncertainty was hidden",
    );
    assertEqual(
      after.inFlight + after.pending,
      0,
      "settled writes remained pending",
    );
    const records = await lines(dir, "proxy");
    assertEqual(
      new Set(records.map((r) => r.requestId)).size,
      4_095,
      "metadata records were duplicated or corrupted",
    );
  } finally {
    release();
    await flushRequestLogs(60_000);
    __requestLoggerTestHooks.restoreAppendFileForTests();
    initRequestLogger(false);
    await rm(dir, { recursive: true, force: true });
  }
});

await test("lifecycle queue overflow preserves its accounting identity", async () => {
  await withWriter(async (dir) => {
    configureProxyLifecycleLogger({
      enabled: true,
      logDir: dir,
      queueCapacity: 2,
      flushIntervalMs: 10_000,
    });
    enqueue("a");
    enqueue("b");
    enqueue("c");
    const snapshot = getProxyLifecycleLoggerSnapshot();
    assertEqual(snapshot.attempted, 3, "admission counter lost events");
    assertEqual(snapshot.queueDrops, 1, "queue loss was hidden");
    await flushProxyLifecycleEvents();
    assertEqual(
      (await lines(dir, "proxy-lifecycle")).length,
      2,
      "admitted records were not retained",
    );
  });
});

/**
 * Drive real proxy HTTP routes with isolated accounts and recorded upstream responses.
 */
async function withHttpFixture(
  provider: "anthropic" | "codex" | "fallback",
  upstream: () => Response,
  run: (response: Response, dir: string) => Promise<void>,
  requestPath?: string,
  additionalCodexAccount = false,
  requestHeaders: Record<string, string> = {},
  bodyOverrides: Record<string, unknown> = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-http-"));
  const key = `${provider === "fallback" ? "codex" : provider}:telemetry@example.test`;
  const secondKey = "codex:z-telemetry@example.test";
  const oldFetch = globalThis.fetch;
  initRequestLogger(true, dir);
  if (additionalCodexAccount) {
    await tokenStore.saveTokens(secondKey, {
      accessToken: "isolated-second-fixture",
      tokenType: "Bearer",
      expiresAt: Date.now() + 3_600_000,
    });
  }
  await tokenStore.saveTokens(key, {
    accessToken: "isolated-fixture",
    tokenType: "Bearer",
    expiresAt: Date.now() + 3_600_000,
  });
  globalThis.fetch = async (input) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (
      (url.hostname === "api.anthropic.com" &&
        url.pathname.endsWith("/messages")) ||
      (url.hostname === "chatgpt.com" && url.pathname.endsWith("/responses"))
    ) {
      return upstream();
    }
    return new Response("{}", {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const configPath = join(dir, "fixture-config.json");
    if (provider === "fallback") {
      await writeFile(
        configPath,
        JSON.stringify({
          routing: {
            // Denies every stored/env Anthropic account so the primary leg has
            // none to pick, forcing the fallbackChain below. Without this, a
            // real ANTHROPIC_API_KEY in the runner's environment is picked up
            // as account "env" (accountAllowlist below this point in the file
            // is a *separate* param the route handler ignores whenever a
            // runtimeConfigStore is present — see claudeProxyRoutes.ts) and
            // the isolated fixture below never gets exercised.
            accountAllowlist: [],
            fallbackChain: [
              {
                provider: "codex",
                model: "gpt-6-astra",
                reasoningEffort: "xhigh",
              },
            ],
          },
        }),
      );
    }
    const runtimeConfigStore =
      provider === "fallback"
        ? await ProxyRuntimeConfigStore.create({
            configPath,
            configRequired: true,
            baseEnv: {},
            passthrough: false,
          })
        : undefined;
    const { app } = await createProxyStartApp({
      runtimeConfigStore,
      neurolink: { getToolRegistry: () => ({}) } as Parameters<
        typeof createProxyStartApp
      >[0]["neurolink"],
      modelRouter: undefined,
      strategy: "fill-first",
      passthrough: false,
      port: 0,
      host: "127.0.0.1",
      proxyConfig:
        provider === "fallback"
          ? {
              routing: {
                fallbackChain: [
                  {
                    provider: "codex",
                    model: "gpt-6-astra",
                    reasoningEffort: "xhigh",
                  },
                ],
              },
            }
          : null,
      primaryAccountKey: undefined,
      accountAllowlist: new Set(
        additionalCodexAccount ? [key, secondKey] : [key],
      ),
    });
    const path =
      requestPath ??
      (provider !== "codex" ? "/v1/messages" : "/backend-api/codex/responses");
    const body =
      provider !== "codex"
        ? {
            model: "claude-sonnet-5",
            stream: true,
            max_tokens: 128,
            messages: [{ role: "user", content: "fixture" }],
          }
        : {
            model: "gpt-6-astra",
            stream: true,
            reasoning: { effort: "xhigh" },
            input: [],
          };
    const response = await app.request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...requestHeaders },
      body: JSON.stringify({ ...body, ...bodyOverrides }),
    });
    await run(response, dir);
  } finally {
    globalThis.fetch = oldFetch;
    await eventually(() => getProxyActivitySnapshot().activeRequests === 0);
    await flushRequestLogs();
    await flushProxyLifecycleEvents();
    initRequestLogger(false);
    await tokenStore.clearTokens(key);
    if (additionalCodexAccount) {
      await tokenStore.clearTokens(secondKey);
    }
    await rm(dir, { recursive: true, force: true });
  }
}
/**
 * Flush fixture bookkeeping and read final and lifecycle records after response consumption.
 */
async function recordsAfterBody(dir: string) {
  await eventually(() => getProxyActivitySnapshot().activeRequests === 0);
  await flushRequestLogs();
  await flushProxyLifecycleEvents();
  return {
    finals: await lines(dir, "proxy"),
    terminals: (await lines(dir, "proxy-lifecycle")).filter(
      (r) => r.event === "request_terminal",
    ),
  };
}
const sse = (type: string, data: Record<string, unknown> = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const encoder = new TextEncoder();

await test("HTTP Anthropic mid-stream read failure has one matching semantic outcome", async () => {
  await withHttpFixture(
    "anthropic",
    () => {
      let read = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (read++ === 0) {
              controller.enqueue(
                encoder.encode(
                  sse("message_start", {
                    message: {
                      id: "fixture",
                      model: "claude-sonnet-5",
                      usage: { input_tokens: 3 },
                    },
                  }),
                ),
              );
            } else {
              controller.error(
                Object.assign(new Error("recorded stream read fault"), {
                  code: "ETIMEDOUT",
                }),
              );
            }
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    async (response, dir) => {
      assertEqual(
        response.status,
        200,
        "fixture did not commit response headers",
      );
      await response.text();
      const { finals, terminals } = await recordsAfterBody(dir);
      assertEqual(finals.length, 1, "final accounting was not unique");
      assertEqual(terminals.length, 1, "lifecycle accounting was not unique");
      assertEqual(
        finals[0].responseStatus,
        502,
        "final accounting lost the stream failure",
      );
      assertEqual(
        terminals[0].terminalOutcome,
        "stream_error",
        "lifecycle claimed successful completion",
      );
      assertEqual(terminals[0].finalStatus, 502, "semantic status was lost");
      assertEqual(
        terminals[0].responseStatus,
        200,
        "committed wire status was rewritten",
      );
    },
  );
});

for (const [name, body] of [
  [
    "in-band failure",
    sse("response.failed", {
      response: { error: { code: "fixture", message: "recorded refusal" } },
    }),
  ],
  [
    "truncated response",
    sse("response.output_text.delta", { delta: "partial" }),
  ],
] as const) {
  await test(`HTTP Codex ${name} is not counted as successful transport EOF`, async () => {
    await withHttpFixture(
      "codex",
      () =>
        new Response(body, {
          headers: { "content-type": "text/event-stream" },
        }),
      async (response, dir) => {
        await response.text();
        const { finals, terminals } = await recordsAfterBody(dir);
        assertEqual(
          finals[0].responseStatus,
          502,
          "protocol failure was counted as success",
        );
        assertEqual(
          terminals[0].terminalOutcome,
          "stream_error",
          "lifecycle lost the protocol failure",
        );
      },
    );
  });
}

await test("HTTP Codex empty body and an unterminated completion frame remain failures", async () => {
  for (const body of [null, 'data: {"type":"response.completed"}\n']) {
    await withHttpFixture(
      "codex",
      () => new Response(body),
      async (response, dir) => {
        await response.text();
        const { finals, terminals } = await recordsAfterBody(dir);
        assertEqual(
          finals[0].responseStatus,
          502,
          "missing protocol completion became success",
        );
        assertEqual(
          terminals[0].terminalOutcome,
          "stream_error",
          "missing completion evidence was lost",
        );
      },
    );
  }
});

await test("HTTP Codex split multiline CRLF frames retain usage and precise provider cause", async () => {
  const body =
    'event:response.failed\r\ndata: {"type":"response.failed",\r\ndata: "response":{"error":{"code":"fixture_cause","message":"recorded refusal"},"usage":{"input_tokens":3,"output_tokens":1}}}\r\n\r\n';
  await withHttpFixture(
    "codex",
    () => {
      let offset = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= body.length) {
              controller.close();
              return;
            }
            controller.enqueue(encoder.encode(body.slice(offset, offset + 7)));
            offset += 7;
          },
        }),
      );
    },
    async (response, dir) => {
      assertEqual(await response.text(), body, "relay changed recorded bytes");
      const { finals } = await recordsAfterBody(dir);
      assertEqual(
        finals[0].errorCode,
        "fixture_cause",
        "provider cause was replaced by a generic category",
      );
      assertEqual(finals[0].inputTokens, 3, "multiline usage was lost");
      const attempts = await lines(dir, "proxy-attempts");
      assertEqual(
        attempts.length,
        2,
        "attempt completion evidence was missing",
      );
      assertEqual(
        attempts[1].errorCode,
        "fixture_cause",
        "attempt cause was missing",
      );
    },
  );
});

for (const provider of ["codex", "anthropic"] as const) {
  await test(`HTTP ${provider} cancellation before completion stays a cancellation`, async () => {
    await withHttpFixture(
      provider,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  provider === "codex"
                    ? sse("response.output_text.delta", { delta: "partial" })
                    : sse("message_start", {
                        message: {
                          id: "fixture",
                          model: "claude-sonnet-5",
                          usage: { input_tokens: 3 },
                        },
                      }),
                ),
              );
            },
          }),
        ),
      async (response, dir) => {
        const reader = response.body!.getReader();
        const first = await reader.read();
        assert(!first.done, "fixture did not deliver any response bytes");
        await reader.cancel();
        const { finals, terminals } = await recordsAfterBody(dir);
        assertEqual(
          finals.length,
          1,
          "cancellation had no unique final record",
        );
        assertEqual(
          finals[0].responseStatus,
          499,
          "early close became successful completion",
        );
        assertEqual(
          terminals[0].terminalOutcome,
          "client_cancelled",
          "lifecycle lost cancellation",
        );
      },
    );
  });
}

await test("HTTP Codex upstream read errors retain their transport code", async () => {
  await withHttpFixture(
    "codex",
    () => {
      let reads = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (reads++ === 0) {
              controller.enqueue(
                encoder.encode(
                  sse("response.output_text.delta", { delta: "partial" }),
                ),
              );
            } else {
              controller.error(
                Object.assign(new Error("recorded read fault"), {
                  code: "ECONNRESET",
                }),
              );
            }
          },
        }),
      );
    },
    async (response, dir) => {
      let rejected = false;
      try {
        await response.text();
      } catch {
        rejected = true;
      }
      assert(rejected, "fixture failed to exercise a read fault");
      const { finals, terminals } = await recordsAfterBody(dir);
      assertEqual(
        finals[0].errorCode,
        "ECONNRESET",
        "transport code was discarded",
      );
      assertEqual(
        terminals[0].errorCode,
        "ECONNRESET",
        "lifecycle discarded transport code",
      );
    },
  );
});

await test("HTTP Codex close after its completion frame records success exactly once", async () => {
  const body =
    sse("response.output_text.delta", { delta: "done" }) +
    sse("response.completed", {
      response: { usage: { input_tokens: 3, output_tokens: 1 } },
    });
  await withHttpFixture(
    "codex",
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(body));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    async (response, dir) => {
      const reader = response.body!.getReader();
      await reader.read();
      await reader.cancel();
      const { finals, terminals } = await recordsAfterBody(dir);
      assertEqual(finals.length, 1, "final accounting was duplicated");
      assertEqual(
        finals[0].responseStatus,
        200,
        "terminal frame close was counted as cancellation",
      );
      assertEqual(
        terminals[0].terminalOutcome,
        "completed",
        "lifecycle disagreed with terminal frame delivery",
      );
      assert(
        typeof finals[0].firstUsefulOutputMs === "number",
        "useful output timing was not retained",
      );
      const attempts = await lines(dir, "proxy-attempts");
      assertEqual(
        attempts[0].reasoningEffort,
        "xhigh",
        "effort required a retained body to reconstruct",
      );
    },
  );
});

await test("HTTP Claude fallback retains Astra effort, parent identity, and child stream failure", async () => {
  const body =
    sse("response.output_text.delta", { delta: "partial" }) +
    sse("response.failed", {
      response: {
        error: { code: "fixture_cause", message: "recorded refusal" },
      },
    });
  await withHttpFixture(
    "fallback",
    () =>
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
    async (response, dir) => {
      await response.text();
      const { finals, terminals } = await recordsAfterBody(dir);
      assertEqual(
        finals.length,
        1,
        "fallback created more than one client final",
      );
      assertEqual(
        finals[0].responseStatus,
        502,
        "fallback stream failure became success",
      );
      assertEqual(
        terminals[0].terminalOutcome,
        "stream_error",
        "fallback lifecycle lost the stream failure",
      );
      const attempts = await lines(dir, "proxy-attempts");
      const child = attempts.find(
        (record) => record.errorCode === "fixture_cause",
      );
      assert(child !== undefined, "child attempt terminal evidence was lost");
      assertEqual(
        child?.parentRequestId,
        finals[0].requestId,
        "child attempt was orphaned",
      );
      assertEqual(
        child?.model,
        "gpt-6-astra",
        "attempt lost the selected model",
      );
      assertEqual(
        child?.reasoningEffort,
        "xhigh",
        "attempt lost the selected effort",
      );
      const plan = finals[0].fallbackPlan as Array<Record<string, unknown>>;
      assert(
        plan.some(
          (entry) =>
            entry.model === "gpt-6-astra" && entry.reasoningEffort === "xhigh",
        ),
        "fallback plan required a retained body",
      );
    },
  );
});

await test("slow final metadata I/O cannot inflate relay latency or change model success", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  __requestLoggerTestHooks.setAppendFileForTests(async (...args) => {
    await gate;
    return writeFile(...args);
  });
  try {
    await withHttpFixture(
      "codex",
      () => new Response(sse("response.completed")),
      async (response, dir) => {
        const start = performance.now();
        await response.text();
        assert(
          performance.now() - start < 1_000,
          "metadata delayed response EOF",
        );
        await eventually(() => getProxyActivitySnapshot().activeRequests === 0);
        release();
        const { finals, terminals } = await recordsAfterBody(dir);
        assertEqual(
          finals[0].responseStatus,
          200,
          "slow logging changed model success",
        );
        assertEqual(
          terminals[0].telemetryStatus,
          "timeout",
          "bookkeeping delay was hidden",
        );
        assertEqual(
          terminals[0].errorType,
          undefined,
          "logging delay became a provider error",
        );
        assert(
          Number(terminals[0].elapsedMs) < 1_000,
          "relay latency included log I/O",
        );
      },
    );
  } finally {
    release();
    __requestLoggerTestHooks.restoreAppendFileForTests();
  }
});

await test("built analysis reconciles native inclusive and translated disjoint usage equally", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-cost-"));
  try {
    const variants = [
      { path: "/backend-api/codex/responses", inputTokens: 100 },
      { path: "/proxy/backend-api/codex/responses", inputTokens: 100 },
      { path: "/api/proxy/backend-api/codex/responses", inputTokens: 100 },
      {
        path: "/proxy/backend-api/codex/responses",
        inputTokens: 40,
        inputIncludesCachedTokens: false,
      },
      { path: "/v1/messages", inputTokens: 40 },
      {
        path: "/v1/messages",
        inputTokens: 40,
        inputIncludesCachedTokens: false,
      },
      {
        path: "/v1/responses",
        inputTokens: 100,
        inputIncludesCachedTokens: true,
      },
    ];
    const entries = variants.map((usage, index) => ({
      timestamp: "2026-01-01T00:00:05.000Z",
      requestId: `cost-${index}`,
      method: "POST",
      model: "gpt-4o-mini",
      provider: "openai",
      account: "fixture",
      accountType: "codex-oauth",
      responseStatus: 200,
      responseTimeMs: 10,
      outputTokens: 20,
      cacheReadTokens: 50,
      cacheCreationTokens: 10,
      reasoningTokens: 15,
      ...usage,
    }));
    await writeFile(
      join(dir, "proxy-2026-01-01.jsonl"),
      entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
    );
    const result = await runCLI([
      "proxy",
      "analyze",
      "--logs-dir",
      dir,
      "--since",
      "2026-01-01T00:00:00Z",
      "--until",
      "2026-01-01T00:01:00Z",
      "--format",
      "json",
    ]);
    assertEqual(result.exitCode, 0, "built cost analysis failed");
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
    const { calculateCost } = await import("../src/lib/utils/pricing.js");
    const expected = calculateCost("openai", "gpt-4o-mini", {
      input: 50,
      output: 20,
      total: 120,
      cacheReadTokens: 50,
    });
    assert(expected > 0, "fixture model has no pricing evidence");
    assertEqual(
      report.cache.estimatedCostUsd,
      Number((expected * entries.length).toFixed(6)),
      "analysis counted cache input incorrectly",
    );
    assertEqual(
      report.cache.inputTokens,
      40 * entries.length,
      "analysis input includes cache",
    );
    assertEqual(
      report.cache.outputTokens,
      20 * entries.length,
      "analysis lost output tokens",
    );
    assertEqual(
      report.cache.cacheReadTokens,
      50 * entries.length,
      "analysis lost cache reads",
    );
    assertEqual(
      report.cache.cacheCreationTokens,
      10 * entries.length,
      "analysis lost cache writes",
    );
    assertEqual(
      report.cache.inputTokens +
        report.cache.outputTokens +
        report.cache.cacheReadTokens +
        report.cache.cacheCreationTokens,
      120 * entries.length,
      "analysis token buckets do not reconcile to provider totals",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("built analyze reconciles failures, deduplicates timings, and joins fallback attempts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-analysis-"));
  const timestamp = "2026-01-01T00:00:05.000Z";
  const common = {
    schemaVersion: 1,
    timestamp,
    processInstanceId: "fixture",
    method: "POST",
    path: "/v1/messages",
  };
  const terminal = {
    ...common,
    requestId: "failed",
    sequence: 2,
    event: "request_terminal",
    terminalOutcome: "completed",
    responseStatus: 200,
    elapsedMs: 20,
  };
  const lifecycle = [
    { ...common, requestId: "failed", sequence: 1, event: "request_accepted" },
    terminal,
    terminal,
    { ...terminal, elapsedMs: 999 },
    { ...common, requestId: "missing", sequence: 3, event: "request_accepted" },
    {
      ...common,
      requestId: "missing",
      sequence: 4,
      event: "request_terminal",
      terminalOutcome: "completed",
      elapsedMs: 30,
    },
    {
      ...common,
      requestId: "recovered",
      sequence: 5,
      event: "request_accepted",
    },
    {
      ...common,
      requestId: "recovered",
      timestamp: "2026-01-02T00:00:05.000Z",
      sequence: 6,
      event: "request_terminal",
      terminalOutcome: "completed",
      elapsedMs: 40,
    },
  ];
  const finals = [
    {
      ...common,
      requestId: "failed",
      responseStatus: 502,
      errorType: "stream_error",
      responseTimeMs: 20,
    },
    {
      ...common,
      requestId: "recovered",
      timestamp: "2026-01-02T00:00:05.000Z",
      responseStatus: 200,
      responseTimeMs: 40,
      firstUsefulOutputMs: 25,
    },
  ];
  const child = {
    timestamp: "2026-01-02T00:00:05.000Z",
    requestId: "recovered:codex-fallback",
    parentRequestId: "recovered",
    attempt: 1,
    responseStatus: 200,
    attemptDurationMs: 8,
  };
  try {
    await writeFile(
      join(dir, "proxy-lifecycle-2026-01-01.jsonl"),
      lifecycle.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await writeFile(
      join(dir, "proxy-2026-01-01.jsonl"),
      finals.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await writeFile(
      join(dir, "proxy-attempts-2026-01-01.jsonl"),
      [
        {
          timestamp,
          requestId: "recovered",
          attempt: 1,
          responseStatus: 502,
          errorType: "network_error",
        },
        child,
        child,
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );
    const result = await runCLI([
      "proxy",
      "analyze",
      "--logs-dir",
      dir,
      "--since",
      "2026-01-01T00:00:00Z",
      "--until",
      "2026-01-01T00:01:00Z",
      "--format",
      "json",
    ]);
    assertEqual(result.exitCode, 0, "analysis command failed");
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
    assertEqual(
      report.lifecycle.terminalOutcomes.stream_error,
      1,
      "semantic failure was hidden",
    );
    assertEqual(
      report.lifecycle.terminalOutcomes.unknown,
      1,
      "missing final evidence became success",
    );
    assertEqual(
      report.latencyMs.terminal.count,
      2,
      "duplicate events biased latency",
    );
    assertEqual(
      report.requests.recoveredAfterRetry,
      1,
      "fallback recovery was not joined to its parent",
    );
    assertEqual(report.attempts.total, 2, "repeated attempt was counted twice");
    assertEqual(
      report.dataQuality.conflictingLifecycleDuplicates,
      1,
      "conflicting duplicate payloads were hidden",
    );
    assertEqual(
      report.dataQuality.finalOutcomeConflicts,
      1,
      "conflicting sources were hidden",
    );
    assertEqual(
      report.latencyMs.firstUsefulOutput.p50,
      25,
      "useful output timing was lost",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("token counting completes HTTP telemetry without requiring a model final", async () => {
  await withHttpFixture(
    "anthropic",
    () => {
      throw new Error("token counting unexpectedly called inference");
    },
    async (response, dir) => {
      assertEqual(response.status, 200);
      await response.text();
      await eventually(() => getProxyActivitySnapshot().activeRequests === 0);
      await flushProxyLifecycleEvents();
      const terminals = (await lines(dir, "proxy-lifecycle")).filter(
        (r) => r.event === "request_terminal",
      );
      assertEqual(terminals.length, 1);
      assertEqual(terminals[0].terminalOutcome, "completed");
      assertEqual(terminals[0].telemetryStatus, "complete");
      assertEqual(terminals[0].outcomeSource, "http_status");
    },
    "/v1/messages/count_tokens",
  );
});

await test("bounded analysis audits intervening sequences without admitting excluded requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-window-"));
  const common = {
    schemaVersion: 1,
    processInstanceId: "window",
    method: "POST",
    path: "/v1/messages",
  };
  /** Build a journal record with independently controlled time, sequence, and request identity. */
  const event = (
    sequence: number,
    seconds: number,
    requestId: string,
    kind: string,
  ) => ({
    ...common,
    sequence,
    timestamp: `2026-01-01T00:00:${String(seconds).padStart(2, "0")}.000Z`,
    requestId,
    event: kind,
  });
  try {
    await writeFile(
      join(dir, "proxy-lifecycle-2026-01-01.jsonl"),
      [
        event(1, 1, "old", "request_accepted"),
        event(100, 5, "selected", "request_accepted"),
        event(101, 20, "excluded", "request_accepted"),
        {
          ...event(102, 21, "excluded", "request_terminal"),
          terminalOutcome: "completed",
          responseStatus: 200,
        },
        event(103, 22, "selected", "response_headers"),
        // 104 is a real absent journal record; 101 and 102 are retained.
        {
          ...event(105, 23, "selected", "request_terminal"),
          terminalOutcome: "completed",
          responseStatus: 200,
        },
        event(200, 24, "later", "request_accepted"),
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
    );
    await writeFile(
      join(dir, "proxy-2026-01-01.jsonl"),
      JSON.stringify({
        timestamp: "2026-01-01T00:00:23.000Z",
        requestId: "selected",
        method: "POST",
        responseStatus: 200,
        responseTimeMs: 18000,
      }) + "\n",
    );
    const result = await runCLI([
      "proxy",
      "analyze",
      "--logs-dir",
      dir,
      "--since",
      "2026-01-01T00:00:04Z",
      "--until",
      "2026-01-01T00:00:10Z",
      "--format",
      "json",
    ]);
    assertEqual(result.exitCode, 0);
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
    assertEqual(
      report.lifecycle.accepted,
      1,
      "excluded requests entered the cohort",
    );
    assertEqual(report.lifecycle.terminal, 1, "follow-up terminal was lost");
    assertEqual(
      report.requests.success,
      1,
      "follow-up final was not reconciled",
    );
    assertEqual(
      report.dataQuality.lifecycleSequenceGaps,
      1,
      "filtering invented gaps or hid a real gap",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("analysis separates auxiliary HTTP outcomes from missing inference finals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-auxiliary-"));
  const common = {
    schemaVersion: 1,
    processInstanceId: "auxiliary",
    timestamp: "2026-01-01T00:00:05.000Z",
  };
  const endpoints = [
    {
      requestId: "tokens",
      method: "POST",
      path: "/v1/messages/count_tokens",
      responseStatus: 200,
    },
    {
      requestId: "models",
      method: "GET",
      path: "/backend-api/codex/models",
      responseStatus: 503,
    },
    {
      requestId: "inference",
      method: "POST",
      path: "/v1/messages",
      responseStatus: 200,
    },
    {
      requestId: "cancelled-models",
      method: "GET",
      path: "/v1/models",
      responseStatus: 200,
    },
  ];
  try {
    const rows = endpoints.flatMap((endpoint, i) => [
      {
        ...common,
        ...endpoint,
        sequence: i * 2 + 1,
        event: "request_accepted",
      },
      {
        ...common,
        ...endpoint,
        sequence: i * 2 + 2,
        event: "request_terminal",
        terminalOutcome: "unknown",
        telemetryStatus: "missing_final",
        transportOutcome:
          endpoint.requestId === "cancelled-models"
            ? "client_cancelled"
            : "completed",
      },
    ]);
    await writeFile(
      join(dir, "proxy-lifecycle-2026-01-01.jsonl"),
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    const result = await runCLI([
      "proxy",
      "analyze",
      "--logs-dir",
      dir,
      "--since",
      "2026-01-01T00:00:00Z",
      "--until",
      "2026-01-01T00:01:00Z",
      "--format",
      "json",
    ]);
    assertEqual(result.exitCode, 0);
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
    assertEqual(report.lifecycle.auxiliaryRequests, 3);
    assertEqual(report.lifecycle.terminalOutcomes.completed, 1);
    assertEqual(
      report.lifecycle.terminalOutcomes.handler_error,
      1,
      "auxiliary HTTP failure was hidden",
    );
    assertEqual(
      report.lifecycle.terminalOutcomes.client_cancelled,
      1,
      "auxiliary cancellation became success",
    );
    assertEqual(
      report.lifecycle.terminalOutcomes.unknown,
      1,
      "inference without a final became success",
    );
    assertEqual(
      report.requests.success,
      0,
      "metadata requests inflated model successes",
    );
    assertEqual(report.dataQuality.acceptedWithoutFinal, 1);
    assertEqual(report.dataQuality.terminalWithoutFinal, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("HTTP admission waits for its append before dispatching any upstream work", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let upstreamCalls = 0;
  __proxyLifecycleTestHooks.setAppendFileForTests(async (...args) => {
    await gate;
    return appendFile(...args);
  });
  const exercise = withHttpFixture(
    "codex",
    () => {
      upstreamCalls += 1;
      return new Response(
        sse("response.completed", {
          response: { status: "completed", output: [] },
        }),
      );
    },
    async (response, dir) => {
      await response.text();
      assertEqual(upstreamCalls, 1);
      const admitted = (await lines(dir, "proxy-lifecycle")).filter(
        (r) => r.event === "request_accepted",
      );
      assertEqual(admitted.length, 1);
    },
  );
  try {
    await pause(100);
    assertEqual(
      upstreamCalls,
      0,
      "provider dispatch escaped the journal barrier",
    );
    release();
    await exercise;
  } finally {
    release();
    __proxyLifecycleTestHooks.setAppendFileForTests(appendFile);
    await exercise;
  }
});

await test("HTTP admission returns a classified 503 when its enabled journal cannot write", async () => {
  let calls = 0;
  __proxyLifecycleTestHooks.setAppendFileForTests(async () => {
    throw Object.assign(new Error("fixture permission denied"), {
      code: "EACCES",
    });
  });
  try {
    await withHttpFixture(
      "codex",
      () => {
        calls += 1;
        return new Response();
      },
      async (response, dir) => {
        await response.text();
        assertEqual(response.status, 503, "unrecorded work was admitted");
        assertEqual(calls, 0);
        await flushRequestLogs();
        const finals = await lines(dir, "proxy");
        assertEqual(finals.length, 1);
        assertEqual(finals[0].errorCode, "PROXY_TELEMETRY_UNAVAILABLE");
      },
    );
  } finally {
    __proxyLifecycleTestHooks.setAppendFileForTests(appendFile);
  }
});

await test("an admission barrier settles independently of later traffic and never replays an uncertain append", async () => {
  await withWriter(async (dir) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writes = 0;
    __proxyLifecycleTestHooks.setAppendFileForTests(async (...args) => {
      if (++writes > 1) {
        await gate;
      }
      return appendFile(...args);
    });
    await persistProxyLifecycleAcceptance({
      requestId: "first",
      method: "POST",
      path: "/v1/messages",
    });
    const later = persistProxyLifecycleAcceptance(
      { requestId: "later", method: "POST", path: "/v1/messages" },
      30,
    ).then(
      () => false,
      () => true,
    );
    try {
      assert(await later, "a pending admission did not respect its deadline");
      assertEqual(writes, 2);
    } finally {
      release();
    }
    await flushProxyLifecycleEvents();
    const records = await lines(dir, "proxy-lifecycle");
    assertEqual(records.length, 2, "timed-out append was replayed");
  });
});

await test("request bodies are not captured unless NEUROLINK_PROXY_BODY_CAPTURE=true", async () => {
  const dir = await mkdtemp(join(tmpdir(), "body-capture-off-"));
  const previous = process.env.NEUROLINK_PROXY_BODY_CAPTURE;
  delete process.env.NEUROLINK_PROXY_BODY_CAPTURE;
  initRequestLogger(true, dir);
  try {
    await logBodyCapture({
      timestamp: new Date().toISOString(),
      requestId: "default-off",
      phase: "client_request",
      model: "fixture",
      stream: false,
      body: { text: "must not be written" },
    });
    await flushRequestLogs();
    const files = await readdir(dir);
    assert(
      !files.some((name) => name.startsWith("proxy-debug-")),
      `bodies captured without opt-in: ${files.join(", ")}`,
    );
  } finally {
    process.env.NEUROLINK_PROXY_BODY_CAPTURE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

await test("bulk captures remain redacted, byte bounded and reconstructable in the shipped worker", async () => {
  const { gunzipSync } = await import("node:zlib");
  const { createHash } = await import("node:crypto");
  const dir = await mkdtemp(join(tmpdir(), "body-worker-"));
  await __bodyCaptureWorkerTestHooks.reset(
    new URL("../dist/proxy/bodyCaptureWorkerEntry.js", import.meta.url),
  );
  initRequestLogger(true, dir);
  try {
    await logBodyCapture({
      timestamp: new Date().toISOString(),
      requestId: "large",
      phase: "client_request",
      model: "fixture",
      stream: false,
      headers: { authorization: "secret-header" },
      body: { api_key: "secret-body", text: "🙂".repeat(280_000) },
    });
    await flushRequestLogs();
    const [index] = await lines(dir, "proxy-debug");
    assert(!index.bodyWriteFailed, "worker capture failed");
    assertEqual(index.bodyTruncated, true);
    assertEqual(index.bodyCaptureLimitBytes, 1024 * 1024);
    assertEqual(
      index.originalRedactedBodyBytes,
      Buffer.byteLength(
        JSON.stringify({ api_key: "[REDACTED]", text: "🙂".repeat(280_000) }),
      ),
    );
    const artifact = JSON.parse(
      gunzipSync(await readFile(String(index.bodyPath))).toString(),
    );
    assert(
      !artifact.body.includes("secret-body") &&
        !JSON.stringify(artifact.headers).includes("secret-header"),
      "redaction regressed",
    );
    assert(!artifact.body.includes("�"), "UTF-8 truncation split a code point");
    assert(
      Buffer.byteLength(artifact.body) <= 1024 * 1024,
      "captured artifact exceeded its byte limit",
    );
    assertEqual(
      createHash("sha256").update(artifact.body).digest("hex"),
      index.bodySha256,
    );
    assertEqual(getRequestLoggerSnapshot().bodyCapture?.completed, 1);
    assert(
      typeof index.captureProcessingMs === "number" &&
        typeof index.captureQueueWaitMs === "number",
      "capture timings were not recorded",
    );
  } finally {
    await flushRequestLogs();
    initRequestLogger(false);
    await __bodyCaptureWorkerTestHooks.reset(
      new URL("../dist/proxy/bodyCaptureWorkerEntry.js", import.meta.url),
    );
    await rm(dir, { recursive: true, force: true });
  }
});

await test("capture pressure and worker failure preserve exact accounting and visible index failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "body-pressure-"));
  // A missing worker file provokes a real child-thread failure after admission.
  await __bodyCaptureWorkerTestHooks.reset(
    new URL("./fixtures/missing-body-worker.js", import.meta.url),
  );
  initRequestLogger(true, dir);
  const limit = getRequestLoggerSnapshot().bodyCapture!.maxPending;
  try {
    const tasks = Array.from({ length: limit + 8 }, (_, i) =>
      logBodyCapture({
        timestamp: new Date().toISOString(),
        requestId: `pressure-${i}`,
        phase: "client_request",
        model: "fixture",
        stream: false,
        body: "bounded fixture",
      }),
    );
    const queued = getRequestLoggerSnapshot().bodyCapture!;
    assertEqual(queued.pending, limit);
    assertEqual(queued.rejected, 8);
    assertEqual(queued.highWaterPending, limit);
    assertEqual(queued.highWaterBytes, queued.pendingBytes);
    assert(Boolean(queued.lastRejectedAt), "rejection timestamp absent");
    assert(
      queued.pendingBytes <= queued.maxPendingBytes,
      "capture queue exceeded its byte budget",
    );
    await Promise.all(tasks);
    await flushRequestLogs();
    const state = getRequestLoggerSnapshot().bodyCapture!;
    assertEqual(
      state.attempted,
      state.completed + state.failed + state.rejected + state.pending,
    );
    assertEqual(state.failed, limit);
    const indexes = await lines(dir, "proxy-debug");
    assertEqual(indexes.length, limit + 8);
    for (const row of indexes.filter(
      (r) => r.captureError === "body_capture_queue_full",
    )) {
      assertEqual(
        (row.captureAdmission as { limitingResource: string }).limitingResource,
        "captures",
        "capture limit was not identified",
      );
    }
    assert(
      indexes.every(
        (r) => r.bodyWriteFailed && typeof r.captureError === "string",
      ),
      "capture failure index omitted its error classification",
    );
  } finally {
    initRequestLogger(false);
    await __bodyCaptureWorkerTestHooks.reset(
      new URL("../dist/proxy/bodyCaptureWorkerEntry.js", import.meta.url),
    );
    await rm(dir, { recursive: true, force: true });
  }
});

for (const code of ["EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]) {
  await test(`HTTP Codex terminal transport failure retains ${code} and account attribution`, async () => {
    await withHttpFixture(
      "codex",
      () => {
        throw new TypeError("fixture fetch failed", {
          cause: Object.assign(new Error("fixture socket"), { code }),
        });
      },
      async (response, dir) => {
        const clientBody = await response.text();
        assert(
          !clientBody.includes("fixture fetch failed"),
          "transport internals reached the client",
        );
        const { finals, terminals } = await recordsAfterBody(dir);
        assertEqual(response.status, 502);
        assertEqual(finals.length, 1);
        assertEqual(
          finals[0].errorMessage,
          "fixture fetch failed",
          "final telemetry lost the transport detail",
        );
        assertEqual(finals[0].errorType, "network_error");
        assertEqual(finals[0].errorCode, code);
        assertEqual(terminals[0].errorCode, code);
        const attempts = await lines(dir, "proxy-attempts");
        assertEqual(
          finals[0].accountKey,
          attempts.at(-1)?.accountKey,
          "final error lost the account of the last attempted provider call",
        );
        assertEqual(
          new Set(attempts.map((attempt) => attempt.accountKey)).size,
          code === "UND_ERR_CONNECT_TIMEOUT" ? 2 : 1,
        );
        assertEqual(
          attempts.length,
          code === "UND_ERR_CONNECT_TIMEOUT" ? 2 : 1,
          "unsafe POST rotation or missing safe connect retry",
        );
        assertEqual(
          attempts[0].retryable,
          code === "UND_ERR_CONNECT_TIMEOUT",
          "ambiguous dispatch was retryable",
        );
      },
      undefined,
      true,
    );
  });
}

/**
 * Exercise real child-process handoffs with isolated storage and
 * deterministic IPC delivery faults.
 */
async function withIncidentProxy(
  timings: {
    acceptanceMs?: number;
    commitMs?: number;
    delayedSocket?: string;
    commitErrorCode?: string;
    logs?: string[];
  },
  run: (
    proxy: import("../src/lib/types/index.js").RollingProxyServer,
    dir: string,
  ) => Promise<void>,
): Promise<void> {
  const { startRollingProxyServer } =
    await import("../src/lib/proxy/rollingProxyServer.js");
  const { spawnProxySocketWorker } =
    await import("../src/lib/proxy/rollingWorkerProcess.js");
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const dir = await mkdtemp(join(tmpdir(), "incident-worker-"));
  resetProxyLifecycleLoggerForTests();
  configureProxyLifecycleLogger({
    enabled: true,
    logDir: dir,
    filePrefix: "proxy-supervisor",
  });
  const proxy = await startRollingProxyServer({
    host: "127.0.0.1",
    port: 0,
    initialVersion: "1.0.0",
    readyTimeoutMs: 10_000,
    log: (message) => timings.logs?.push(message),
    onEvent: (supervisorEvent) =>
      logProxyLifecycleEvent({
        event: "supervisor_event",
        requestId: "-",
        method: "-",
        path: "-",
        supervisorEvent,
      }),
    spawnWorker: (generation, expectedVersion) =>
      spawnProxySocketWorker({
        generation,
        expectedVersion,
        command: process.execPath,
        args: [
          fileURLToPath(
            new URL(
              "./fixtures/proxyIncidentSocketWorker.cjs",
              import.meta.url,
            ),
          ),
        ],
        socketAckTimeoutMs: 250,
        stdout: "ignore",
        stderr: "ignore",
        env: {
          NEUROLINK_INCIDENT_BUILT_PROXY_DIR: fileURLToPath(
            new URL("../dist/proxy/", import.meta.url),
          ),
          NEUROLINK_INCIDENT_LOG_DIR: dir,
          NEUROLINK_INCIDENT_ACCEPT_DELAY_MS: String(timings.acceptanceMs ?? 0),
          NEUROLINK_INCIDENT_COMMIT_ACK_DELAY_MS: String(
            timings.commitErrorCode ? 700 : (timings.commitMs ?? 0),
          ),
          NEUROLINK_INCIDENT_COMMIT_ACK_SOCKET: timings.delayedSocket ?? "",
        },
        spawn: ((...args: Parameters<typeof spawn>) => {
          const child = spawn(...args);
          const original = child.send;
          child.send = function (
            this: typeof child,
            message: unknown,
            ...sendArgs: unknown[]
          ) {
            const control = message as { type?: string; socketId?: string };
            if (
              control.type === "proxy-worker:socket-commit" &&
              (!timings.delayedSocket ||
                control.socketId === timings.delayedSocket)
            ) {
              const callback = sendArgs.at(-1);
              if (typeof callback === "function") {
                sendArgs[sendArgs.length - 1] = (...values: unknown[]) =>
                  setTimeout(
                    () =>
                      timings.commitErrorCode
                        ? callback(
                            Object.assign(
                              new Error("fixture IPC write failed"),
                              { code: timings.commitErrorCode },
                            ),
                          )
                        : callback(...values),
                    timings.commitMs ?? 0,
                  );
              }
            }
            return Reflect.apply(original, this, [message, ...sendArgs]);
          } as typeof child.send;
          return child;
        }) as typeof spawn,
      }),
  });
  try {
    await run(proxy, dir);
  } finally {
    await proxy.close();
    await flushProxyLifecycleEvents();
    resetProxyLifecycleLoggerForTests();
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Observe fixture response headers and completion with a bounded loopback
 * request lifetime.
 */
async function incidentRequest(port: number, path: string) {
  const { get } = await import("node:http");
  let headers!: (id: string) => void;
  const started = new Promise<string>((resolve) => {
    headers = resolve;
  });
  const finished = new Promise<{ failed: boolean; body: string }>((resolve) => {
    const req = get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
      let body = "";
      headers(String(res.headers["x-request-id"]));
      res.on("data", (chunk) => {
        body += chunk.toString();
      });
      res.on("end", () => resolve({ failed: false, body }));
      res.on("error", () => resolve({ failed: true, body }));
    });
    req.on("error", () => {
      headers("");
      resolve({ failed: true, body: "" });
    });
    req.setTimeout(8_000, () => req.destroy());
  });
  return { started, finished };
}

await test("a late accepted socket gets a full commit deadline without killing its worker", async () => {
  await withIncidentProxy(
    { acceptanceMs: 150, commitMs: 150 },
    async (proxy) => {
      const pid = proxy.snapshot().active?.pid;
      const request = await incidentRequest(proxy.address.port, "/ok");
      assertEqual((await request.finished).body, "ok");
      await pause(400);
      assertEqual(
        proxy.snapshot().failedTransfers,
        0,
        "commit inherited the expired offer deadline",
      );
      assertEqual(proxy.snapshot().active?.pid, pid);
    },
  );
});

for (const fault of [
  {
    reason: "socket_commit_timeout",
    commitMs: 700,
    commitErrorCode: undefined,
  },
  { reason: "socket_transfer_failure", commitMs: 50, commitErrorCode: "EPIPE" },
]) {
  await test(`${fault.reason} cancels only that connection while replacement preserves another stream`, async () => {
    const logs: string[] = [];
    await withIncidentProxy(
      { ...fault, delayedSocket: "1:2", logs },
      async (proxy) => {
        const first = await incidentRequest(proxy.address.port, "/stream");
        await first.started;
        const originalPid = proxy.snapshot().active?.pid;
        const second = await incidentRequest(proxy.address.port, "/hold");
        await second.started;
        const cancelled = await second.finished;
        assert(
          cancelled.failed,
          "late cancellation did not close the committed socket",
        );
        await eventually(() => proxy.snapshot().active?.pid !== originalPid);
        const preserved = await first.finished;
        assert(
          !preserved.failed &&
            preserved.body === `start${"chunk".repeat(200)}done`,
          "unrelated stream was cut by a handoff failure",
        );
        assert(
          logs.some((message) => message.includes(`reason=${fault.reason}`)),
          "replacement request reported the wrong failure phase",
        );
        assertEqual(proxy.snapshot().failedTransfers, 1);
        assertEqual(proxy.snapshot().rejectedSockets, 1);
        assertEqual(
          proxy.snapshot().lastFailure?.supervisorAction,
          "cancel_socket_replace_before_drain",
        );
        const healthy = await incidentRequest(proxy.address.port, "/ok");
        assertEqual((await healthy.finished).body, "ok");
      },
    );
  });
}

await test("worker death preserves durable admission and the built analyzer reports unconfirmed outcome without inventing success", async () => {
  await withIncidentProxy({}, async (proxy, dir) => {
    const request = await incidentRequest(proxy.address.port, "/hold");
    const requestId = await request.started;
    const pid = proxy.snapshot().active!.pid;
    // This PID was created by this test; never read or signal the installed proxy.
    process.kill(pid, "SIGKILL");
    assert(
      (await request.finished).failed,
      "killed fixture stream unexpectedly completed",
    );
    await eventually(() =>
      proxy
        .snapshot()
        .recentEvents.some(
          (event) => event.type === "worker_exit" && event.workerPid === pid,
        ),
    );
    await flushProxyLifecycleEvents();
    const result = await runCLI([
      "proxy",
      "analyze",
      "--logs-dir",
      dir,
      "--since",
      new Date(Date.now() - 60_000).toISOString(),
      "--format",
      "json",
    ]);
    assertEqual(result.exitCode, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assertEqual(report.lifecycle.accepted, 1);
    assertEqual(report.lifecycle.terminal, 0);
    assertEqual(report.lifecycle.unconfirmedAtWorkerExit.length, 1);
    assertEqual(
      report.lifecycle.unconfirmedAtWorkerExit[0].requestId,
      requestId,
    );
    assertEqual(
      report.lifecycle.unconfirmedAtWorkerExit[0].workerExitSignal,
      "SIGKILL",
    );
    assertEqual(report.requests.success, 0);
    assertEqual(report.dataQuality.acceptedWithoutFinal, 1);
    assertEqual(report.dataQuality.lifecycleSequenceGaps, 0);
  });
});

await test("a burst of 150 concurrent sockets completes with 150 durable unique admissions and no transfer loss", async () => {
  await withIncidentProxy({}, async (proxy, dir) => {
    const startedAt = performance.now();
    const requests = await Promise.all(
      Array.from({ length: 150 }, () =>
        incidentRequest(proxy.address.port, "/ok"),
      ),
    );
    const results = await Promise.all(
      requests.map((request) => request.finished),
    );
    const durationMs = performance.now() - startedAt;
    assert(
      results.every((result) => !result.failed && result.body === "ok"),
      "burst lost or corrupted a response",
    );
    const admitted = (await lines(dir, "proxy-lifecycle")).filter(
      (record) => record.event === "request_accepted",
    );
    assertEqual(admitted.length, 150);
    assertEqual(new Set(admitted.map((record) => record.requestId)).size, 150);
    assertEqual(proxy.snapshot().failedTransfers, 0);
    assertEqual(proxy.snapshot().rejectedSockets, 0);
    console.log(
      `    Isolated burst: 150/150 completed in ${durationMs.toFixed(1)}ms; zero missing admissions or transfer failures`,
    );
  });
});

await test("runtime load and conflicting supervisor evidence never inflate request counts or invent an exit outcome", async () => {
  const dir = await mkdtemp(join(tmpdir(), "incident-analysis-"));
  const timestamp = new Date().toISOString();
  const day = timestamp.slice(0, 10);
  const base = {
    schemaVersion: 1,
    timestamp,
    method: "POST",
    path: "/v1/messages",
  };
  const runtime = {
    ...base,
    requestId: "-",
    processInstanceId: "worker",
    sequence: 2,
    event: "runtime_sample",
    runtimeSample: {
      hostLoad1m: 139,
      rssBytes: 12345,
      cpuPercentOneCore: 11.5,
      eventLoopDelayMaxMs: 41,
    },
  };
  const exit = {
    ...base,
    requestId: "-",
    processInstanceId: "parent",
    sequence: 1,
    event: "supervisor_event",
    supervisorEvent: {
      type: "worker_exit",
      workerProcessInstanceId: "worker",
      workerExitCode: null,
      workerExitSignal: "SIGKILL",
    },
  };
  try {
    await writeFile(
      join(dir, `proxy-lifecycle-${day}.jsonl`),
      [
        {
          ...base,
          requestId: "one",
          processInstanceId: "worker",
          sequence: 1,
          event: "request_accepted",
        },
        runtime,
        runtime,
      ]
        .map((record) => JSON.stringify(record))
        .join("\n") + "\n",
    );
    await writeFile(
      join(dir, `proxy-supervisor-${day}.jsonl`),
      [
        exit,
        {
          ...exit,
          supervisorEvent: {
            ...exit.supervisorEvent,
            workerExitSignal: "SIGTERM",
          },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join("\n") + "\n",
    );
    const result = await runCLI([
      "proxy",
      "analyze",
      "--logs-dir",
      dir,
      "--since",
      new Date(Date.now() - 60_000).toISOString(),
      "--format",
      "json",
    ]);
    assertEqual(result.exitCode, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assertEqual(report.lifecycle.accepted, 1);
    assertEqual(
      report.lifecycle.unconfirmedAtWorkerExit.length,
      0,
      "contradictory exit evidence was treated as confirmed",
    );
    assertEqual(report.runtime.samples, 1, "runtime samples were duplicated");
    assertEqual(report.runtime.maxHostLoad1m, 139);
    assertEqual(report.runtime.maxEventLoopDelayMs, 41);
    assertEqual(report.dataQuality.lifecycleSequenceDuplicates, 2);
    assertEqual(report.dataQuality.conflictingLifecycleDuplicates, 1);
    assertEqual(report.requests.completed, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("capture slots stay reserved while completed bodies await a slow debug sink", async () => {
  const dir = await mkdtemp(join(tmpdir(), "body-publication-"));
  await __bodyCaptureWorkerTestHooks.reset(
    new URL("../dist/proxy/bodyCaptureWorkerEntry.js", import.meta.url),
  );
  initRequestLogger(true, dir);
  const before = getRequestLoggerSnapshot().debug.attempted;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  __requestLoggerTestHooks.setAppendFileForTests(async (...args) => {
    await gate;
    return writeFile(...args);
  });
  const limit = getRequestLoggerSnapshot().bodyCapture!.maxPending;
  const tasks = Array.from({ length: limit }, (_, index) =>
    logBodyCapture({
      timestamp: new Date().toISOString(),
      requestId: `retained-${index}`,
      phase: "client_request",
      model: "fixture",
      stream: false,
      body: "bounded fixture",
    }),
  );
  try {
    await eventually(
      () => getRequestLoggerSnapshot().debug.attempted - before === limit,
    );
    assertEqual(
      getRequestLoggerSnapshot().bodyCapture?.pending,
      limit,
      "completed worker results escaped the memory budget",
    );
    // The metadata caller deadline must not release capture ownership while
    // the actual index write remains blocked behind this gate.
    await pause(5_100);
    assertEqual(
      getRequestLoggerSnapshot().bodyCapture?.pending,
      limit,
      "metadata timeout released capture capacity before the index write settled",
    );
    tasks.push(
      logBodyCapture({
        timestamp: new Date().toISOString(),
        requestId: "overflow",
        phase: "client_request",
        model: "fixture",
        stream: false,
        body: "bounded fixture",
      }),
    );
    assertEqual(getRequestLoggerSnapshot().bodyCapture?.rejected, 1);
    release();
    await Promise.all(tasks);
    await flushRequestLogs();
    assertEqual(getRequestLoggerSnapshot().bodyCapture?.completed, limit);
    assertEqual(getRequestLoggerSnapshot().bodyCapture?.pending, 0);
    const indexes = await lines(dir, "proxy-debug");
    assertEqual(indexes.length, limit + 1);
    assertEqual(
      indexes.filter(
        (record) => record.captureError === "body_capture_queue_full",
      ).length,
      1,
    );
  } finally {
    release();
    await Promise.all(tasks);
    await flushRequestLogs();
    __requestLoggerTestHooks.restoreAppendFileForTests();
    initRequestLogger(false);
    await __bodyCaptureWorkerTestHooks.reset();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const serialized of [false, true]) {
  await test(`body capture redacts sensitive non-string values from ${serialized ? "JSON text" : "objects"}`, async () => {
    const { gunzipSync } = await import("node:zlib");
    const dir = await mkdtemp(join(tmpdir(), "body-sensitive-values-"));
    await __bodyCaptureWorkerTestHooks.reset(
      new URL("../dist/proxy/bodyCaptureWorkerEntry.js", import.meta.url),
    );
    initRequestLogger(true, dir);
    const input = {
      authorization: ["Bearer secret-array"],
      api_key: 1234567,
      credential: { value: "secret-object" },
      nested: [{ Password: false, harmless: "retained" }],
    };
    const original = JSON.stringify(input);
    try {
      await logBodyCapture({
        timestamp: new Date().toISOString(),
        requestId: "sensitive",
        phase: "client_request",
        model: "fixture",
        stream: false,
        body: serialized ? original : input,
      });
      await flushRequestLogs();
      const [index] = await lines(dir, "proxy-debug");
      assert(!index.bodyWriteFailed, "capture failed");
      const artifact = JSON.parse(
        gunzipSync(await readFile(String(index.bodyPath))).toString(),
      );
      const body = JSON.parse(artifact.body);
      for (const key of ["authorization", "api_key", "credential"]) {
        assertEqual(body[key], "[REDACTED]", `non-string ${key} leaked`);
      }
      assertEqual(body.nested[0].Password, "[REDACTED]");
      assertEqual(body.nested[0].harmless, "retained");
      assertEqual(
        JSON.stringify(input),
        original,
        "capture mutated the request",
      );
    } finally {
      initRequestLogger(false);
      await __bodyCaptureWorkerTestHooks.reset();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

await test("permission hardening failure keeps the lifecycle sink disabled and refuses HTTP dispatch", async () => {
  const { chmod, stat, readdir } = await import("node:fs/promises");
  const { chmodSync } = await import("node:fs");
  const dir = await mkdtemp(join(tmpdir(), "telemetry-private-dir-"));
  await chmod(dir, 0o755);
  __proxyLifecycleTestHooks.setChmodForTests(() => {
    throw Object.assign(new Error("fixture chmod denied"), { code: "EPERM" });
  });
  let upstreamCalls = 0;
  try {
    configureProxyLifecycleLogger({ enabled: true, logDir: dir });
    assertEqual(getProxyLifecycleLoggerSnapshot().enabled, false);
    assertEqual((await stat(dir)).mode & 0o777, 0o755);
    logProxyLifecycleEvent({
      event: "request_accepted",
      requestId: "unsecured",
      method: "POST",
      path: "/v1/messages",
    });
    await flushProxyLifecycleEvents();
    assert(
      !(await readdir(dir)).some((name) => name.startsWith("proxy-lifecycle-")),
      "unsecured directory received telemetry",
    );
    await withHttpFixture(
      "codex",
      () => {
        upstreamCalls += 1;
        return new Response();
      },
      async (response, logsDir) => {
        await response.text();
        assertEqual(response.status, 503);
        assertEqual(
          upstreamCalls,
          0,
          "permission failure disabled the admission requirement",
        );
        assert(
          !(await readdir(logsDir)).some((name) =>
            name.startsWith("proxy-lifecycle-"),
          ),
          "disabled lifecycle sink created a journal",
        );
      },
    );
    __proxyLifecycleTestHooks.setChmodForTests(chmodSync);
    configureProxyLifecycleLogger({ enabled: true, logDir: dir });
    assertEqual(
      (await stat(dir)).mode & 0o777,
      0o700,
      "existing directory was not hardened",
    );
    assertEqual(getProxyLifecycleLoggerSnapshot().enabled, true);
  } finally {
    resetProxyLifecycleLoggerForTests();
    initRequestLogger(false);
    await rm(dir, { recursive: true, force: true });
  }
});

await test("size retention preserves the current supervisor journal and still removes older journals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supervisor-retention-"));
  const today = new Date().toISOString().slice(0, 10);
  const current = join(dir, `proxy-supervisor-${today}.jsonl`);
  const older = join(dir, "proxy-supervisor-2000-01-01.jsonl");
  try {
    await writeFile(current, "first\n");
    await writeFile(older, "older\n");
    cleanupLogsAt(dir, 7, 0);
    await appendFile(current, "second\n");
    assertEqual(
      await readFile(current, "utf8"),
      "first\nsecond\n",
      "current journal was unlinked",
    );
    const { readdir } = await import("node:fs/promises");
    assert(
      !(await readdir(dir)).includes("proxy-supervisor-2000-01-01.jsonl"),
      "older journal escaped retention",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

await test("default shutdown flush waits for a capture beyond the metadata-only five-second budget", async () => {
  assertEqual(
    __requestLoggerTestHooks.defaultFlushTimeoutMs,
    30_000,
    "request-log flush no longer fits inside launchd's 45-second exit budget",
  );
  const { pathToFileURL } = await import("node:url");
  const dir = await mkdtemp(join(tmpdir(), "capture-shutdown-"));
  const fixture = join(dir, "delayed-worker.mjs");
  // Execute the shipped worker, delaying only its message boundary.
  await writeFile(
    fixture,
    `
    import { parentPort } from "node:worker_threads";
    const original = parentPort.postMessage.bind(parentPort);
    parentPort.postMessage = (message) => setTimeout(() => original(message), 5200);
    await import(${JSON.stringify(new URL("../dist/proxy/bodyCaptureWorkerEntry.js", import.meta.url).href)});
  `,
  );
  await __bodyCaptureWorkerTestHooks.reset(pathToFileURL(fixture));
  initRequestLogger(true, dir);
  const capture = logBodyCapture({
    timestamp: new Date().toISOString(),
    requestId: "shutdown",
    phase: "client_request",
    model: "fixture",
    stream: false,
    body: "retained capture",
  });
  try {
    await flushRequestLogs();
    await capture;
    assertEqual(getRequestLoggerSnapshot().bodyCapture?.completed, 1);
    assertEqual(getRequestLoggerSnapshot().bodyCapture?.pending, 0);
    assertEqual((await lines(dir, "proxy-debug")).length, 1);
  } finally {
    await capture;
    initRequestLogger(false);
    await __bodyCaptureWorkerTestHooks.reset();
    await rm(dir, { recursive: true, force: true });
  }
});

await __bodyCaptureWorkerTestHooks.reset();
await test("OTel-only exports finals, attempts, lifecycle, redacted bodies and console without creating a log directory", async () => {
  const { createServer } = await import("node:http");
  const { readdir } = await import("node:fs/promises");
  const { logRequestAttempt, logStreamError } =
    await import("../src/lib/proxy/requestLogger.js");
  const { openProxyWorkerLog } = await import("../src/lib/proxy/workerLog.js");
  const { startProxyLogCleanupScheduler } =
    await import("../src/lib/proxy/logCleanupScheduler.js");
  const {
    initializeProxyOtelLogs,
    flushProxyOtelLogs,
    shutdownProxyOtelLogs,
    getProxyOtelLogSnapshot,
    routeProxyConsoleToOtel,
  } = await import("../src/lib/proxy/otelLogSink.js");
  const received: any[] = [];
  const collector = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    for (const resource of payload.resourceLogs ?? []) {
      for (const scope of resource.scopeLogs ?? []) {
        received.push(...scope.logRecords);
      }
    }
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) =>
    collector.listen(0, "127.0.0.1", resolve),
  );
  const address = collector.address();
  if (!address || typeof address === "string") {
    throw new Error("collector did not listen");
  }
  const before = {
    mode: process.env.NEUROLINK_PROXY_LOG_SINK,
    endpoint: process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
  };
  const dir = await mkdtemp(join(tmpdir(), "otel-only-"));
  const destination = join(dir, "must-not-exist");
  process.env.NEUROLINK_PROXY_LOG_SINK = "otel";
  process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `http://127.0.0.1:${address.port}/v1/logs`;
  resetProxyLifecycleLoggerForTests();
  await __bodyCaptureWorkerTestHooks.reset(
    new URL("../dist/proxy/bodyCaptureWorkerEntry.js", import.meta.url),
  );
  let fileWrites = 0;
  __requestLoggerTestHooks.setAppendFileForTests(async () => {
    fileWrites++;
    throw new Error("must not write");
  });
  __proxyLifecycleTestHooks.setAppendFileForTests(async () => {
    fileWrites++;
    throw new Error("must not write");
  });
  try {
    initializeProxyOtelLogs("fixture");
    initRequestLogger(true, destination);
    const base = {
      timestamp: new Date().toISOString(),
      requestId: "otel-fixture",
      method: "POST",
      path: "/v1/messages",
      model: "fixture",
      stream: false,
      toolCount: 0,
      account: "fixture",
      accountType: "oauth",
      responseStatus: 200,
      responseTimeMs: 1,
    };
    await persistProxyLifecycleAcceptance(base);
    await logRequestAttempt({ ...base, attempt: 1, responseStatus: 503 });
    await logRequest(base);
    logProxyLifecycleEvent({
      ...base,
      event: "request_terminal",
      terminalOutcome: "completed",
    });
    await logStreamError({
      ...base,
      errorMessage: "fixture stream error",
      durationMs: 1,
    });
    await logBodyCapture({
      ...base,
      phase: "client_request",
      headers: { authorization: "Bearer fixture-secret" },
      body: {
        api_key: "must-not-export",
        messages: [{ role: "user", content: "redacted fixture" }],
      },
    });
    configureProxyLifecycleLogger({
      enabled: true,
      filePrefix: "proxy-supervisor",
    });
    logProxyLifecycleEvent({
      event: "supervisor_event",
      requestId: "-",
      method: "-",
      path: "-",
    });
    routeProxyConsoleToOtel();
    console.warn("OTel console fixture");
    await flushRequestLogs();
    await flushProxyLifecycleEvents();
    await flushProxyOtelLogs();
    assertEqual(fileWrites, 0, "file writers were called");
    assertEqual(
      (await readdir(dir)).length,
      0,
      "log directory or body files were created",
    );
    assertEqual(
      openProxyWorkerLog("proxy-updater.log", destination).stdio,
      "ignore",
    );
    const cleanup = startProxyLogCleanupScheduler({ logsDir: destination });
    assertEqual(cleanup.trigger(), false, "file retention scanner started");
    await cleanup.stop();
    const kind = (r: any) =>
      r.attributes?.find((a: any) => a.key === "proxy.record_kind")?.value
        ?.stringValue;
    for (const expected of [
      "request_final",
      "attempt",
      "lifecycle",
      "stream_error",
      "supervisor",
      "body_capture_index",
      "body",
      "console",
    ]) {
      assert(
        received.some((r) => kind(r) === expected),
        `missing exported ${expected}`,
      );
    }
    assertEqual(
      received.filter((r) => kind(r) === "request_final").length,
      1,
      "final dashboard count duplicated",
    );
    const attempt = received.find((r) => kind(r) === "attempt");
    assert(
      !attempt.attributes.some((a: any) => a.key === "is_success"),
      "attempt polluted final dashboard fields",
    );
    const body = received
      .filter((r) => kind(r) === "body")
      .map((r) => r.body.stringValue)
      .join("");
    assert(body.includes("redacted fixture"), "body disappeared");
    assert(
      !JSON.stringify(received).includes("must-not-export"),
      "body secret exported",
    );
    assert(
      !JSON.stringify(received).includes("Bearer fixture-secret"),
      "header secret exported",
    );
    const snapshot = getProxyOtelLogSnapshot();
    assertEqual(
      snapshot.queues.reduce((sum, q) => sum + q.outstanding, 0),
      0,
    );
    assertEqual(
      snapshot.queues.reduce((sum, q) => sum + q.transportAcknowledged, 0),
      received.length,
    );
    assertEqual(getRequestLoggerSnapshot().diskEnabled, false);
    assertEqual(
      getProxyLifecycleLoggerSnapshot().admissionPolicy,
      "best-effort",
    );
    assert(
      getProxyLifecycleLoggerSnapshot().otelSubmitted >= 3,
      "OTel lifecycle delegation was not counted",
    );
    assertEqual(getProxyLifecycleLoggerSnapshot().enqueued, 0);
    assertEqual(getProxyLifecycleLoggerSnapshot().written, 0);
    const { proxyGuardCommand } = await import("../src/cli/commands/proxy.js");
    const guardHandler = proxyGuardCommand.handler;
    if (typeof guardHandler !== "function") {
      throw new Error("guard handler is missing");
    }
    initializeProxyOtelLogs()
      ?.getLogger("guard-exit-fixture")
      .emit({ body: "guard exit must flush" });
    await guardHandler({ _: [], $0: "fixture", parentPid: -1 });
    assert(
      received.some((r) => r.body?.stringValue === "guard exit must flush"),
      "guard exit lost queued logs",
    );
    assertEqual(
      getProxyOtelLogSnapshot().initialized,
      false,
      "guard exporter was not shut down",
    );
  } finally {
    initRequestLogger(false);
    resetProxyLifecycleLoggerForTests();
    await shutdownProxyOtelLogs();
    __requestLoggerTestHooks.restoreAppendFileForTests();
    await __bodyCaptureWorkerTestHooks.reset();
    if (before.mode === undefined) {
      delete process.env.NEUROLINK_PROXY_LOG_SINK;
    } else {
      process.env.NEUROLINK_PROXY_LOG_SINK = before.mode;
    }
    if (before.endpoint === undefined) {
      delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    } else {
      process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = before.endpoint;
    }
    await new Promise<void>((resolve) => collector.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

await test("OTel collector rejection exposes loss and queue bounds without rejecting proxy admission", async () => {
  const { createServer } = await import("node:http");
  const {
    initializeProxyOtelLogs,
    emitProxyOtelEvent,
    flushProxyOtelLogs,
    shutdownProxyOtelLogs,
    getProxyOtelLogSnapshot,
  } = await import("../src/lib/proxy/otelLogSink.js");
  const collector = createServer(async (req, res) => {
    for await (const chunk of req) {
      void chunk;
    }
    res
      .writeHead(400, { "content-type": "application/json" })
      .end('{"message":"fixture rejection"}');
  });
  await new Promise<void>((resolve) =>
    collector.listen(0, "127.0.0.1", resolve),
  );
  const address = collector.address();
  if (!address || typeof address === "string") {
    throw new Error("collector did not listen");
  }
  const previous = {
    mode: process.env.NEUROLINK_PROXY_LOG_SINK,
    endpoint: process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
  };
  process.env.NEUROLINK_PROXY_LOG_SINK = "otel";
  process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `http://127.0.0.1:${address.port}/v1/logs`;
  try {
    initializeProxyOtelLogs("outage-fixture");
    configureProxyLifecycleLogger({ enabled: true });
    const bodyLogger = initializeProxyOtelLogs()!.getLogger("fixture-bodies");
    for (let i = 0; i < 300; i++) {
      bodyLogger.emit({
        body: "fixture",
        attributes: { "proxy.record_kind": "body" },
      });
    }
    assertEqual(
      getProxyOtelLogSnapshot().queues[1].outstanding,
      256,
      "body queue exceeded capacity",
    );
    assertEqual(
      getProxyOtelLogSnapshot().queues[1].dropped,
      44,
      "body queue loss was hidden",
    );
    for (let i = 0; i < 2200; i++) {
      emitProxyOtelEvent("fixture", { requestId: String(i) });
    }
    const queued = getProxyOtelLogSnapshot().queues[0];
    assertEqual(queued.outstanding, 2048, "queue exceeded capacity");
    assertEqual(queued.dropped, 152, "queue loss was hidden");
    const started = Date.now();
    await persistProxyLifecycleAcceptance({
      requestId: "outage",
      method: "POST",
      path: "/v1/messages",
    });
    assert(Date.now() - started < 500, "request admission waited for exporter");
    await flushProxyOtelLogs().catch(() => undefined);
    const outcome = getProxyOtelLogSnapshot().queues[0];
    assertEqual(
      outcome.transportAcknowledged,
      0,
      "collector rejection counted as success",
    );
    assertEqual(outcome.exportUnconfirmed, 2048, "failed exports missing");
    assertEqual(outcome.outstanding, 0, "failed exports leaked capacity");
    const { OTLPLogExporter } =
      await import("@opentelemetry/exporter-logs-otlp-http");
    const originalExport = OTLPLogExporter.prototype.export;
    try {
      OTLPLogExporter.prototype.export = () => {
        throw new Error("fixture synchronous exporter fault");
      };
      emitProxyOtelEvent("fixture", { requestId: "synchronous-fault" });
      await flushProxyOtelLogs().catch(() => undefined);
      const failed = getProxyOtelLogSnapshot().queues[0];
      assertEqual(
        failed.outstanding,
        0,
        "synchronous export failure leaked capacity",
      );
      assertEqual(
        failed.exportUnconfirmed,
        2049,
        "synchronous failure was hidden",
      );
    } finally {
      OTLPLogExporter.prototype.export = originalExport;
    }
  } finally {
    resetProxyLifecycleLoggerForTests();
    await shutdownProxyOtelLogs();
    if (previous.mode === undefined) {
      delete process.env.NEUROLINK_PROXY_LOG_SINK;
    } else {
      process.env.NEUROLINK_PROXY_LOG_SINK = previous.mode;
    }
    if (previous.endpoint === undefined) {
      delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    } else {
      process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = previous.endpoint;
    }
    await new Promise<void>((resolve) => collector.close(() => resolve()));
  }
});

await test("OTel-only launchd environment survives an ambient-only install and unsafe endpoints are rejected", async () => {
  const { buildProxyLaunchdPlist } =
    await import("../src/cli/commands/proxy.js");
  const { initializeProxyOtelLogs, shutdownProxyOtelLogs } =
    await import("../src/lib/proxy/otelLogSink.js");
  const names = [
    "NEUROLINK_PROXY_LOG_SINK",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
  ];
  const previous = names.map((name) => process.env[name]);
  try {
    process.env.NEUROLINK_PROXY_LOG_SINK = "otel";
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT =
      "https://collector.example.test/v1/logs?x=1&y=2";
    process.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS = "authorization=fixture&token";
    const plist = buildProxyLaunchdPlist(0, "127.0.0.1");
    assert(
      plist.includes("<key>NEUROLINK_PROXY_LOG_SINK</key>"),
      "sink missing from launchd environment",
    );
    assert(
      plist.includes("https://collector.example.test/v1/logs?x=1&amp;y=2"),
      "endpoint missing or not XML escaped",
    );
    assert(
      plist.includes("authorization=fixture&amp;token"),
      "headers missing or not XML escaped",
    );
    assertEqual(
      plist.match(/<string>\/dev\/null<\/string>/g)?.length,
      2,
      "stdio still writes to disk",
    );
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT =
      "http://collector.example.test/v1/logs";
    let rejected = false;
    try {
      initializeProxyOtelLogs();
    } catch {
      rejected = true;
    }
    assert(rejected, "remote cleartext collector was accepted");
  } finally {
    await shutdownProxyOtelLogs();
    names.forEach((name, i) => {
      if (previous[i] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous[i];
      }
    });
  }
});

/** A real loopback collector with controlled response timing and no live credentials. */
async function withBodyCollector(
  respond: (
    records: Array<Parameters<typeof otelAttribute>[0]>,
    response: import("node:http").ServerResponse,
  ) => Promise<void> | void,
  run: (received: Parameters<typeof respond>[0]) => Promise<void>,
): Promise<void> {
  const { createServer } = await import("node:http");
  const { readdir } = await import("node:fs/promises");
  const { initializeProxyOtelLogs, flushProxyOtelLogs, shutdownProxyOtelLogs } =
    await import("../src/lib/proxy/otelLogSink.js");
  const received: Parameters<typeof respond>[0] = [];
  const collector = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const payload: {
      resourceLogs?: Array<{
        scopeLogs?: Array<{ logRecords?: typeof received }>;
      }>;
    } = JSON.parse(Buffer.concat(chunks).toString());
    const records = (payload.resourceLogs ?? []).flatMap((r) =>
      (r.scopeLogs ?? []).flatMap((s) => s.logRecords ?? []),
    );
    received.push(...records);
    await respond(records, res);
  });
  await new Promise<void>((resolve) =>
    collector.listen(0, "127.0.0.1", resolve),
  );
  const address = collector.address();
  if (!address || typeof address === "string") {
    throw new Error("collector did not listen");
  }
  const previous = {
    mode: process.env.NEUROLINK_PROXY_LOG_SINK,
    endpoint: process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
  };
  process.env.NEUROLINK_PROXY_LOG_SINK = "otel";
  process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `http://127.0.0.1:${address.port}/v1/logs`;
  const dir = await mkdtemp(join(tmpdir(), "whole-body-otel-"));
  await __bodyCaptureWorkerTestHooks.reset(
    new URL("../dist/proxy/bodyCaptureWorkerEntry.js", import.meta.url),
  );
  initializeProxyOtelLogs("capture-fixture");
  initRequestLogger(true, join(dir, "must-not-exist"));
  try {
    await run(received);
    await flushRequestLogs();
    await flushProxyOtelLogs();
    assertEqual(
      (await readdir(dir)).length,
      0,
      "OTel capture created disk logs",
    );
  } finally {
    initRequestLogger(false);
    await flushRequestLogs();
    await shutdownProxyOtelLogs();
    await __bodyCaptureWorkerTestHooks.reset(
      new URL("../dist/proxy/bodyCaptureWorkerEntry.js", import.meta.url),
    );
    if (previous.mode === undefined) {
      delete process.env.NEUROLINK_PROXY_LOG_SINK;
    } else {
      process.env.NEUROLINK_PROXY_LOG_SINK = previous.mode;
    }
    if (previous.endpoint === undefined) {
      delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    } else {
      process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = previous.endpoint;
    }
    await new Promise<void>((resolve) => collector.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}

function otelAttribute(
  record: {
    body: { stringValue: string };
    attributes?: Array<{
      key: string;
      value: {
        stringValue?: string;
        intValue?: string | number;
        boolValue?: boolean;
      };
    }>;
  },
  key: string,
): string | number | boolean | undefined {
  const value = record.attributes?.find(
    (attribute) => attribute.key === key,
  )?.value;
  return value?.stringValue ?? value?.intValue ?? value?.boolValue;
}

for (const sink of ["file", "otel"] as const) {
  await test(`${sink} lifecycle sink preserves admission deadline and internal ownership for reconciliation`, async () => {
    const { reconcileProxyAdmissions } =
      await import("../scripts/observability/proxy-telemetry-check.mjs");
    const asOf = Date.now();
    const acceptedAt = asOf - 18 * 60_000;
    const emitAdmissions = async () => {
      for (const input of [
        {
          requestId: "internal-admission",
          parentRequestId: "client-parent",
          accountingScope: "internal" as const,
          requestTimeoutMs: 30 * 60_000,
        },
        {
          requestId: "client-admission",
          accountingScope: "client" as const,
          requestTimeoutMs: 5 * 60_000,
        },
        { requestId: "unspecified-admission" },
      ]) {
        await persistProxyLifecycleAcceptance({
          ...input,
          timestampMs: acceptedAt,
          method: "POST",
          path: "/v1/messages",
        });
      }
      await flushProxyLifecycleEvents();
    };
    const verify = (
      records: import("../src/lib/types/index.js").ProxyTelemetryStoredRecord[],
    ) => {
      assertEqual(
        records.length,
        3,
        "admission records were lost or duplicated",
      );
      const internal = records.find(
        (row) => row.requestId === "internal-admission",
      )!;
      assertEqual(
        internal.parentRequestId,
        "client-parent",
        "parent link was lost",
      );
      assertEqual(
        internal.accountingScope,
        "internal",
        "internal scope was lost",
      );
      assertEqual(
        internal.requestTimeoutMs,
        30 * 60_000,
        "recorded deadline was lost",
      );
      const unspecified = records.find(
        (row) => row.requestId === "unspecified-admission",
      )!;
      assertEqual(unspecified.parentRequestId, undefined);
      assertEqual(unspecified.accountingScope, undefined);
      assertEqual(unspecified.requestTimeoutMs, undefined);
      const report = reconcileProxyAdmissions(records, {
        asOfMicroseconds: asOf * 1000,
        requestTimeoutMs: 60 * 60_000,
        ingestionGraceMs: 0,
      });
      assertEqual(
        report.internalAdmissions,
        1,
        "internal request counted as a client",
      );
      assertEqual(report.clientAdmissions, 2);
      assertEqual(
        report.pending.length,
        2,
        "recorded deadline changed pending state",
      );
      assertEqual(
        report.overdue.length,
        1,
        "short actual deadline was hidden by default",
      );
      assertEqual(report.overdue[0].requestId, "client-admission");
      assertEqual(report.overdue[0].requestTimeoutMs, 5 * 60_000);
    };
    if (sink === "file") {
      await withWriter(async (dir) => {
        await emitAdmissions();
        const raw = await readFile(
          join(
            dir,
            `proxy-lifecycle-${new Date(acceptedAt).toISOString().slice(0, 10)}.jsonl`,
          ),
          "utf8",
        );
        verify(
          raw
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        );
      });
    } else {
      await withBodyCollector(
        (_records, response) => {
          response.writeHead(200).end("{}");
        },
        async (received) => {
          await emitAdmissions();
          const { flushProxyOtelLogs } =
            await import("../src/lib/proxy/otelLogSink.js");
          await flushProxyOtelLogs();
          verify(
            received
              .filter(
                (record) =>
                  otelAttribute(record, "proxy.record_kind") === "lifecycle",
              )
              .map((record) => JSON.parse(record.body.stringValue))
              .filter((record) => record.event === "request_accepted"),
          );
        },
      );
    }
  });
}

await test("OTel admission waits through byte pressure and reconstructs every capture", async () => {
  await withBodyCollector(
    async (_records, response) => {
      await pause(20);
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (received) => {
      const { flushProxyOtelLogs, getProxyOtelLogSnapshot } =
        await import("../src/lib/proxy/otelLogSink.js");
      const { createHash } = await import("node:crypto");
      // Each clone is roughly 3 MiB because strings are retained as UTF-16.
      // Twelve captures cross the 32 MiB active pool and exercise the bounded
      // OTel overflow queue seen in production without increasing that pool.
      const bodies = Array.from({ length: 12 }, (_, i) => ({
        message: String(i) + "x".repeat(1_555_211),
        api_key: "must-be-redacted",
        nested: { password: { private: "not-exported" } },
      }));
      await Promise.all(
        bodies.map((body, i) =>
          logBodyCapture({
            timestamp: new Date().toISOString(),
            requestId: `burst-${i}`,
            phase: "client_request",
            model: "fixture",
            stream: false,
            body,
          }),
        ),
      );
      await flushRequestLogs();
      await flushProxyOtelLogs();
      const indexes = received
        .filter(
          (r) => otelAttribute(r, "proxy.record_kind") === "body_capture_index",
        )
        .map((r) => JSON.parse(r.body.stringValue));
      assertEqual(indexes.length, 12);
      for (const index of indexes) {
        assertEqual(index.bodyDelivery.status, "transport_acknowledged");
        assertEqual(
          index.bodyTruncated,
          false,
          "old 1 MiB logging ceiling still truncated this request",
        );
        const chunks = received
          .filter(
            (r) => otelAttribute(r, "body.capture_id") === index.captureId,
          )
          .sort(
            (a, b) =>
              Number(otelAttribute(a, "body.chunk_index")) -
              Number(otelAttribute(b, "body.chunk_index")),
          );
        assertEqual(chunks.length, index.bodyDelivery.expectedChunks);
        assertEqual(
          new Set(chunks.map((r) => otelAttribute(r, "body.chunk_index"))).size,
          chunks.length,
          "duplicate chunks",
        );
        const reconstructed = chunks.map((r) => r.body.stringValue).join("");
        assertEqual(
          createHash("sha256").update(reconstructed).digest("hex"),
          index.bodySha256,
          "capture digest disagrees with reconstruction",
        );
        const body = JSON.parse(reconstructed);
        assertEqual(
          body.message,
          bodies[Number(index.requestId.split("-")[1])].message,
        );
        assertEqual(body.api_key, "[REDACTED]");
        assertEqual(body.nested.password, "[REDACTED]");
      }
      const snapshot = getProxyOtelLogSnapshot();
      assertEqual(snapshot.bodyDelivery.transportAcknowledged, 12);
      assertEqual(snapshot.bodyDelivery.pending, 0);
      assertEqual(
        snapshot.queues[1].dropped,
        0,
        "healthy-collector burst lost body chunks",
      );
      assert(
        snapshot.queues[1].highWaterOutstanding <= snapshot.queues[1].capacity,
        "capture pacing exceeded the bounded shared queue",
      );
      const worker = getRequestLoggerSnapshot().bodyCapture!;
      assert(
        worker.admissionWaits > 0,
        "fixture did not exercise the OTel overflow admission queue",
      );
      assertEqual(worker.admissionTimeouts, 0);
      assertEqual(worker.rejected, 0);
      assertEqual(worker.waiting, 0);
      assert(
        worker.pendingBytes <= worker.maxPendingBytes,
        "active capture pool exceeded its byte bound",
      );
      assert(
        worker.highWaterWaitingBytes <= worker.maxWaitingBytes,
        "overflow queue exceeded its byte bound",
      );
    },
  );
});

await test("OTel admission absorbs the observed 64-slot publication burst", async () => {
  await withBodyCollector(
    async (_records, response) => {
      await pause(20);
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (received) => {
      const { flushProxyOtelLogs, getProxyOtelLogSnapshot } =
        await import("../src/lib/proxy/otelLogSink.js");
      const captures = Array.from({ length: 80 }, (_, index) => ({
        timestamp: new Date().toISOString(),
        requestId: `slot-burst-${index}`,
        phase: "client_request" as const,
        model: "fixture",
        stream: false,
        body: {
          message: `${index}:${"x".repeat(2_048)}`,
          api_key: "must-be-redacted",
        },
      }));

      await Promise.all(captures.map((capture) => logBodyCapture(capture)));
      await flushRequestLogs();
      await flushProxyOtelLogs();

      const indexes = received
        .filter(
          (record) =>
            otelAttribute(record, "proxy.record_kind") === "body_capture_index",
        )
        .map((record) => JSON.parse(record.body.stringValue));
      assertEqual(indexes.length, captures.length);
      assertEqual(
        indexes.filter(
          (index) => index.bodyDelivery.status === "transport_acknowledged",
        ).length,
        captures.length,
      );

      const worker = getRequestLoggerSnapshot().bodyCapture!;
      assertEqual(worker.highWaterPending, worker.maxPending);
      assert(
        worker.highWaterWaiting >= captures.length - worker.maxPending,
        "fixture did not queue captures beyond the active 64-slot pool",
      );
      assertEqual(worker.admissionTimeouts, 0);
      assertEqual(worker.rejected, 0);
      assertEqual(worker.waiting, 0);
      assertEqual(worker.pending, 0);

      const otel = getProxyOtelLogSnapshot();
      assertEqual(otel.bodyDelivery.transportAcknowledged, captures.length);
      assertEqual(otel.bodyDelivery.rejected, 0);
      assertEqual(otel.queues[1].dropped, 0);
    },
  );
});

await test("OTel admission lets a compatible small capture bypass a byte-blocked waiter", async () => {
  let collectorOpen = false;
  const blockedCollectorResponses: Array<() => void> = [];
  const openCollector = () => {
    collectorOpen = true;
    for (const release of blockedCollectorResponses.splice(0)) {
      release();
    }
  };
  await withBodyCollector(
    async (_records, response) => {
      if (!collectorOpen) {
        await new Promise<void>((resolve) => {
          blockedCollectorResponses.push(resolve);
        });
      }
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (received) => {
      const operations: Array<Promise<unknown>> = [];
      try {
        const captureActive = (index: number) =>
          logBodyCapture({
            timestamp: new Date().toISOString(),
            requestId: `mixed-active-${index}`,
            phase: "client_request",
            model: "fixture",
            stream: false,
            body: { message: `${index}:${"x".repeat(240_000)}` },
          });
        // Hold the first capture's complete batch before filling the pool.
        // Shared OTLP batching can otherwise acknowledge several captures at
        // once, freeing enough bytes for both waiters and skipping waiting=1.
        operations.push(captureActive(0));
        await eventually(() => blockedCollectorResponses.length === 1);
        assert(
          received.length > 0 &&
            received.every(
              (record) =>
                otelAttribute(record, "request.id") === "mixed-active-0",
            ),
          "first held batch did not isolate exactly one active capture",
        );
        const active = Array.from({ length: 63 }, (_, index) =>
          captureActive(index + 1),
        );
        operations.push(...active);
        await eventually(
          () => getRequestLoggerSnapshot().bodyCapture?.pending === 64,
        );

        const large = logBodyCapture({
          timestamp: new Date().toISOString(),
          requestId: "mixed-waiter-large",
          phase: "client_request",
          model: "fixture",
          stream: false,
          body: { message: "x".repeat(5_000_000) },
        });
        const small = logBodyCapture({
          timestamp: new Date().toISOString(),
          requestId: "mixed-waiter-small",
          phase: "client_request",
          model: "fixture",
          stream: false,
          body: { message: "small" },
        });
        operations.push(large, small);
        await eventually(
          () => getRequestLoggerSnapshot().bodyCapture?.waiting === 2,
        );
        await eventually(() => blockedCollectorResponses.length > 0);

        blockedCollectorResponses.shift()?.();
        await eventually(
          () =>
            blockedCollectorResponses.length > 0 &&
            getRequestLoggerSnapshot().bodyCapture?.waiting === 1,
        );
        assert(
          getRequestLoggerSnapshot().bodyCapture!.waitingBytes > 5_000_000,
          "the large waiter was admitted instead of the compatible small capture",
        );
        openCollector();
        await Promise.all(operations);
        await flushRequestLogs();

        const worker = getRequestLoggerSnapshot().bodyCapture!;
        assertEqual(worker.admissionTimeouts, 0);
        assertEqual(worker.rejected, 0);
        assertEqual(worker.waiting, 0);
        assertEqual(worker.pending, 0);
      } finally {
        openCollector();
        await Promise.allSettled(operations);
      }
    },
  );
});

await test("the observed 7.3 MB JSON request is admitted, redacted and delivered without truncation", async () => {
  await withBodyCollector(
    (_records, response) => {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (received) => {
      const { flushProxyOtelLogs } =
        await import("../src/lib/proxy/otelLogSink.js");
      const message = "a".repeat(7_331_395);
      await logBodyCapture({
        timestamp: new Date().toISOString(),
        requestId: "large-json",
        phase: "upstream_request",
        model: "fixture",
        stream: false,
        body: { message, secret: ["hidden"] },
      });
      await flushRequestLogs();
      await flushProxyOtelLogs();
      const index = received.find(
        (r) => otelAttribute(r, "proxy.record_kind") === "body_capture_index",
      );
      if (!index) {
        throw new Error("large capture index missing");
      }
      const metadata = JSON.parse(index.body.stringValue);
      assertEqual(metadata.bodyDelivery.status, "transport_acknowledged");
      assertEqual(metadata.bodyTruncated, false);
      assertEqual(metadata.bodyCaptureLimitBytes, 8 * 1024 * 1024);
      const chunks = received.filter(
        (r) => otelAttribute(r, "proxy.record_kind") === "body",
      );
      assert(
        chunks.length <= 64,
        "large capture used excessive small OTel records",
      );
      const body = JSON.parse(chunks.map((r) => r.body.stringValue).join(""));
      assertEqual(body.message, message);
      assertEqual(body.secret, "[REDACTED]");
    },
  );
});

await test("body publication waits for an automatic export while HTTP submission and metadata stay responsive", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let bodiesReceived = false;
  await withBodyCollector(
    async (records, response) => {
      if (
        records.some((r) => otelAttribute(r, "proxy.record_kind") === "body")
      ) {
        bodiesReceived = true;
        await gate;
      }
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (received) => {
      const {
        emitProxyOtelEvent,
        flushProxyOtelLogs,
        getProxyOtelLogSnapshot,
      } = await import("../src/lib/proxy/otelLogSink.js");
      try {
        const start = Date.now();
        await logBodyCapture({
          timestamp: new Date().toISOString(),
          requestId: "slow-ack",
          phase: "client_request",
          model: "fixture",
          stream: false,
          body: { message: "x".repeat(1_050_000) },
        });
        assert(
          Date.now() - start < 500,
          "HTTP capture submission waited for collector transport",
        );
        await eventually(() => bodiesReceived);
        assertEqual(
          getProxyOtelLogSnapshot().bodyDelivery.transportAcknowledged,
          0,
          "active automatic batch was falsely acknowledged",
        );
        assertEqual(getProxyOtelLogSnapshot().bodyDelivery.pending, 1);
        emitProxyOtelEvent("lifecycle", {
          requestId: "unrelated-request",
          event: "request_accepted",
        });
        await eventually(() =>
          received.some(
            (r) => otelAttribute(r, "proxy.record_kind") === "lifecycle",
          ),
        );
        assert(
          !received.some(
            (r) =>
              otelAttribute(r, "proxy.record_kind") === "body_capture_index",
          ),
          "capture index claimed delivery before acknowledgement",
        );
        release();
        await flushRequestLogs();
        await flushProxyOtelLogs();
        assertEqual(
          getProxyOtelLogSnapshot().bodyDelivery.transportAcknowledged,
          1,
        );
      } finally {
        release();
      }
    },
  );
});

await test("shutdown waits for an automatic metadata export already in flight", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withBodyCollector(
    async (_records, response) => {
      await gate;
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (received) => {
      const { emitProxyOtelEvent, shutdownProxyOtelLogs } =
        await import("../src/lib/proxy/otelLogSink.js");
      for (let i = 0; i < 64; i++) {
        emitProxyOtelEvent("lifecycle", { requestId: `shutdown-${i}` });
      }
      let settled = false;
      try {
        await eventually(() => received.length === 64);
        const shutdown = shutdownProxyOtelLogs().then(() => {
          settled = true;
        });
        await pause(30);
        assert(!settled, "shutdown abandoned an automatic export");
        release();
        await shutdown;
      } finally {
        release();
      }
    },
  );
});

await test("late export is unconfirmed while the next queued capture gets a fresh active deadline", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withBodyCollector(
    async (_records, response) => {
      await gate;
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (received) => {
      const { flushProxyOtelLogs, getProxyOtelLogSnapshot } =
        await import("../src/lib/proxy/otelLogSink.js");
      const now = Date.now;
      try {
        await logBodyCapture({
          timestamp: new Date().toISOString(),
          requestId: "deadline-first",
          phase: "client_request",
          model: "fixture",
          stream: false,
          body: { message: "first" },
        });
        await eventually(() =>
          received.some(
            (record) => otelAttribute(record, "proxy.record_kind") === "body",
          ),
        );
        await logBodyCapture({
          timestamp: new Date().toISOString(),
          requestId: "deadline-second",
          phase: "client_request",
          model: "fixture",
          stream: false,
          body: { message: "second" },
        });
        Date.now = () => now() + 21_000;
        release();
        await flushRequestLogs();
        await flushProxyOtelLogs();
        const indexes = received
          .filter(
            (record) =>
              otelAttribute(record, "proxy.record_kind") ===
              "body_capture_index",
          )
          .map((record) => JSON.parse(record.body.stringValue));
        assertEqual(indexes.length, 2);
        const first = indexes.find(
          (index) => index.requestId === "deadline-first",
        );
        const second = indexes.find(
          (index) => index.requestId === "deadline-second",
        );
        assertEqual(first?.bodyDelivery.status, "export_unconfirmed");
        assertEqual(first?.bodyDelivery.reason, "body_publication_deadline");
        assertEqual(second?.bodyDelivery.status, "transport_acknowledged");
        assert(
          (first?.bodyDelivery.unconfirmedChunks ?? 0) > 0,
          "late exporter acknowledgement was reported as timely delivery",
        );
        assertEqual(getProxyOtelLogSnapshot().bodyDelivery.pendingBytes, 0);
      } finally {
        Date.now = now;
        release();
      }
    },
  );
});

await test("deadline results preserve chunks acknowledged while other exports remain pending", async () => {
  let requests = 0;
  let releasePending = () => {};
  const pending = new Promise<void>((resolve) => {
    releasePending = resolve;
  });
  await withBodyCollector(
    async (_records, response) => {
      requests++;
      if (requests > 1) {
        await pending;
      }
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async () => {
      const { initializeProxyOtelLogs, publishProxyOtelBody } =
        await import("../src/lib/proxy/otelLogSink.js");
      const logger = initializeProxyOtelLogs()!.getLogger(
        "body-publication-partial-deadline-fixture",
      );
      const now = Date.now;
      const emit = (
        captureId: string | undefined,
        chunk: string,
        chunkIndex: number,
        totalChunks: number,
      ) =>
        logger.emit({
          body: chunk,
          attributes: {
            "proxy.record_kind": "body",
            ...(captureId ? { "body.capture_id": captureId } : {}),
            "body.chunk_index": chunkIndex,
            "body.chunk_count": totalChunks,
          },
        });
      try {
        const result = await publishProxyOtelBody(
          "partial-deadline",
          "x".repeat(128 * 1024 + 1),
          (chunk, chunkIndex, totalChunks) => {
            emit("partial-deadline", chunk, chunkIndex, totalChunks);
            if (chunkIndex === 0) {
              // Fill the first SDK batch so its acknowledgement can settle
              // independently while the capture's second chunk stays pending.
              for (let i = 0; i < 63; i++) {
                emit(undefined, `filler-${i}`, i, 63);
              }
              Date.now = () => now() + 19_000;
            }
          },
        );
        assertEqual(result.status, "export_unconfirmed");
        assertEqual(result.reason, "body_publication_deadline");
        assertEqual(
          result.acknowledgedChunks,
          1,
          "a settled chunk was reported as unconfirmed at the deadline",
        );
        assertEqual(result.unconfirmedChunks, 1);
      } finally {
        Date.now = now;
        releasePending();
      }
    },
  );
});

await test("publication error cleanup retains ownership without blocking another capture", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withBodyCollector(
    async (_records, response) => {
      await gate;
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async () => {
      const {
        getProxyOtelLogSnapshot,
        initializeProxyOtelLogs,
        publishProxyOtelBody,
      } = await import("../src/lib/proxy/otelLogSink.js");
      const logger = initializeProxyOtelLogs()!.getLogger(
        "body-publication-error-fixture",
      );
      const now = Date.now;
      const emit = (
        captureId: string,
        chunk: string,
        chunkIndex: number,
        totalChunks: number,
      ) =>
        logger.emit({
          body: chunk,
          attributes: {
            "proxy.record_kind": "body",
            "body.capture_id": captureId,
            "body.chunk_index": chunkIndex,
            "body.chunk_count": totalChunks,
          },
        });
      let secondEmitted = false;
      try {
        const first = publishProxyOtelBody(
          "error-deadline-first",
          "first",
          (chunk, chunkIndex, totalChunks) => {
            emit("error-deadline-first", chunk, chunkIndex, totalChunks);
            Date.now = () => now() + 21_000;
            throw new Error("fixture publication error");
          },
        );
        const second = publishProxyOtelBody(
          "error-deadline-second",
          "second",
          (chunk, chunkIndex, totalChunks) => {
            secondEmitted = true;
            emit("error-deadline-second", chunk, chunkIndex, totalChunks);
          },
        );
        const firstResult = await first;
        assertEqual(firstResult.status, "export_unconfirmed");
        assertEqual(firstResult.reason, "body_publication_failed");
        assertEqual(firstResult.unconfirmedChunks, 1);
        await eventually(() => secondEmitted);
        assert(
          getProxyOtelLogSnapshot().bodyDelivery.pendingBytes > 0,
          "late exporter callback lost capture ownership",
        );
        Date.now = now;
        release();
        assertEqual((await second).status, "transport_acknowledged");
        await eventually(
          () => getProxyOtelLogSnapshot().bodyDelivery.pendingBytes === 0,
        );
      } finally {
        Date.now = now;
        release();
      }
    },
  );
});

await test("collector rejection produces an unconfirmed capture index instead of false delivery success", async () => {
  await withBodyCollector(
    (records, response) => {
      response
        .writeHead(
          records.some((r) => otelAttribute(r, "proxy.record_kind") === "body")
            ? 400
            : 200,
          { "content-type": "application/json" },
        )
        .end("{}");
    },
    async (received) => {
      const { flushProxyOtelLogs, getProxyOtelLogSnapshot } =
        await import("../src/lib/proxy/otelLogSink.js");
      await logBodyCapture({
        timestamp: new Date().toISOString(),
        requestId: "rejected-export",
        phase: "client_request",
        model: "fixture",
        stream: false,
        body: { message: "fixture" },
      });
      await flushRequestLogs();
      await flushProxyOtelLogs();
      const record = received.find(
        (r) => otelAttribute(r, "proxy.record_kind") === "body_capture_index",
      );
      if (!record) {
        throw new Error("unconfirmed capture index missing");
      }
      const index = JSON.parse(record.body.stringValue);
      assertEqual(index.bodyDelivery.status, "export_unconfirmed");
      assertEqual(index.bodyDelivery.acknowledgedChunks, 0);
      assertEqual(index.bodyDelivery.unconfirmedChunks, 1);
      assertEqual(getProxyOtelLogSnapshot().bodyDelivery.exportUnconfirmed, 1);
      assertEqual(getProxyOtelLogSnapshot().bodyDelivery.pendingBytes, 0);
    },
  );
});

await test("capture rejection indexes distinguish size, unsupported values and traversal limits without invoking getters", async () => {
  await withBodyCollector(
    (_records, response) => {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    },
    async (received) => {
      const { flushProxyOtelLogs } =
        await import("../src/lib/proxy/otelLogSink.js");
      let getterCalls = 0;
      const fixtures = [
        {
          body: { message: "x".repeat(17 * 1024 * 1024) },
          reason: "body_capture_entry_too_large",
        },
        {
          body: {
            get message() {
              getterCalls++;
              return "must not run";
            },
          },
          reason: "body_capture_unsupported_value",
        },
        {
          body: Array.from({ length: 100_001 }, () => 0),
          reason: "body_capture_traversal_limit",
        },
      ];
      for (const [i, fixture] of fixtures.entries()) {
        await logBodyCapture({
          timestamp: new Date().toISOString(),
          requestId: `guard-${i}`,
          phase: "client_request",
          model: "fixture",
          stream: false,
          body: fixture.body,
        });
      }
      await flushRequestLogs();
      await flushProxyOtelLogs();
      const indexes = received
        .filter(
          (r) => otelAttribute(r, "proxy.record_kind") === "body_capture_index",
        )
        .map((r) => JSON.parse(r.body.stringValue));
      assertEqual(indexes.length, fixtures.length);
      for (const [i, fixture] of fixtures.entries()) {
        const index = indexes.find((r) => r.requestId === `guard-${i}`);
        assertEqual(index.captureError, fixture.reason);
        assertEqual(index.bodyDelivery.status, "capture_rejected");
      }
      assertEqual(getterCalls, 0);
      assertEqual(
        received.filter((r) => otelAttribute(r, "proxy.record_kind") === "body")
          .length,
        0,
      );
      assertEqual(
        Object.values(
          getRequestLoggerSnapshot().bodyCapture!.rejectionReasons,
        ).reduce((sum, count) => sum + count, 0),
        3,
      );
    },
  );
});

await test("HTTP Anthropic terminal ECONNRESET retains the last attempted account and provider in its final record", async () => {
  await withHttpFixture(
    "anthropic",
    () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("recorded reset"), {
          code: "ECONNRESET",
        }),
      });
    },
    async (response, dir) => {
      assertEqual(response.status, 502);
      await response.text();
      const { finals, terminals } = await recordsAfterBody(dir);
      const attempts = await lines(dir, "proxy-attempts");
      assertEqual(finals.length, 1);
      assertEqual(terminals.length, 1);
      assertEqual(finals[0].account, attempts[attempts.length - 1].account);
      assertEqual(finals[0].account, "telemetry@example.test");
      assertEqual(finals[0].accountType, "oauth");
      assertEqual(finals[0].provider, "anthropic");
      assertEqual(finals[0].errorCode, "ECONNRESET");
    },
  );
});

await test("fallback attempt observers receive enriched trace context even with logging disabled, without duplicate callbacks", async () => {
  const { observeProxyFinalLog } =
    await import("../src/lib/proxy/proxyActivity.js");
  const { logRequestAttempt } =
    await import("../src/lib/proxy/requestLogger.js");
  const { NodeTracerProvider } = await import("@opentelemetry/sdk-trace-node");
  const { context, trace, propagation, ROOT_CONTEXT } =
    await import("@opentelemetry/api");
  trace.disable();
  context.disable();
  const provider = new NodeTracerProvider();
  provider.register();
  const traceContext = {
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    traceFlags: 1,
  };
  const observed: Array<Parameters<typeof logRequestAttempt>[0]> = [];
  let childCalls = 0;
  const shared = (entry: Parameters<typeof logRequestAttempt>[0]) => {
    observed.push({ ...entry });
  };
  const releases = [
    observeProxyFinalLog("observer-parent", () => {}, shared),
    observeProxyFinalLog(
      "observer-child",
      () => {},
      () => {
        childCalls++;
      },
    ),
    observeProxyFinalLog("observer-shared", () => {}, shared),
  ];
  initRequestLogger(false);
  const attempt = {
    timestamp: new Date().toISOString(),
    requestId: "observer-child",
    parentRequestId: "observer-parent",
    attempt: 1,
    method: "POST",
    path: "/backend-api/codex/responses",
    model: "fixture",
    stream: true,
    toolCount: 0,
    account: "fallback@example.test",
    accountType: "oauth",
    responseStatus: 502,
    responseTimeMs: 10,
  };
  try {
    await context.with(trace.setSpanContext(ROOT_CONTEXT, traceContext), () =>
      logRequestAttempt({ ...attempt }),
    );
    assertEqual(childCalls, 1);
    assertEqual(observed.length, 1);
    assertEqual(observed[0].account, "fallback@example.test");
    assertEqual(observed[0].traceId, traceContext.traceId);
    assertEqual(observed[0].spanId, traceContext.spanId);
    await logRequestAttempt({ ...attempt, requestId: "observer-shared" });
    assertEqual(observed.length, 2, "shared observer was called twice");
    await logRequestAttempt({ ...attempt, requestId: "observer-parent" });
    assertEqual(observed.length, 3, "same-ID parent was called twice");
  } finally {
    for (const release of releases) {
      release();
    }
    await provider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
  }
});

await test("credentialed history queries reject remote HTTP before transport and permit HTTPS or explicit loopback", async () => {
  const { queryProxyHistory } =
    await import("../scripts/observability/query-proxy-history.mjs");
  let fetches = 0;
  const options = {
    startTime: 1_000_000,
    endTime: 2_000_000,
    authorization: "Basic fixture",
    fetchImpl: async (_input: string | URL | Request, init?: RequestInit) => {
      fetches++;
      assertEqual(
        init?.redirect,
        "error",
        "credentialed query followed a redirect",
      );
      return new Response(JSON.stringify({ hits: [] }), { status: 200 });
    },
  };
  let rejected = false;
  try {
    await queryProxyHistory({
      ...options,
      baseUrl: "http://collector.example.test",
    });
  } catch (error) {
    rejected =
      error instanceof Error && error.message.includes("require HTTPS");
  }
  assert(rejected, "credentialed remote HTTP was accepted");
  assertEqual(fetches, 0, "credentials reached transport before validation");
  for (const baseUrl of [
    "https://collector.example.test",
    "http://127.0.0.1",
    "http://[::1]",
    "http://localhost",
  ]) {
    assertEqual(
      (await queryProxyHistory({ ...options, baseUrl })).complete,
      true,
    );
  }
  assertEqual(fetches, 4);
});

await test("history queries bound time and pages, preserve equal-time ordering and reject incomplete results", async () => {
  const { queryProxyHistory } =
    await import("../scripts/observability/query-proxy-history.mjs");
  const { createServer } = await import("node:http");
  const queries: Array<{
    size: number;
    end_time: number;
    start_time: number;
    sql: string;
  }> = [];
  let mode = "pages";
  const backend = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const { query } = JSON.parse(Buffer.concat(chunks).toString());
    queries.push(query);
    const partial =
      mode === "partial" ||
      (mode === "split" && query.end_time - query.start_time >= 300_000_000);
    const hits =
      mode === "pages" && query.from === 0
        ? Array.from({ length: 200 }, (_, i) => ({
            _timestamp: query.start_time,
            body: String(i).padStart(3, "0"),
          }))
        : [];
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ hits, is_partial: partial }));
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const address = backend.address();
  if (!address || typeof address === "string") {
    throw new Error("backend did not listen");
  }
  const options = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    startTime: 1_000_000,
    endTime: 1_201_000_000,
  };
  try {
    const result = await queryProxyHistory(options);
    assertEqual(result.recordCount, 400);
    assert(
      queries.every(
        (q) => q.size === 200 && q.end_time - q.start_time < 600_000_000,
      ),
      "unbounded history query",
    );
    assert(
      queries.every((q) => q.sql.includes("request_id ASC, body ASC")),
      "equal-time pagination has no tie breaker",
    );
    assert(
      queries.every((q) => q.sql.includes("proxy_event_id")),
      "history queries omitted the stable OTLP event identity",
    );
    mode = "split";
    assertEqual((await queryProxyHistory(options)).complete, true);
    mode = "partial";
    let rejected = false;
    try {
      await queryProxyHistory(options);
    } catch {
      rejected = true;
    }
    assert(rejected, "persistent partial results were reported complete");
    mode = "pages";
    rejected = false;
    try {
      await queryProxyHistory({ ...options, maxRows: 1 });
    } catch {
      rejected = true;
    }
    assert(rejected, "row bound silently truncated history");
  } finally {
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
});

for (const stream of [true, false]) {
  await test(`OTLP translated Codex usage stays disjoint and retains reasoning (stream=${stream})`, async () => {
    await withBodyCollector(
      (_records, response) => {
        response.writeHead(200).end("{}");
      },
      async (received) => {
        const wire = sse("response.completed", {
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                content: [{ type: "output_text", text: "ok" }],
              },
            ],
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              input_tokens_details: { cached_tokens: 50 },
              output_tokens_details: { reasoning_tokens: 15 },
            },
          },
        });
        await withHttpFixture(
          "fallback",
          () =>
            new Response(wire, {
              headers: { "content-type": "text/event-stream" },
            }),
          async (response) => {
            const text = await response.text();
            assert(
              text.includes('"input_tokens":50'),
              "translated input still includes cache",
            );
            await eventually(
              () => getProxyActivitySnapshot().activeRequests === 0,
            );
            await flushRequestLogs();
            const { flushProxyOtelLogs } =
              await import("../src/lib/proxy/otelLogSink.js");
            await flushProxyOtelLogs();
            const finals = received.filter(
              (record) =>
                otelAttribute(record, "proxy.record_kind") === "request_final",
            );
            assertEqual(
              finals.length,
              1,
              "translated request emitted duplicate finals",
            );
            const entry = JSON.parse(finals[0].body.stringValue);
            assertEqual(
              entry.inputTokens,
              50,
              "translated input was counted twice",
            );
            assertEqual(entry.cacheReadTokens, 50, "cache evidence was lost");
            assertEqual(
              entry.reasoningTokens,
              15,
              "translated reasoning was lost",
            );
            assertEqual(
              entry.model,
              "gpt-6-astra",
              "cost attribution retained the client alias",
            );
            assertEqual(
              entry.requestedModel,
              "claude-sonnet-5",
              "client model attribution was lost",
            );
            assertEqual(
              entry.inputIncludesCachedTokens,
              false,
              "translated usage semantics missing",
            );
          },
          undefined,
          false,
          {},
          { stream },
        );
      },
    );
  });
}

await test("Codex unknown headers never advertise full capacity and body quota errors retain evidence", async () => {
  const { clearAccountCooldown } =
    await import("../src/lib/proxy/accountCooldown.js");
  await withHttpFixture(
    "codex",
    () =>
      new Response(
        sse("response.completed", { response: { status: "completed" } }),
        {
          headers: { "x-codex-ratelimit": "{}" },
        },
      ),
    async (response) => {
      await response.text();
      assertEqual(
        response.headers.get("x-neurolink-quota-session-left-pct"),
        null,
        "unknown capacity became full",
      );
      assertEqual(
        response.headers.get("x-neurolink-quota-weekly-left-pct"),
        null,
        "unknown canonical weekly capacity became full",
      );
      assertEqual(
        response.headers.get("x-neurolink-weekly-left-pct"),
        null,
        "unknown weekly capacity became full",
      );
    },
  );
  await withHttpFixture(
    "codex",
    () =>
      new Response(
        sse("response.completed", { response: { status: "completed" } }),
        {
          headers: {
            "x-codex-ratelimit": JSON.stringify({
              primary: { used_percent: 25 },
              secondary: { used_percent: 70 },
            }),
          },
        },
      ),
    async (response) => {
      await response.text();
      assertEqual(
        response.headers.get("x-neurolink-quota-session-left-pct"),
        "75",
        "canonical session header missing",
      );
      assertEqual(
        response.headers.get("x-neurolink-quota-weekly-left-pct"),
        "30",
        "canonical weekly header missing",
      );
      assertEqual(
        response.headers.get("x-neurolink-weekly-left-pct"),
        "30",
        "legacy weekly alias changed",
      );
    },
  );
  const resetAt = Math.floor(Date.now() / 1000) + 86400;
  try {
    await withBodyCollector(
      (_records, response) => {
        response.writeHead(200).end("{}");
      },
      async (received) => {
        await withHttpFixture(
          "codex",
          () =>
            new Response(
              JSON.stringify({
                error: { type: "usage_limit_reached", resets_at: resetAt },
              }),
              { status: 429 },
            ),
          async (response) => {
            await response.text();
            await flushRequestLogs();
            const { flushProxyOtelLogs } =
              await import("../src/lib/proxy/otelLogSink.js");
            await flushProxyOtelLogs();
            const attempt = received
              .filter(
                (record) =>
                  otelAttribute(record, "proxy.record_kind") === "attempt",
              )
              .map((record) => JSON.parse(record.body.stringValue))
              .find((entry) => entry.responseStatus === 429);
            assert(
              attempt !== undefined,
              "structured rejection attempt missing",
            );
            assertEqual(
              attempt.rateLimitKind,
              "quota",
              "plan exhaustion became burst pressure",
            );
            assertEqual(
              attempt.retryable,
              false,
              "exhausted quota advertised an unchanged retry",
            );
            assertEqual(
              attempt.quotaResetAt,
              resetAt * 1000,
              "provider reset evidence was lost",
            );
            assertEqual(
              attempt.quotaScope,
              "unknown",
              "error body invented account scope",
            );
            assertEqual(
              attempt.errorCode,
              "usage_limit_reached",
              "structured error code was lost",
            );
          },
        );
      },
    );
  } finally {
    await clearAccountCooldown("codex:telemetry@example.test");
  }
});

await test("OTLP Codex text, tool and control-only streams carry native trace context and explicit timing evidence", async () => {
  const { NodeTracerProvider } = await import("@opentelemetry/sdk-trace-node");
  const { InMemorySpanExporter, SimpleSpanProcessor } =
    await import("@opentelemetry/sdk-trace-base");
  const { trace, context, propagation } = await import("@opentelemetry/api");
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  trace.disable();
  provider.register();
  try {
    for (const [event, payload] of [
      ["response.refusal.delta", { delta: "refusal" }],
      ["response.refusal.done", { refusal: "refusal" }],
      ["response.function_call_arguments.done", { arguments: "{}" }],
      ["response.custom_tool_call_input.done", { input: "patch" }],
      [
        "response.content_part.done",
        { part: { type: "output_text", text: "text" } },
      ],
      [
        "response.completed",
        { response: { output: [{ type: "function_call", arguments: "{}" }] } },
      ],
      ["response.output_text.delta", { delta: "text" }],
      ["response.output_text.delta", { delta: " \n" }],
      ["response.function_call_arguments.delta", { delta: "{}" }],
      ["response.custom_tool_call_input.delta", { delta: "patch" }],
      [
        "response.output_item.added",
        { item: { type: "custom_tool_call", name: "fixture", input: "patch" } },
      ],
      ["response.output_text.done", { text: "text" }],
      ["response.created", { response: { usage: null } }],
    ] as const) {
      const wire =
        sse(event, payload) +
        sse("response.completed", {
          response: {
            usage: {
              input_tokens: 100,
              output_tokens: 20,
              input_tokens_details: { cached_tokens: 50 },
              output_tokens_details: { reasoning_tokens: 15 },
            },
          },
        });
      await withBodyCollector(
        (_records, res) => {
          res.writeHead(200).end("{}");
        },
        async (received) => {
          await withHttpFixture(
            "codex",
            () => new Response(wire),
            async (response) => {
              assertEqual(
                await response.text(),
                wire,
                "telemetry changed relayed bytes",
              );
              await eventually(
                () => getProxyActivitySnapshot().activeRequests === 0,
              );
              await flushRequestLogs();
              const { flushProxyOtelLogs } =
                await import("../src/lib/proxy/otelLogSink.js");
              await flushProxyOtelLogs();
              const finals = received.filter(
                (record) =>
                  otelAttribute(record, "proxy.record_kind") ===
                  "request_final",
              );
              assertEqual(finals.length, 1, "OTLP final was not unique");
              const body = JSON.parse(finals[0].body.stringValue);
              assertEqual(
                body.reasoningTokens,
                15,
                "final log lost reasoning usage",
              );
              assertEqual(
                body.inputIncludesCachedTokens,
                true,
                "native usage accounting was ambiguous",
              );

              const capturePhases = new Set(
                received
                  .filter(
                    (record) =>
                      otelAttribute(record, "proxy.record_kind") ===
                      "body_capture_index",
                  )
                  .map((record) => JSON.parse(record.body.stringValue).phase),
              );
              for (const phase of [
                "client_request",
                "upstream_request",
                "upstream_response",
                "client_response",
              ]) {
                assert(
                  capturePhases.has(phase),
                  "direct Codex capture phase missing",
                );
              }
              assertEqual(
                body.reasoningEffort,
                "xhigh",
                "reasoning metadata disappeared",
              );
              assert(
                /^[a-f0-9]{32}$/i.test(body.traceId) &&
                  !/^0+$/.test(body.traceId),
                "native Codex trace was not initialized",
              );
              assertEqual(
                (
                  finals[0] as (typeof finals)[number] & { traceId: string }
                ).traceId.toLowerCase(),
                body.traceId.toLowerCase(),
                "native OTLP trace field disagrees with metadata",
              );
              assertEqual(
                body.traceFlags,
                1,
                "final metadata lost sampling flags",
              );
              for (const record of received.filter(
                (record) =>
                  otelAttribute(record, "request.id") === body.requestId,
              )) {
                assertEqual(
                  (
                    record as typeof record & { traceId?: string }
                  ).traceId?.toLowerCase(),
                  body.traceId.toLowerCase(),
                  "request telemetry lost native trace correlation",
                );
                assertEqual(
                  (record as typeof record & { flags?: number }).flags,
                  1,
                  "native OTLP sampling flags were lost",
                );
              }
              assertEqual(
                body.firstUsefulOutputStatus,
                event === "response.created" ||
                  ("delta" in payload && !payload.delta.trim())
                  ? "no_useful_output"
                  : "observed",
                "timing availability was invented or omitted",
              );
              if (
                event !== "response.created" &&
                !("delta" in payload && !payload.delta.trim())
              ) {
                assert(
                  Number.isFinite(body.firstUsefulOutputMs),
                  "useful output timing is absent",
                );
                assertEqual(
                  body.firstUsefulOutputEvent,
                  event,
                  "timing source event was lost",
                );
              } else {
                assertEqual(
                  body.firstUsefulOutputMs,
                  undefined,
                  "control frame became zero-latency useful output",
                );
              }
              await provider.forceFlush();
              const spans = exporter
                .getFinishedSpans()
                .filter((span) => span.spanContext().traceId === body.traceId);
              assert(
                spans.some((span) => span.name === "proxy.http.request"),
                "ingress span was not completed",
              );
              const ingress = spans.find(
                (span) => span.name === "proxy.http.request",
              );
              const requestSpan = spans.find(
                (span) => span.name === "proxy.request",
              );
              assert(
                Boolean(requestSpan),
                "Codex request span was not completed",
              );
              assertEqual(
                ingress?.parentSpanContext?.spanId,
                "2".repeat(16),
                "W3C remote parent was lost",
              );
              assertEqual(
                requestSpan?.parentSpanContext?.spanId,
                ingress?.spanContext().spanId,
                "route span bypassed ingress",
              );
              assertEqual(
                requestSpan?.attributes["proxy.account.selected"],
                "telemetry@example.test",
                "trace lost account attribution",
              );

              assertEqual(
                requestSpan?.attributes["ai.tokens.total"],
                120,
                "native span counted subsets twice",
              );
              assertEqual(
                requestSpan?.attributes["ai.tokens.input"],
                50,
                "native custom input bucket still includes cached tokens",
              );
              assertEqual(
                requestSpan?.attributes["proxy.usage.input_tokens"],
                100,
                "native input usage changed",
              );
              exporter.reset();
            },
            undefined,
            false,
            { traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01` },
          );
        },
      );
    }
  } finally {
    await provider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
  }
});

await test("failed OTLP batches retain record identities and publish bounded recovery diagnostics without replaying records", async () => {
  let reject = true;
  await withBodyCollector(
    (_records, res) => {
      res.writeHead(reject ? 400 : 200).end("{}");
    },
    async (received) => {
      const {
        emitProxyOtelEvent,
        flushProxyOtelLogs,
        getProxyOtelLogSnapshot,
      } = await import("../src/lib/proxy/otelLogSink.js");
      emitProxyOtelEvent("lifecycle", {
        requestId: "failure-fixture",
        event: "request_accepted",
        confidentialBody: "must-not-enter-failure-history",
      });
      await flushProxyOtelLogs();
      const queue = getProxyOtelLogSnapshot().queues.find(
        (q) => q.kind === "metadata",
      )!;
      assertEqual(queue.exportUnconfirmed, 1, "failed batch was acknowledged");
      assertEqual(
        queue.recentFailures.length,
        1,
        "failure identity was not retained",
      );
      const failure = queue.recentFailures[0];
      assertEqual(
        failure.records[0].requestId,
        "failure-fixture",
        "failure lost request identity",
      );
      assertEqual(
        failure.records[0].eventId,
        otelAttribute(received[0], "proxy.event_id"),
        "failure lost the exported event identity",
      );
      assert(
        !JSON.stringify(failure).includes("must-not-enter-failure-history"),
        "failure history retained log content",
      );
      reject = false;
      emitProxyOtelEvent("lifecycle", {
        requestId: "recovery-fixture",
        event: "request_accepted",
      });
      await flushProxyOtelLogs();
      await eventually(() =>
        received.some(
          (r) => otelAttribute(r, "proxy.record_kind") === "telemetry_delivery",
        ),
      );
      assertEqual(
        received.filter(
          (r) => otelAttribute(r, "request.id") === "failure-fixture",
        ).length,
        1,
        "original unconfirmed record was replayed",
      );
      const diagnostic = received.find(
        (r) => otelAttribute(r, "proxy.record_kind") === "telemetry_delivery",
      )!;
      assertEqual(
        JSON.parse(diagnostic.body.stringValue).id,
        failure.id,
        "recovery diagnostic lost its failure identity",
      );
    },
  );
});

await test("the OTel doctor normalizes exact backend retries and rejects producer duplicates, identity conflicts, missing fields, corrupt bodies, empty traffic and partial data", async () => {
  const { checkProxyTelemetry } =
    await import("../scripts/observability/proxy-telemetry-check.mjs");
  const { createHash } = await import("node:crypto");
  const { getProxyOtelLogSnapshot } =
    await import("../src/lib/proxy/otelLogSink.js");
  let runtimeQueues = getProxyOtelLogSnapshot().queues;
  await withBodyCollector(
    (_records, response) => {
      response.writeHead(200).end("{}");
    },
    async () => {
      runtimeQueues = getProxyOtelLogSnapshot().queues;
      assertEqual(
        runtimeQueues.length,
        4,
        "real sink did not initialize all isolated queues",
      );
      assertEqual(
        runtimeQueues
          .map((queue) => queue.kind)
          .sort()
          .join(","),
        "bodies,diagnostics,indexes,metadata",
        "real sink queue roles changed",
      );
    },
  );
  const processEvidence = {
    pid: 1,
    checkedAt: new Date().toISOString(),
    configuredSink: "otel",
    lifecycleSink: "otel",
    otelInitialized: true,
    stdio: { stdout: "non_file", stderr: "non_file" },
    exportDropped: 0,
    exportUnconfirmed: 0,
  };
  const traceId = "1".repeat(32),
    captureId = "12345678-1234-1234-1234-123456789abc";
  const final = {
    requestId: "fixture",
    model: "fixture-model",
    path: "/backend-api/codex/responses",
    terminalOutcome: "completed",
    responseTimeMs: 10,
    firstUsefulOutputMs: 1,
    traceId,
  };
  const index = {
    requestId: "fixture",
    captureId,
    phase: "client_response",
    bodySha256: createHash("sha256").update("{}").digest("hex"),
    redactedBodyBytes: 2,
    bodyDelivery: { status: "transport_acknowledged" },
  };
  let mode = "healthy";
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/status")) {
      return Response.json({
        ready: true,
        acceptingConnections: true,
        pid: 1,
        autoUpdate: { supervisorPid: 2 },
        observability: {
          process: processEvidence,
          supervisor:
            mode === "supervisor_unknown"
              ? { status: "unavailable" }
              : {
                  status: "available",
                  process: {
                    ...processEvidence,
                    pid: 2,
                    lifecycleSink: mode === "supervisor_file" ? "file" : "otel",
                    stdio:
                      mode === "supervisor_descriptors"
                        ? { stdout: "file", stderr: "file" }
                        : processEvidence.stdio,
                  },
                },
          requestLogs: {
            diskEnabled: false,
            otel: {
              initialized: true,
              queues: [
                "historical_runtime_failure",
                "interval_runtime_failure",
                "evicted_runtime_history",
                "evicted_before_interval",
              ].includes(mode)
                ? runtimeQueues.map((queue, index) => ({
                    ...queue,
                    dropped: index === 0 ? 3 : queue.dropped,
                    exportUnconfirmed:
                      index === 0 ? 2 : queue.exportUnconfirmed,
                    failureHistoryEvicted:
                      index === 0 && mode.startsWith("evicted_")
                        ? 3
                        : queue.failureHistoryEvicted,
                    recentFailures:
                      index === 0
                        ? [
                            {
                              id: "old-runtime-failure",
                              at:
                                mode === "interval_runtime_failure"
                                  ? "1970-01-01T00:00:02.000Z"
                                  : mode === "evicted_runtime_history"
                                    ? "1970-01-01T00:00:04.000Z"
                                    : "1970-01-01T00:00:00.500Z",
                              reason: "queue_full",
                              records: [],
                            },
                          ]
                        : queue.recentFailures,
                  }))
                : ["byte_pressure", "retention_retry"].includes(mode)
                  ? runtimeQueues.map((queue, index) => ({
                      ...queue,
                      outstanding: index === 0 ? 1 : 0,
                      outstandingBytes:
                        index === 0 && mode === "byte_pressure"
                          ? queue.byteCapacity
                          : 0,
                      retryingRecords:
                        index === 0 && mode === "retention_retry" ? 1 : 0,
                    }))
                  : runtimeQueues,
            },
            bodyCapture: {
              rejected: mode === "historical_runtime_failure" ? 4 : 0,
              failed: 0,
            },
          },
        },
      });
    }
    if (url.endsWith("/metrics")) {
      return new Response(
        mode === "no_collector_metrics"
          ? ""
          : ["log_records", "spans", "metric_points"]
              .map((signal) =>
                mode === "sparse_collector"
                  ? `otelcol_exporter_sent_${signal}{exporter="fixture"} 20`
                  : `otelcol_exporter_send_failed_${signal}_total{exporter="fixture"${mode === "transient_collector_retry" ? ',error_permanent="false"' : ""}} ${mode === "bad_collector_metrics" ? "NaN" : ["collector_failure", "transient_collector_retry"].includes(mode) ? 1 : 0}`,
              )
              .join("\n") +
              (mode === "busy_collector"
                ? '\notelcol_exporter_queue_size{exporter="fixture"} 7\n'
                : ""),
      );
    }
    const query = JSON.parse(String(init?.body)).query;
    if (mode === "partial") {
      return Response.json({ is_partial: true, hits: [] });
    }
    let hits: Array<Record<string, unknown>> = [];
    if (mode !== "empty") {
      if (query.sql.includes("COUNT(*) AS records")) {
        hits = [
          { records: 1, latest: mode === "stale" ? -200_000_000 : 2_000_000 },
        ];
      } else if (query.sql.includes("proxy_record_kind='request_final'")) {
        const row = {
          _timestamp: 2_000_000,
          proxy_event_id: "final-event",
          service_instance_id: "worker-1",
          request_id: "fixture",
          body: JSON.stringify(
            mode === "missing"
              ? { ...final, traceId: undefined, firstUsefulOutputMs: undefined }
              : mode === "unknown_timing"
                ? {
                    ...final,
                    firstUsefulOutputMs: undefined,
                    firstUsefulOutputStatus: "not_observed",
                  }
                : mode === "negative_timing"
                  ? { ...final, firstUsefulOutputMs: -1 }
                  : mode === "late_timing"
                    ? { ...final, firstUsefulOutputMs: 11 }
                    : mode === "contradictory_timing"
                      ? {
                          ...final,
                          firstUsefulOutputStatus: "no_useful_output",
                        }
                      : final,
          ),
        };
        hits =
          mode === "retry_duplicate"
            ? [row, row]
            : mode === "duplicate"
              ? [row, { ...row, proxy_event_id: "final-event-2" }]
              : mode === "conflicting_duplicate"
                ? [
                    row,
                    {
                      ...row,
                      body: JSON.stringify({ ...final, model: "other-model" }),
                    },
                  ]
                : [row];
      } else if (query.sql.includes("proxy_record_kind='body_capture_index'")) {
        const row = {
          _timestamp: 2_000_000,
          proxy_event_id: "capture-event",
          request_id: "fixture",
          body: JSON.stringify(
            mode === "body_reference"
              ? {
                  ...index,
                  captureId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
                  bodyDelivery: {
                    status: "reference",
                    reason: "identical_redacted_payload",
                  },
                  bodyReference: {
                    captureId,
                    requestId: index.requestId,
                    bodySha256: index.bodySha256,
                    redactedBodyBytes: index.redactedBodyBytes,
                    exportedAt: "1970-01-01T00:00:02.000Z",
                  },
                }
              : index,
          ),
        };
        hits =
          mode === "missing_captures"
            ? []
            : mode === "capture_retry_duplicate"
              ? [row, row]
              : [row];
      } else if (query.sql.includes("proxy_record_kind='lifecycle'")) {
        hits = [
          {
            _timestamp: 1_500_000,
            proxy_event_id: "acceptance-event",
            body: JSON.stringify({
              processInstanceId: "process-1",
              sequence: 0,
              requestId: "fixture",
              timestamp: "1970-01-01T00:00:01.500Z",
              event: "request_accepted",
              requestTimeoutMs: 1000,
            }),
          },
          {
            _timestamp: 2_000_000,
            proxy_event_id: "lifecycle-event",
            body: JSON.stringify({
              processInstanceId: "process-1",
              sequence: 1,
              requestId: mode === "missing_final" ? "lost-final" : "fixture",
              event: "request_terminal",
              telemetryStatus: "complete",
              outcomeSource: "final_request",
            }),
          },
        ];
      } else if (query.sql.includes("proxy_record_kind='telemetry_delivery'")) {
        hits =
          mode === "interval_delivery_failure"
            ? [
                {
                  _timestamp: 2_500_000,
                  proxy_event_id: "delivery-event",
                  request_id: "",
                  body: JSON.stringify({
                    id: "interval-failure",
                    at: "1970-01-01T00:00:02.000Z",
                    reason: "queue_full",
                    queue: "metadata",
                  }),
                },
              ]
            : mode.startsWith("malformed_delivery_")
              ? [
                  {
                    _timestamp: 2_500_000,
                    proxy_event_id: "malformed-delivery-event",
                    request_id: "",
                    body: JSON.stringify({
                      ...(mode === "malformed_delivery_missing_id"
                        ? {}
                        : { id: "malformed-failure" }),
                      ...(mode === "malformed_delivery_missing_at"
                        ? {}
                        : {
                            at:
                              mode === "malformed_delivery_invalid_at"
                                ? "not-a-timestamp"
                                : "1970-01-01T00:00:02.000Z",
                          }),
                      reason: "queue_full",
                      queue: "metadata",
                    }),
                  },
                ]
              : [];
      } else if (query.sql.includes("body_chunk_index")) {
        const row = {
          _timestamp: 2_000_000,
          proxy_event_id: "chunk-event",
          request_id: "fixture",
          body_capture_id: captureId,
          body_chunk_index: 0,
          body_chunk_count: 1,
          body: mode === "corrupt" ? "x" : "{}",
        };
        hits =
          mode === "chunk_retry_duplicate"
            ? [row, row]
            : mode === "chunk_conflict"
              ? [row, { ...row, body: "x" }]
              : [row];
      } else if (query.sql.includes("trace_id IN")) {
        hits = [{ trace_id: traceId, spans: 1 }];
      }
    }
    return Response.json({ hits });
  };
  const options = {
    backend: {
      baseUrl: "http://127.0.0.1:1",
      organization: "default",
      stream: "fixture",
      collectorMetricsUrl: "http://127.0.0.1:1/metrics",
    },
    startTime: 1_000_000,
    endTime: 3_000_000,
    // Keep the default and recorded deadlines observable inside this tiny
    // epoch-based fixture window, which clamps the lookback to three seconds.
    requestTimeoutMs: 1000,
    ingestionGraceMs: 1000,
    proxyUrl: "http://127.0.0.1:1",
    fetchImpl,
  };
  assertEqual(
    (await checkProxyTelemetry(options)).status,
    "pass",
    "complete recorded telemetry did not pass",
  );
  mode = "retry_duplicate";
  const retryReport = await checkProxyTelemetry(options);
  assertEqual(
    retryReport.status,
    "pass",
    "an exact OTLP retry failed coverage",
  );
  const retryIdentity = retryReport.checks.find(
    (check) => check.name === "backend_row_identity",
  )?.evidence as {
    exactRetryDuplicates?: number;
  };
  assertEqual(
    retryIdentity.exactRetryDuplicates,
    1,
    "the exact OTLP retry was not reported",
  );
  const retryFinals = retryReport.checks.find(
    (check) => check.name === "final_uniqueness",
  )?.evidence as { records?: number; rawRecords?: number };
  assertEqual(retryFinals.rawRecords, 2, "raw retry evidence was lost");
  assertEqual(retryFinals.records, 1, "the retry inflated request totals");
  for (mode of ["byte_pressure", "retention_retry"]) {
    const report = await checkProxyTelemetry(options);
    assertEqual(
      report.checks.find((check) => check.name === "producer_delivery")?.status,
      "warn",
      "byte saturation or retained retry did not warn about current pressure",
    );
  }
  for (mode of [
    "missing",
    "duplicate",
    "conflicting_duplicate",
    "chunk_conflict",
    "corrupt",
    "empty",
    "stale",
    "unknown_timing",
    "negative_timing",
    "late_timing",
    "contradictory_timing",
    "missing_final",
    "no_collector_metrics",
    "bad_collector_metrics",
    "collector_failure",
    "missing_captures",
    "supervisor_file",
    "supervisor_descriptors",
    "supervisor_unknown",
    "interval_delivery_failure",
    "interval_runtime_failure",
    "evicted_runtime_history",
  ]) {
    assert(
      (await checkProxyTelemetry(options)).status !== "pass",
      "incomplete evidence passed the doctor",
    );
  }
  for (mode of [
    "retry_duplicate",
    "capture_retry_duplicate",
    "chunk_retry_duplicate",
    "transient_collector_retry",
    "busy_collector",
    "sparse_collector",
    "historical_runtime_failure",
    "evicted_before_interval",
    "body_reference",
  ]) {
    assertEqual(
      (await checkProxyTelemetry(options)).status,
      "pass",
      "normal collector occupancy or absent untriggered failure series was treated as a failure",
    );
  }
  mode = "partial";
  let rejected = false;
  try {
    await checkProxyTelemetry(options);
  } catch {
    rejected = true;
  }
  assert(rejected, "partial backend query was accepted");
  for (mode of [
    "malformed_delivery_missing_id",
    "malformed_delivery_missing_at",
    "malformed_delivery_invalid_at",
  ]) {
    let malformedRejected = false;
    try {
      await checkProxyTelemetry(options);
    } catch {
      malformedRejected = true;
    }
    assert(
      malformedRejected,
      `${mode} allowed the telemetry doctor to produce a result`,
    );
  }
  let contacted = false;
  try {
    await checkProxyTelemetry({
      ...options,
      startTime: NaN,
      fetchImpl: async () => {
        contacted = true;
        throw new Error("must not contact");
      },
    });
  } catch {
    /* Invalid input must be rejected before contacting any service. */
  }
  assert(!contacted, "invalid doctor contacted a service");

  // Exercise the shipped command without native services or Docker.
  const { createServer } = await import("node:http");
  const backend = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const response = await fetchImpl(`http://127.0.0.1${req.url}`, {
      body: Buffer.concat(chunks).toString(),
    });
    res
      .writeHead(response.status, {
        "content-type":
          response.headers.get("content-type") ?? "application/json",
      })
      .end(await response.text());
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const address = backend.address();
  if (!address || typeof address === "string") {
    throw new Error("backend did not listen");
  }
  const endpoint = `http://127.0.0.1:${address.port}`;
  const env = {
    NEUROLINK_OPENOBSERVE_URL: endpoint,
    NEUROLINK_OPENOBSERVE_ORG: "default",
    NEUROLINK_PROXY_STREAM_HEADER: "fixture",
    NEUROLINK_OTEL_COLLECTOR_METRICS_URL: `${endpoint}/metrics`,
    NEUROLINK_PROXY_URL: endpoint,
  };
  const args = [
    "proxy",
    "telemetry",
    "doctor",
    "--format",
    "json",
    "--since",
    "1970-01-01T00:00:01Z",
    "--until",
    "1970-01-01T00:00:03Z",
    "--admission-lookback-minutes",
    "0.05",
    "--request-timeout-ms",
    "1000",
    "--ingestion-grace-ms",
    "1000",
  ];
  try {
    mode = "healthy";
    const good = await runCLI(args, { env });
    assertEqual(good.exitCode, 0, good.stderr);
    assertEqual(
      JSON.parse(good.stdout).status,
      "pass",
      "shipped doctor did not return structured JSON",
    );
    const narrowArgs = [...args];
    narrowArgs[narrowArgs.indexOf("--admission-lookback-minutes") + 1] = "0.02";
    const narrow = await runCLI(narrowArgs, { env });
    assertEqual(
      narrow.exitCode,
      1,
      "shipped doctor ignored an unusable lookback",
    );
    const narrowReport = JSON.parse(narrow.stdout);
    assertEqual(narrowReport.status, "incomplete");
    assertEqual(narrowReport.completeQuery, false);
    assertEqual(narrowReport.checks[0].name, "verification");
    assertEqual(narrowReport.checks[0].status, "unverified");
    assert(
      narrowReport.checks[0].evidence.reason.includes(
        "admission lookback must exceed the request timeout plus ingestion grace",
      ),
      "shipped doctor did not forward the admission lookback option",
    );
    mode = "missing";
    const bad = await runCLI(args, { env });
    assertEqual(bad.exitCode, 1, "shipped doctor hid missing telemetry");
    assertEqual(JSON.parse(bad.stdout).status, "fail");
    mode = "partial";
    const partial = await runCLI(args, { env });
    assertEqual(partial.exitCode, 1, "shipped doctor accepted partial query");
    assertEqual(JSON.parse(partial.stdout).completeQuery, false);
    assertEqual(JSON.parse(partial.stdout).status, "incomplete");
    mode = "healthy";
    const query = await runCLI(
      [
        "proxy",
        "telemetry",
        "query",
        "--since",
        "1970-01-01T00:00:01Z",
        "--until",
        "1970-01-01T00:00:03Z",
      ],
      { env },
    );
    assertEqual(query.exitCode, 0, query.stderr);
    assertEqual(JSON.parse(query.stdout).recordCount, 1);
  } finally {
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
});

await test("malformed and incomplete Codex output never becomes a zero or proven absent first-output measurement", async () => {
  for (const prefix of [
    "data: {broken}\n\n",
    "data: " + "x".repeat(1024 * 1024 + 1),
    sse("response.output_item.added", {
      item: { type: "function_call", name: "fixture", arguments: "" },
    }),
  ]) {
    const malformed = !prefix.startsWith("event:");
    const wire =
      prefix +
      "\n\n" +
      sse("response.completed", {
        response: { usage: { input_tokens: 1, output_tokens: 0 } },
      });
    await withHttpFixture(
      "codex",
      () => new Response(wire),
      async (response, dir) => {
        assertEqual(
          await response.text(),
          wire,
          "malformed response was modified",
        );
        await eventually(() => getProxyActivitySnapshot().activeRequests === 0);
        await flushRequestLogs();
        const finals = await lines(dir, "proxy");
        assertEqual(finals.length, 1);
        assertEqual(finals[0].firstUsefulOutputMs, undefined);
        assertEqual(
          finals[0].firstUsefulOutputStatus,
          malformed ? "not_observed" : "no_useful_output",
        );
      },
    );
  }
});

await test("detached OTLP logs preserve both sampled and unsampled trace contexts", async () => {
  const { context, ROOT_CONTEXT } = await import("@opentelemetry/api");
  const { emitProxyOtelEvent, flushProxyOtelLogs } =
    await import("../src/lib/proxy/otelLogSink.js");
  await withBodyCollector(
    (_records, res) => {
      res.writeHead(200).end("{}");
    },
    async (received) => {
      for (const traceFlags of [0, 1]) {
        context.with(ROOT_CONTEXT, () =>
          emitProxyOtelEvent("lifecycle", {
            requestId: `detached-${traceFlags}`,
            traceId: "f".repeat(32),
            spanId: "e".repeat(16),
            traceFlags,
            event: "request_terminal",
          }),
        );
      }
      await flushProxyOtelLogs();
      for (const traceFlags of [0, 1]) {
        const record = received.find(
          (r) => otelAttribute(r, "request.id") === `detached-${traceFlags}`,
        );
        assert(Boolean(record), "detached record missing");
        const native = record as (typeof received)[number] & {
          traceId: string;
          flags: number;
        };
        assertEqual(
          native.traceId.toLowerCase(),
          "f".repeat(32),
          "unsampled trace was rejected",
        );
        assertEqual(
          native.flags,
          traceFlags,
          "detached log changed original sampling flags",
        );
      }
    },
  );
});

await test("Claude JSON and populated or empty SSE content have explicit output observations", async () => {
  const cases = [
    {
      stream: false,
      content: [{ type: "text", text: "hello" }],
      expected: "observed",
    },
    {
      stream: false,
      content: [{ type: "tool_use", id: "tool", name: "clock", input: {} }],
      expected: "observed",
    },
    {
      stream: false,
      content: [{ type: "thinking", thinking: "private" }],
      expected: "no_useful_output",
    },
    {
      stream: true,
      content: [{ type: "text", text: "hello" }],
      expected: "observed",
    },
    {
      stream: true,
      content: [{ type: "tool_use", id: "tool", name: "clock", input: {} }],
      expected: "observed",
    },
    {
      stream: true,
      content: [{ type: "thinking", thinking: "private" }],
      expected: "no_useful_output",
    },
    {
      stream: false,
      content: [{ type: "text", text: " \n" }],
      expected: "no_useful_output",
    },
    {
      stream: true,
      content: [{ type: "text", text: " \n" }],
      expected: "no_useful_output",
    },
  ];
  for (const fixture of cases) {
    await withBodyCollector(
      (_records, res) => {
        res.writeHead(200).end("{}");
      },
      async (received) => {
        const json = {
          id: "message",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5",
          content: fixture.content,
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 2 },
        };
        const wire = fixture.stream
          ? sse("message_start", { message: { ...json, content: [] } }) +
            sse("content_block_start", {
              index: 7,
              content_block: fixture.content[0],
            }) +
            sse("content_block_stop", { index: 7 }) +
            sse("message_stop", {})
          : JSON.stringify(json);
        await withHttpFixture(
          "anthropic",
          () =>
            new Response(wire, {
              headers: {
                "content-type": fixture.stream
                  ? "text/event-stream"
                  : "application/json",
              },
            }),
          async (response) => {
            const returned = await response.text();
            assertEqual(response.status, 200, "recorded Claude request failed");
            if (fixture.stream) {
              assertEqual(
                returned,
                wire,
                "Claude observation changed stream bytes",
              );
            }
            await eventually(
              () => getProxyActivitySnapshot().activeRequests === 0,
            );
            await flushRequestLogs();
            const { flushProxyOtelLogs } =
              await import("../src/lib/proxy/otelLogSink.js");
            await flushProxyOtelLogs();
            const finals = received.filter(
              (r) => otelAttribute(r, "proxy.record_kind") === "request_final",
            );
            assertEqual(finals.length, 1, "Claude final count changed");
            const final = JSON.parse(finals[0].body.stringValue);
            assertEqual(
              final.firstUsefulOutputStatus,
              fixture.expected,
              "Claude output availability is wrong",
            );
            if (fixture.expected === "observed") {
              assert(
                Number.isFinite(final.firstUsefulOutputMs) &&
                  final.firstUsefulOutputMs <= final.responseTimeMs,
                "Claude useful output timing is invalid",
              );
              assert(
                typeof final.firstUsefulOutputEvent === "string",
                "Claude timing source is absent",
              );
            } else {
              assertEqual(
                final.firstUsefulOutputMs,
                undefined,
                "thinking became useful output",
              );
            }
          },
          undefined,
          false,
          {},
          { stream: fixture.stream },
        );
      },
    );
  }
});

await test("OTel captures accept a large redacted input within the unchanged byte pool and a twenty-capture burst", async () => {
  await withBodyCollector(
    (_records, res) => {
      res.writeHead(200).end("{}");
    },
    async (received) => {
      await logBodyCapture({
        timestamp: new Date().toISOString(),
        requestId: "large-redaction",
        phase: "client_request",
        model: "fixture",
        stream: false,
        body: {
          access_token: "s".repeat(9 * 1024 * 1024),
          text: "keep this evidence",
        },
      });
      await flushRequestLogs();
      const { flushProxyOtelLogs } =
        await import("../src/lib/proxy/otelLogSink.js");
      await flushProxyOtelLogs();
      const first = received.find(
        (r) => otelAttribute(r, "proxy.record_kind") === "body_capture_index",
      );
      assert(Boolean(first), "large capture was not indexed");
      assertEqual(
        JSON.parse(first!.body.stringValue).bodyDelivery.status,
        "transport_acknowledged",
        "large redacted input was rejected",
      );
      for (let i = 0; i < 20; i++) {
        void logBodyCapture({
          timestamp: new Date().toISOString(),
          requestId: `burst-${i}`,
          phase: "client_request",
          model: "fixture",
          stream: false,
          body: { text: "x".repeat(1000) },
        });
      }
      const snapshot = getRequestLoggerSnapshot().bodyCapture!;
      assertEqual(
        snapshot.rejected,
        0,
        "twenty small captures hit a count limit despite spare bytes",
      );
      assertEqual(
        snapshot.maxPendingBytes,
        32 * 1024 * 1024,
        "aggregate capture memory bound grew",
      );
      assert(
        snapshot.pendingBytes <= snapshot.maxPendingBytes,
        "burst exceeded retained memory bound",
      );
      await flushRequestLogs();
      await flushProxyOtelLogs();
      assertEqual(
        received.filter(
          (r) => otelAttribute(r, "proxy.record_kind") === "body_capture_index",
        ).length,
        21,
        "burst capture index was lost",
      );
      assert(
        !JSON.stringify(received).includes("s".repeat(100)),
        "large credential entered telemetry",
      );
    },
  );
});

await test("Codex error responses retain capture phases without leaking credentials", async () => {
  await withBodyCollector(
    (_records, res) => {
      res.writeHead(200).end("{}");
    },
    async (received) => {
      await withHttpFixture(
        "codex",
        () =>
          new Response(
            JSON.stringify({
              error: {
                message: "recorded rejection",
                api_key: "secret-upstream",
              },
            }),
            {
              status: 400,
              headers: {
                "content-type": "application/json",
                "x-secret": "secret-header",
              },
            },
          ),
        async (response) => {
          await response.text();
          await eventually(
            () => getProxyActivitySnapshot().activeRequests === 0,
          );
          await flushRequestLogs();
          const { flushProxyOtelLogs } =
            await import("../src/lib/proxy/otelLogSink.js");
          await flushProxyOtelLogs();
          const phases = new Set(
            received
              .filter(
                (r) =>
                  otelAttribute(r, "proxy.record_kind") ===
                  "body_capture_index",
              )
              .map((r) => JSON.parse(r.body.stringValue).phase),
          );
          for (const phase of [
            "client_request",
            "upstream_request",
            "upstream_response",
            "client_response",
          ]) {
            assert(phases.has(phase), "Codex error capture phase missing");
          }
          const captureRecords = received.filter((r) =>
            ["body", "body_capture_index"].includes(
              String(otelAttribute(r, "proxy.record_kind")),
            ),
          );
          assert(
            !JSON.stringify(captureRecords).includes("secret-upstream") &&
              !JSON.stringify(captureRecords).includes("secret-header"),
            "Codex capture leaked a credential",
          );
        },
      );
    },
  );
});

// These observer fixtures require deterministic byte splits and held-open
// streams to verify pressure and cancellation without generating model traffic.
await test("raw stream captures preserve UTF-8 and release the aggregate pool on cancellation", async () => {
  const { createRawStreamCapture } =
    await import("../src/lib/proxy/rawStreamCapture.js");
  const limit = 1024 * 1024;
  const wire = new TextEncoder().encode("€".repeat(Math.ceil(limit / 3) + 1));
  const observed = createRawStreamCapture();
  const returned = await new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(wire);
        controller.close();
      },
    }).pipeThrough(observed.stream),
  ).arrayBuffer();
  assertEqual(
    Buffer.compare(Buffer.from(returned), wire),
    0,
    "capture changed transport bytes",
  );
  const captured = await observed.capture;
  assert(captured.truncated, "large capture did not report its bound");
  assertEqual(
    captured.totalBytes,
    wire.byteLength,
    "wire byte count was truncated",
  );
  assertEqual(
    captured.text,
    "€".repeat(Math.floor(limit / 3)) + "\n...[TRUNCATED]",
    "UTF-8 prefix was split or replaced",
  );

  const buffered = createRawStreamCapture();
  const inputBuffer = Buffer.from("original wire bytes");
  let finishBuffer!: () => void;
  const bufferedReader = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(inputBuffer);
      finishBuffer = () => controller.close();
    },
  })
    .pipeThrough(buffered.stream)
    .getReader();
  await bufferedReader.read();
  inputBuffer.fill(120);
  finishBuffer();
  await bufferedReader.read();
  assertEqual(
    (await buffered.capture).text,
    "original wire bytes",
    "observer retained a mutable Buffer view",
  );

  const held = Array.from({ length: 17 }, () => {
    const observer = createRawStreamCapture();
    const reader = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(limit).fill(97));
      },
    })
      .pipeThrough(observer.stream)
      .getReader();
    return { observer, reader };
  });
  try {
    for (const entry of held) {
      await entry.reader.read();
    }
    for (const entry of held) {
      await entry.reader.cancel();
    }
    const snapshots = await Promise.all(
      held.map((entry) => entry.observer.capture),
    );
    assertEqual(
      snapshots.filter((entry) => !entry.truncated).length,
      16,
      "raw observer exceeded its aggregate budget",
    );
    assertEqual(
      snapshots[16].text,
      "\n...[TRUNCATED]",
      "exhausted pool retained bytes",
    );
  } finally {
    await Promise.allSettled(held.map((entry) => entry.reader.cancel()));
  }
  const after = createRawStreamCapture();
  await new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(limit).fill(98));
        controller.close();
      },
    }).pipeThrough(after.stream),
  ).arrayBuffer();
  assertEqual(
    (await after.capture).truncated,
    false,
    "cancelled captures leaked pool capacity",
  );
});

await test("malformed and oversized Claude events remain unavailable observations without changing delivery", async () => {
  for (const middle of [
    "event: content_block_delta\ndata: {invalid}\n\n",
    sse("content_block_start", {
      index: 0,
      content_block: { type: "text", text: "a".repeat(1024 * 1024 + 1) },
    }),
  ]) {
    await withBodyCollector(
      (_records, res) => {
        res.writeHead(200).end("{}");
      },
      async (received) => {
        const wire =
          sse("message_start", {
            message: { id: "message", model: "fixture", usage: {} },
          }) +
          middle +
          sse("message_stop", {});
        await withHttpFixture(
          "anthropic",
          () =>
            new Response(wire, {
              headers: { "content-type": "text/event-stream" },
            }),
          async (response) => {
            assertEqual(
              await response.text(),
              wire,
              "observation changed malformed stream bytes",
            );
            await eventually(
              () => getProxyActivitySnapshot().activeRequests === 0,
            );
            await flushRequestLogs();
            const { flushProxyOtelLogs } =
              await import("../src/lib/proxy/otelLogSink.js");
            await flushProxyOtelLogs();
            const finals = received.filter(
              (r) => otelAttribute(r, "proxy.record_kind") === "request_final",
            );
            assertEqual(finals.length, 1, "stream final count changed");
            const final = JSON.parse(finals[0].body.stringValue);
            assertEqual(
              final.firstUsefulOutputStatus,
              "not_observed",
              "incomplete observation became no output",
            );
            assertEqual(
              final.firstUsefulOutputUnavailableReason,
              "incomplete_observation",
              "missing observation reason",
            );
            if (wire.length > 1024 * 1024) {
              const indexes = received
                .filter(
                  (r) =>
                    otelAttribute(r, "proxy.record_kind") ===
                    "body_capture_index",
                )
                .map((r) => JSON.parse(r.body.stringValue));
              for (const phase of ["upstream_response", "client_response"]) {
                assert(
                  indexes.some(
                    (r) => r.phase === phase && r.bodyTruncated === true,
                  ),
                  "bounded stream prefix was reported complete",
                );
              }
            }
          },
        );
      },
    );
  }
});

await test("cancelled Claude and Codex streams retain distinct upstream and client capture prefixes", async () => {
  for (const provider of ["anthropic", "codex"] as const) {
    await withBodyCollector(
      (_records, res) => {
        res.writeHead(200).end("{}");
      },
      async (received) => {
        let sequence = 0;
        await withHttpFixture(
          provider,
          () =>
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  const first = sequence++ === 0;
                  const text = `part-${sequence}`;
                  const frame =
                    provider === "anthropic"
                      ? (first
                          ? sse("message_start", {
                              message: {
                                id: "fixture",
                                model: "fixture",
                                usage: {},
                              },
                            }) +
                            sse("content_block_start", {
                              index: 0,
                              content_block: { type: "text", text: "" },
                            })
                          : "") +
                        sse("content_block_delta", {
                          index: 0,
                          delta: { type: "text_delta", text },
                        })
                      : sse("response.output_text.delta", {
                          type: "response.output_text.delta",
                          delta: text,
                        });
                  controller.enqueue(new TextEncoder().encode(frame));
                  if (sequence === 100) {
                    controller.close();
                  }
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
          async (response) => {
            const reader = response.body!.getReader();
            await reader.read();
            await pause(20);
            await reader.cancel("recorded client disconnect");
            await eventually(
              () => getProxyActivitySnapshot().activeRequests === 0,
            );
            await flushRequestLogs();
            const { flushProxyOtelLogs } =
              await import("../src/lib/proxy/otelLogSink.js");
            await flushProxyOtelLogs();
            const indexes = received
              .filter(
                (r) =>
                  otelAttribute(r, "proxy.record_kind") ===
                  "body_capture_index",
              )
              .map((r) => JSON.parse(r.body.stringValue));
            const upstream = indexes.find(
              (r) => r.phase === "upstream_response",
            );
            const client = indexes.find((r) => r.phase === "client_response");
            assert(
              upstream && client,
              "cancelled response capture phase missing",
            );
            assert(
              upstream.observedBodyBytes > client.observedBodyBytes,
              "fixture did not expose separate observation boundaries",
            );
            assert(
              upstream.bodySha256 !== client.bodySha256,
              "one phase reused a different observed prefix",
            );
          },
        );
      },
    );
  }
});

await test("leading whitespace cannot establish useful-output timing before visible Claude or Codex text", async () => {
  for (const provider of ["anthropic", "codex"] as const) {
    await withBodyCollector(
      (_records, res) => {
        res.writeHead(200).end("{}");
      },
      async (received) => {
        await withHttpFixture(
          provider,
          () =>
            new Response(
              new ReadableStream<Uint8Array>({
                async start(controller) {
                  const delta = (text: string) =>
                    provider === "anthropic"
                      ? sse("content_block_delta", {
                          index: 0,
                          delta: { type: "text_delta", text },
                        })
                      : sse("response.output_text.delta", { delta: text });
                  const start =
                    provider === "anthropic"
                      ? sse("message_start", {
                          message: {
                            id: "fixture",
                            model: "fixture",
                            usage: {},
                          },
                        }) +
                        sse("content_block_start", {
                          index: 0,
                          content_block: { type: "text", text: "" },
                        })
                      : "";
                  controller.enqueue(
                    new TextEncoder().encode(start + delta(" \n")),
                  );
                  await pause(80);
                  controller.enqueue(
                    new TextEncoder().encode(
                      delta("visible") +
                        (provider === "anthropic"
                          ? sse("message_stop", {})
                          : sse("response.completed", { response: {} })),
                    ),
                  );
                  controller.close();
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
          async (response) => {
            await response.text();
            await eventually(
              () => getProxyActivitySnapshot().activeRequests === 0,
            );
            await flushRequestLogs();
            const { flushProxyOtelLogs } =
              await import("../src/lib/proxy/otelLogSink.js");
            await flushProxyOtelLogs();
            const final = received.find(
              (r) => otelAttribute(r, "proxy.record_kind") === "request_final",
            );
            if (!final) {
              throw new Error("final missing for whitespace fixture");
            }
            const record = JSON.parse(final.body.stringValue);
            assertEqual(
              record.firstUsefulOutputStatus,
              "observed",
              "visible output was not observed",
            );
            assert(
              record.firstUsefulOutputMs >= 70,
              "leading whitespace was timed as useful output",
            );
          },
        );
      },
    );
  }
});

await test("plain text and embedded error strings use shared credential redaction without losing the body tail", async () => {
  await withBodyCollector(
    (_records, res) => {
      res.writeHead(200).end("{}");
    },
    async (received) => {
      const text =
        "context ".repeat(100) +
        " Bearer sk-plaintext-secret-123 api_key=plaintext-api-secret-123 tail-evidence";
      for (const [index, body] of [
        text,
        { message: text },
        sse("error", { error: { message: text } }),
      ].entries()) {
        await logBodyCapture({
          timestamp: new Date().toISOString(),
          requestId: `plaintext-${index}`,
          phase: "upstream_response",
          model: "fixture",
          stream: false,
          body,
        });
      }
      await flushRequestLogs();
      const { flushProxyOtelLogs } =
        await import("../src/lib/proxy/otelLogSink.js");
      await flushProxyOtelLogs();
      const serialized = JSON.stringify(received);
      assert(
        !serialized.includes("plaintext-secret-123") &&
          !serialized.includes("plaintext-api-secret-123"),
        "plain credential entered captured telemetry",
      );
      const bodies = received.filter(
        (r) => otelAttribute(r, "proxy.record_kind") === "body",
      );
      assertEqual(
        bodies.length,
        3,
        "plain or embedded error capture disappeared",
      );
      assert(
        bodies.every((r) => r.body.stringValue.includes("tail-evidence")),
        "diagnostic-text truncation removed the body tail",
      );
    },
  );
});

await test("the shipped collector persists retries and OpenObserve has bounded retention", async () => {
  const { readFile } = await import("node:fs/promises");
  const yaml = (await import("js-yaml")).default;
  type CollectorConfig = {
    exporters?: Record<
      string,
      {
        sending_queue?: { storage?: string };
        retry_on_failure?: { max_elapsed_time?: string };
      }
    >;
    service?: { extensions?: string[] };
  };
  type ComposeConfig = {
    services?: {
      "otel-collector"?: { volumes?: string[] };
      openobserve?: {
        environment?: { ZO_COMPACT_DATA_RETENTION_DAYS?: string };
      };
    };
  };
  const collector = yaml.load(
    await readFile(
      "scripts/observability/otel-collector.proxy-observability.yaml",
      "utf8",
    ),
  ) as CollectorConfig;
  const exporter = collector.exporters?.["otlphttp/openobserve"];
  assertEqual(exporter?.sending_queue?.storage, "file_storage");
  assertEqual(exporter?.retry_on_failure?.max_elapsed_time, "0s");
  assert(
    collector.service?.extensions?.includes("file_storage") ?? false,
    "file storage extension is not active",
  );
  const compose = yaml.load(
    await readFile(
      "scripts/observability/docker-compose.proxy-observability.yaml",
      "utf8",
    ),
  ) as ComposeConfig;
  assert(
    compose.services?.["otel-collector"]?.volumes?.some((volume: string) =>
      volume.includes("otel-collector-data:/var/lib/otelcol"),
    ) ?? false,
    "collector file storage is not on a persistent volume",
  );
  assert(
    String(
      compose.services?.openobserve?.environment
        ?.ZO_COMPACT_DATA_RETENTION_DAYS,
    ).includes("NEUROLINK_OPENOBSERVE_RETENTION_DAYS"),
    "OpenObserve retention is not configurable",
  );
});

await test("diagnostic saturation cannot consume critical evidence capacity and metadata is byte bounded", async () => {
  await withBodyCollector(
    (_records, res) => {
      res.writeHead(200).end("{}");
    },
    async (received) => {
      const {
        emitProxyOtelEvent,
        getProxyOtelLogSnapshot,
        flushProxyOtelLogs,
      } = await import("../src/lib/proxy/otelLogSink.js");
      for (let i = 0; i < 700; i++) {
        emitProxyOtelEvent("console", { message: "noise", i });
      }
      emitProxyOtelEvent("lifecycle", {
        requestId: "protected",
        event: "request_accepted",
      });
      emitProxyOtelEvent("attempt", { requestId: "protected" });
      emitProxyOtelEvent("request_final", {
        requestId: "protected",
        terminalOutcome: "completed",
      });
      emitProxyOtelEvent("body_capture_index", {
        requestId: "protected",
        captureId: "protected-capture",
        bodyDelivery: { status: "transport_acknowledged" },
      });
      const queues = getProxyOtelLogSnapshot().queues;
      const critical = queues.find((q) => q.kind === "metadata")!;
      const diagnostics = queues.find((q) => q.kind === "diagnostics")!;
      const indexes = queues.find((q) => q.kind === "indexes")!;
      assertEqual(
        diagnostics.outstanding,
        512,
        "diagnostic count bound changed",
      );
      assertEqual(diagnostics.dropped, 188, "diagnostic loss was hidden");
      assertEqual(
        critical.outstanding,
        3,
        "diagnostics displaced critical events",
      );
      assertEqual(critical.dropped, 0, "critical events were dropped");
      assertEqual(indexes.outstanding, 1, "capture index was not isolated");
      assertEqual(indexes.dropped, 0, "capture index was dropped");
      assert(critical.oldestOutstandingAgeMs >= 0, "queue age is unavailable");
      // Three individually valid records exceed the byte ceiling long before
      // the record-count ceiling. UTF-8 bytes, not JS character count, matter.
      for (let i = 0; i < 3; i++) {
        emitProxyOtelEvent("fixture", { text: "界".repeat(1024 * 1024), i });
      }
      const bounded = getProxyOtelLogSnapshot().queues[0];
      assertEqual(
        bounded.byteLimitDrops,
        1,
        "byte admission bound did not reject overflow",
      );
      assert(
        bounded.outstandingBytes <= bounded.byteCapacity,
        "byte ceiling was exceeded",
      );
      assertEqual(
        bounded.outstanding,
        5,
        "byte rejection changed admitted ownership",
      );
      await flushProxyOtelLogs();
      assertEqual(
        getProxyOtelLogSnapshot().queues[0].outstandingBytes,
        0,
        "settled bytes leaked",
      );
      assertEqual(
        received.filter((r) => otelAttribute(r, "request.id") === "protected")
          .length,
        4,
        "protected evidence did not reach collector",
      );
      assertEqual(
        received.filter(
          (r) =>
            otelAttribute(r, "request.id") === "protected" &&
            otelAttribute(r, "proxy.record_kind") === "body_capture_index",
        ).length,
        1,
        "capture index did not survive diagnostic saturation",
      );
    },
  );
});

await test("critical evidence survives a transient outage beyond one export window with stable event identities", async () => {
  let calls = 0;
  let firstAt = 0;
  await withBodyCollector(
    (records, res) => {
      if (
        !records.some(
          (record) => otelAttribute(record, "request.id") === "retained-final",
        )
      ) {
        res.writeHead(200).end("{}");
        return;
      }
      calls++;
      if (calls === 1) {
        firstAt = Date.now();
        res.writeHead(503, { "retry-after": "31" }).end("{}");
      } else {
        res.writeHead(200).end("{}");
      }
    },
    async (received) => {
      const {
        emitProxyOtelEvent,
        flushProxyOtelLogs,
        getProxyOtelLogSnapshot,
      } = await import("../src/lib/proxy/otelLogSink.js");
      emitProxyOtelEvent("request_final", {
        requestId: "retained-final",
        terminalOutcome: "completed",
      });
      const flushed = flushProxyOtelLogs();
      await eventually(
        () => getProxyOtelLogSnapshot().queues[0].retryingRecords === 1,
      );
      const retained = getProxyOtelLogSnapshot().queues[0];
      assertEqual(
        retained.outstanding,
        1,
        "transient failure released ownership",
      );
      assertEqual(
        retained.exportUnconfirmed,
        0,
        "retained event was prematurely finalized",
      );
      assertEqual(
        retained.transportAcknowledged,
        0,
        "uncertainty was reported as delivery",
      );
      await flushed;
      assert(
        Date.now() - firstAt >= 30_000,
        "export did not respect collector delay",
      );
      assertEqual(calls, 2, "transient recovery sent unexpected batches");
      const attempts = received.filter(
        (record) => otelAttribute(record, "request.id") === "retained-final",
      );
      assertEqual(
        attempts.length,
        2,
        "logical record had unexpected transport attempts",
      );
      assertEqual(
        otelAttribute(attempts[0], "proxy.event_id"),
        otelAttribute(attempts[1], "proxy.event_id"),
        "retry changed event identity",
      );
      const recovered = getProxyOtelLogSnapshot().queues[0];
      assertEqual(
        recovered.transportAcknowledged,
        1,
        "recovery did not acknowledge the logical record",
      );
      assertEqual(
        recovered.retriedBatches,
        1,
        "retention retry was not observable",
      );
      assertEqual(recovered.retryingRecords, 0, "retry ownership leaked");
      assertEqual(recovered.outstandingBytes, 0, "retained bytes leaked");
    },
  );
});

await test("critical retention respects partial rejection and its finite outage budget", async () => {
  for (const mode of ["partial", "long-delay"] as const) {
    let calls = 0;
    await withBodyCollector(
      (_records, res) => {
        calls++;
        if (mode === "partial") {
          res.writeHead(200).end('{"partialSuccess":{"rejectedLogRecords":1}}');
        } else {
          res.writeHead(503, { "retry-after": "121" }).end("{}");
        }
      },
      async () => {
        const {
          emitProxyOtelEvent,
          flushProxyOtelLogs,
          getProxyOtelLogSnapshot,
        } = await import("../src/lib/proxy/otelLogSink.js");
        emitProxyOtelEvent("request_final", { requestId: mode });
        await flushProxyOtelLogs();
        const queue = getProxyOtelLogSnapshot().queues[0];
        assertEqual(calls, 1, "non-replayable outcome was replayed");
        assertEqual(
          queue.transportAcknowledged,
          0,
          "uncertain batch counted as delivery",
        );
        assertEqual(queue.exportUnconfirmed, 1, "unconfirmed outcome was lost");
        assertEqual(queue.outstandingBytes, 0, "failed batch retained bytes");
        assertEqual(
          queue.retentionExpired,
          mode === "long-delay" ? 1 : 0,
          "outage budget was not reported",
        );
      },
    );
  }
});

await test("shutdown ends waiting critical retries without waiting through the outage budget", async () => {
  let calls = 0;
  await withBodyCollector(
    (_records, res) => {
      calls++;
      res.writeHead(503, { "retry-after": "60" }).end("{}");
    },
    async () => {
      const {
        emitProxyOtelEvent,
        flushProxyOtelLogs,
        withProxyOtelLogShutdown,
        getProxyOtelLogSnapshot,
      } = await import("../src/lib/proxy/otelLogSink.js");
      emitProxyOtelEvent("lifecycle", { requestId: "shutdown-waiting" });
      const flushing = flushProxyOtelLogs();
      await eventually(
        () => getProxyOtelLogSnapshot().queues[0].retryingRecords === 1,
      );
      const started = Date.now();
      await withProxyOtelLogShutdown(async () => {})(undefined);
      await flushing;
      assert(
        Date.now() - started < 4000,
        "shutdown waited through retry retention",
      );
      assertEqual(calls, 1, "shutdown replayed a waiting batch");
    },
  );
});

await test("shipped command cleanup cancels a stalled collector within the service shutdown budget", async () => {
  await withBodyCollector(
    () => {},
    async (received) => {
      const {
        emitProxyOtelEvent,
        withProxyOtelLogShutdown,
        getProxyOtelLogSnapshot,
      } = await import("../src/lib/proxy/otelLogSink.js");
      const started = Date.now();
      await withProxyOtelLogShutdown(async () => {
        emitProxyOtelEvent("lifecycle", { requestId: "stalled-shutdown" });
      })(undefined);
      assert(received.length > 0, "fixture never reached the collector");
      assert(
        Date.now() - started < 4900,
        "command cleanup exceeded the service telemetry budget",
      );
      assertEqual(
        getProxyOtelLogSnapshot().initialized,
        false,
        "shutdown left the exporter running",
      );
    },
  );
});

await test("the request logger exports identical redacted phases once while retaining every capture index", async () => {
  await withBodyCollector(
    (_records, res) => {
      res.writeHead(200).end("{}");
    },
    async (received) => {
      const { flushProxyOtelLogs, getProxyOtelLogSnapshot } =
        await import("../src/lib/proxy/otelLogSink.js");
      await Promise.all(
        (["client_request", "upstream_request"] as const).map((phase, i) =>
          logBodyCapture({
            timestamp: new Date().toISOString(),
            requestId: "same-request-phases",
            phase,
            model: "fixture",
            stream: true,
            body: { content: "same Unicode 界", api_key: `private-${i}` },
          }),
        ),
      );
      await flushRequestLogs();
      await flushProxyOtelLogs();
      const bodies = received.filter(
        (r) => otelAttribute(r, "proxy.record_kind") === "body",
      );
      const indexes = received
        .filter(
          (r) => otelAttribute(r, "proxy.record_kind") === "body_capture_index",
        )
        .map((r) => JSON.parse(r.body.stringValue));
      assertEqual(
        bodies.length,
        1,
        "duplicate redacted payloads were exported",
      );
      assertEqual(indexes.length, 2, "phase indexes were lost");
      assertEqual(
        new Set(indexes.map((row) => row.captureId)).size,
        2,
        "phase capture identities collapsed",
      );
      const original = indexes.find(
        (row) => row.bodyDelivery.status === "transport_acknowledged",
      );
      const reference = indexes.find(
        (row) => row.bodyDelivery.status === "reference",
      );
      assert(original && reference, "reference was emitted without a source");
      assertEqual(
        reference.bodyReference.captureId,
        original.captureId,
        "reference points at another capture",
      );
      assertEqual(
        reference.bodySha256,
        original.bodySha256,
        "redacted digest changed between phases",
      );
      assert(
        !bodies[0].body.stringValue.includes("private-"),
        "redaction was bypassed",
      );
      assertEqual(
        getRequestLoggerSnapshot().bodyCapturePolicy?.deduplicatedCaptures,
        1,
        "dedup volume was not reported",
      );
      assertEqual(
        getProxyOtelLogSnapshot().bodyDelivery.transportAcknowledged,
        1,
        "reference invented a second body export",
      );
    },
  );
});

await runSuite();
