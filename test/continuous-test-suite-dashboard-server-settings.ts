#!/usr/bin/env tsx
/**
 * Continuous Test Suite: the operators' "Voice server" control panel,
 * `/api/dashboard/admin/server/*`, end to end.
 *
 * Drives the BUILT CLI (`node dist/cli/index.js serve --dashboard
 * --allow-unauthenticated`) on a loopback port and signs in through the
 * loopback-only dev-login (`op@example.com` is the operator, `bob@example.com`
 * is not). Two loopback stand-ins in this process take the providers' places:
 *   - an OpenAI-compatible STT endpoint (`NEUROLINK_STT_ENDPOINTS` names it
 *     `stand`, the default engine) answering `/audio/transcriptions` with a
 *     fixed sentence and `/models` with its model;
 *   - an OpenAI-compatible chat endpoint (`OPENAI_COMPATIBLE_*`) that stands
 *     in for the correction writer: it lists `rewrite-a` and `rewrite-b` and
 *     answers every completion with the sentence capitalised, recording the
 *     model each request named.
 *
 * Covered: 401 anonymous and 403 non-operator on every route, the CSRF 403;
 * the second pass switched off (a transcription runs no rewrite step and
 * the writer receives nothing) and on with another model (the next call names
 * it); reset back to the boot value; invalid values refused and nothing
 * changed; restart-class values held back as "restart required"; no response
 * ever carries a secret's value; the audit log names the operator; overrides
 * survive a stop and start on the same database; and `POST restart` under a
 * supervisor exits with code 75.
 *
 * Assertion messages describe the mismatch and never quote a payload (the
 * `isExpectedProviderError` trap); the suite is `offline`.
 *
 * Run: pnpm run build && pnpm run test:dashboard
 */

import "./helpers/credentialFreeEnv.js";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

import {
  call,
  dataOf,
  errorCodeOf,
  itemsOf,
  startDashboardServer,
  writeSpaStandIn,
  type DashboardServer,
  type Reply,
} from "./helpers/dashboardSuiteShared.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import { assert, defineSuite, tempDir } from "./helpers/harness.js";

assertDistFresh({ entrypoints: ["dist/index.js", "dist/cli/index.js"] });
process.env.NEUROLINK_SKIP_MCP = "true";

const OPERATOR = "op@example.com";
const MEMBER = "bob@example.com";
const ENGINE_TEXT = "first deploy the dashboard then check the logs";
const WRITER_TEXT = "First deploy the dashboard, then check the logs.";
/** Fake secrets: the suite asserts they never appear in any response. */
const FAKE_TYPESAFE_KEY = `ts-suite-secret-${randomBytes(8).toString("hex")}`;
const FAKE_LANGFUSE_SECRET = `lf-suite-secret-${randomBytes(8).toString("hex")}`;
const FAKE_OTLP_HEADERS = `Authorization=Basic%20${randomBytes(8).toString("hex")}`;
const WRITER_KEY = `writer-suite-key-${randomBytes(8).toString("hex")}`;
const SECRETS = [
  FAKE_TYPESAFE_KEY,
  FAKE_LANGFUSE_SECRET,
  FAKE_OTLP_HEADERS,
  WRITER_KEY,
];
const SETTINGS = "/api/dashboard/admin/server/settings";
const REWRITE_PROVIDER = "NEUROLINK_STT_REWRITE_PROVIDER";
const REWRITE_MODEL = "NEUROLINK_STT_REWRITE_MODEL";
/** A one-second silent 16 kHz mono WAV. */
const ONE_SECOND_WAV = (() => {
  const samples = 16000;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16000, 24);
  buffer.writeUInt32LE(32000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(samples * 2, 40);
  // Faint hiss, not zeros: an all-zero recording never reaches the engine.
  for (let i = 0; i < samples; i++) {
    buffer.writeInt16LE(i % 2 === 0 ? 2 : -2, 44 + i * 2);
  }
  return buffer;
})();

const { test, runSuite } = defineSuite("Dashboard voice-server settings", {
  offline: true,
  perTestTimeoutMs: 90_000,
});

// ---------------------------------------------------------------------------
// Loopback stand-ins
// ---------------------------------------------------------------------------

type StandIn = { baseURL: string; close: () => Promise<void> };
type WriterStandIn = StandIn & { models: string[] };

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return `http://127.0.0.1:${port}/v1`;
}

function closer(server: Server): () => Promise<void> {
  return () =>
    new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    });
}

async function startSttStandIn(): Promise<StandIn> {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "stand-stt" }] }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          text: ENGINE_TEXT,
          language: "en",
          duration: 1,
          segments: [],
        }),
      );
    });
  });
  const baseURL = await listen(server);
  return { baseURL, close: closer(server) };
}

async function startWriterStandIn(): Promise<WriterStandIn> {
  const models: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method === "GET" && (req.url ?? "").endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "rewrite-a" }, { id: "rewrite-b" }],
          }),
        );
        return;
      }
      let body: { model?: unknown; stream?: unknown };
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = {};
      }
      models.push(typeof body.model === "string" ? body.model : "");
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ id: "w", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: WRITER_TEXT }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ id: "w", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "w",
          object: "chat.completion",
          created: 0,
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: WRITER_TEXT },
              finish_reason: "stop",
            },
          ],
          usage,
        }),
      );
    });
  });
  const baseURL = await listen(server);
  return { baseURL, models, close: closer(server) };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let server: DashboardServer;
const transcript: string[] = [];

/** Every response body this suite received, to look for secrets in at the end. */
async function record(reply: Promise<Reply>): Promise<Reply> {
  const resolved = await reply;
  transcript.push(resolved.text);
  return resolved;
}

async function devLogin(email: string): Promise<string> {
  const reply = await call(
    server,
    "GET",
    `/api/auth/dev-login?email=${encodeURIComponent(email)}`,
  );
  const line = reply.setCookies.find((cookie) =>
    cookie.startsWith("nl_dash_session="),
  );
  assert(
    reply.status === 302 && line !== undefined,
    `dev-login answered ${reply.status} without a session cookie`,
  );
  return (line ?? "").split(";")[0];
}

type Setting = {
  key: string;
  value: string | null;
  set: boolean;
  source: string;
  class: string;
  serverDefault: string | null;
  pending?: string | null;
  restartRequired: boolean;
  editable: boolean;
  lastChange?: { by: string; at: string };
};

function settingsOf(reply: Reply): Setting[] {
  const list = dataOf(reply).settings;
  return Array.isArray(list) ? (list as Setting[]) : [];
}

function settingOf(reply: Reply, key: string): Setting | undefined {
  return settingsOf(reply).find((setting) => setting.key === key);
}

async function getSettings(cookie: string): Promise<Reply> {
  const reply = await record(call(server, "GET", SETTINGS, { cookie }));
  assert(reply.status === 200, `GET settings answered ${reply.status}`);
  return reply;
}

function put(
  cookie: string,
  key: string,
  body: Record<string, unknown>,
): Promise<Reply> {
  return record(
    call(server, "PUT", `${SETTINGS}/${encodeURIComponent(key)}`, {
      cookie,
      origin: server.origin,
      body,
    }),
  );
}

function reset(cookie: string, key: string): Promise<Reply> {
  return record(
    call(server, "DELETE", `${SETTINGS}/${encodeURIComponent(key)}`, {
      cookie,
      origin: server.origin,
    }),
  );
}

/** One transcription through the server, asking for a rewrite on the server's writer. */
async function transcribe(cookie: string): Promise<string[]> {
  const reply = await record(
    call(server, "POST", "/api/agent/transcribe", {
      cookie,
      origin: server.origin,
      body: {
        audio: ONE_SECOND_WAV.toString("base64"),
        format: "wav",
        correction: {
          rewrite: { mode: "always", timeoutMs: 8000 },
          guard: "none",
        },
      },
    }),
  );
  assert(
    reply.status === 200,
    `the transcription answered ${reply.status}, expected 200`,
  );
  const steps = dataOf(reply).steps;
  return Array.isArray(steps) ? steps.map(String) : [];
}

// ---------------------------------------------------------------------------
// The suite
// ---------------------------------------------------------------------------

await runSuite(async () => {
  const spaDir = tempDir("neurolink-dashboard-settings-spa-");
  writeSpaStandIn(spaDir);
  const dbDir = join(tempDir("neurolink-dashboard-settings-db-"), "pglite");
  const stt = await startSttStandIn();
  const writer = await startWriterStandIn();
  const env: NodeJS.ProcessEnv = {
    NEUROLINK_DASHBOARD_GOOGLE_CLIENT_ID: "",
    NEUROLINK_DASHBOARD_GOOGLE_CLIENT_SECRET: "",
    NEUROLINK_DASHBOARD_SECRET: randomBytes(48).toString("base64"),
    NEUROLINK_DASHBOARD_OPERATORS: OPERATOR,
    OPENAI_COMPATIBLE_API_KEY: WRITER_KEY,
    OPENAI_COMPATIBLE_BASE_URL: writer.baseURL,
    OPENAI_COMPATIBLE_MODEL: "rewrite-a",
    NEUROLINK_STT_ENDPOINTS: JSON.stringify({
      stand: { baseURL: stt.baseURL, model: "stand-stt", timeoutMs: 5000 },
    }),
    NEUROLINK_STT_PROVIDER: "stand",
    NEUROLINK_STT_REWRITE_PROVIDER: "openai-compatible",
    NEUROLINK_STT_REWRITE_MODEL: "rewrite-a",
    // Read-only secrets: shown as "set" and never by value.
    TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY,
    TYPESAFE_BASE_URL: "http://127.0.0.1:9",
    NEUROLINK_STT_EVAL_LANGFUSE_SECRET_KEY: FAKE_LANGFUSE_SECRET,
    NEUROLINK_TELEMETRY_OTLP_HEADERS: FAKE_OTLP_HEADERS,
    INVOCATION_ID: "",
  };
  const start = async (
    extra: NodeJS.ProcessEnv = {},
    port?: number,
  ): Promise<DashboardServer> =>
    startDashboardServer({
      issuer: "http://127.0.0.1:9",
      spaDir,
      dbDir,
      env: { ...env, ...extra },
      args: ["--allow-unauthenticated"],
      ...(port ? { port } : {}),
    });
  server = await start();
  try {
    let op = await devLogin(OPERATOR);
    let member = await devLogin(MEMBER);
    const signInAgain = async (): Promise<void> => {
      op = await devLogin(OPERATOR);
      member = await devLogin(MEMBER);
    };
    const routes: Array<[string, string, unknown?]> = [
      ["GET", SETTINGS],
      ["PUT", `${SETTINGS}/${REWRITE_PROVIDER}`, { value: "none" }],
      ["DELETE", `${SETTINGS}/${REWRITE_PROVIDER}`],
      ["GET", "/api/dashboard/admin/server/audit"],
      ["GET", "/api/dashboard/admin/server/status"],
      ["POST", "/api/dashboard/admin/server/correction/test", {}],
      ["POST", "/api/dashboard/admin/server/restart", { confirm: true }],
    ];

    await test("every route answers 401 anonymous and 403 to a person who is not an operator", async () => {
      for (const [method, path, body] of routes) {
        const anonymous = await record(
          call(server, method, path, {
            origin: server.origin,
            ...(body !== undefined ? { body } : {}),
          }),
        );
        assert(
          anonymous.status === 401,
          `an anonymous ${method} on a server-settings route answered ${anonymous.status}, expected 401`,
        );
        const forbidden = await record(
          call(server, method, path, {
            cookie: member,
            origin: server.origin,
            ...(body !== undefined ? { body } : {}),
          }),
        );
        assert(
          forbidden.status === 403 &&
            errorCodeOf(forbidden) === "DASHBOARD_FORBIDDEN",
          `a non-operator's ${method} on a server-settings route answered ${forbidden.status}, expected 403 DASHBOARD_FORBIDDEN`,
        );
      }
      const crossSite = await record(
        call(server, "PUT", `${SETTINGS}/${REWRITE_PROVIDER}`, {
          cookie: op,
          origin: "https://evil.example",
          body: { value: "none" },
        }),
      );
      assert(
        crossSite.status === 403 && errorCodeOf(crossSite) === "DASHBOARD_CSRF",
        `a cross-site change answered ${crossSite.status}, expected 403 DASHBOARD_CSRF`,
      );
      const after = await getSettings(op);
      assert(
        settingOf(after, REWRITE_PROVIDER)?.source === "env",
        "a refused change altered the setting",
      );
    });

    await test("the settings list shows each value with its source and class, and secrets only as set", async () => {
      const reply = await getSettings(op);
      const provider = settingOf(reply, REWRITE_PROVIDER);
      assert(
        provider?.value === "openai-compatible" &&
          provider.source === "env" &&
          provider.class === "live" &&
          provider.serverDefault === "openai-compatible",
        "the rewrite provider does not show its boot value from the environment as a live setting",
      );
      const engines = settingOf(reply, "NEUROLINK_STT_ENDPOINTS");
      assert(
        engines?.class === "restart" && engines.editable,
        "the endpoints are not a restart-class, editable setting",
      );
      for (const key of [
        "TYPESAFE_API_KEY",
        "NEUROLINK_STT_EVAL_LANGFUSE_SECRET_KEY",
        "NEUROLINK_TELEMETRY_OTLP_HEADERS",
      ]) {
        const secret = settingOf(reply, key);
        assert(
          secret?.class === "read-only" &&
            secret.set === true &&
            secret.value === null &&
            secret.serverDefault === null &&
            !secret.editable,
          `the read-only ${key} is not reported as set-only`,
        );
      }
      const editSecret = await put(op, "TYPESAFE_API_KEY", { value: "x" });
      assert(
        editSecret.status === 400,
        `changing a secret answered ${editSecret.status}, expected 400`,
      );
    });

    await test("the second pass on its boot model: a transcription rewrites on rewrite-a", async () => {
      const before = writer.models.length;
      const steps = await transcribe(op);
      assert(
        steps.some((step) => step.startsWith("rewrite")),
        "no rewrite step ran with the second pass on",
      );
      assert(
        writer.models.slice(before).includes("rewrite-a"),
        "the writer was not asked with the boot model",
      );
    });

    await test("second pass off: the next transcription runs no rewrite and the writer hears nothing", async () => {
      const off = await put(op, REWRITE_PROVIDER, { value: "none" });
      assert(off.status === 200, `turning writing off answered ${off.status}`);
      const setting = settingOf(off, REWRITE_PROVIDER);
      assert(
        setting?.value === "none" &&
          setting.source === "override" &&
          setting.lastChange?.by === OPERATOR,
        "the switch did not report the override and who set it",
      );
      const before = writer.models.length;
      const steps = await transcribe(op);
      assert(
        !steps.some((step) => /^(rewrite|compose)/.test(step)),
        "a rewrite step ran although the second pass is off",
      );
      assert(
        writer.models.length === before,
        "the writer received a request although the second pass is off",
      );
      const test1 = await record(
        call(server, "POST", "/api/dashboard/admin/server/correction/test", {
          cookie: op,
          origin: server.origin,
          body: {},
        }),
      );
      assert(
        test1.status === 400,
        `testing the writer while it is off answered ${test1.status}, expected 400`,
      );
    });

    await test("second pass on with another model: the next transcription uses that model", async () => {
      const on = await put(op, REWRITE_PROVIDER, {
        value: "openai-compatible",
        model: "rewrite-b",
      });
      assert(on.status === 200, `turning writing on answered ${on.status}`);
      assert(
        settingOf(on, REWRITE_MODEL)?.value === "rewrite-b",
        "the model did not change with the provider",
      );
      const before = writer.models.length;
      const steps = await transcribe(op);
      assert(
        steps.some((step) => step.startsWith("rewrite")),
        "no rewrite step ran after turning the second pass back on",
      );
      const asked = writer.models.slice(before);
      assert(
        asked.length > 0 && asked.every((model) => model === "rewrite-b"),
        "the writer was not asked with the operator's model",
      );
    });

    await test("the writer test runs one sample rewrite and reports its latency", async () => {
      const reply = await record(
        call(server, "POST", "/api/dashboard/admin/server/correction/test", {
          cookie: op,
          origin: server.origin,
          body: { text: ENGINE_TEXT },
        }),
      );
      const data = dataOf(reply);
      assert(
        reply.status === 200 &&
          data.status === "ok" &&
          data.output === WRITER_TEXT &&
          data.provider === "openai-compatible" &&
          typeof data.latencyMs === "number",
        `the writer test answered ${reply.status} without an ok rewrite and a latency`,
      );
    });

    await test("invalid values are refused and change nothing", async () => {
      const cases: Array<[string, Record<string, unknown>]> = [
        [REWRITE_MODEL, { value: "rewrite-zzz" }],
        [REWRITE_MODEL, { value: "bad model id <script>" }],
        [REWRITE_PROVIDER, { value: "no-such-provider" }],
        [REWRITE_PROVIDER, { value: "openai-compatible", model: "missing" }],
        ["NEUROLINK_STT_PROVIDER", { value: "no-such-engine" }],
        ["NEUROLINK_STT_FALLBACK_PROVIDER", { value: "deepgram" }],
        ["NEUROLINK_STT_VAD", { value: "loud" }],
        ["NEUROLINK_STT_CORRECT_WHOLE", { value: "maybe" }],
        ["NEUROLINK_STT_EVENTS_RATE_LIMIT", { value: "0" }],
        ["NEUROLINK_TELEMETRY_RATE_LIMIT", { value: "12.5" }],
        ["NEUROLINK_DASHBOARD_DAILY_BUDGET_USD", { value: "-1" }],
        ["NEUROLINK_STT_ENDPOINTS", { value: "{not json" }],
        [
          "NEUROLINK_STT_ENDPOINTS",
          {
            value: JSON.stringify({
              x: { baseURL: "http://127.0.0.1:1/v1", apiKey: "k" },
            }),
          },
        ],
        [
          "NEUROLINK_STT_ENDPOINTS",
          { value: JSON.stringify({ x: { baseURL: "ftp://h/v1" } }) },
        ],
        [REWRITE_PROVIDER, { value: 42 }],
      ];
      for (const [key, body] of cases) {
        const reply = await put(op, key, body);
        assert(
          reply.status === 400 && errorCodeOf(reply) === "DASHBOARD_VALIDATION",
          `an invalid ${key} answered ${reply.status}, expected 400 DASHBOARD_VALIDATION`,
        );
      }
      const unknown = await put(op, "PATH", { value: "/tmp" });
      assert(
        unknown.status === 404,
        `a key outside the allowlist answered ${unknown.status}, expected 404`,
      );
      const after = await getSettings(op);
      assert(
        settingOf(after, REWRITE_MODEL)?.value === "rewrite-b" &&
          settingOf(after, "NEUROLINK_STT_PROVIDER")?.value === "stand" &&
          settingOf(after, "NEUROLINK_STT_VAD")?.source === "default",
        "a refused value changed a setting",
      );
    });

    await test("reset restores the value the server started with", async () => {
      const first = await reset(op, REWRITE_PROVIDER);
      assert(first.status === 200, `reset answered ${first.status}`);
      const second = await reset(op, REWRITE_MODEL);
      const provider = settingOf(second, REWRITE_PROVIDER);
      const model = settingOf(second, REWRITE_MODEL);
      assert(
        provider?.value === "openai-compatible" &&
          provider.source === "env" &&
          model?.value === "rewrite-a" &&
          model.source === "env",
        "reset did not bring back the boot values from the environment",
      );
      const before = writer.models.length;
      await transcribe(op);
      assert(
        writer.models.slice(before).includes("rewrite-a"),
        "after reset the writer was not asked with the boot model",
      );
    });

    await test("a restart-class change is held back and flagged; restart is refused without a supervisor", async () => {
      const eval1 = await put(op, "NEUROLINK_STT_EVAL_ENABLED", {
        value: "on",
      });
      assert(
        eval1.status === 200,
        `saving eval collection answered ${eval1.status}`,
      );
      const setting = settingOf(eval1, "NEUROLINK_STT_EVAL_ENABLED");
      assert(
        !setting?.value &&
          setting?.pending === "1" &&
          setting?.restartRequired === true &&
          dataOf(eval1).restartRequired === true,
        "a restart-class change was applied to the running process or not flagged",
      );
      const restart = await record(
        call(server, "POST", "/api/dashboard/admin/server/restart", {
          cookie: op,
          origin: server.origin,
          body: { confirm: true },
        }),
      );
      assert(
        restart.status === 400 && server.exitCode() === undefined,
        `restart without a supervisor answered ${restart.status}, expected a 400 and a running server`,
      );
      const budget = await put(op, "NEUROLINK_DASHBOARD_DAILY_BUDGET_USD", {
        value: "2.5",
      });
      assert(
        budget.status === 200,
        `setting the budget answered ${budget.status}`,
      );
      const me = await record(
        call(server, "GET", "/api/auth/me", { cookie: member }),
      );
      const status = dataOf(me).budget as
        | { dailyLimitUsd?: unknown }
        | undefined;
      assert(
        status?.dailyLimitUsd === 2.5,
        "the default budget did not apply to a person at once",
      );
      const on = await put(op, REWRITE_MODEL, { value: "rewrite-b" });
      assert(on.status === 200, `setting the model answered ${on.status}`);
    });

    await test("the audit log records each change with the operator's email", async () => {
      const reply = await record(
        call(server, "GET", "/api/dashboard/admin/server/audit?limit=50", {
          cookie: op,
        }),
      );
      const items = itemsOf(reply);
      assert(
        reply.status === 200 && items.length >= 7,
        "the audit log is short",
      );
      assert(
        items.every((item) => item.by === OPERATOR),
        "an audit row does not name the operator",
      );
      const off = items.find(
        (item) => item.key === REWRITE_PROVIDER && item.newValue === "none",
      );
      assert(
        off?.action === "set" && off.oldValue === "openai-compatible",
        "the switch-off is not in the log with its old and new value",
      );
      const resetRow = items.find(
        (item) => item.key === REWRITE_PROVIDER && item.action === "reset",
      );
      assert(
        resetRow?.newValue === "openai-compatible",
        "the reset is not in the log with the restored value",
      );
      const page = await record(
        call(server, "GET", "/api/dashboard/admin/server/audit?limit=2", {
          cookie: op,
        }),
      );
      const cursor = dataOf(page).nextCursor;
      assert(
        itemsOf(page).length === 2 && typeof cursor === "string",
        "the audit log does not page",
      );
      const next = await record(
        call(
          server,
          "GET",
          `/api/dashboard/admin/server/audit?limit=2&cursor=${encodeURIComponent(String(cursor))}`,
          { cookie: op },
        ),
      );
      const firstIds = itemsOf(page).map((item) => item.id);
      assert(
        itemsOf(next).length > 0 &&
          itemsOf(next).every((item) => !firstIds.includes(item.id)),
        "the second audit page repeats the first",
      );
    });

    await test("status reports engine health, the default engine, the decision provider and the writer", async () => {
      const reply = await record(
        call(server, "GET", "/api/dashboard/admin/server/status", {
          cookie: op,
        }),
      );
      const data = dataOf(reply);
      const engines = Array.isArray(data.engines)
        ? (data.engines as Array<Record<string, unknown>>)
        : [];
      const stand = engines.find((engine) => engine.name === "stand");
      assert(
        reply.status === 200 &&
          data.defaultEngine === "stand" &&
          stand?.ok === true &&
          stand.modelListed === true &&
          typeof stand.latencyMs === "number",
        "the status does not show the stand-in engine healthy as the default",
      );
      const decision = data.decision as Record<string, unknown> | undefined;
      const writerStatus = data.writer as Record<string, unknown> | undefined;
      assert(
        decision?.provider === "typesafe" &&
          writerStatus?.enabled === true &&
          writerStatus.model === "rewrite-b",
        "the status does not name the decision provider and the running writer",
      );
    });

    await test("overrides survive a stop and start on the same database", async () => {
      const port = server.port;
      await server.stop();
      server = await start({}, port);
      await signInAgain();
      const reply = await getSettings(op);
      const model = settingOf(reply, REWRITE_MODEL);
      const evalSetting = settingOf(reply, "NEUROLINK_STT_EVAL_ENABLED");
      const budget = settingOf(reply, "NEUROLINK_DASHBOARD_DAILY_BUDGET_USD");
      assert(
        model?.value === "rewrite-b" &&
          model.source === "override" &&
          model.serverDefault === "rewrite-a",
        "the model override did not survive the restart",
      );
      assert(
        evalSetting?.value === "1" &&
          evalSetting.source === "override" &&
          !evalSetting.restartRequired,
        "the restart-class override was not applied at boot",
      );
      assert(
        budget?.value === "2.5" && dataOf(reply).restartRequired === false,
        "the budget override did not survive, or a restart is still flagged",
      );
      const me = await record(
        call(server, "GET", "/api/auth/me", { cookie: member }),
      );
      const status = dataOf(me).budget as
        | { dailyLimitUsd?: unknown }
        | undefined;
      assert(
        status?.dailyLimitUsd === 2.5,
        "the budget override is not in force after boot",
      );
      const before = writer.models.length;
      await transcribe(op);
      assert(
        writer.models.slice(before).includes("rewrite-b"),
        "after the restart the writer was not asked with the override model",
      );
    });

    await test("POST restart under a supervisor answers, then exits with code 75", async () => {
      const port = server.port;
      await server.stop();
      server = await start({ INVOCATION_ID: "suite-supervisor" }, port);
      await signInAgain();
      const listed = await getSettings(op);
      assert(
        (dataOf(listed).restart as { supported?: unknown } | undefined)
          ?.supported === true,
        "the server under a supervisor does not report that it can restart",
      );
      const unconfirmed = await record(
        call(server, "POST", "/api/dashboard/admin/server/restart", {
          cookie: op,
          origin: server.origin,
          body: {},
        }),
      );
      assert(
        unconfirmed.status === 400 && server.exitCode() === undefined,
        `an unconfirmed restart answered ${unconfirmed.status}, expected 400`,
      );
      const reply = await record(
        call(server, "POST", "/api/dashboard/admin/server/restart", {
          cookie: op,
          origin: server.origin,
          body: { confirm: true },
        }),
      );
      const data = dataOf(reply);
      assert(
        reply.status === 200 && data.restarting === true,
        `restart answered ${reply.status}, expected 200 restarting`,
      );
      const code = await server.waitForExit(15_000);
      assert(
        code === 75,
        `the server exited with ${String(code)}, expected 75`,
      );
      server = await start({}, port);
      await signInAgain();
      const audit = await record(
        call(server, "GET", "/api/dashboard/admin/server/audit?limit=5", {
          cookie: op,
        }),
      );
      assert(
        itemsOf(audit).some(
          (item) => item.action === "restart" && item.by === OPERATOR,
        ),
        "the restart is not in the audit log",
      );
    });

    await test("no response carried a secret's value", async () => {
      assert(transcript.length > 30, "too few responses were recorded");
      const leaked = SECRETS.filter((secret) =>
        transcript.some((body) => body.includes(secret)),
      ).length;
      assert(leaked === 0, `${leaked} secret value(s) appeared in a response`);
    });
  } finally {
    await server.stop();
    await stt.close();
    await writer.close();
    if (process.env.NEUROLINK_DASHBOARD_SUITE_VERBOSE === "1") {
      console.log(server.output());
    }
  }
});
