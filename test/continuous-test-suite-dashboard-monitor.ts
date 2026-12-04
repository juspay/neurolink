#!/usr/bin/env tsx
/**
 * Continuous Test Suite: the monitor's summary (`GET /api/monitor/summary`)
 * on the dashboard server, end to end against the BUILT CLI. People sign in
 * through a loopback OpenID Connect stand-in and post app events with real
 * app tokens; a loopback stand-in plays the Claude proxy and two STT
 * endpoints (one up, one refusing), so the dependency probes read real HTTP.
 *
 * What is covered: the monitor token reads the summary from the LAN, and is
 * answered 404 when the request carries Cloudflare's tunnel headers; it opens
 * no other route (403), but is admitted to the canary transcription route;
 * an operator's session reads the summary, anyone else gets 404 and an
 * anonymous caller 401; app events show up as window counts, lost dictations,
 * latency percentiles, per-version rows and named incidents with a person's
 * label and no dictated text; a body refused before routing counts as a 413
 * and a route's own refusal as a 4xx; the probes report the proxy, the writing
 * model's one-word call (with the configured key) and each STT endpoint; and
 * a malformed token hash stops the server at start.
 *
 * Offline: assertion messages never quote a payload.
 *
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-dashboard-monitor.ts
 */

import "./helpers/credentialFreeEnv.js";
import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import WebSocket from "ws";

import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  assert,
  assertNotNull,
  defineSuite,
  tempDir,
} from "./helpers/harness.js";
import {
  appSignIn,
  browserSignIn,
  call,
  freePort,
  readRequestBody,
  startDashboardServer,
  startOidcStandIn,
  SUITE_PROFILES,
  writeSpaStandIn,
  type DashboardServer,
} from "./helpers/dashboardSuiteShared.js";

assertDistFresh({ entrypoints: ["dist/index.js", "dist/cli/index.js"] });
process.env.NEUROLINK_SKIP_MCP = "true";

const { test, runSuite } = defineSuite("Dashboard monitor summary", {
  offline: true,
  perTestTimeoutMs: 90_000,
});

const MONITOR_TOKEN = `nlmon_${randomBytes(24).toString("hex")}`;
const MONITOR_HASH = createHash("sha256").update(MONITOR_TOKEN).digest("hex");
const CLAUDE_KEY = "sk-suite-claude-key";
const DICTATED = "the quarterly numbers are confidential";

type StandIn = {
  origin: string;
  claudeKeys: string[];
  close: () => Promise<void>;
};

/** A loopback Claude proxy (`/health`, `/v1/messages`) and STT `/models`; `/down/*` refuses. */
async function startDependencyStandIn(): Promise<StandIn> {
  const port = await freePort();
  const claudeKeys: string[] = [];
  const server = createHttpServer(async (req, res) => {
    const path = req.url ?? "/";
    await readRequestBody(req);
    if (path === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ok"}');
    } else if (path === "/v1/messages" && req.method === "POST") {
      claudeKeys.push(String(req.headers["x-api-key"] ?? ""));
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"type":"message","content":[{"type":"text","text":"ok"}]}');
    } else if (path === "/up/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"data":[]}');
    } else {
      res.writeHead(503);
      res.end();
    }
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return {
    origin: `http://127.0.0.1:${port}`,
    claudeKeys,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

function eventsBody(
  installId: string,
  version: string,
  events: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    client: {
      name: "Vaani",
      version,
      os: "macOS 15.1",
      install_id: installId,
    },
    events,
  };
}

function event(
  id: string,
  type: string,
  data: Record<string, unknown>,
): Record<string, unknown> {
  return { id, ts: Date.now() / 1000 - 30, type, data };
}

type Summary = {
  generatedAt?: string;
  requests?: {
    windows?: Record<string, Record<string, number>>;
  };
  app?: {
    windows?: Record<
      string,
      {
        types?: Record<string, number>;
        lost?: number;
        usersLosing?: number;
        dictations?: number;
        notPasted?: number;
      }
    >;
    latency?: {
      releaseToTypedMs?: Record<string, { p50?: number | null; n?: number }>;
    };
    versions24h?: Array<{ version?: string; crashes?: number; lost?: number }>;
    incidents24h?: Array<{ type?: string; user?: string; detail?: string }>;
    memory?: Array<{ user?: string; footprintMb?: number }>;
  };
  auth?: { signIns24h?: number };
  dependencies?: {
    claudeProxy?: { ok?: boolean } | null;
    claudeCall?: { ok?: boolean } | null;
    stt?: Array<{ name?: string; ok?: boolean }>;
  };
};

let server: DashboardServer;

await runSuite(async () => {
  const oidc = await startOidcStandIn();
  const deps = await startDependencyStandIn();
  const spaDir = tempDir("neurolink-monitor-spa-");
  writeSpaStandIn(spaDir);
  server = await startDashboardServer({
    issuer: oidc.issuer,
    spaDir,
    dbDir: join(tempDir("neurolink-monitor-db-"), "pglite"),
    env: {
      NEUROLINK_DASHBOARD_OPERATORS: SUITE_PROFILES.alice.email,
      NEUROLINK_DASHBOARD_MONITOR_TOKEN_SHA256: MONITOR_HASH,
      NEUROLINK_STT_EVAL_ENABLED: "1",
      NEUROLINK_STT_EVAL_DIR: tempDir("neurolink-monitor-evals-"),
      ANTHROPIC_BASE_URL: deps.origin,
      ANTHROPIC_API_KEY: CLAUDE_KEY,
      NEUROLINK_STT_REWRITE_PROVIDER: "anthropic",
      NEUROLINK_STT_REWRITE_MODEL: "claude-haiku-4-5",
      NEUROLINK_STT_ENDPOINTS: JSON.stringify({
        upEngine: { baseURL: `${deps.origin}/up/v1`, model: "m" },
        upAlias: { baseURL: `${deps.origin}/up/v1`, model: "m2" },
        downEngine: { baseURL: `${deps.origin}/down/v1`, model: "m" },
      }),
    },
  });

  try {
    // Everything the summary should reflect happens before its first read:
    // the summary is cached for a minute.
    const bob = (await appSignIn(server, "bob")).tokens;
    const posted = await call(server, "POST", "/v1/evals/stt/events", {
      bearer: bob.access_token,
      body: eventsBody("install-bob", "9.1.0", [
        event("m1", "dictation.finished", {
          outcome: "pasted",
          chars: DICTATED.length,
          note: DICTATED,
          timing: {
            release_to_typed_ms: 1800,
            first_interim_ms: 600,
            server_steps_ms_max: { totalMs: 1200 },
          },
        }),
        event("m2", "dictation.finished", {
          outcome: "noPermission",
          timing: { release_to_typed_ms: 2600 },
        }),
        event("m3", "fallback.failed", {
          reason: "Couldn't reach the server",
          error: "502",
          note: DICTATED,
        }),
        event("m4", "error.unclean_exit", {
          previous_version: "9.0.0",
          previous_uptime_min: 12,
        }),
        event("m5", "app.health", { footprint_mb: 88 }),
      ]),
    });
    assert(
      posted.status === 200 &&
        (posted.json as { accepted?: number }).accepted === 5,
      `posting the app events answered ${posted.status} or accepted the wrong count`,
    );
    const invalid = await call(server, "POST", "/api/agent/transcribe", {
      bearer: bob.access_token,
      body: {},
    });
    assert(
      invalid.status === 400,
      `the empty transcription request answered ${invalid.status}, expected 400`,
    );
    const oversized = await call(server, "POST", "/api/agent/transcribe", {
      bearer: bob.access_token,
      raw: {
        body: new Uint8Array(11 * 1024 * 1024),
        contentType: "application/json",
      },
    });
    assert(
      oversized.status === 413,
      `the oversized JSON body answered ${oversized.status}, expected 413`,
    );

    let summary: Summary = {};

    await test("the monitor's token reads the summary from the LAN", async () => {
      const reply = await call(server, "GET", "/api/monitor/summary", {
        bearer: MONITOR_TOKEN,
      });
      assert(
        reply.status === 200,
        `the summary answered ${reply.status}, expected 200`,
      );
      assert(
        reply.headers.get("cache-control") === "no-store",
        "the summary is cacheable",
      );
      summary = reply.json as Summary;
      assert(
        typeof summary.generatedAt === "string",
        "the summary has no generatedAt",
      );
    });

    await test("app events become window counts, lost dictations and per-version rows", async () => {
      const window = summary.app?.windows?.["15m"];
      assertNotNull(window, "the summary has no 15m app window");
      assert(
        window.types?.["dictation.finished"] === 2,
        "the 15m window does not count the two finished dictations",
      );
      assert(window.lost === 1, "the failed fallback is not counted as lost");
      assert(
        window.usersLosing === 1,
        "the person losing a dictation is not counted",
      );
      assert(
        window.dictations === 3,
        "dictations are not finished + empty + lost",
      );
      assert(window.notPasted === 1, "the unpasted dictation is not counted");
      const version = summary.app?.versions24h?.find(
        (row) => row.version === "9.1.0",
      );
      assert(
        version?.crashes === 1 && version.lost === 1,
        "the version row does not carry the crash and the lost dictation",
      );
      const latency = summary.app?.latency?.releaseToTypedMs?.["1h"];
      assert(
        latency?.n === 2 && typeof latency.p50 === "number",
        "the release-to-typed percentiles did not read both dictations",
      );
      const memory = summary.app?.memory?.find((row) => row.user === "Bob");
      assert(memory?.footprintMb === 88, "the app's memory reading is missing");
    });

    await test("incidents name the person and the version, never dictated text", async () => {
      const incidents = summary.app?.incidents24h ?? [];
      const crash = incidents.find((row) => row.type === "error.unclean_exit");
      assert(
        crash?.user === "Bob",
        "the crash is not labelled with the person's first name",
      );
      const lost = incidents.find((row) => row.type === "fallback.failed");
      assert(
        lost?.detail?.includes("Couldn't reach the server") === true,
        "the failed fallback's reason is not in its detail",
      );
      const text = JSON.stringify(summary);
      assert(!text.includes(DICTATED), "the summary carries dictated text");
      assert(!text.includes(MONITOR_TOKEN), "the summary carries the token");
      assert(!text.includes(CLAUDE_KEY), "the summary carries the Claude key");
    });

    await test("refused bodies count as 413 and routed refusals as 4xx", async () => {
      const window = summary.requests?.windows?.["15m"];
      assertNotNull(window, "the summary has no 15m request window");
      assert(
        (window.rejected413 ?? 0) >= 1,
        "the body refused before routing is not counted as a 413",
      );
      assert((window.s4xx ?? 0) >= 2, "the 4xx answers are not counted");
    });

    await test("the probes read the proxy, the writing model and each STT endpoint", async () => {
      const dependencies = summary.dependencies;
      assertNotNull(dependencies, "the proxy probe is not ok");
      assert(
        dependencies?.claudeProxy?.ok === true,
        "the proxy probe is not ok",
      );
      assert(
        dependencies.claudeCall?.ok === true,
        "the Claude call probe is not ok",
      );
      assert(
        deps.claudeKeys.length === 1 && deps.claudeKeys[0] === CLAUDE_KEY,
        "the Claude call did not go once with the configured key",
      );
      const stt = dependencies.stt ?? [];
      assert(
        stt.length === 2,
        "the two STT engines on one base were not probed once",
      );
      assert(
        stt.some(
          (row) => row.ok === true && row.name?.includes("upEngine +1"),
        ) &&
          stt.some(
            (row) => row.ok === false && row.name?.includes("downEngine"),
          ),
        "the STT probes do not tell the up endpoint from the down one",
      );
    });

    await test("open live streams are counted fresh in the summary, so a deploy can wait for them", async () => {
      const read = async () =>
        (
          (
            await call(server, "GET", "/api/monitor/summary", {
              bearer: MONITOR_TOKEN,
            })
          ).json as {
            liveSockets?: { streams?: number; activeStreams?: number } | null;
          }
        ).liveSockets;
      assert(
        (await read())?.streams === 0,
        "no stream is open yet, but the summary counts one",
      );
      const socket = new WebSocket(
        `${server.origin.replace(/^http/, "ws")}/v1/audio/transcriptions/stream`,
        [],
        { headers: { authorization: `Bearer ${bob.access_token}` } },
      );
      await new Promise<void>((done, fail) => {
        socket.once("open", () => done());
        socket.once("error", fail);
        socket.once("unexpected-response", (_req, res) =>
          fail(new Error(`HTTP ${res.statusCode}`)),
        );
      });
      try {
        const idle = await read();
        assertNotNull(
          idle,
          "an open stream is not counted (the summary is cached, but the sockets must be read fresh)",
        );
        assert(
          idle?.streams === 1,
          "an open stream is not counted (the summary is cached, but the sockets must be read fresh)",
        );
        // Apps keep a stream connected between dictations: connected is not speaking.
        assert(
          idle.activeStreams === 0,
          "a stream that sent no audio counts as active",
        );
        socket.send(JSON.stringify({}));
        socket.send(Buffer.alloc(3200));
        let active: number | undefined;
        for (let i = 0; i < 40 && active !== 1; i += 1) {
          await new Promise((r) => setTimeout(r, 100));
          active = (await read())?.activeStreams;
        }
        assert(active === 1, "a stream taking audio is not counted as active");
      } finally {
        socket.close(1000);
      }
      let after: number | undefined;
      for (let i = 0; i < 40; i += 1) {
        after = (await read())?.streams;
        if (after === 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert(after === 0, "a closed stream is still counted");
    });

    await test("through the tunnel, the monitor's token is answered 404", async () => {
      const reply = await call(server, "GET", "/api/monitor/summary", {
        bearer: MONITOR_TOKEN,
        headers: { "cf-connecting-ip": "203.0.113.9", "cf-ray": "8f00-BOM" },
      });
      assert(
        reply.status === 404,
        `the tunnelled summary answered ${reply.status}, expected 404`,
      );
    });

    await test("the monitor's token opens nothing else", async () => {
      for (const [method, path] of [
        ["GET", "/api/dashboard/me"],
        ["GET", "/api/agent/transcribe/providers"],
        ["POST", "/api/agent/transcribe"],
        ["GET", "/v1/evals/stt/events"],
      ] as const) {
        const reply = await call(server, method, path, {
          bearer: MONITOR_TOKEN,
          ...(method === "POST" ? { body: {} } : {}),
        });
        assert(
          reply.status === 403,
          `${method} ${path} with the monitor's token answered ${reply.status}, expected 403`,
        );
      }
      const canary = await call(server, "POST", "/v1/audio/transcriptions", {
        bearer: MONITOR_TOKEN,
        raw: {
          body: new Uint8Array(4),
          contentType: "multipart/form-data; boundary=x",
        },
      });
      assert(
        canary.status !== 401 && canary.status !== 403,
        `the canary route refused the monitor's token (${canary.status})`,
      );
    });

    await test("an operator reads the summary; another person gets 404, nobody 401", async () => {
      const operator = await browserSignIn(server, "alice");
      assert(Boolean(operator.cookie), "the operator's sign-in set no cookie");
      const asOperator = await call(server, "GET", "/api/monitor/summary", {
        cookie: operator.cookie,
      });
      assert(
        asOperator.status === 200,
        `the operator's read answered ${asOperator.status}, expected 200`,
      );
      const asBob = await call(server, "GET", "/api/monitor/summary", {
        bearer: bob.access_token,
      });
      assert(
        asBob.status === 404,
        `a non-operator's read answered ${asBob.status}, expected 404`,
      );
      const anonymous = await call(server, "GET", "/api/monitor/summary");
      assert(
        anonymous.status === 401,
        `the anonymous read answered ${anonymous.status}, expected 401`,
      );
      const wrong = await call(server, "GET", "/api/monitor/summary", {
        bearer: `nlmon_${randomBytes(24).toString("hex")}`,
      });
      assert(
        wrong.status === 401,
        `a wrong token answered ${wrong.status}, expected 401`,
      );
    });
  } finally {
    await server.stop();
  }

  await test("a malformed token hash stops the server at start", async () => {
    let started: DashboardServer | undefined;
    let failure = "";
    try {
      started = await startDashboardServer({
        issuer: oidc.issuer,
        spaDir,
        dbDir: join(tempDir("neurolink-monitor-bad-"), "pglite"),
        env: { NEUROLINK_DASHBOARD_MONITOR_TOKEN_SHA256: "not-a-hash" },
      });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      await started?.stop();
    }
    assert(started === undefined, "the server started with a malformed hash");
    assert(
      failure.includes("NEUROLINK_DASHBOARD_MONITOR_TOKEN_SHA256"),
      "the start failure does not name the variable",
    );
  });

  await deps.close();
  await oidc.close();
});
