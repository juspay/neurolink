#!/usr/bin/env tsx
/**
 * Continuous Test Suite: the dashboard's Decide and Usage & traces
 * routes, end to end.
 *
 * Drives the BUILT CLI, `node dist/cli/index.js serve --dashboard
 * --allow-unauthenticated`, on a loopback port and signs in through the
 * loopback-only `GET /api/auth/dev-login`, so no identity provider stand-in is
 * needed. A loopback System One stand-in in this process takes Laya's place
 * (`LAYA_API_KEY` + `LAYA_BASE_URL`): it records every request it receives,
 * answers the wire's `noul` / `choice` / `score` questions deterministically,
 * and refuses a key when the state asks it to. Nothing here reaches the
 * network; every provider key is blanked before anything loads
 * (`credentialFreeEnv`), and the keys this suite sets are its own.
 *
 * Three server configurations, in turn:
 *   A. nothing configured — the provider roster, the "no provider" refusal,
 *      the empty traces list, and the 401s;
 *   B. Laya on the house key with a zero budget — the 402 before any request
 *      leaves, and the user's own key (with its base URL) bypassing the budget;
 *   C. Laya on the house key with a budget — the answers keyed by question
 *      name, the ledger charge, the user-scoped traces and their detail, every
 *      400, the 503 for a provider failure, and the trace filters.
 *
 * Assertion messages describe the mismatch and never quote a payload (the
 * `isExpectedProviderError` trap); the suite is `offline`, so a provider-shaped
 * message or a hang is a failure, never a skip.
 *
 * Run: pnpm run build && pnpm run test:dashboard
 */

import "./helpers/credentialFreeEnv.js";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
} from "node:http";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  assert,
  assertNotNull,
  defineSuite,
  delay,
  tempDir,
} from "./helpers/harness.js";

assertDistFresh({ entrypoints: ["dist/index.js", "dist/cli/index.js"] });

// The repo's tracked .mcp-config.json names a server started through `npx`;
// the server under test must not wait on it.
process.env.NEUROLINK_SKIP_MCP = "true";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SESSION_COOKIE = "nl_dash_session";
const START_TIMEOUT_MS = 90_000;
const HOUSE_LAYA_KEY = "house-laya-key-for-the-suite";
const OWN_LAYA_KEY = "alice-own-laya-key-for-the-suite";
/** A state carrying this token makes the stand-in answer 401, as a revoked key would. */
const REFUSE_KEY_TOKEN = "__stand_in_refuse_key__";
const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const SERVER_API_KEY = "server-api-key-for-the-suite";
const TRANSCRIBE_STREAM_PATH = "/v1/audio/transcriptions/stream";

const { test, runSuite } = defineSuite("Dashboard decide and traces", {
  offline: true,
  perTestTimeoutMs: 60_000,
});

// ---------------------------------------------------------------------------
// Loopback System One stand-in, mounted as a Laya deployment
// ---------------------------------------------------------------------------

type StandInRequest = {
  path: string;
  authorization: string | null;
  body: Record<string, unknown>;
};

type LayaStandIn = {
  /** `LAYA_BASE_URL`: the route prefix the provider appends `/predict` to. */
  baseURL: string;
  requests: StandInRequest[];
  close: () => Promise<void>;
};

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port =
        address && typeof address === "object" ? address.port : undefined;
      probe.close(() => {
        if (port) {
          resolvePort(port);
        } else {
          reject(new Error("could not pick a free port"));
        }
      });
    });
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Deterministic answers on the System One wire: a `noul` is 0.9, a choice picks its first option, a score lands on its last level. */
function standInAnswers(
  questions: Record<string, unknown>,
): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(questions)) {
    const question = isRecordLike(raw) ? raw : {};
    if (question.type === "noul") {
      answers[id] = { type: "noul", noul: 0.9 };
    } else if (question.type === "choice") {
      const options = isRecordLike(question.criteria)
        ? Object.keys(question.criteria)
        : [];
      const choice = options[0] ?? "";
      const probabilities: Record<string, number> = {};
      for (const option of options) {
        probabilities[option] =
          option === choice ? 0.85 : 0.15 / Math.max(1, options.length - 1);
      }
      answers[id] = { type: "choice", choice, probabilities, confidence: 0.8 };
    } else if (question.type === "score") {
      const levels = Array.isArray(question.criteria) ? question.criteria : [];
      const last = Math.max(0, levels.length - 1);
      const legend: Record<string, string> = {};
      const probabilities: Record<string, number> = {};
      levels.forEach((level, index) => {
        legend[String(index)] = typeof level === "string" ? level : "";
        probabilities[String(index)] =
          index === last ? 0.9 : 0.1 / Math.max(1, last);
      });
      answers[id] = {
        type: "score",
        score: last,
        legend,
        probabilities,
        confidence: 0.9,
      };
    }
  }
  return answers;
}

async function startLayaStandIn(): Promise<LayaStandIn> {
  const requests: StandInRequest[] = [];
  const port = await freePort();
  const server: HttpServer = createHttpServer(async (req, res) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch {
      parsed = {};
    }
    const body = isRecordLike(parsed) ? parsed : {};
    requests.push({
      path: req.url ?? "",
      authorization: req.headers.authorization ?? null,
      body,
    });
    res.setHeader("content-type", "application/json");
    if (
      typeof body.state === "string" &&
      body.state.includes(REFUSE_KEY_TOKEN)
    ) {
      res.statusCode = 401;
      res.end(
        JSON.stringify({ error: { message: "the stand-in refused this key" } }),
      );
      return;
    }
    const questions = isRecordLike(body.questions) ? body.questions : {};
    res.end(
      JSON.stringify({
        model: typeof body.model === "string" ? body.model : "typed-decisions",
        answers: standInAnswers(questions),
        usage: { input_tokens: 120, output_tokens: 0 },
      }),
    );
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolveListen());
  });
  return {
    baseURL: `http://127.0.0.1:${port}/laya`,
    requests,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}

// ---------------------------------------------------------------------------
// The server under test: the built CLI, with dev-login
// ---------------------------------------------------------------------------

type ServerUnderTest = {
  origin: string;
  child: ChildProcess;
  output: () => string;
  stop: () => Promise<void>;
};

type ServerOptions = {
  budgetUsd: number;
  /**
   * `NEUROLINK_DASHBOARD_OPERATORS`. Only an operator may store a base URL on
   * a loopback or private address, which is where the Laya stand-in listens.
   */
  operators?: string;
  laya?: { apiKey: string; baseURL: string };
  /** `NEUROLINK_SERVER_API_KEY`: with it set, the transcription socket is no longer open to anyone. */
  serverApiKey?: string;
  /** `NEUROLINK_MEMORY_ENABLED=true`: conversation memory on, as the dashboard's Memory page needs. */
  memory?: boolean;
};

function writeSpaStandIn(dir: string): void {
  mkdirSync(join(dir, "_app", "immutable"), { recursive: true });
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><head><title>NeuroLink</title></head><body><div id="app"></div></body></html>\n`,
  );
}

async function startServer(
  spaDir: string,
  options: ServerOptions,
): Promise<ServerUnderTest> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const dbDir = join(tempDir("neurolink-dashboard-decide-db-"), "pglite");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NEUROLINK_TRUST_MCP_CONFIG: "0",
    NEUROLINK_SKIP_MCP: "true",
    FORCE_COLOR: "0",
    NEUROLINK_DASHBOARD_PUBLIC_URL: origin,
    NEUROLINK_DASHBOARD_SECRET: randomBytes(48).toString("base64"),
    NEUROLINK_DASHBOARD_DB: dbDir,
    NEUROLINK_DASHBOARD_ALLOWED_DOMAINS: "example.com",
    NEUROLINK_DASHBOARD_OPERATORS: options.operators ?? "",
    NEUROLINK_DASHBOARD_DAILY_BUDGET_USD: String(options.budgetUsd),
    ...(options.laya
      ? {
          LAYA_API_KEY: options.laya.apiKey,
          LAYA_BASE_URL: options.laya.baseURL,
        }
      : {}),
    NEUROLINK_SERVER_API_KEY: options.serverApiKey ?? "",
    NEUROLINK_MEMORY_ENABLED: options.memory ? "true" : "",
  };
  const child = spawn(
    "node",
    [
      "dist/cli/index.js",
      "serve",
      "--dashboard",
      "--allow-unauthenticated",
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--dashboard-dir",
      spaDir,
      "--rate-limit",
      "1000",
    ],
    { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const collect = (chunk: Buffer) => {
    output += chunk.toString("utf8");
    if (output.length > 200_000) {
      output = output.slice(-100_000);
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  let exited: number | null | undefined;
  child.on("exit", (code) => {
    exited = code ?? -1;
  });

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      throw new Error(
        `the server exited with code ${exited} before it was ready; its last output lines follow\n${output.split("\n").slice(-30).join("\n")}`,
      );
    }
    try {
      const probe = await fetch(`${origin}/api/health`);
      if (probe.status === 200) {
        break;
      }
    } catch {
      // Not listening yet.
    }
    await delay(250);
  }
  if (Date.now() >= deadline) {
    child.kill("SIGKILL");
    throw new Error(
      `the server did not answer /api/health within the start budget; its last output lines follow\n${output.split("\n").slice(-30).join("\n")}`,
    );
  }

  return {
    origin,
    child,
    output: () => output,
    stop: () =>
      new Promise<void>((resolveStop) => {
        if (exited !== undefined) {
          resolveStop();
          return;
        }
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
        }, 10_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveStop();
        });
        child.kill("SIGTERM");
      }),
  };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

type Reply = {
  status: number;
  headers: Headers;
  json: unknown;
  setCookies: string[];
};

type CallOptions = {
  cookie?: string;
  origin?: string;
  body?: unknown;
};

let server: ServerUnderTest;

async function call(
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.cookie) {
    headers.cookie = options.cookie;
  }
  if (options.origin) {
    headers.origin = options.origin;
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${server.origin}${path}`, {
    method,
    headers,
    body,
    redirect: "manual",
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return {
    status: response.status,
    headers: response.headers,
    json,
    setCookies: response.headers.getSetCookie(),
  };
}

function dataOf(reply: Reply): Record<string, unknown> {
  const envelope = reply.json as { data?: unknown } | undefined;
  const data = envelope?.data;
  return typeof data === "object" && data !== null
    ? (data as Record<string, unknown>)
    : {};
}

function listOf(reply: Reply): Record<string, unknown>[] {
  const envelope = reply.json as { data?: unknown } | undefined;
  return Array.isArray(envelope?.data)
    ? (envelope.data as Record<string, unknown>[])
    : [];
}

function errorOf(reply: Reply): { code?: string; message?: string } {
  const envelope = reply.json as
    | { error?: { code?: unknown; message?: unknown } }
    | undefined;
  const code = envelope?.error?.code;
  const message = envelope?.error?.message;
  return {
    code: typeof code === "string" ? code : undefined,
    message: typeof message === "string" ? message : undefined,
  };
}

/** A development session for `email`, and the user id the server gave it. */
async function devLogin(
  email: string,
): Promise<{ cookie: string; userId: string }> {
  const reply = await call(
    "GET",
    `/api/auth/dev-login?email=${encodeURIComponent(email)}`,
  );
  assert(
    reply.status === 302,
    `dev-login answered ${reply.status}, expected a 302 with the session cookie`,
  );
  const line = reply.setCookies.find((cookie) =>
    cookie.startsWith(`${SESSION_COOKIE}=`),
  );
  assertNotNull(line, "dev-login set no session cookie");
  const cookie = line.split(";")[0];
  const me = await call("GET", "/api/auth/me", { cookie });
  assert(me.status === 200, `GET /api/auth/me answered ${me.status}`);
  const user = dataOf(me).user as Record<string, unknown> | undefined;
  const userId = user?.id;
  if (typeof userId !== "string" || userId.length === 0) {
    throw new Error("the session's user has no id");
  }
  return { cookie, userId };
}

/**
 * The HTTP status a WebSocket upgrade of the transcription stream gets: 101 when the
 * server switched protocols, otherwise the refusal it answered with.
 */
async function upgradeStatus(options: {
  cookie?: string;
  origin?: string;
  protocols?: string[];
}): Promise<number> {
  const url = new URL(`${server.origin}${TRANSCRIBE_STREAM_PATH}`);
  const headers: Record<string, string> = {
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": randomBytes(16).toString("base64"),
    "sec-websocket-protocol": (options.protocols ?? ["neurolink"]).join(", "),
  };
  if (options.cookie) {
    headers.cookie = options.cookie;
  }
  if (options.origin) {
    headers.origin = options.origin;
  }
  return await new Promise<number>((resolveStatus, reject) => {
    const req = httpRequest({
      host: url.hostname,
      port: url.port,
      path: url.pathname,
      headers,
    });
    req.on("upgrade", (response, socket) => {
      socket.destroy();
      resolveStatus(response.statusCode ?? 0);
    });
    req.on("response", (response) => {
      response.resume();
      resolveStatus(response.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

const QUESTIONS = {
  refund: {
    type: "boolean",
    question: "Does the customer ask for a refund?",
  },
  tone: {
    type: "choice",
    question: "What is the customer's tone?",
    options: ["calm", "frustrated", "angry"],
  },
  urgency: {
    type: "score",
    question: "How urgent is the request?",
    levels: ["can wait a week", "this week", "today"],
  },
} as const;

const STATE =
  "Hi, order T-48213 arrived with a cracked screen. I need a replacement or my money back by Friday.";

function decideBody(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return { state: STATE, questions: QUESTIONS, ...overrides };
}

function tracesOf(reply: Reply): Record<string, unknown>[] {
  const traces = dataOf(reply).traces;
  return Array.isArray(traces) ? (traces as Record<string, unknown>[]) : [];
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

await runSuite(async () => {
  const laya = await startLayaStandIn();
  const spaDir = tempDir("neurolink-dashboard-decide-spa-");
  writeSpaStandIn(spaDir);
  const verbose = process.env.NEUROLINK_DASHBOARD_SUITE_VERBOSE === "1";

  try {
    // ── A. Nothing configured ─────────────────────────────────────────────
    server = await startServer(spaDir, { budgetUsd: 3.5 });
    try {
      const alice = await devLogin(ALICE);

      await test("decide/providers lists every decision provider in catalog order, none configured", async () => {
        const reply = await call("GET", "/api/dashboard/decide/providers", {
          cookie: alice.cookie,
        });
        assert(
          reply.status === 200,
          `GET /api/dashboard/decide/providers answered ${reply.status}`,
        );
        const providers = listOf(reply);
        const catalog = await call("GET", "/api/dashboard/catalog", {
          cookie: alice.cookie,
        });
        const fromCatalog = (
          (dataOf(catalog).decisionProviders ?? []) as Record<string, unknown>[]
        ).map((entry) => entry.id);
        assert(
          providers.length >= 2 &&
            providers.length === fromCatalog.length &&
            providers.every((entry, index) => entry.id === fromCatalog[index]),
          "the decide roster differs from the catalog's decision providers, or is out of order",
        );
        assert(
          providers[0]?.id === "typesafe" &&
            providers[providers.length - 1]?.id === "scaledown",
          "the roster does not start with typesafe and end with scaledown",
        );
        assert(
          providers.every(
            (entry) =>
              entry.configured === false &&
              entry.isDefault === false &&
              typeof entry.name === "string",
          ),
          "a provider reads as configured or default with every decision key blanked",
        );
        const laya = providers.find((entry) => entry.id === "laya");
        const limits = laya?.limits as Record<string, unknown> | undefined;
        assert(
          limits?.maxStateTokens === 768 && limits?.maxQuestions === 64,
          "laya's limits are not the descriptor's figures for its default model",
        );
      });

      await test("a decide with no provider configured is a 400 DASHBOARD_VALIDATION that names the variables", async () => {
        const reply = await call("POST", "/api/dashboard/decide", {
          cookie: alice.cookie,
          origin: server.origin,
          body: decideBody(),
        });
        const error = errorOf(reply);
        assert(
          reply.status === 400 && error.code === "DASHBOARD_VALIDATION",
          `a default decide with nothing configured answered ${reply.status}, expected 400 DASHBOARD_VALIDATION`,
        );
        assert(
          (error.message ?? "").includes("LAYA_API_KEY") &&
            (error.message ?? "").includes("Settings"),
          "the refusal does not tell the person which variable to set or that an own key would do",
        );
        const named = await call("POST", "/api/dashboard/decide", {
          cookie: alice.cookie,
          origin: server.origin,
          body: decideBody({ provider: "xor" }),
        });
        assert(
          named.status === 400 &&
            errorOf(named).code === "DASHBOARD_VALIDATION" &&
            (errorOf(named).message ?? "").includes("XOR_API_KEY"),
          `naming an unconfigured provider answered ${named.status}, expected 400 DASHBOARD_VALIDATION naming its key`,
        );
      });

      await test("traces are an empty list with a note before anything ran", async () => {
        const reply = await call("GET", "/api/dashboard/traces", {
          cookie: alice.cookie,
        });
        assert(
          reply.status === 200,
          `GET /api/dashboard/traces answered ${reply.status}`,
        );
        const data = dataOf(reply);
        assert(
          Array.isArray(data.traces) &&
            data.traces.length === 0 &&
            data.total === 0 &&
            typeof data.note === "string" &&
            data.note.length > 0,
          "an empty traces list did not come with total 0 and a note",
        );
        const missing = await call("GET", "/api/dashboard/traces/no-such-id", {
          cookie: alice.cookie,
        });
        assert(
          missing.status === 404 &&
            errorOf(missing).code === "DASHBOARD_NOT_FOUND",
          `an unknown trace answered ${missing.status}, expected 404 DASHBOARD_NOT_FOUND`,
        );
      });

      await test("dev-login refuses a request that came through a proxy or tunnel", async () => {
        const forwardHeaders = [
          "x-forwarded-for",
          "x-real-ip",
          "forwarded",
          "cf-connecting-ip",
          "true-client-ip",
        ];
        for (const name of forwardHeaders) {
          const response = await fetch(
            `${server.origin}/api/auth/dev-login?email=${encodeURIComponent(ALICE)}`,
            { headers: { [name]: "203.0.113.7" }, redirect: "manual" },
          );
          const minted = response.headers
            .getSetCookie()
            .some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`));
          await response.text();
          assert(
            response.status === 403 && !minted,
            `dev-login with a ${name} header answered ${response.status}, expected 403 and no session cookie`,
          );
        }
      });

      await test("the decide and trace routes answer 401 without a session", async () => {
        const replies = await Promise.all([
          call("GET", "/api/dashboard/decide/providers"),
          call("POST", "/api/dashboard/decide", { body: decideBody() }),
          call("GET", "/api/dashboard/traces"),
          call("GET", "/api/dashboard/traces/abc"),
        ]);
        assert(
          replies.every(
            (reply) =>
              reply.status === 401 &&
              errorOf(reply).code === "DASHBOARD_UNAUTHENTICATED",
          ),
          `an anonymous call answered ${replies.map((r) => r.status).join(",")}, expected 401 DASHBOARD_UNAUTHENTICATED for each`,
        );
      });
    } finally {
      await server.stop();
      if (verbose) {
        console.log(server.output());
      }
    }

    // ── B. Laya on the house key, zero budget ─────────────────────────────
    server = await startServer(spaDir, {
      budgetUsd: 0,
      laya: { apiKey: HOUSE_LAYA_KEY, baseURL: laya.baseURL },
      // Alice's own key names the loopback stand-in as its base URL.
      operators: ALICE,
    });
    try {
      const alice = await devLogin(ALICE);

      await test("a house-key decide over budget is a 402 DASHBOARD_BUDGET_EXCEEDED before any request leaves", async () => {
        const before = laya.requests.length;
        const reply = await call("POST", "/api/dashboard/decide", {
          cookie: alice.cookie,
          origin: server.origin,
          body: decideBody(),
        });
        assert(
          reply.status === 402 &&
            errorOf(reply).code === "DASHBOARD_BUDGET_EXCEEDED",
          `a house-key decide with a zero budget answered ${reply.status}, expected 402 DASHBOARD_BUDGET_EXCEEDED`,
        );
        assert(
          laya.requests.length === before,
          "the budget refusal still sent a request to the provider",
        );
      });

      await test("the user's own Laya key, with its base URL, bypasses the budget and rides the wire", async () => {
        const stored = await call("PUT", "/api/dashboard/keys/laya", {
          cookie: alice.cookie,
          origin: server.origin,
          body: { apiKey: OWN_LAYA_KEY, extra: { baseURL: laya.baseURL } },
        });
        assert(
          stored.status === 200,
          `PUT /api/dashboard/keys/laya answered ${stored.status}`,
        );
        const before = laya.requests.length;
        const reply = await call("POST", "/api/dashboard/decide", {
          cookie: alice.cookie,
          origin: server.origin,
          body: decideBody(),
        });
        assert(
          reply.status === 200,
          `an own-key decide answered ${reply.status}, expected 200`,
        );
        assert(
          laya.requests.length === before + 1 &&
            laya.requests[laya.requests.length - 1]?.authorization ===
              `Bearer ${OWN_LAYA_KEY}`,
          "the request did not reach the stand-in once, on the user's own key",
        );
        const usage = await call("GET", "/api/dashboard/usage?days=1", {
          cookie: alice.cookie,
        });
        const rows = (dataOf(usage).byProvider ?? []) as Record<
          string,
          unknown
        >[];
        const own = rows.find(
          (row) => row.provider === "laya" && row.ownKey === true,
        );
        assert(
          own !== undefined && own.requests === 1 && own.tokensIn === 120,
          "the own-key decide is not in the ledger as one own-key request with the stand-in's input tokens",
        );
        const budget = dataOf(usage).budget as Record<string, unknown>;
        assert(
          budget.spentUsd === 0 &&
            Array.isArray(budget.ownKeyProviders) &&
            budget.ownKeyProviders.includes("laya"),
          "an own-key decide counted against the house budget, or laya is not listed as an own-key provider",
        );
      });
    } finally {
      await server.stop();
      if (verbose) {
        console.log(server.output());
      }
    }

    // ── C. Laya on the house key, with a budget ───────────────────────────
    server = await startServer(spaDir, {
      budgetUsd: 3.5,
      laya: { apiKey: HOUSE_LAYA_KEY, baseURL: laya.baseURL },
    });
    try {
      const alice = await devLogin(ALICE);
      const bob = await devLogin(BOB);
      let traceId = "";

      await test("decide/providers marks laya configured and the default", async () => {
        const reply = await call("GET", "/api/dashboard/decide/providers", {
          cookie: alice.cookie,
        });
        const providers = listOf(reply);
        const entry = providers.find((p) => p.id === "laya");
        assert(
          entry?.configured === true &&
            entry?.isDefault === true &&
            entry?.model === "typed-decisions",
          "laya is not configured and default with its key and base URL set",
        );
        assert(
          providers.filter((p) => p.isDefault === true).length === 1 &&
            providers.filter((p) => p.configured === true).length === 1,
          "another provider reads as configured or default besides laya",
        );
      });

      await test("a house-key decide answers every question under its name and reports the limits", async () => {
        const before = laya.requests.length;
        const reply = await call("POST", "/api/dashboard/decide", {
          cookie: alice.cookie,
          origin: server.origin,
          body: decideBody(),
        });
        assert(
          reply.status === 200,
          `POST /api/dashboard/decide answered ${reply.status}, expected 200`,
        );
        const data = dataOf(reply);
        const answers = data.answers as Record<string, Record<string, unknown>>;
        assert(
          Object.keys(answers).sort().join(",") === "refund,tone,urgency",
          "the answers are not keyed by the three question names",
        );
        assert(
          answers.refund.type === "boolean" &&
            answers.refund.probability === 0.9,
          "the boolean answer is not the stand-in's probability",
        );
        const tone = answers.tone;
        const toneProbabilities = tone.probabilities as Record<string, number>;
        assert(
          tone.type === "choice" &&
            tone.choice === "calm" &&
            tone.confidence === 0.8 &&
            Object.keys(toneProbabilities).sort().join(",") ===
              "angry,calm,frustrated",
          "the choice answer does not carry the winner and the full distribution",
        );
        const urgency = answers.urgency;
        const legend = urgency.legend as Record<string, string>;
        assert(
          urgency.type === "score" &&
            urgency.score === 2 &&
            legend["2"] === "today" &&
            Object.keys(legend).length === 3,
          "the score answer does not carry the level index and the legend",
        );
        assert(
          data.provider === "laya" &&
            data.model === "typed-decisions" &&
            typeof data.latencyMs === "number",
          "the response does not name the canonical provider, the resolved model and a latency",
        );
        const usage = data.usage as Record<string, unknown>;
        assert(
          usage.inputTokens === 120 && usage.outputTokens === 0,
          "the usage is not the stand-in's token counts",
        );
        const limits = data.limits as Record<string, unknown>;
        assert(
          limits.provider === "laya" &&
            limits.model === "typed-decisions" &&
            limits.maxStateTokens === 768 &&
            limits.maxQuestions === 64 &&
            limits.enforcedLocally === true,
          "the limits are not laya's reading for the model that answered",
        );
        const sent = laya.requests[laya.requests.length - 1];
        const sentQuestions = sent?.body.questions as
          | Record<string, Record<string, unknown>>
          | undefined;
        assert(
          laya.requests.length === before + 1 &&
            sent?.authorization === `Bearer ${HOUSE_LAYA_KEY}` &&
            sent?.path.endsWith("/laya/predict") &&
            sentQuestions?.refund?.type === "noul" &&
            sentQuestions?.tone?.type === "choice" &&
            Array.isArray(sentQuestions?.urgency?.criteria),
          "the wire request was not one System One call on the house key with the mapped questions",
        );
      });

      await test("the house-key decide is charged to the user's ledger", async () => {
        const usage = await call("GET", "/api/dashboard/usage?days=1", {
          cookie: alice.cookie,
        });
        assert(
          usage.status === 200,
          `GET /api/dashboard/usage answered ${usage.status}`,
        );
        const rows = (dataOf(usage).byProvider ?? []) as Record<
          string,
          unknown
        >[];
        const house = rows.find(
          (row) => row.provider === "laya" && row.ownKey === false,
        );
        assert(
          house !== undefined &&
            house.requests === 1 &&
            house.tokensIn === 120 &&
            house.tokensOut === 0 &&
            house.model === "typed-decisions",
          "the house-key decide is not in the ledger as one request with the stand-in's tokens",
        );
        const totals = dataOf(usage).totals as Record<string, unknown>;
        assert(
          totals.requests === 1,
          "the usage totals do not count the one decide",
        );
        const budget = dataOf(usage).budget as Record<string, unknown>;
        // Laya has no pricing row, so the charge is zero dollars; the request
        // and token counts above are what the ledger records for it.
        assert(
          typeof budget.spentUsd === "number" && budget.dailyLimitUsd === 3.5,
          "the budget standing is not reported with the configured limit",
        );
        const bobUsage = await call("GET", "/api/dashboard/usage?days=1", {
          cookie: bob.cookie,
        });
        assert(
          (dataOf(bobUsage).totals as Record<string, unknown>).requests === 0,
          "another user's ledger counts alice's decide",
        );
      });

      await test("the decide appears in the user's traces as a model.decision, and in nobody else's", async () => {
        const reply = await call("GET", "/api/dashboard/traces", {
          cookie: alice.cookie,
        });
        assert(
          reply.status === 200,
          `GET /api/dashboard/traces answered ${reply.status}`,
        );
        const traces = tracesOf(reply);
        const decision = traces.find(
          (trace) => trace.rootName === "decision.laya",
        );
        assertNotNull(
          decision,
          "alice's traces hold no decision.laya entry, or total disagrees with the list",
        );
        assert(
          dataOf(reply).total === traces.length,
          "alice's traces hold no decision.laya entry, or total disagrees with the list",
        );
        assert(
          decision.provider === "laya" &&
            decision.model === "typed-decisions" &&
            decision.status === "ok" &&
            decision.spanCount === 1 &&
            decision.tokensIn === 120 &&
            typeof decision.traceId === "string" &&
            typeof decision.startedAt === "string" &&
            typeof decision.durationMs === "number",
          "the decision trace summary lacks the provider, model, status, span count or tokens",
        );
        traceId = decision.traceId as string;
        assert(
          !Number.isNaN(new Date(decision.startedAt as string).getTime()),
          "the trace's startedAt is not a timestamp",
        );
        const bobs = await call("GET", "/api/dashboard/traces", {
          cookie: bob.cookie,
        });
        assert(
          tracesOf(bobs).length === 0 &&
            dataOf(bobs).total === 0 &&
            typeof dataOf(bobs).note === "string",
          "bob sees alice's trace, or his empty list has no note",
        );
        const probe = await call(
          "GET",
          `/api/dashboard/traces/${encodeURIComponent(traceId)}`,
          { cookie: bob.cookie },
        );
        assert(
          probe.status === 404 && errorOf(probe).code === "DASHBOARD_NOT_FOUND",
          `bob asking for alice's trace answered ${probe.status}, expected 404 DASHBOARD_NOT_FOUND`,
        );
      });

      await test("a trace detail carries the decision span root first, stamped with the user", async () => {
        assert(
          traceId.length > 0,
          "no trace id was captured by the previous test",
        );
        const reply = await call(
          "GET",
          `/api/dashboard/traces/${encodeURIComponent(traceId)}`,
          { cookie: alice.cookie },
        );
        assert(
          reply.status === 200,
          `GET /api/dashboard/traces/:traceId answered ${reply.status}`,
        );
        const detail = dataOf(reply);
        const spans = detail.spans as Record<string, unknown>[];
        assert(
          detail.traceId === traceId &&
            Array.isArray(spans) &&
            spans.length === 1,
          "the detail is not the requested trace with its one span",
        );
        const root = spans[0];
        const attributes = root.attributes as Record<string, unknown>;
        assert(
          root.type === "model.decision" &&
            root.name === "decision.laya" &&
            root.status === "ok" &&
            root.startOffsetMs === 0 &&
            typeof root.durationMs === "number" &&
            root.parentId === undefined,
          "the root span is not the ok decision span at offset zero",
        );
        assert(
          attributes["ai.provider"] === "laya" &&
            attributes["ai.model"] === "typed-decisions" &&
            attributes["decision.question_count"] === 3 &&
            attributes["decision.answer_count"] === 3 &&
            attributes["ai.tokens.input"] === 120 &&
            attributes["user.id"] === alice.userId,
          "the span's attributes lack the provider, model, question counts, tokens or the user id",
        );
        assert(
          !("state" in attributes) && !("input" in attributes),
          "the decision span repeats the state it judged",
        );
      });

      await test("an unknown provider, media or a malformed question is a 400", async () => {
        const before = laya.requests.length;
        const cases: Array<[string, Record<string, unknown>]> = [
          ["an unknown provider", decideBody({ provider: "no-such-decider" })],
          ["a text provider", decideBody({ provider: "openai" })],
          ["images", decideBody({ images: ["data:image/png;base64,AAAA"] })],
          ["audio", decideBody({ audio: "data:audio/wav;base64,AAAA" })],
          ["a blank state", decideBody({ state: "   " })],
          ["no questions", decideBody({ questions: {} })],
          [
            "a choice with one option",
            decideBody({
              questions: {
                q: { type: "choice", question: "x", options: ["a"] },
              },
            }),
          ],
          [
            "a question of an unknown type",
            decideBody({ questions: { q: { type: "rank", question: "x" } } }),
          ],
          [
            "an option named unknown beside unknown: true",
            decideBody({
              questions: {
                q: {
                  type: "choice",
                  question: "x",
                  options: ["a", "unknown"],
                  unknown: true,
                },
              },
            }),
          ],
        ];
        for (const [label, body] of cases) {
          const reply = await call("POST", "/api/dashboard/decide", {
            cookie: alice.cookie,
            origin: server.origin,
            body,
          });
          assert(
            reply.status === 400 &&
              errorOf(reply).code === "DASHBOARD_VALIDATION",
            `${label} answered ${reply.status}, expected 400 DASHBOARD_VALIDATION`,
          );
        }
        assert(
          laya.requests.length === before,
          "a refused request still reached the provider",
        );
      });

      await test("a question laya cannot read is refused before any request", async () => {
        const before = laya.requests.length;
        const reply = await call("POST", "/api/dashboard/decide", {
          cookie: alice.cookie,
          origin: server.origin,
          body: decideBody({
            questions: {
              ...QUESTIONS,
              amount: {
                type: "value",
                question: "What amount is claimed?",
                valueType: "float",
              },
            },
          }),
        });
        const error = errorOf(reply);
        assert(
          reply.status === 400 &&
            error.code === "DASHBOARD_VALIDATION" &&
            (error.message ?? "").includes("amount"),
          `a value question for laya answered ${reply.status}, expected 400 DASHBOARD_VALIDATION naming the question`,
        );
        assert(
          laya.requests.length === before,
          "the unsupported question still reached the provider",
        );
      });

      await test("a provider failure is a 503 DASHBOARD_PROVIDER_UNAVAILABLE with a classified message, not a stack", async () => {
        const reply = await call("POST", "/api/dashboard/decide", {
          cookie: alice.cookie,
          origin: server.origin,
          body: decideBody({ state: `${STATE} ${REFUSE_KEY_TOKEN}` }),
        });
        const error = errorOf(reply);
        assert(
          reply.status === 503 &&
            error.code === "DASHBOARD_PROVIDER_UNAVAILABLE",
          `a refused key answered ${reply.status}, expected 503 DASHBOARD_PROVIDER_UNAVAILABLE`,
        );
        const message = error.message ?? "";
        assert(
          message.length > 0 &&
            !message.includes("\n") &&
            !/\sat\s+\S+\s*\(/.test(message),
          "the failure message is empty or looks like a stack trace",
        );
        const details = (
          reply.json as { error?: { details?: Record<string, unknown> } }
        ).error?.details;
        assert(
          details?.kind === "authentication" && details?.retryable === false,
          "the failure details do not carry the classified kind",
        );
        const usage = await call("GET", "/api/dashboard/usage?days=1", {
          cookie: alice.cookie,
        });
        assert(
          (dataOf(usage).totals as Record<string, unknown>).requests === 1,
          "a failed decide was charged to the ledger",
        );
      });

      await test("trace filters narrow by status and provider, cap by limit, and refuse a bad status", async () => {
        const errored = await call(
          "GET",
          "/api/dashboard/traces?status=error",
          { cookie: alice.cookie },
        );
        const erroredTraces = tracesOf(errored);
        assert(
          erroredTraces.length >= 1 &&
            erroredTraces.every((trace) => trace.status === "error"),
          "the status=error filter did not return only the failed decision",
        );
        assert(
          dataOf(errored).total === 2,
          "total does not count both of alice's traces before the filter",
        );
        const limited = await call(
          "GET",
          "/api/dashboard/traces?provider=laya&limit=1",
          { cookie: alice.cookie },
        );
        const limitedTraces = tracesOf(limited);
        assert(
          limitedTraces.length === 1 &&
            limitedTraces[0]?.provider === "laya" &&
            limitedTraces[0]?.status === "error",
          "provider=laya&limit=1 did not return the newest laya trace alone",
        );
        const other = await call(
          "GET",
          "/api/dashboard/traces?provider=typesafe",
          { cookie: alice.cookie },
        );
        assert(
          tracesOf(other).length === 0 &&
            typeof dataOf(other).note === "string",
          "a provider filter matching nothing did not come back empty with a note",
        );
        const bad = await call("GET", "/api/dashboard/traces?status=bogus", {
          cookie: alice.cookie,
        });
        assert(
          bad.status === 400 && errorOf(bad).code === "DASHBOARD_VALIDATION",
          `status=bogus answered ${bad.status}, expected 400 DASHBOARD_VALIDATION`,
        );
      });
    } finally {
      await server.stop();
      if (verbose) {
        console.log(server.output());
      }
    }

    // ── D. A server API key: the socket takes the session from the dashboard's origin
    server = await startServer(spaDir, {
      budgetUsd: 2,
      serverApiKey: SERVER_API_KEY,
      memory: true,
    });
    try {
      const alice = await devLogin(ALICE);

      await test("the transcription socket admits a dashboard session from the dashboard's origin", async () => {
        const status = await upgradeStatus({
          cookie: alice.cookie,
          origin: server.origin,
        });
        assert(
          status === 101,
          `a signed-in upgrade from the dashboard's origin answered ${status}, expected 101`,
        );
      });

      await test("the transcription socket refuses the cookie from another origin, a forged cookie and none", async () => {
        const foreign = await upgradeStatus({
          cookie: alice.cookie,
          origin: "https://elsewhere.example",
        });
        const forged = await upgradeStatus({
          cookie: `${SESSION_COOKIE}=forged.value`,
          origin: server.origin,
        });
        const none = await upgradeStatus({ origin: server.origin });
        assert(
          foreign === 401 && forged === 401 && none === 401,
          `refusals answered ${foreign},${forged},${none}, expected 401 for each`,
        );
      });

      await test("memory answers a dev-login user before anyone has chatted", async () => {
        assert(
          !alice.userId.includes(":"),
          "the dev-login user id contains a colon, which the memory routes refuse",
        );
        const sessions = await call("GET", "/api/memory/sessions", {
          cookie: alice.cookie,
        });
        assert(
          sessions.status === 200,
          `GET /api/memory/sessions answered ${sessions.status} on a fresh server with memory on, expected 200`,
        );
      });

      await test("the server API key in the subprotocol still opens the transcription socket", async () => {
        const status = await upgradeStatus({
          protocols: ["neurolink", `neurolink-api-key.${SERVER_API_KEY}`],
        });
        assert(
          status === 101,
          `an upgrade with the API key answered ${status}, expected 101`,
        );
      });
    } finally {
      await server.stop();
      if (verbose) {
        console.log(server.output());
      }
    }
  } finally {
    await laya.close();
  }
});
