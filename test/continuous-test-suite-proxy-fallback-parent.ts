#!/usr/bin/env tsx
/** Determinism exception: exact provider policy/empty-output events and bounded
 * capture overflow require controlled streams and an isolated OTLP receiver.
 * Session-affinity binding through the real attempt loop needs a staged
 * per-account sequence (a 429 and its cooldown, a stream that fails before its
 * first chunk, a stream held open at an admission cap) that only a stubbed
 * Anthropic upstream can produce. A stubbed Vertex endpoint and a stubbed peer
 * serve the fallback legs that must leave a binding alone, and
 * `setForceBindRecheckThrowForTests` makes the post-serve binding re-check
 * throw, which no real request can be staged to do. A rate-limit error carried
 * as a stream's first event, and a burst that clears on the retry, likewise
 * need the stubbed upstream. A controlled 404 and renewal exercise recovery
 * within the same auth cooldown without spending real credentials. */
import "./helpers/proxyTestIsolation.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import type {
  ServerContext,
  LoadedProxyConfig,
} from "../src/lib/types/index.js";
import {
  loadAccountCooldowns,
  restoreCooldown,
  saveAccountCooldown,
  clearAccountCooldown,
} from "../src/lib/proxy/accountCooldown.js";
import {
  createProxyStartApp,
  refreshProxyTokensInBackground,
} from "../src/cli/commands/proxy.js";
import { ProxyRuntimeConfigStore } from "../src/lib/proxy/runtimeConfig.js";
import { sessionAffinity } from "../src/lib/proxy/sessionAffinity.js";
import {
  __testHooks,
  captureAuthCooldown,
} from "../src/lib/server/routes/claudeProxyRoutes.js";
import { tokenStore } from "../src/lib/auth/tokenStore.js";
import {
  refreshTokenFromLatest,
  isPermanentRefreshFailure,
} from "../src/lib/proxy/tokenRefresh.js";
import { setVertexAccessTokenProviderForTests } from "../src/lib/proxy/vertexAnthropicFallback.js";
import { addPeer, removePeer } from "../src/lib/proxy/peerStore.js";
import * as logs from "../src/lib/proxy/requestLogger.js";
import * as otel from "../src/lib/proxy/otelLogSink.js";
import * as lifecycle from "../src/lib/proxy/proxyLifecycle.js";
import * as activity from "../src/lib/proxy/proxyActivity.js";
import { __bodyCaptureWorkerTestHooks } from "../src/lib/proxy/bodyCaptureWorker.js";
import { ProviderHealthChecker } from "../src/lib/utils/providerHealth.js";
import { trace, metrics, context, propagation } from "@opentelemetry/api";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
for (const name of Object.keys(process.env)) {
  if (name.startsWith("OTEL_")) {
    delete process.env[name];
  }
}
class FixtureMetricReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}
const metricReader = new FixtureMetricReader();
const meterProvider = new MeterProvider({ readers: [metricReader] });
metrics.setGlobalMeterProvider(meterProvider);
const spanExporter = new InMemorySpanExporter();
const tracerProvider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(spanExporter)],
});
trace.disable();
tracerProvider.register();
async function metricTotals(): Promise<Record<string, number>> {
  const collected = await metricReader.collect();
  const totals: Record<string, number> = {};
  for (const scope of collected.resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      if (metric.dataPointType !== 3) {
        continue;
      }
      totals[metric.descriptor.name] = metric.dataPoints.reduce(
        (total, point) => total + point.value,
        0,
      );
    }
  }
  return totals;
}
const received: Array<{ kind: string; body: Record<string, unknown> }> = [];
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (b) => (raw += b));
  req.on("end", () => {
    const payload = JSON.parse(raw);
    for (const r of payload.resourceLogs ?? []) {
      for (const s of r.scopeLogs ?? []) {
        for (const l of s.logRecords ?? []) {
          const attrs = Object.fromEntries(
            (l.attributes ?? []).map(
              (a: {
                key: string;
                value: { stringValue?: string; intValue?: number };
              }) => [a.key, a.value.stringValue ?? a.value.intValue],
            ),
          );
          if (
            ["request_final", "attempt", "body_capture_index"].includes(
              String(attrs["proxy.record_kind"]),
            )
          ) {
            received.push({
              kind: String(attrs["proxy.record_kind"]),
              body: JSON.parse(l.body.stringValue),
            });
          }
        }
      }
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.ok(address && typeof address === "object");
process.env.NEUROLINK_PROXY_LOG_SINK = "otel";
process.env.NEUROLINK_PROXY_BODY_CAPTURE = "true"; // body capture is opt-in
process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `http://127.0.0.1:${address.port}/v1/logs`;
const dir = mkdtempSync(join(tmpdir(), "proxy-parent-fixture-"));
const workerPath = join(dir, "bodyCaptureWorkerEntry.mjs");
await build({
  entryPoints: ["src/lib/proxy/bodyCaptureWorkerEntry.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  outfile: workerPath,
});
await __bodyCaptureWorkerTestHooks.reset(pathToFileURL(workerPath));
await tokenStore.saveTokens("codex:fixture@example.test", {
  accessToken: "isolated-fixture",
  tokenType: "Bearer",
  expiresAt: Date.now() + 3600000,
});
const configPath = join(dir, "fixture.json");
const config: LoadedProxyConfig = {
  routing: {
    fallbackChain: [
      { provider: "codex", model: "gpt-5.6-terra", reasoningEffort: "low" },
      { provider: "codex", model: "gpt-6-astra", reasoningEffort: "low" },
    ],
  },
};
writeFileSync(configPath, JSON.stringify(config));
const runtimeConfigStore = await ProxyRuntimeConfigStore.create({
  configPath,
  configRequired: true,
  baseEnv: {},
  passthrough: false,
});
logs.initRequestLogger(true);
const sse = (type: string, data: Record<string, unknown> = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const originalFetch = globalThis.fetch;
let wire = "";
let upstreamCalls = 0;
let sdkCalls = 0;
const originalAvailability =
  ProviderHealthChecker.checkFallbackProviderAvailability;
ProviderHealthChecker.checkFallbackProviderAvailability = async () => ({
  available: true,
});
const AFFINITY_ACCOUNT_A = "anthropic:affinity-a@example.test";
const AFFINITY_ACCOUNT_B = "anthropic:affinity-b@example.test";
const AFFINITY_TOKEN_A = "affinity-fixture-token-a";
const AFFINITY_TOKEN_B = "affinity-fixture-token-b";
const AFFINITY_REFRESH_TOKEN_A = "affinity-fixture-refresh-a";
const refreshTokensSent: string[] = [];
let renewalReady = false;
type AffinityFixtureAccount = "a" | "b";
let anthropicUpstream: (
  account: AffinityFixtureAccount,
  stream: boolean,
) => Response | Promise<Response> = () => new Response("{}", { status: 404 });
const anthropicAttempts: AffinityFixtureAccount[] = [];
const AFFINITY_PEER_HOST = "peer.affinity-fixture.test";
let vertexCalls = 0;
let peerCalls = 0;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname === "aiplatform.googleapis.com") {
    vertexCalls++;
    return new Response(anthropicFrames().join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  if (url.hostname === AFFINITY_PEER_HOST && url.pathname === "/v1/messages") {
    peerCalls++;
    return new Response(anthropicFrames().join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  if (url.hostname === "chatgpt.com" && url.pathname.endsWith("/responses")) {
    upstreamCalls++;
    return new Response(wire, {
      headers: { "content-type": "text/event-stream" },
    });
  }
  if (
    (url.hostname === "api.anthropic.com" ||
      url.hostname === "console.anthropic.com") &&
    url.pathname === "/v1/oauth/token"
  ) {
    refreshTokensSent.push(
      new URLSearchParams(String(init?.body)).get("refresh_token") ?? "",
    );
    if (refreshTokensSent.at(-1)?.startsWith("proof-")) {
      const token = refreshTokensSent.at(-1);
      if (token === "proof-adopt-after" || token === "proof-adopt-cas") {
        await tokenStore.saveTokens("anthropic:cas-proof@example.test", {
          accessToken: "other-login",
          refreshToken: "other-grant",
          expiresAt: Date.now() + 3600_000,
          tokenType: "Bearer",
        });
        if (token === "proof-adopt-after") {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
      }
      if (
        token === "proof-retain" ||
        token === "proof-rotate" ||
        token === "proof-alias"
      ) {
        return Response.json({
          access_token:
            "issued-" +
            token +
            "-" +
            refreshTokensSent.filter((t) => t === token).length,
          refresh_token: token === "proof-rotate" ? "proof-alias" : token,
          expires_in: 3600,
        });
      }
      if (token === "proof-rejected") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({
        access_token: "rotated",
        refresh_token: "rotated-grant-" + token,
        expires_in: 3600,
      });
    }
    if (refreshTokensSent.at(-1) === "nested-grant") {
      return Response.json(
        { error: { type: "invalid_request_error", code: "invalid_grant" } },
        { status: 400 },
      );
    }
    if (refreshTokensSent.at(-1) === "race-login") {
      await tokenStore.saveTokens(AFFINITY_ACCOUNT_A, {
        accessToken: AFFINITY_TOKEN_A,
        refreshToken: "winner",
        tokenType: "Bearer",
        expiresAt: Date.now() + 3600_000,
      });
      return Response.json({
        access_token: "late",
        refresh_token: "stale",
        expires_in: 7200,
      });
    }
    if (refreshTokensSent.at(-1) === "race-disable") {
      await tokenStore.markDisabled(AFFINITY_ACCOUNT_A, "manual");
      return Response.json({
        access_token: "late",
        refresh_token: "stale",
        expires_in: 7200,
      });
    }
    if (refreshTokensSent.at(-1) === "ambiguous-refresh") {
      return Response.json({ error: "invalid_client" }, { status: 403 });
    }
    if (refreshTokensSent.at(-1) === "slow-refresh") {
      await tokenStore.saveTokens(AFFINITY_ACCOUNT_A, {
        accessToken: AFFINITY_TOKEN_A,
        refreshToken: "new-login",
        tokenType: "Bearer",
        expiresAt: Date.now() + 3600_000,
      });
      return Response.json({
        access_token: "late",
        refresh_token: "stale",
        expires_in: 3600,
      });
    }
    if (
      ["recoverable-refresh", "delayed-save"].includes(
        refreshTokensSent.at(-1) ?? "",
      )
    ) {
      return renewalReady
        ? Response.json({
            access_token: AFFINITY_TOKEN_A,
            refresh_token: "renewed",
            expires_in: 3600,
          })
        : Response.json({ error: "not_found_error" }, { status: 404 });
    }
    return new Response(
      JSON.stringify({
        error_description: "x".repeat(512),
        error: "invalid_grant",
      }),
      {
        status: 400,
        headers: { "content-type": "application/json" },
      },
    );
  }
  if (
    url.hostname === "api.anthropic.com" &&
    url.pathname.endsWith("/messages")
  ) {
    const authorization = new Headers(init?.headers).get("authorization");
    const account: AffinityFixtureAccount | undefined =
      authorization === `Bearer ${AFFINITY_TOKEN_A}`
        ? "a"
        : authorization === `Bearer ${AFFINITY_TOKEN_B}`
          ? "b"
          : undefined;
    if (account) {
      anthropicAttempts.push(account);
      return anthropicUpstream(
        account,
        JSON.parse(String(init?.body)).stream === true,
      );
    }
  }
  if (url.hostname === "127.0.0.1" && url.port === String(address.port)) {
    return originalFetch(input, init);
  }
  return new Response("{}", { status: 404 });
};
const fixtureNeurolink: Pick<
  ServerContext["neurolink"],
  "getToolRegistry" | "stream"
> = {
  getToolRegistry: () =>
    ({}) as ReturnType<ServerContext["neurolink"]["getToolRegistry"]>,
  stream: async (options) => {
    sdkCalls++;
    assert.equal(options.provider, "openai");
    assert.equal(options.model, "gpt-4o");
    throw Object.assign(new Error("Fixture later SDK failure"), {
      status: 503,
      code: "sdk_fixture_failure",
      retryable: false,
    });
  },
};
const anthropicFrames = (): string[] => [
  sse("message_start", {
    message: {
      id: "affinity-fixture",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5",
      content: [],
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  }),
  sse("content_block_delta", {
    index: 0,
    delta: { type: "text_delta", text: "ok" },
  }),
  sse("message_delta", {
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 1 },
  }),
  sse("message_stop"),
];
const anthropicServes = (stream: boolean): Response =>
  stream
    ? new Response(anthropicFrames().join(""), {
        headers: { "content-type": "text/event-stream" },
      })
    : new Response(
        JSON.stringify({
          id: "affinity-fixture",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { headers: { "content-type": "application/json" } },
      );
const anthropicRateLimited = (): Response =>
  new Response(
    JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "Fixture rate limit" },
    }),
    {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "1" },
    },
  );
/** A 200 whose first stream event is an error, as Anthropic sends it. */
const anthropicStreamError = (
  errorType: string,
  headers: Record<string, string> = {},
): Response =>
  new Response(
    sse("error", { error: { type: errorType, message: "Fixture error" } }),
    { headers: { "content-type": "text/event-stream", ...headers } },
  );
const anthropicEmptyStream = (): Response =>
  new Response("", { headers: { "content-type": "text/event-stream" } });
const anthropicResetBeforeFirstChunk = (): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new TypeError("fixture reset before first chunk"));
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
/** Frames wait for `release`; with `firstFrameAtOnce` the first goes out now. */
const anthropicHeldStream = (
  release: Promise<void>,
  firstFrameAtOnce: boolean,
): Response => {
  const encoder = new TextEncoder();
  const frames = anthropicFrames();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (firstFrameAtOnce) {
          controller.enqueue(encoder.encode(frames[0]));
        }
        void release.then(() => {
          for (const frame of firstFrameAtOnce ? frames.slice(1) : frames) {
            controller.enqueue(encoder.encode(frame));
          }
          controller.close();
        });
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};
const AFFINITY_IDLE_TTL_MS = 3_600_000;
const boundAccountOf = (sessionId: string): string | undefined =>
  sessionAffinity.get(sessionId, Date.now(), AFFINITY_IDLE_TTL_MS);
type FixtureProxyApp = Awaited<ReturnType<typeof createProxyStartApp>>["app"];
const sendAffinityRequest = (
  app: FixtureProxyApp,
  sessionId: string,
  stream: boolean,
): Promise<Response> =>
  Promise.resolve(
    app.request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        stream,
        max_tokens: 16,
        metadata: {
          user_id: JSON.stringify({
            device_id: "d".repeat(64),
            account_uuid: "6f1c1a52-0b3e-4c43-9a55-3b0e4d6b7a10",
            session_id: sessionId,
          }),
        },
        messages: [{ role: "user", content: "affinity fixture" }],
      }),
    }),
  );
const loadAffinityConfig = async (
  routing: Record<string, unknown> = {},
): Promise<void> => {
  writeFileSync(
    configPath,
    JSON.stringify({
      routing: {
        strategy: "fill-first",
        "session-affinity": true,
        fallbackChain: [
          { provider: "codex", model: "gpt-5.6-terra", reasoningEffort: "low" },
        ],
        ...routing,
      },
    }),
  );
  const result = await runtimeConfigStore.reload();
  assert.equal(result.applied, true, "affinity fixture config was rejected");
};
const waitForProxyIdle = async (): Promise<void> => {
  const end = Date.now() + 3000;
  while (
    activity.getProxyActivitySnapshot().activeRequests &&
    Date.now() < end
  ) {
    await delay(5);
  }
};
/** Waits out a real cooldown rather than clearing it through a test hook. */
const waitForCooldownExpiry = async (accountKey: string): Promise<void> => {
  const coolingUntil =
    __testHooks.getAccountRuntimeState(accountKey)?.coolingUntil;
  assert.ok(
    coolingUntil !== undefined && coolingUntil > Date.now(),
    "precondition: the 429 must have put the account into cooldown",
  );
  assert.ok(
    coolingUntil - Date.now() < 30_000,
    "precondition: the fixture 429 should plan a short transient cooldown",
  );
  while (Date.now() <= coolingUntil) {
    await delay(coolingUntil - Date.now() + 10);
  }
};
async function delayedSaveRecovery(): Promise<void> {
  const key = "anthropic:delayed-save@example.test";
  await tokenStore.saveTokens(key, {
    accessToken: "old",
    refreshToken: "delayed-save",
    tokenType: "Bearer",
    expiresAt: Date.now() + 60_000,
  });
  const until = Date.now() + 60_000;
  await saveAccountCooldown(key, until, "auth");
  __testHooks.setAccountRuntimeState(key, {
    coolingReason: "auth",
    coolingUntil: until,
  });
  const save = tokenStore.saveTokensIf;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  tokenStore.saveTokensIf = async (...args) => {
    started = true;
    await blocked;
    return save.apply(tokenStore, args);
  };
  try {
    await refreshProxyTokensInBackground(new Set([key]));
    assert.equal(started, true);
    assert.equal((await loadAccountCooldowns())[key]?.reason, "auth");
    release();
    const limit = Date.now() + 10_000;
    while ((await loadAccountCooldowns())[key] && Date.now() < limit) {
      await delay(20);
    }
    assert.equal((await tokenStore.peekTokens(key))?.refreshToken, "renewed");
    assert.equal(
      (await loadAccountCooldowns())[key],
      undefined,
      "late save left auth cooldown on disk",
    );
    assert.equal(
      __testHooks.getAccountRuntimeState(key)?.coolingUntil,
      undefined,
    );
  } finally {
    release();
    tokenStore.saveTokensIf = save;
    await tokenStore.clearTokens(key);
  }
  console.log(
    "PASS a successful conditional save releases the auth block after the caller times out",
  );
}

async function checkCapturedRecovery(): Promise<void> {
  const key = "anthropic:cas-proof@example.test";
  const target = { providerKey: key };
  const expiresAt = Date.now() - 1000;
  const old = (refreshToken: string) => ({
    token: "old",
    refreshToken,
    expiresAt,
    label: "fixture",
  });
  const initial = (refreshToken: string) => ({
    accessToken: "old",
    refreshToken,
    expiresAt,
    tokenType: "Bearer",
  });
  const observed: string[] = [];
  try {
    for (const grant of ["proof-retain", "proof-rotate"]) {
      await tokenStore.saveTokens(key, initial(grant));
      const first = old(grant);
      assert.ok((await refreshTokenFromLatest(first, target)).success);
      const replay = { ...first };
      assert.ok((await refreshTokenFromLatest(replay, target)).success);
      assert.equal(replay.token, first.token);
      const replacement = {
        ...first,
        token: "fresh-login",
        expiresAt: Date.now() + 7200_000,
      };
      await tokenStore.saveTokens(key, {
        accessToken: replacement.token,
        refreshToken: replacement.refreshToken,
        expiresAt: replacement.expiresAt,
        tokenType: "Bearer",
      });
      assert.ok((await refreshTokenFromLatest(replacement, target)).success);
      const expected =
        grant === "proof-retain"
          ? "issued-proof-retain-2"
          : "issued-proof-alias-1";
      assert.equal(replacement.token, expected);
      assert.equal((await tokenStore.peekTokens(key))?.accessToken, expected);
    }
    for (const flow of ["before", "after", "cas"]) {
      const grant = "proof-adopt-" + flow;
      const account = old(grant);
      await tokenStore.saveTokens(
        key,
        flow === "before"
          ? {
              ...initial("other-grant"),
              accessToken: "other-login",
              expiresAt: Date.now() + 3600_000,
            }
          : initial(grant),
      );
      let calls = 0;
      const result = await refreshTokenFromLatest(account, target, async () => {
        calls++;
      });
      observed.push(
        "adopt-" + flow + ":" + String(result.success) + ":" + String(calls),
      );
      assert.equal(account.token, "other-login");
    }
    await tokenStore.saveTokens(key, initial("proof-newer-expired"));
    const expired = { ...old("superseded-grant"), expiresAt: expiresAt - 1000 };
    let expiredCalls = 0;
    const renewed = await refreshTokenFromLatest(expired, target, async () => {
      expiredCalls++;
    });
    assert.ok(renewed.success);
    assert.equal(expired.token, "rotated");
    assert.equal(refreshTokensSent.at(-1), "proof-newer-expired");
    assert.equal(expiredCalls, 1);
    const credPath = join(dir, "legacy-proof.json");
    const legacy = "proof-legacy";
    writeFileSync(credPath, JSON.stringify({ oauth: initial(legacy) }));
    const failingCleanup = async () => {
      throw new Error("mock cleanup failure");
    };
    const first = await refreshTokenFromLatest(
      old(legacy),
      credPath,
      failingCleanup,
    ).catch(() => ({ success: false }));
    observed.push("cleanup:" + String(first.success));
    const winner = readFileSync(credPath, "utf8");
    let calls = 0;
    const second = await refreshTokenFromLatest(
      old(legacy),
      { credPath },
      async () => {
        calls++;
      },
    );
    observed.push("legacy:" + String(second.success) + ":" + String(calls));
    assert.equal(readFileSync(credPath, "utf8"), winner);
    const different = JSON.stringify({
      oauth: {
        ...initial("new-login"),
        accessToken: "unrelated",
        expiresAt: Date.now() + 3600_000,
      },
    });
    writeFileSync(credPath, different);
    const stale = await refreshTokenFromLatest(
      old(legacy),
      credPath,
      async () => {
        calls++;
      },
    );
    assert.equal(stale.success, false);
    assert.equal(readFileSync(credPath, "utf8"), different);
    const failed = await refreshTokenFromLatest(
      old("proof-missing"),
      join(dir, "missing-file.json"),
      async () => {
        calls++;
      },
    );
    assert.equal(failed.success, false);
    const rejected = await refreshTokenFromLatest(
      old("proof-rejected"),
      credPath,
      async () => {
        calls++;
      },
    );
    assert.equal(rejected.success, false);
    observed.push("no-extra:" + String(calls));
    await tokenStore.saveTokens(key, initial("proof-cleanup"));
    let savedCalls = 0;
    const committed = await refreshTokenFromLatest(
      old("proof-cleanup"),
      target,
      async () => {
        savedCalls++;
        await failingCleanup();
      },
    );
    observed.push(
      "provider:" + String(committed.success) + ":" + String(savedCalls),
    );
    assert.deepEqual(observed, [
      "adopt-before:true:1",
      "adopt-after:true:1",
      "adopt-cas:true:1",
      "cleanup:true",
      "legacy:true:1",
      "no-extra:1",
      "provider:true:1",
    ]);
  } finally {
    await tokenStore.clearTokens(key);
  }
  console.log(
    "PASS confirmed adoption and shared legacy rotations release captured cooldowns exactly once, cleanup failures preserve committed tokens",
  );
}

async function inlinePersistenceRaces(app: FixtureProxyApp): Promise<void> {
  await checkCapturedRecovery();
  const key = AFFINITY_ACCOUNT_A;
  const expiresAt = Date.now() - 5000;
  await tokenStore.saveTokens(key, {
    accessToken: "old",
    refreshToken: "race-login",
    tokenType: "Bearer",
    expiresAt,
  });
  const response = await sendAffinityRequest(app, randomUUID(), false);
  await response.text();
  assert.equal(response.status, 200);
  assert.ok(refreshTokensSent.includes("race-login"));
  assert.equal(
    (await tokenStore.peekTokens(key))?.refreshToken,
    "winner",
    "expired-account refresh must not overwrite a new login",
  );
  const account = {
    token: "old",
    refreshToken: "race-disable",
    label: "fixture",
    expiresAt,
  };
  await tokenStore.saveTokens(key, {
    accessToken: "old",
    refreshToken: "race-disable",
    tokenType: "Bearer",
    expiresAt,
  });
  try {
    const disabled = await refreshTokenFromLatest(account, {
      providerKey: key,
    });
    assert.equal(disabled.success, false, "an in-flight disable must win");
    assert.equal(await tokenStore.isDisabled(key), true);
    assert.equal(
      (await tokenStore.peekTokens(key))?.refreshToken,
      "race-disable",
    );
  } finally {
    await tokenStore.markEnabled(key);
  }
  const rejected = await refreshTokenFromLatest({
    ...account,
    refreshToken: "nested-grant",
  });
  assert.ok(isPermanentRefreshFailure(rejected));
  assert.equal(refreshTokensSent.filter((t) => t === "nested-grant").length, 1);
  console.log(
    "PASS successful foreground renewal respects a concurrent login or disable, nested grant rejection does not retry",
  );
}

async function runRefreshRecoveryCases(app: FixtureProxyApp): Promise<void> {
  await inlinePersistenceRaces(app);
  await tokenStore.saveTokens(AFFINITY_ACCOUNT_A, {
    accessToken: AFFINITY_TOKEN_A,
    refreshToken: "recoverable-refresh",
    tokenType: "Bearer",
    expiresAt: Date.now() + 60_000,
  });
  const outage = await sendAffinityRequest(app, randomUUID(), false);
  await outage.text();
  assert.equal(
    outage.status,
    200,
    "a transient refresh failure should rotate to b",
  );
  assert.equal(await tokenStore.isDisabled(AFFINITY_ACCOUNT_A), false);
  assert.equal(
    (await loadAccountCooldowns())[AFFINITY_ACCOUNT_A]?.reason,
    "auth",
  );
  renewalReady = true;
  await refreshProxyTokensInBackground(new Set([AFFINITY_ACCOUNT_A]));
  assert.equal(
    (await tokenStore.peekTokens(AFFINITY_ACCOUNT_A))?.refreshToken,
    "renewed",
  );
  assert.equal((await loadAccountCooldowns())[AFFINITY_ACCOUNT_A], undefined);
  assert.equal(
    __testHooks.getAccountRuntimeState(AFFINITY_ACCOUNT_A)?.coolingUntil,
    undefined,
  );
  console.log("PASS background renewal releases the 404 auth cooldown");

  await tokenStore.saveTokens(AFFINITY_ACCOUNT_A, {
    accessToken: AFFINITY_TOKEN_A,
    refreshToken: "slow-refresh",
    tokenType: "Bearer",
    expiresAt: Date.now() + 60_000,
  });
  await refreshProxyTokensInBackground(new Set([AFFINITY_ACCOUNT_A]));
  assert.equal(
    (await tokenStore.peekTokens(AFFINITY_ACCOUNT_A))?.refreshToken,
    "new-login",
  );
  console.log(
    "PASS a newer login survives a delayed background token response",
  );

  await delayedSaveRecovery();

  const ambiguous = "anthropic:ambiguous@example.test";
  await tokenStore.saveTokens(ambiguous, {
    accessToken: "fixture",
    refreshToken: "ambiguous-refresh",
    tokenType: "Bearer",
    expiresAt: Date.now() + 60_000,
  });
  await refreshProxyTokensInBackground(new Set([ambiguous]));
  assert.equal(await tokenStore.isDisabled(ambiguous), false);
  await tokenStore.clearTokens(ambiguous);
  console.log("PASS a client-level 403 does not disable a subscription");

  const overlapKey = "anthropic:overlapping-blocks@example.test";
  const now = Math.floor(Date.now() / 1000) * 1000;
  const shorter = now + 60_000;
  const longer = now + 180_000;
  await saveAccountCooldown(overlapKey, longer, "auth");
  __testHooks.setAccountRuntimeState(overlapKey, {
    coolingReason: "auth",
    coolingUntil: longer,
  });
  const recovered = await captureAuthCooldown(overlapKey);
  const state = __testHooks.getAccountRuntimeState(overlapKey);
  assert.ok(state);
  const update = __testHooks.reconcileCooldownFromQuota(
    state,
    {
      weeklyStatus: "rejected",
      weeklyResetAt: shorter / 1000,
      overageStatus: "rejected",
      fallbackPercentage: 0,
      lastUpdated: now,
    },
    now,
  );
  assert.equal(
    update?.kind,
    "cooled",
    "a shorter weekly limit must survive auth recovery",
  );
  __testHooks.setAccountRuntimeState(overlapKey, state);
  await saveAccountCooldown(overlapKey, shorter, "weekly");
  await recovered();
  assert.equal(
    __testHooks.getAccountRuntimeState(overlapKey)?.coolingUntil,
    shorter,
  );
  assert.equal(
    __testHooks.getAccountRuntimeState(overlapKey)?.coolingReason,
    "weekly",
  );
  assert.equal((await loadAccountCooldowns())[overlapKey]?.reason, "weekly");
  await clearAccountCooldown(overlapKey);
  console.log(
    "PASS a shorter weekly restriction survives auth recovery on disk and in memory",
  );

  await saveAccountCooldown(overlapKey, shorter, "auth");
  await saveAccountCooldown(overlapKey, longer, "weekly");
  const restored = {
    consecutiveRefreshFailures: 1,
    permanentlyDisabled: false,
  };
  restoreCooldown(restored, (await loadAccountCooldowns())[overlapKey], now);
  const releaseQuota = __testHooks.reconcileCooldownFromQuota(
    restored,
    {
      weeklyStatus: "allowed",
      overageStatus: "rejected",
      fallbackPercentage: 0,
      lastUpdated: now,
    },
    now,
  );
  assert.equal(releaseQuota?.kind, "cleared");
  await clearAccountCooldown(overlapKey, longer, "weekly");
  assert.equal((await loadAccountCooldowns())[overlapKey]?.reason, "auth");
  assert.equal(
    (await loadAccountCooldowns())[overlapKey]?.coolingUntil,
    shorter,
  );
  assert.equal("coolingReason" in restored && restored.coolingReason, "auth");
  await clearAccountCooldown(overlapKey);
  console.log(
    "PASS restoring overlapping cooldowns keeps the shorter auth block after quota recovery",
  );

  const key = "anthropic:late-block@example.test";
  const until = Date.now() + 30_000;
  await saveAccountCooldown(key, until, "auth");
  const recoverImported = await captureAuthCooldown(key);
  __testHooks.setAccountRuntimeState(key, {
    coolingReason: "auth",
    coolingUntil: until,
  });
  await recoverImported();
  assert.equal((await loadAccountCooldowns())[key], undefined);
  assert.equal(
    __testHooks.getAccountRuntimeState(key)?.coolingUntil,
    undefined,
  );
  console.log("PASS a cooldown loaded from disk during renewal is released");
  for (const reason of ["weekly", "auth"] as const) {
    await saveAccountCooldown(key, until, "auth");
    __testHooks.setAccountRuntimeState(key, {
      coolingUntil: until,
      coolingReason: "auth",
    });
    const recover = await captureAuthCooldown(key);
    const newer = reason === "weekly" ? until : until + 30_000;
    await saveAccountCooldown(key, newer, reason);
    __testHooks.setAccountRuntimeState(key, {
      coolingUntil: newer,
      coolingReason: reason,
    });
    await recover();
    assert.equal((await loadAccountCooldowns())[key]?.reason, reason);
    assert.equal(__testHooks.getAccountRuntimeState(key)?.coolingUntil, newer);
    await clearAccountCooldown(key, newer, reason);
  }
  console.log(
    "PASS renewal preserves a concurrent quota limit or longer auth block",
  );
}

async function runSessionAffinityRouteCases(
  app: FixtureProxyApp,
): Promise<void> {
  await tokenStore.saveTokens(AFFINITY_ACCOUNT_A, {
    accessToken: AFFINITY_TOKEN_A,
    tokenType: "Bearer",
    expiresAt: Date.now() + 3600000,
  });
  await tokenStore.saveTokens(AFFINITY_ACCOUNT_B, {
    accessToken: AFFINITY_TOKEN_B,
    tokenType: "Bearer",
    expiresAt: Date.now() + 3600000,
  });
  await loadAffinityConfig();
  sessionAffinity.clear();
  anthropicUpstream = (_account, stream) => anthropicServes(stream);

  const session = randomUUID();
  anthropicAttempts.length = 0;
  let response = await sendAffinityRequest(app, session, false);
  await response.text();
  assert.equal(response.status, 200, "bind: the request was not served");
  assert.deepEqual(anthropicAttempts, ["a"], "bind: a should serve first");
  assert.equal(
    boundAccountOf(session),
    AFFINITY_ACCOUNT_A,
    "bind: the session was not bound to the account that served it",
  );
  console.log("PASS affinity binds the session to the serving account");

  // B holds its answer until A's real cooldown has expired, so when the
  // session is bound A is eligible again. A was tried and failed in this very
  // request, so the binding must still go to B, which served it.
  let cooldownWait: Promise<void> | undefined;
  anthropicUpstream = (account, stream) => {
    if (account === "a") {
      return anthropicRateLimited();
    }
    cooldownWait = waitForCooldownExpiry(AFFINITY_ACCOUNT_A);
    return cooldownWait.then(
      () => anthropicServes(stream),
      () => anthropicServes(stream),
    );
  };
  anthropicAttempts.length = 0;
  response = await sendAffinityRequest(app, session, false);
  await response.text();
  assert.ok(cooldownWait, "429 move: precondition, b was never asked to serve");
  await cooldownWait;
  assert.equal(response.status, 200, "429 move: b did not serve");
  assert.equal(anthropicAttempts.at(-1), "b", "429 move: b should serve last");
  assert.ok(anthropicAttempts.includes("a"), "429 move: a was never tried");
  assert.equal(
    boundAccountOf(session),
    AFFINITY_ACCOUNT_B,
    "429 move: the session did not move to the account that served it",
  );
  anthropicUpstream = (_account, stream) => anthropicServes(stream);
  anthropicAttempts.length = 0;
  response = await sendAffinityRequest(app, session, false);
  await response.text();
  assert.deepEqual(
    anthropicAttempts,
    ["b"],
    "429 move: the session returned to a after its cooldown expired",
  );
  assert.equal(
    boundAccountOf(session),
    AFFINITY_ACCOUNT_B,
    "429 move: the binding left b after a recovered",
  );
  anthropicAttempts.length = 0;
  response = await sendAffinityRequest(app, randomUUID(), false);
  await response.text();
  assert.deepEqual(
    anthropicAttempts,
    ["a"],
    "429 move control: an unbound session should reach the recovered a first",
  );
  console.log(
    "PASS affinity binds b, not the failed a, even after a recovers mid-request",
  );

  anthropicUpstream = () => anthropicEmptyStream();
  wire =
    sse("response.output_text.delta", { delta: "fixture fallback text" }) +
    sse("response.completed", {
      response: { model: "gpt-5.6-terra", status: "completed" },
    });
  upstreamCalls = 0;
  anthropicAttempts.length = 0;
  response = await sendAffinityRequest(app, session, true);
  await response.text();
  await waitForProxyIdle();
  assert.equal(response.status, 200, "fallback: the request was not served");
  assert.deepEqual(
    anthropicAttempts,
    ["b", "a"],
    "fallback: both Anthropic accounts should fail before the fallback",
  );
  assert.equal(upstreamCalls, 1, "fallback: Codex did not serve");
  assert.equal(
    boundAccountOf(session),
    AFFINITY_ACCOUNT_B,
    "fallback: a Codex-served response changed the binding",
  );
  console.log("PASS affinity leaves the binding when a fallback serves");

  // The Vertex leg and a peer borrow also serve outside the Anthropic account
  // loop, so neither may move the binding off b either.
  const previousProject = process.env.GOOGLE_CLOUD_PROJECT;
  const previousLocation = process.env.GOOGLE_CLOUD_LOCATION;
  process.env.GOOGLE_CLOUD_PROJECT = "affinity-fixture-project";
  process.env.GOOGLE_CLOUD_LOCATION = "global";
  setVertexAccessTokenProviderForTests(async () => "affinity-fixture-token");
  try {
    await loadAffinityConfig({
      fallbackChain: [{ provider: "vertex", model: "claude-opus-5-5" }],
    });
    vertexCalls = 0;
    upstreamCalls = 0;
    anthropicAttempts.length = 0;
    response = await sendAffinityRequest(app, session, true);
    await response.text();
    await waitForProxyIdle();
  } finally {
    setVertexAccessTokenProviderForTests(undefined);
    if (previousProject === undefined) {
      delete process.env.GOOGLE_CLOUD_PROJECT;
    } else {
      process.env.GOOGLE_CLOUD_PROJECT = previousProject;
    }
    if (previousLocation === undefined) {
      delete process.env.GOOGLE_CLOUD_LOCATION;
    } else {
      process.env.GOOGLE_CLOUD_LOCATION = previousLocation;
    }
    await loadAffinityConfig();
  }
  assert.equal(response.status, 200, "vertex: the request was not served");
  assert.deepEqual(
    anthropicAttempts,
    ["b", "a"],
    "vertex: both Anthropic accounts should fail before the fallback",
  );
  assert.equal(vertexCalls, 1, "vertex: the Vertex fallback did not serve");
  assert.equal(upstreamCalls, 0, "vertex: Codex ran although Vertex served");
  assert.equal(
    boundAccountOf(session),
    AFFINITY_ACCOUNT_B,
    "vertex: a Vertex-served response changed the binding",
  );
  console.log(
    "PASS affinity leaves the binding when the Vertex fallback serves",
  );

  await addPeer({
    name: "affinity-peer",
    url: `https://${AFFINITY_PEER_HOST}`,
    token: "affinity-fixture-peer-token",
  });
  try {
    peerCalls = 0;
    upstreamCalls = 0;
    anthropicAttempts.length = 0;
    response = await sendAffinityRequest(app, session, true);
    await response.text();
    await waitForProxyIdle();
  } finally {
    await removePeer("affinity-peer");
  }
  assert.equal(response.status, 200, "peer: the request was not served");
  assert.deepEqual(
    anthropicAttempts,
    ["b", "a"],
    "peer: both Anthropic accounts should fail before the borrow",
  );
  assert.equal(peerCalls, 1, "peer: the peer did not serve");
  assert.equal(upstreamCalls, 0, "peer: Codex ran although the peer served");
  assert.equal(
    boundAccountOf(session),
    AFFINITY_ACCOUNT_B,
    "peer: a peer-served response changed the binding",
  );
  console.log("PASS affinity leaves the binding when a peer serves");

  const failedSession = randomUUID();
  anthropicUpstream = () => anthropicResetBeforeFirstChunk();
  anthropicAttempts.length = 0;
  response = await sendAffinityRequest(app, failedSession, true);
  await response.text();
  await waitForProxyIdle();
  assert.equal(response.status, 502, "pre-chunk: expected a terminal 502");
  assert.deepEqual(anthropicAttempts, ["a"], "pre-chunk: a should be tried");
  assert.equal(
    boundAccountOf(failedSession),
    undefined,
    "pre-chunk: a stream that failed before its first chunk bound the session",
  );
  console.log("PASS affinity does not bind on a pre-first-chunk 502");

  await loadAffinityConfig({ "max-inflight-per-account": 1 });
  const cappedSession = randomUUID();
  let releaseHeld: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  anthropicUpstream = (account, stream) =>
    account === "a" && stream
      ? anthropicHeldStream(held, true)
      : anthropicServes(stream);
  anthropicAttempts.length = 0;
  const heldResponse = await sendAffinityRequest(app, cappedSession, true);
  try {
    assert.equal(heldResponse.status, 200, "overflow: a did not serve");
    assert.equal(
      boundAccountOf(cappedSession),
      AFFINITY_ACCOUNT_A,
      "overflow: precondition, the held stream should bind the session to a",
    );
    response = await sendAffinityRequest(app, cappedSession, false);
    await response.text();
  } finally {
    releaseHeld();
    await heldResponse.text();
    await waitForProxyIdle();
  }
  assert.equal(response.status, 200, "overflow: the second request failed");
  assert.deepEqual(
    anthropicAttempts,
    ["a", "b"],
    "overflow: b should serve while a is at its admission cap",
  );
  assert.equal(
    boundAccountOf(cappedSession),
    AFFINITY_ACCOUNT_A,
    "overflow: serving an admission-cap overflow moved the binding",
  );
  console.log("PASS affinity keeps the binding across an admission overflow");

  // An idle-expired binding cannot be produced through the route without
  // waiting out the 60s minimum TTL, so one is planted directly.
  await loadAffinityConfig();
  sessionAffinity.clear();
  anthropicUpstream = (_account, stream) => anthropicServes(stream);
  response = await sendAffinityRequest(app, randomUUID(), false);
  await response.text();
  sessionAffinity.bind(
    randomUUID(),
    AFFINITY_ACCOUNT_B,
    Date.now() - 2 * AFFINITY_IDLE_TTL_MS,
  );
  const status = await (await app.request("http://localhost/status")).json();
  assert.equal(
    status.boundSessions,
    1,
    "status: boundSessions should count only bindings inside the idle TTL",
  );
  console.log("PASS affinity status counts only active bindings");

  const disabledSession = randomUUID();
  response = await sendAffinityRequest(app, disabledSession, false);
  await response.text();
  assert.equal(
    boundAccountOf(disabledSession),
    AFFINITY_ACCOUNT_A,
    "disable: precondition, the session should be bound before the reload",
  );
  await loadAffinityConfig({ "session-affinity": false });
  assert.equal(
    sessionAffinity.size(),
    0,
    "disable: turning session affinity off left bindings in place",
  );
  console.log("PASS affinity reload to disabled clears bindings");

  // A request routed while affinity was on can finish after a disable reload
  // and bind past that clear; re-enabling must still start empty.
  await loadAffinityConfig();
  const raceSession = randomUUID();
  let releaseRace: () => void = () => undefined;
  const raceGate = new Promise<void>((resolve) => {
    releaseRace = resolve;
  });
  anthropicUpstream = () => anthropicHeldStream(raceGate, false);
  anthropicAttempts.length = 0;
  const racing = sendAffinityRequest(app, raceSession, true);
  try {
    const fetchDeadline = Date.now() + 5000;
    while (anthropicAttempts.length === 0 && Date.now() < fetchDeadline) {
      await delay(5);
    }
    assert.equal(
      anthropicAttempts.length,
      1,
      "enable: precondition, the request should reach a before the reload",
    );
    await loadAffinityConfig({ "session-affinity": false });
  } finally {
    releaseRace();
    await (await racing).text();
    await waitForProxyIdle();
  }
  assert.equal(
    boundAccountOf(raceSession),
    AFFINITY_ACCOUNT_A,
    "enable: precondition, the in-flight request should bind after the disable",
  );
  await loadAffinityConfig();
  assert.equal(
    boundAccountOf(raceSession),
    undefined,
    "enable: turning session affinity on kept a binding made while it was off",
  );
  console.log("PASS affinity reload to enabled starts from an empty store");

  // Only fill-first over more than one account ever reads a binding, so no
  // other request may record one.
  anthropicUpstream = (_account, stream) => anthropicServes(stream);
  for (const [label, routing] of [
    ["round-robin", { strategy: "round-robin" }],
    ["single account", { "account-allowlist": [AFFINITY_ACCOUNT_A] }],
  ] as const) {
    await loadAffinityConfig(routing);
    const unreadSession = randomUUID();
    anthropicAttempts.length = 0;
    response = await sendAffinityRequest(app, unreadSession, false);
    await response.text();
    assert.equal(response.status, 200, `${label}: the request was not served`);
    assert.equal(anthropicAttempts.length, 1, `${label}: expected one attempt`);
    assert.equal(
      boundAccountOf(unreadSession),
      undefined,
      `${label}: a binding was recorded that this routing never reads`,
    );
  }
  console.log("PASS affinity binds only where the binding is read");

  // The preceding loop left routing on round-robin/single-account; restore
  // fill-first with both accounts so bindSessionAfterServe runs again.
  await loadAffinityConfig();
  const guardSession = randomUUID();
  anthropicUpstream = (_account, stream) => anthropicServes(stream);
  anthropicAttempts.length = 0;
  // Only the post-serve re-check throws, so the request is routed, admitted
  // and served before the binding step fails. Its log line is the evidence
  // that the re-check threw at all.
  let bindRecheckErrorLogs = 0;
  const originalConsoleLog = console.log;
  console.log = (...args: unknown[]): void => {
    if (
      String(args[0]).startsWith(
        "[proxy] routing policy threw; falling back to serving-account binding",
      )
    ) {
      bindRecheckErrorLogs += 1;
    }
    originalConsoleLog(...args);
  };
  __testHooks.setForceBindRecheckThrowForTests(true);
  let guardResponse: Response;
  try {
    guardResponse = await sendAffinityRequest(app, guardSession, true);
    await guardResponse.text();
    await waitForProxyIdle();
  } finally {
    __testHooks.setForceBindRecheckThrowForTests(false);
    console.log = originalConsoleLog;
  }
  assert.deepEqual(
    anthropicAttempts,
    ["a"],
    "bind guard: precondition, a should have served the request",
  );
  assert.equal(
    bindRecheckErrorLogs,
    1,
    "bind guard: precondition, the bind-time re-check should have thrown once",
  );
  assert.equal(
    guardResponse.status,
    200,
    "bind guard: a bind-time routing throw must not drop the already-served response",
  );
  assert.equal(
    boundAccountOf(guardSession),
    AFFINITY_ACCOUNT_A,
    "bind guard: a bind-time routing throw must still fall back to binding the serving account",
  );
  assert.equal(
    __testHooks.getAccountInflight(AFFINITY_ACCOUNT_A),
    0,
    "bind guard: a bind-time routing throw must not strand the admission lease",
  );
  console.log(
    "PASS affinity bind-time routing throw keeps the served response",
  );

  await runRefreshRecoveryCases(app);

  await tokenStore.saveTokens(AFFINITY_ACCOUNT_A, {
    accessToken: "expired-access",
    refreshToken: "expired-refresh",
    tokenType: "Bearer",
    expiresAt: Date.now() - 5000,
  });
  const peek = tokenStore.peekTokens;
  let replaced = false;
  tokenStore.peekTokens = async function (key) {
    if (!replaced && key === AFFINITY_ACCOUNT_A) {
      replaced = true;
      await tokenStore.saveTokens(key, {
        accessToken: "reconciled-access",
        refreshToken: "reconciled-refresh",
        tokenType: "Bearer",
        expiresAt: Date.now() + 60_000,
      });
    }
    return peek.call(tokenStore, key);
  };
  try {
    const answer = await sendAffinityRequest(app, randomUUID(), false);
    await answer.text();
    assert.equal(answer.status, 200);
    assert.ok(refreshTokensSent.includes("reconciled-refresh"));
    assert.equal(
      await tokenStore.isDisabled(AFFINITY_ACCOUNT_A),
      true,
      "the rejected reconciled generation must be disabled",
    );
  } finally {
    tokenStore.peekTokens = peek;
    await tokenStore.saveTokens(AFFINITY_ACCOUNT_A, {
      accessToken: AFFINITY_TOKEN_A,
      tokenType: "Bearer",
      expiresAt: Date.now() + 3600_000,
    });
    await tokenStore.markEnabled(AFFINITY_ACCOUNT_A);
  }
  console.log(
    "PASS the latest credential submitted for refresh is disabled on rejection",
  );

  // Runs last: the permanent refresh failure disables a until re-auth. a's
  // token is inside the refresh buffer but not yet expired, so the account
  // loader keeps a and the refresh runs in a's own attempt preparation, which
  // fails before any upstream call. a failed this request, so the binding
  // must follow b, which served it.
  const refreshSession = randomUUID();
  anthropicAttempts.length = 0;
  response = await sendAffinityRequest(app, refreshSession, false);
  await response.text();
  assert.equal(
    boundAccountOf(refreshSession),
    AFFINITY_ACCOUNT_A,
    "refresh failure: precondition, the session should be bound to a",
  );
  await tokenStore.saveTokens(AFFINITY_ACCOUNT_A, {
    accessToken: AFFINITY_TOKEN_A,
    refreshToken: AFFINITY_REFRESH_TOKEN_A,
    tokenType: "Bearer",
    expiresAt: Date.now() + 60_000,
  });
  refreshTokensSent.length = 0;
  anthropicAttempts.length = 0;
  response = await sendAffinityRequest(app, refreshSession, false);
  await response.text();
  assert.ok(
    refreshTokensSent.filter((token) => token === AFFINITY_REFRESH_TOKEN_A)
      .length === 1,
    "refresh failure: precondition, a's token refresh was never attempted",
  );
  assert.equal(response.status, 200, "refresh failure: b did not serve");
  assert.deepEqual(
    anthropicAttempts,
    ["b"],
    "refresh failure: a should fail before its upstream call and b should serve",
  );
  assert.equal(
    boundAccountOf(refreshSession),
    AFFINITY_ACCOUNT_B,
    "refresh failure: the binding stayed on a although its refresh failed and b served",
  );
  console.log(
    "PASS affinity moves the binding off a bound account whose token refresh fails",
  );
}
/** A rate limit that arrives as the stream's first event follows the same rule
 * as one that arrives as an HTTP 429: a short burst retries the same account,
 * an exhausted window rotates at once. A retry that is served ends the burst,
 * so the next request stays on that account instead of bouncing away. */
async function runInStreamRateLimitRouteCases(
  app: FixtureProxyApp,
): Promise<void> {
  // The refresh-failure case above disables a until it is re-authorised.
  await tokenStore.saveTokens(AFFINITY_ACCOUNT_A, {
    accessToken: AFFINITY_TOKEN_A,
    tokenType: "Bearer",
    expiresAt: Date.now() + 3600000,
  });
  await tokenStore.markEnabled(AFFINITY_ACCOUNT_A);
  await tokenStore.saveTokens(AFFINITY_ACCOUNT_B, {
    accessToken: AFFINITY_TOKEN_B,
    tokenType: "Bearer",
    expiresAt: Date.now() + 3600000,
  });
  await loadAffinityConfig({ "session-affinity": false });
  /** Waits out a real cooldown the previous case left on a. */
  const waitUntilACanServe = async (): Promise<void> => {
    const coolingUntil =
      __testHooks.getAccountRuntimeState(AFFINITY_ACCOUNT_A)?.coolingUntil;
    if (coolingUntil === undefined || coolingUntil <= Date.now()) {
      return;
    }
    assert.ok(
      coolingUntil - Date.now() < 30_000,
      "precondition: a staged cooldown should be short",
    );
    await delay(coolingUntil - Date.now() + 10);
  };
  const attemptsFor = async (
    label: string,
    upstream: typeof anthropicUpstream,
  ): Promise<AffinityFixtureAccount[]> => {
    anthropicUpstream = upstream;
    anthropicAttempts.length = 0;
    const response = await sendAffinityRequest(app, randomUUID(), true);
    await response.text();
    await waitForProxyIdle();
    assert.equal(response.status, 200, `${label}: the request was not served`);
    return [...anthropicAttempts];
  };
  const oneSecond = { "retry-after": "1" };
  try {
    let aCalls = 0;
    let attempts = await attemptsFor("burst", (account, stream) =>
      account === "a" && aCalls++ === 0
        ? anthropicStreamError("rate_limit_error")
        : anthropicServes(stream),
    );
    assert.deepEqual(
      attempts,
      ["a", "a"],
      "burst: a short burst in the stream must retry the same account",
    );
    attempts = await attemptsFor("after burst", (_account, stream) =>
      anthropicServes(stream),
    );
    assert.deepEqual(
      attempts,
      ["a"],
      "after burst: a served retry must end the burst so the next request stays",
    );
    console.log(
      "PASS an in-stream burst retries the same account and the next request stays",
    );

    attempts = await attemptsFor("burst budget", (account, stream) =>
      account === "a"
        ? anthropicStreamError("rate_limit_error", oneSecond)
        : anthropicServes(stream),
    );
    assert.deepEqual(
      attempts,
      ["a", "a", "a", "b"],
      "burst budget: two same-account retries, then the next account",
    );
    console.log(
      "PASS in-stream burst rate limits rotate after two same-account retries",
    );

    await waitUntilACanServe();
    attempts = await attemptsFor("exhausted", (account, stream) =>
      account === "a"
        ? anthropicStreamError("rate_limit_error", {
            ...oneSecond,
            "anthropic-ratelimit-unified-status": "rejected",
          })
        : anthropicServes(stream),
    );
    assert.deepEqual(
      attempts,
      ["a", "b"],
      "exhausted: a rejected window must move to the next account at once",
    );
    console.log("PASS an in-stream exhausted rate limit rotates at once");

    await waitUntilACanServe();
    attempts = await attemptsFor("overload", (account, stream) =>
      account === "a"
        ? anthropicStreamError("overloaded_error")
        : anthropicServes(stream),
    );
    assert.deepEqual(
      attempts,
      ["a", "b"],
      "overload: an overloaded stream must still move to the next account",
    );
    console.log("PASS an in-stream overload still rotates");
  } finally {
    anthropicUpstream = (_account, stream) => anthropicServes(stream);
    await loadAffinityConfig();
  }
}
/** An account disabled outside this worker — the CLI's `auth disable`, another
 * worker, an older build — leaves the pool. The default log must say so once
 * per disable, not on every request, and not only at debug level. */
async function runDisabledAccountLogCases(app: FixtureProxyApp): Promise<void> {
  const disabledLine =
    "[proxy] account=affinity-b@example.test is disabled in the token store";
  const disabledLogs: string[] = [];
  const originalConsoleLog = console.log;
  console.log = (...args: unknown[]): void => {
    if (String(args[0]).startsWith(disabledLine)) {
      disabledLogs.push(String(args[0]));
    }
    originalConsoleLog(...args);
  };
  const serve = async (label: string): Promise<void> => {
    anthropicAttempts.length = 0;
    const response = await sendAffinityRequest(app, randomUUID(), true);
    await response.text();
    await waitForProxyIdle();
    assert.equal(response.status, 200, `${label}: the request was not served`);
    assert.deepEqual(anthropicAttempts, ["a"], `${label}: a should serve`);
  };
  anthropicUpstream = (_account, stream) => anthropicServes(stream);
  try {
    await tokenStore.markDisabled(AFFINITY_ACCOUNT_B, "manual");
    await serve("first disable");
    await serve("first disable, second request");
    assert.equal(
      disabledLogs.length,
      1,
      "first disable: one visible line across two requests",
    );
    assert.ok(
      disabledLogs[0]?.includes("reason=manual"),
      "first disable: the line must name why the account is disabled",
    );

    await tokenStore.markEnabled(AFFINITY_ACCOUNT_B);
    await serve("re-enabled");
    await tokenStore.markDisabled(AFFINITY_ACCOUNT_B, "manual");
    await serve("second disable");
    assert.equal(
      disabledLogs.length,
      2,
      "second disable: a new disable after re-enabling must log again",
    );
    console.log("PASS a disabled account is logged once per disable");
  } finally {
    console.log = originalConsoleLog;
    await tokenStore.markEnabled(AFFINITY_ACCOUNT_B);
  }
}
try {
  const { app } = await createProxyStartApp({
    runtimeConfigStore,
    neurolink: fixtureNeurolink,
    modelRouter: undefined,
    strategy: "fill-first",
    passthrough: false,
    port: 0,
    host: "127.0.0.1",
    proxyConfig: config,
    primaryAccountKey: undefined,
    accountAllowlist: new Set(["codex:fixture@example.test"]),
  });
  for (const scenario of ["policy", "empty", "truncated"] as const) {
    received.length = 0;
    upstreamCalls = 0;
    const usage = {
      input_tokens: 101,
      input_tokens_details: { cached_tokens: 41 },
      output_tokens: 13,
      output_tokens_details: { reasoning_tokens: 11 },
    };
    wire =
      scenario === "policy"
        ? sse("response.failed", {
            response: {
              model: "gpt-5.6-terra",
              status: "failed",
              error: {
                code: "cyber_policy",
                message: "Fixture provider policy denied this request",
              },
            },
          })
        : scenario === "empty"
          ? sse("response.completed", {
              response: {
                model: "gpt-5.6-terra",
                status: "completed",
                output: [],
                usage,
              },
            })
          : sse("response.output_text.delta", {
              delta: "fixture text. ".repeat(100000),
            }) +
            sse("response.completed", {
              response: { model: "gpt-5.6-terra", status: "completed", usage },
            });
    const response = await app.request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        stream: true,
        max_tokens: 128,
        messages: [{ role: "user", content: "fixture" }],
      }),
    });
    const clientText = await response.text();
    const end = Date.now() + 3000;
    while (
      activity.getProxyActivitySnapshot().activeRequests &&
      Date.now() < end
    ) {
      await delay(5);
    }
    await logs.flushRequestLogs();
    await lifecycle.flushProxyLifecycleEvents();
    await otel.flushProxyOtelLogs();
    const finals = received
      .filter((x) => x.kind === "request_final")
      .map((x) => x.body);
    assert.equal(finals.length, 1, `${scenario}: one parent final`);
    const final = finals[0];
    assert.equal(
      upstreamCalls,
      1,
      `${scenario}: no replay onto the next configured model`,
    );
    if (scenario === "policy") {
      assert.equal(final.responseStatus, 403);
      assert.equal(final.errorCode, "cyber_policy");
      assert.equal(final.retryable, false);
      assert.equal(final.model, "gpt-5.6-terra");
      assert.equal(final.accountType, "codex-oauth");
      assert.match(clientText, /cyber_policy|policy denied/);
    } else if (scenario === "empty") {
      assert.equal(final.responseStatus, 502);
      assert.equal(final.errorCode, "empty_response");
      assert.equal(final.inputTokens, 60);
      assert.equal(final.cacheReadTokens, 41);
      assert.equal(final.outputTokens, 13);
      assert.equal(final.reasoningTokens, 11);
    } else {
      assert.equal(final.responseStatus, 200);
      assert.ok(Buffer.byteLength(clientText) > 1024 * 1024);
      const index = received.find(
        (x) =>
          x.kind === "body_capture_index" &&
          x.body.requestId === final.requestId &&
          x.body.phase === "client_response",
      );
      assert.ok(index, "parent client response capture exists");
      assert.equal(index.body.bodyTruncated, true);
    }
    console.log(
      `PASS parent ${scenario}: status=${final.responseStatus}, upstreamCalls=${upstreamCalls}`,
    );
  }
  for (const mixed of [false, true]) {
    const metricsBefore = await metricTotals();
    const fallbackChain = [
      { provider: "codex", model: "gpt-5.6-terra", reasoningEffort: "low" },
      ...(mixed ? [{ provider: "openai", model: "gpt-4o" }] : []),
    ];
    writeFileSync(configPath, JSON.stringify({ routing: { fallbackChain } }));
    await runtimeConfigStore.reload();
    received.length = 0;
    upstreamCalls = 0;
    sdkCalls = 0;
    wire = sse("response.failed", {
      response: {
        model: "gpt-5.6-terra",
        status: "failed",
        error: {
          code: "fixture_codex_retryable",
          message: "Fixture Codex attempt failed after observed usage",
          retryable: true,
        },
        usage: {
          input_tokens: 101,
          input_tokens_details: { cached_tokens: 41 },
          output_tokens: 13,
          output_tokens_details: { reasoning_tokens: 11 },
        },
      },
    });
    const response = await app.request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        stream: false,
        max_tokens: 128,
        messages: [{ role: "user", content: "mixed attribution fixture" }],
      }),
    });
    const body = await response.json();
    const end = Date.now() + 3000;
    while (
      activity.getProxyActivitySnapshot().activeRequests &&
      Date.now() < end
    ) {
      await delay(5);
    }
    await logs.flushRequestLogs();
    await lifecycle.flushProxyLifecycleEvents();
    await otel.flushProxyOtelLogs();
    await tracerProvider.forceFlush();
    const finals = received
      .filter((row) => row.kind === "request_final")
      .map((row) => row.body);
    assert.equal(
      finals.length,
      1,
      "one client final across the fallback chain",
    );
    const final = finals[0];
    const parentSpans = spanExporter
      .getFinishedSpans()
      .filter(
        (span) =>
          span.name === "proxy.request" &&
          span.attributes["proxy.request_id"] === final.requestId,
      );
    assert.equal(
      parentSpans.length,
      1,
      "exactly one finished parent request span",
    );
    const parentSpan = parentSpans[0];
    assert.equal(upstreamCalls, 1, "Codex attempt was replayed");
    assert.equal(sdkCalls, mixed ? 1 : 0);
    if (mixed) {
      assert.equal(response.status, 503);
      assert.equal(body.error.code, "sdk_fixture_failure");
      assert.equal(final.responseStatus, 503);
      assert.equal(final.errorCode, "sdk_fixture_failure");
      assert.equal(final.model, "gpt-4o", "final retained a prior Codex model");
      assert.equal(final.requestedModel, "claude-sonnet-5");
      assert.equal(final.provider, "openai");
      assert.equal(
        final.account,
        "unknown",
        "final retained a prior Codex account",
      );
      assert.equal(final.accountType, "translation");
      assert.equal(final.accountIdentityStatus, "unavailable");
      assert.equal(parentSpan.attributes["proxy.response.model"], "gpt-4o");
      assert.equal(parentSpan.attributes["proxy.actual_provider"], "openai");
      assert.equal(parentSpan.attributes["proxy.account.served"], "unknown");
      assert.equal(
        parentSpan.attributes["proxy.account.served_type"],
        "translation",
      );
      assert.equal(parentSpan.attributes["ai.tokens.input"], undefined);
      assert.equal(
        parentSpan.attributes["proxy.usage.input_tokens"],
        undefined,
      );
      for (const field of [
        "inputTokens",
        "outputTokens",
        "cacheReadTokens",
        "reasoningTokens",
      ]) {
        assert.equal(
          final[field],
          undefined,
          `SDK final inherited prior Codex ${field}`,
        );
      }
      const usageAttempts = received
        .filter(
          (row) =>
            row.kind === "attempt" &&
            row.body.parentRequestId === final.requestId &&
            row.body.inputTokens !== undefined,
        )
        .map((row) => row.body);
      assert.equal(
        usageAttempts.length,
        1,
        "observed Codex usage must remain on exactly one child attempt",
      );
      const previous = usageAttempts[0];
      assert.equal(previous.requestId, `${final.requestId}:codex-fallback`);
      assert.equal(previous.model, "gpt-5.6-terra");
      assert.equal(previous.accountType, "codex-oauth");
      assert.equal(previous.responseStatus, 502);
      assert.equal(previous.inputTokens, 101);
      assert.equal(previous.cacheReadTokens, 41);
      assert.equal(previous.outputTokens, 13);
      assert.equal(previous.reasoningTokens, 11);
      assert.equal(previous.inputIncludesCachedTokens, true);
    } else {
      assert.equal(response.status, 502);
      assert.equal(body.error.code, "fixture_codex_retryable");
      assert.equal(final.model, "gpt-5.6-terra");
      assert.equal(final.accountType, "codex-oauth");
      assert.equal(final.inputTokens, 60);
      assert.equal(final.cacheReadTokens, 41);
      assert.equal(final.outputTokens, 13);
      assert.equal(final.reasoningTokens, 11);
      assert.equal(
        parentSpan.attributes["proxy.response.model"],
        "gpt-5.6-terra",
      );
      assert.equal(parentSpan.attributes["ai.tokens.input"], 60);
      assert.equal(parentSpan.attributes["ai.tokens.cache_read"], 41);
    }
    const metricsAfter = await metricTotals();
    for (const [name, amount] of Object.entries({
      proxy_requests_total: 1,
      proxy_tokens_input: 60,
      proxy_tokens_cache_read: 41,
      proxy_tokens_output: 13,
      proxy_tokens_reasoning: 11,
    })) {
      assert.equal(
        (metricsAfter[name] ?? 0) - (metricsBefore[name] ?? 0),
        amount,
        `${mixed ? "mixed" : "Codex only"}: ${name} must have one accounting owner`,
      );
    }
    console.log(
      `PASS ${mixed ? "mixed Codex to SDK" : "Codex only"} terminal attribution`,
    );
  }
  await runSessionAffinityRouteCases(app);
  await runInStreamRateLimitRouteCases(app);
  await runDisabledAccountLogCases(app);
} finally {
  sessionAffinity.clear();
  logs.initRequestLogger(false);
  await otel.shutdownProxyOtelLogs();
  await tracerProvider.shutdown();
  await meterProvider.shutdown();
  trace.disable();
  metrics.disable();
  context.disable();
  propagation.disable();
  await __bodyCaptureWorkerTestHooks.reset();
  globalThis.fetch = originalFetch;
  ProviderHealthChecker.checkFallbackProviderAvailability =
    originalAvailability;
  await tokenStore.clearTokens("codex:fixture@example.test");
  await tokenStore.clearTokens(AFFINITY_ACCOUNT_A);
  await tokenStore.clearTokens(AFFINITY_ACCOUNT_B);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
}
