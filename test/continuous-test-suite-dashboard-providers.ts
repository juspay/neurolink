#!/usr/bin/env tsx
/**
 * Continuous Test Suite: which providers and models the dashboard offers, and
 * what a chat on them answers, end to end.
 *
 * Drives the BUILT CLI, `node dist/cli/index.js serve --dashboard
 * --allow-unauthenticated`, on a loopback port and signs in through the
 * loopback-only `GET /api/auth/dev-login`. A loopback OpenAI-compatible
 * stand-in in this process takes a LiteLLM gateway's place
 * (`LITELLM_BASE_URL` + `LITELLM_API_KEY`) and, for an operator, a custom
 * endpoint's: it lists models at `/v1/models`, answers `/key/info` like
 * LiteLLM, refuses one model the way a gateway refuses a team, refuses a key
 * whose budget is spent the way LiteLLM does, and streams a fixed reply for
 * anything else. It records every request it receives, with the key it was
 * sent. `OLLAMA_BASE_URL` points at a port nothing listens on. Nothing here
 * reaches the network; every provider key is blanked before anything loads
 * (`credentialFreeEnv`), and the keys this suite sets are its own.
 *
 * What is covered: the catalog marks an unset keyless provider unconfigured
 * and a set one configured; the models route lists live models from the
 * stand-in with the house key, reports a provider whose listing fails as
 * unavailable with no static list, offers a provider that cannot list
 * (Bedrock) unverified with the package's models, and answers unavailable for
 * an unset provider and for a key whose budget is spent; a refused key makes
 * the provider unavailable to every user on it until a call succeeds; a custom endpoint or own-key base URL on a loopback,
 * private or metadata address is refused for a non-operator and accepted for
 * an operator; the stored key never comes back; a chat on a saved custom
 * endpoint reaches the stand-in with the stored key; a chat on a model the
 * stand-in refuses for this team yields a `PROVIDER_MODEL_UNAVAILABLE` error
 * event with status 403 (and a 403 from `/execute`, where a fallback step the
 * dashboard refuses is dropped rather than tried); a chat on a spent key yields
 * `PROVIDER_QUOTA_EXCEEDED` with status 402. Streaming errors are read as SSE
 * `error` events, never as the HTTP status.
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
  type ServerResponse,
} from "node:http";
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
const HOUSE_LITELLM_KEY = "house-litellm-key-for-the-suite";
const ENDPOINT_KEY = "operator-endpoint-key-for-the-suite";
const SPENT_KEY = "operator-spent-litellm-key-for-the-suite";
/** Spent like SPENT_KEY, but its gateway forbids `/key/info` to it, as most LiteLLM virtual keys are. */
const RESTRICTED_SPENT_KEY = "restricted-spent-litellm-key-for-the-suite";
const GOOD_MODEL = "stand-in-good-model";
const REFUSED_MODEL = "stand-in-refused-model";
const REPLY_TEXT = "hello from the stand-in";
const ALICE = "alice@example.com";
const OPERATOR = "ops@example.com";

const { test, runSuite } = defineSuite("Dashboard providers and models", {
  offline: true,
  perTestTimeoutMs: 60_000,
});

// ---------------------------------------------------------------------------
// Loopback OpenAI-compatible stand-in
// ---------------------------------------------------------------------------

type StandInRequest = {
  method: string;
  path: string;
  authorization: string | null;
  model?: string;
};

type StandIn = {
  origin: string;
  requests: StandInRequest[];
  /** While true, a chat on the house key is refused with a 401, as a revoked key would be. */
  refuseHouseKey: boolean;
  close: () => Promise<void>;
};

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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function completionChunk(
  model: string,
  delta: Record<string, unknown>,
  finish: string | null,
) {
  return {
    id: "chatcmpl-stand-in",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

async function startStandIn(): Promise<StandIn> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const requests: StandInRequest[] = [];
  const state = { refuseHouseKey: false };

  const server: HttpServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", origin);
    const authorization = req.headers.authorization ?? null;
    try {
      const raw = await readBody(req);
      let body: Record<string, unknown> = {};
      try {
        body =
          raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = {};
      }
      const model = typeof body.model === "string" ? body.model : undefined;
      requests.push({
        method: req.method ?? "GET",
        path: url.pathname,
        authorization,
        ...(model ? { model } : {}),
      });

      if (url.pathname === "/v1/models" || url.pathname === "/models") {
        sendJson(res, 200, {
          object: "list",
          data: [
            { id: GOOD_MODEL, object: "model" },
            { id: REFUSED_MODEL, object: "model" },
          ],
        });
        return;
      }
      if (
        url.pathname === "/key/info" &&
        authorization === `Bearer ${RESTRICTED_SPENT_KEY}`
      ) {
        sendJson(res, 403, {
          detail:
            "Virtual key is not allowed to call this route. Only allowed to call routes: ['llm_api_routes'].",
        });
        return;
      }
      if (url.pathname === "/key/info") {
        const spent = authorization === `Bearer ${SPENT_KEY}`;
        sendJson(res, 200, {
          key: "redacted",
          info: spent
            ? { spend: 0, max_budget: 0, user_id: null }
            : { spend: 0, max_budget: null, user_id: null },
        });
        return;
      }
      if (
        url.pathname === "/v1/chat/completions" ||
        url.pathname === "/chat/completions"
      ) {
        if (
          state.refuseHouseKey &&
          authorization === `Bearer ${HOUSE_LITELLM_KEY}`
        ) {
          sendJson(res, 401, {
            error: {
              message:
                "Authentication Error, Invalid proxy server token passed.",
              type: "auth_error",
              param: "None",
              code: "401",
            },
          });
          return;
        }
        if (authorization === `Bearer ${RESTRICTED_SPENT_KEY}`) {
          sendJson(res, 402, {
            error: {
              message:
                "ExceededBudget: User=stand-in-user over budget. Spend=0.0, Budget=0.0",
              type: "budget_exceeded",
              param: null,
              code: "402",
            },
          });
          return;
        }
        if (authorization === `Bearer ${SPENT_KEY}`) {
          sendJson(res, 400, {
            error: {
              message:
                "ExceededBudget: User=stand-in-user over budget. Spend=0.0, Budget=0.0",
              type: "budget_exceeded",
              param: null,
              code: "400",
            },
          });
          return;
        }
        if (model === REFUSED_MODEL) {
          sendJson(res, 401, {
            error: {
              message: `Authentication Error, team not allowed to access model. This team can only access models=['${GOOD_MODEL}']. Tried to access ${REFUSED_MODEL}`,
              type: "team_model_access_denied",
              param: "model",
              code: "401",
            },
          });
          return;
        }
        const name = model ?? GOOD_MODEL;
        if (body.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const frames = [
            completionChunk(name, { role: "assistant", content: "" }, null),
            completionChunk(name, { content: REPLY_TEXT }, null),
            completionChunk(name, {}, "stop"),
          ];
          for (const frame of frames) {
            res.write(`data: ${JSON.stringify(frame)}\n\n`);
          }
          res.write(
            `data: ${JSON.stringify({
              ...completionChunk(name, {}, null),
              choices: [],
              usage: {
                prompt_tokens: 5,
                completion_tokens: 4,
                total_tokens: 9,
              },
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        sendJson(res, 200, {
          id: "chatcmpl-stand-in",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: name,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: REPLY_TEXT },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
        });
        return;
      }
      sendJson(res, 404, { error: { message: "not found" } });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "stand-in failure" });
      }
    }
  });
  await new Promise<void>((resolveListen) =>
    server.listen(port, "127.0.0.1", () => resolveListen()),
  );
  return {
    origin,
    requests,
    get refuseHouseKey() {
      return state.refuseHouseKey;
    },
    set refuseHouseKey(value: boolean) {
      state.refuseHouseKey = value;
    },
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

function writeSpaStandIn(dir: string): void {
  mkdirSync(join(dir, "_app", "immutable"), { recursive: true });
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><head><title>NeuroLink</title></head><body><div id="app"></div></body></html>\n`,
  );
}

async function startServer(
  spaDir: string,
  standIn: StandIn,
  deadPort: number,
): Promise<ServerUnderTest> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const dbDir = join(tempDir("neurolink-dashboard-providers-db-"), "pglite");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NEUROLINK_TRUST_MCP_CONFIG: "0",
    NEUROLINK_SKIP_MCP: "true",
    FORCE_COLOR: "0",
    NEUROLINK_DASHBOARD_PUBLIC_URL: origin,
    NEUROLINK_DASHBOARD_SECRET: randomBytes(48).toString("base64"),
    NEUROLINK_DASHBOARD_DB: dbDir,
    NEUROLINK_DASHBOARD_ALLOWED_DOMAINS: "example.com",
    NEUROLINK_DASHBOARD_OPERATORS: OPERATOR,
    NEUROLINK_DASHBOARD_DAILY_BUDGET_USD: "5",
    LITELLM_BASE_URL: standIn.origin,
    LITELLM_API_KEY: HOUSE_LITELLM_KEY,
    OLLAMA_BASE_URL: `http://127.0.0.1:${deadPort}`,
    // Bedrock cannot list its models; fake keys make it configured, never called.
    AWS_ACCESS_KEY_ID: "stand-in-access-key-id",
    AWS_SECRET_ACCESS_KEY: "stand-in-secret-for-the-suite",
    AWS_REGION: "us-east-1",
    LM_STUDIO_BASE_URL: "",
    LLAMACPP_BASE_URL: "",
    NEUROLINK_SERVER_API_KEY: "",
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
  text: string;
  json: unknown;
  setCookies: string[];
};

let server: ServerUnderTest;

async function call(
  method: string,
  path: string,
  options: { cookie?: string; body?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.cookie) {
    headers.cookie = options.cookie;
  }
  if (method !== "GET") {
    // A cookie-authenticated mutation must come from the dashboard's origin.
    headers.origin = server.origin;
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
    text,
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

async function devLogin(email: string): Promise<string> {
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
  return line.split(";")[0];
}

type CatalogProvider = {
  id: string;
  configured: boolean;
  origin?: string;
  custom?: boolean;
  available?: boolean;
  unavailableReason?: string;
};

async function catalogProviders(cookie: string): Promise<CatalogProvider[]> {
  const reply = await call("GET", "/api/dashboard/catalog", { cookie });
  assert(reply.status === 200, `GET catalog answered ${reply.status}`);
  const providers = dataOf(reply).providers;
  assert(Array.isArray(providers), "the catalog has no providers list");
  return providers as CatalogProvider[];
}

type ModelsReply = {
  models: string[];
  source?: string;
  defaultModel?: string;
  detail?: string;
  available?: boolean;
  verified?: boolean;
  reason?: string;
};

async function modelsOf(cookie: string, id: string): Promise<ModelsReply> {
  const reply = await call(
    "GET",
    `/api/dashboard/providers/${encodeURIComponent(id)}/models`,
    { cookie },
  );
  assert(
    reply.status === 200,
    `GET models for one provider answered ${reply.status}, expected 200`,
  );
  const data = dataOf(reply);
  return {
    models: Array.isArray(data.models) ? (data.models as string[]) : [],
    ...(typeof data.source === "string" ? { source: data.source } : {}),
    ...(typeof data.defaultModel === "string"
      ? { defaultModel: data.defaultModel }
      : {}),
    ...(typeof data.detail === "string" ? { detail: data.detail } : {}),
    ...(typeof data.available === "boolean"
      ? { available: data.available }
      : {}),
    ...(typeof data.verified === "boolean" ? { verified: data.verified } : {}),
    ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
  };
}

type StreamEvent = {
  type?: string;
  content?: string;
  error?: { code?: string; message?: string; status?: number };
};

/** One chat turn on the stream route, as the SSE events it sent. */
async function streamChat(
  cookie: string,
  provider: string,
  model: string,
): Promise<{ status: number; events: StreamEvent[] }> {
  const reply = await call("POST", "/api/agent/stream", {
    cookie,
    body: { input: { text: "Say hello." }, provider, model },
  });
  const events: StreamEvent[] = [];
  for (const line of reply.text.split("\n")) {
    if (!line.startsWith("data:")) {
      continue;
    }
    const payload = line.slice(5).trim();
    if (payload === "[DONE]" || payload.length === 0) {
      continue;
    }
    try {
      events.push(JSON.parse(payload) as StreamEvent);
    } catch {
      // A frame that is not JSON is not an event.
    }
  }
  return { status: reply.status, events };
}

function errorEvent(events: StreamEvent[]): StreamEvent["error"] | undefined {
  return events.find((event) => event.type === "error")?.error;
}

function streamedText(events: StreamEvent[]): string {
  return events
    .filter((event) => typeof event.content === "string")
    .map((event) => event.content)
    .join("");
}

// ---------------------------------------------------------------------------
// The suite
// ---------------------------------------------------------------------------

await runSuite(async () => {
  const verbose = process.env.DASHBOARD_SUITE_VERBOSE === "1";
  const spaDir = tempDir("neurolink-dashboard-providers-spa-");
  writeSpaStandIn(spaDir);
  const standIn = await startStandIn();
  const deadPort = await freePort();
  server = await startServer(spaDir, standIn, deadPort);
  try {
    const alice = await devLogin(ALICE);
    const operator = await devLogin(OPERATOR);

    await test("the catalog marks an unset keyless provider unconfigured and a set one configured", async () => {
      const providers = await catalogProviders(alice);
      const byId = new Map(providers.map((p) => [p.id, p]));
      assert(
        byId.get("lm-studio")?.configured === false &&
          byId.get("llamacpp")?.configured === false,
        "lm-studio or llamacpp reads configured with no base URL or key set",
      );
      assert(
        byId.get("ollama")?.configured === true,
        "ollama reads unconfigured although OLLAMA_BASE_URL is set",
      );
      const litellm = byId.get("litellm");
      assert(
        litellm?.configured === true && litellm.origin === "server",
        "litellm is not configured from the house environment",
      );
    });

    await test("the models route lists live models from the provider with the house key", async () => {
      const before = standIn.requests.length;
      const listing = await modelsOf(alice, "litellm");
      assert(
        listing.source === "live" &&
          listing.available === true &&
          listing.verified === true,
        `litellm models came from ${listing.source ?? "nowhere"}, expected a verified, available live list`,
      );
      assert(
        listing.models.includes(GOOD_MODEL) &&
          listing.models.includes(REFUSED_MODEL),
        "the live list is missing a model the stand-in lists",
      );
      assert(
        listing.defaultModel === GOOD_MODEL ||
          listing.defaultModel === REFUSED_MODEL,
        "the default model is not one of the listed models",
      );
      const asked = standIn.requests
        .slice(before)
        .find((r) => r.path === "/v1/models");
      assert(
        asked?.authorization === `Bearer ${HOUSE_LITELLM_KEY}`,
        "the stand-in was not asked for its models with the house key",
      );
    });

    await test("a provider whose listing fails is unavailable with the reason and offers no static list", async () => {
      const listing = await modelsOf(alice, "ollama");
      assert(
        listing.available === false &&
          listing.source === "none" &&
          listing.models.length === 0,
        `ollama with nothing listening answered available=${String(listing.available)} with ${listing.models.length} models, expected unavailable with none`,
      );
      assert(
        typeof listing.reason === "string" && listing.reason.length > 0,
        "the unavailable provider carries no reason",
      );
      const providers = await catalogProviders(alice);
      const ollama = providers.find((p) => p.id === "ollama");
      assert(
        ollama?.available === false &&
          typeof ollama.unavailableReason === "string",
        "the catalog does not carry the failed listing as unavailable with a reason",
      );
    });

    await test("a provider that cannot list is offered unverified with the package's known models", async () => {
      const listing = await modelsOf(alice, "bedrock");
      assert(
        listing.available === true &&
          listing.verified === false &&
          listing.source === "catalog" &&
          listing.models.length > 0,
        `bedrock answered available=${String(listing.available)} verified=${String(listing.verified)} source ${listing.source ?? "none"}, expected an unverified catalog list`,
      );
    });

    await test("the models route answers none for a provider that is not set up", async () => {
      const listing = await modelsOf(alice, "lm-studio");
      assert(
        listing.source === "none" &&
          listing.models.length === 0 &&
          listing.available === false,
        `an unset lm-studio answered source ${listing.source ?? "none"}, expected an unavailable provider with no models`,
      );
    });

    await test("a non-operator cannot save a custom endpoint or base URL on a private address", async () => {
      const targets = [
        `${standIn.origin}/v1`,
        "http://169.254.169.254/latest",
        "http://10.1.2.3:8000/v1",
        "http://[::1]:4000",
        // Site-local, and Teredo (an IPv4 address rides inside it).
        "http://[fec0::1]:4000",
        "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/v1",
        "http://localhost:4000",
        "ftp://example.com/v1",
      ];
      for (const [index, baseURL] of targets.entries()) {
        const reply = await call("POST", "/api/dashboard/endpoints", {
          cookie: alice,
          body: { name: `Private ${index}`, baseURL, apiKey: "alice-key-1234" },
        });
        assert(
          reply.status === 400 &&
            errorOf(reply).code === "DASHBOARD_ENDPOINT_REFUSED",
          `refused target #${index} answered ${reply.status} with another code, expected 400 DASHBOARD_ENDPOINT_REFUSED`,
        );
      }
      const ownKey = await call("PUT", "/api/dashboard/keys/litellm", {
        cookie: alice,
        body: {
          apiKey: "alice-litellm-key",
          extra: { baseURL: standIn.origin },
        },
      });
      assert(
        ownKey.status === 400 &&
          errorOf(ownKey).code === "DASHBOARD_ENDPOINT_REFUSED",
        `an own key with a loopback base URL answered ${ownKey.status}, expected 400 DASHBOARD_ENDPOINT_REFUSED`,
      );
      const listed = await call("GET", "/api/dashboard/endpoints", {
        cookie: alice,
      });
      const endpoints = (listed.json as { data?: unknown } | undefined)?.data;
      assert(
        Array.isArray(endpoints) && endpoints.length === 0,
        "a refused endpoint was stored anyway",
      );
    });

    await test("an operator saves a loopback custom endpoint, and its key never comes back", async () => {
      const reply = await call("POST", "/api/dashboard/endpoints", {
        cookie: operator,
        body: {
          name: "Stand In",
          baseURL: `${standIn.origin}/v1`,
          apiKey: ENDPOINT_KEY,
        },
      });
      assert(
        reply.status === 200,
        `saving the operator's endpoint answered ${reply.status}, expected 200`,
      );
      const saved = dataOf(reply);
      assert(
        saved.id === "custom:stand-in",
        "the endpoint's id is not custom:stand-in",
      );
      assert(
        saved.last4 === ENDPOINT_KEY.slice(-4),
        "the endpoint's last4 does not match the stored key",
      );
      const keys = await call("GET", "/api/dashboard/keys", {
        cookie: operator,
      });
      const endpoints = await call("GET", "/api/dashboard/endpoints", {
        cookie: operator,
      });
      const catalog = await call("GET", "/api/dashboard/catalog", {
        cookie: operator,
      });
      for (const [name, body] of [
        ["save", reply.text],
        ["keys", keys.text],
        ["endpoints", endpoints.text],
        ["catalog", catalog.text],
      ] as const) {
        assert(
          !body.includes(ENDPOINT_KEY),
          `the ${name} response carries the stored key itself`,
        );
      }
      const providers = await catalogProviders(operator);
      const custom = providers.find((p) => p.id === "custom:stand-in");
      assert(
        custom?.configured === true &&
          custom.custom === true &&
          custom.origin === "yours",
        "the catalog does not list the saved endpoint as one of the user's providers",
      );
      const aliceProviders = await catalogProviders(alice);
      assert(
        !aliceProviders.some((p) => p.id === "custom:stand-in"),
        "another user's catalog lists the operator's endpoint",
      );
    });

    await test("the models route lists a custom endpoint's models live with its stored key", async () => {
      const before = standIn.requests.length;
      const listing = await modelsOf(operator, "custom:stand-in");
      assert(
        listing.source === "live" && listing.models.includes(GOOD_MODEL),
        `the endpoint's models came from ${listing.source ?? "nowhere"}, expected live`,
      );
      const asked = standIn.requests
        .slice(before)
        .find((r) => r.path === "/v1/models");
      assert(
        asked?.authorization === `Bearer ${ENDPOINT_KEY}`,
        "the endpoint was not asked for its models with the stored key",
      );
      const strangers = await call(
        "GET",
        `/api/dashboard/providers/${encodeURIComponent("custom:stand-in")}/models`,
        { cookie: alice },
      );
      assert(
        strangers.status === 404,
        `another user's models request for the endpoint answered ${strangers.status}, expected 404`,
      );
    });

    await test("a chat on a saved custom endpoint reaches it with the stored key", async () => {
      const before = standIn.requests.length;
      const turn = await streamChat(operator, "custom:stand-in", GOOD_MODEL);
      assert(turn.status === 200, `the stream answered HTTP ${turn.status}`);
      assert(
        errorEvent(turn.events) === undefined,
        "the custom endpoint's chat ended in an error event",
      );
      assert(
        streamedText(turn.events).includes(REPLY_TEXT),
        "the chat did not stream the stand-in's reply",
      );
      const chat = standIn.requests
        .slice(before)
        .find((r) => r.path.endsWith("/chat/completions"));
      assert(
        chat?.authorization === `Bearer ${ENDPOINT_KEY}` &&
          chat.model === GOOD_MODEL,
        "the chat did not reach the endpoint with the stored key and the chosen model",
      );
    });

    await test("a chat on a custom endpoint the user does not have is refused as an error event", async () => {
      const turn = await streamChat(alice, "custom:stand-in", GOOD_MODEL);
      const error = errorEvent(turn.events);
      assert(
        error?.status === 404 && error.code === "DASHBOARD_NOT_FOUND",
        `another user's endpoint answered status ${error?.status ?? "none"}, expected a 404 error event`,
      );
    });

    await test("a chat on a model the provider refuses is a PROVIDER_MODEL_UNAVAILABLE error event with status 403", async () => {
      const before = standIn.requests.length;
      const turn = await streamChat(alice, "litellm", REFUSED_MODEL);
      const reached = standIn.requests
        .slice(before)
        .some(
          (r) =>
            r.path.endsWith("/chat/completions") && r.model === REFUSED_MODEL,
        );
      assert(reached, "the refused model's chat never reached the stand-in");
      const error = errorEvent(turn.events);
      assertNotNull(
        error,
        "the refusal arrived as code none with status none, expected PROVIDER_MODEL_UNAVAILABLE with 403",
      );
      assert(
        error.code === "PROVIDER_MODEL_UNAVAILABLE" && error.status === 403,
        `the refusal arrived as code ${error.code ?? "none"} with status ${error.status ?? "none"}, expected PROVIDER_MODEL_UNAVAILABLE with 403`,
      );
      const message = error.message;
      assertNotNull(
        message,
        "the message does not name the provider and the requested model",
      );
      assert(
        message.includes(REFUSED_MODEL) && message.includes("litellm"),
        "the message does not name the provider and the requested model",
      );
      assert(
        !message.toLowerCase().includes("team"),
        "the message carries the upstream text",
      );
    });

    await test("the execute route answers a refused model with 403 PROVIDER_MODEL_UNAVAILABLE", async () => {
      const reply = await call("POST", "/api/agent/execute", {
        cookie: alice,
        body: {
          input: { text: "Say hello." },
          provider: "litellm",
          model: REFUSED_MODEL,
        },
      });
      assert(
        reply.status === 403 &&
          errorOf(reply).code === "PROVIDER_MODEL_UNAVAILABLE",
        `execute answered ${reply.status} with another code, expected 403 PROVIDER_MODEL_UNAVAILABLE`,
      );
    });

    await test("a fallback step the dashboard refuses is dropped, not tried", async () => {
      const before = standIn.requests.length;
      const reply = await call("POST", "/api/agent/execute", {
        cookie: alice,
        body: {
          input: { text: "Say hello." },
          provider: "litellm",
          model: REFUSED_MODEL,
          fallback: [{ provider: "custom:no-such-endpoint", model: "any" }],
        },
      });
      assert(
        reply.status === 403 &&
          errorOf(reply).code === "PROVIDER_MODEL_UNAVAILABLE",
        `execute with a refused fallback answered ${reply.status} with another code, expected the primary's 403 PROVIDER_MODEL_UNAVAILABLE`,
      );
      const calls = standIn.requests
        .slice(before)
        .filter((r) => r.path.endsWith("/chat/completions")).length;
      assert(
        calls === 1,
        `the stand-in saw ${calls} chat requests, expected only the primary's`,
      );
    });

    await test("a key whose budget is spent lists no models and its chat is PROVIDER_QUOTA_EXCEEDED with status 402", async () => {
      const stored = await call("PUT", "/api/dashboard/keys/litellm", {
        cookie: operator,
        body: { apiKey: SPENT_KEY, extra: { baseURL: standIn.origin } },
      });
      assert(
        stored.status === 200,
        `storing the operator's own litellm key answered ${stored.status}, expected 200`,
      );
      const listing = await modelsOf(operator, "litellm");
      assert(
        listing.source === "none" &&
          listing.models.length === 0 &&
          listing.available === false,
        `a spent key's models answered source ${listing.source ?? "none"}, expected an unavailable provider with none`,
      );
      assert(
        typeof listing.reason === "string" && listing.reason.includes("budget"),
        "the spent key's listing does not say the budget is spent",
      );
      const turn = await streamChat(operator, "litellm", GOOD_MODEL);
      const error = errorEvent(turn.events);
      assertNotNull(
        error,
        "the spent key's chat arrived as code none with status none, expected PROVIDER_QUOTA_EXCEEDED with 402",
      );
      assert(
        error.code === "PROVIDER_QUOTA_EXCEEDED" && error.status === 402,
        `the spent key's chat arrived as code ${error.code ?? "none"} with status ${error.status ?? "none"}, expected PROVIDER_QUOTA_EXCEEDED with 402`,
      );
      assert(
        typeof error.message === "string" &&
          error.message.includes("litellm") &&
          !error.message.includes("ExceededBudget"),
        "the quota message does not name the provider, or carries the upstream text",
      );
    });

    await test("a spent key that may not read its own budget is unavailable before anyone chats", async () => {
      const stored = await call("PUT", "/api/dashboard/keys/litellm", {
        cookie: operator,
        body: {
          apiKey: RESTRICTED_SPENT_KEY,
          extra: { baseURL: standIn.origin },
        },
      });
      assert(
        stored.status === 200,
        `storing the restricted spent key answered ${stored.status}, expected 200`,
      );
      const listing = await modelsOf(operator, "litellm");
      assert(
        listing.available === false && listing.models.length === 0,
        "a spent key whose budget route is forbidden was offered before any chat",
      );
      assert(
        typeof listing.reason === "string" && listing.reason.includes("budget"),
        "the restricted spent key's listing does not say the budget is spent",
      );
    });

    await test("a refused key makes the provider unavailable for everyone on it, and a successful call clears it", async () => {
      standIn.refuseHouseKey = true;
      let turn: { status: number; events: StreamEvent[] };
      try {
        turn = await streamChat(alice, "litellm", GOOD_MODEL);
      } finally {
        standIn.refuseHouseKey = false;
      }
      const error = errorEvent(turn.events);
      assert(
        error?.code === "PROVIDER_NOT_CONFIGURED" &&
          typeof error.message === "string" &&
          error.message.length > 0,
        `a refused house key arrived as code ${error?.code ?? "none"}, expected PROVIDER_NOT_CONFIGURED with a message`,
      );
      const bob = await devLogin("bob@example.com");
      const listing = await modelsOf(bob, "litellm");
      assert(
        listing.available === false &&
          typeof listing.reason === "string" &&
          listing.reason.includes("refused"),
        "after the refusal the house key's provider is still offered to another user",
      );
      const providers = await catalogProviders(bob);
      const litellm = providers.find((p) => p.id === "litellm");
      assert(
        litellm?.available === false &&
          typeof litellm.unavailableReason === "string",
        "the catalog does not carry the refusal",
      );
      const retry = await streamChat(alice, "litellm", GOOD_MODEL);
      assert(
        errorEvent(retry.events) === undefined &&
          streamedText(retry.events).includes(REPLY_TEXT),
        "a working model on the house key did not stream the stand-in's reply",
      );
      const cleared = await modelsOf(bob, "litellm");
      assert(
        cleared.available === true,
        "a successful call did not clear the refusal",
      );
    });

    await test("an own key for a keyed provider must carry the key, and its extras are limited", async () => {
      const refusals: [string, Record<string, unknown>][] = [
        ["openai", { extra: { baseURL: "https://gateway.example.com/v1" } }],
        [
          "openai",
          { apiKey: "", extra: { baseURL: "https://gateway.example.com/v1" } },
        ],
        ["bedrock", { apiKey: "operator-aws-access-key" }],
        [
          "vertex",
          { apiKey: "operator-vertex-key", extra: { projectId: "p" } },
        ],
        // Vertex writes a per-call key into process.env, so a plain key is refused too.
        ["vertex", { apiKey: "operator-vertex-key" }],
        // Azure always calls AZURE_OPENAI_ENDPOINT, so a person's key would go to the operator's resource.
        ["azure", { apiKey: "operator-azure-key" }],
        [
          "openai",
          { apiKey: "operator-openai-key", extra: { apiVersion: "x y" } },
        ],
        [
          "typesafe",
          { apiKey: "operator-ts-key", extra: { transport: "gateway" } },
        ],
        ["litellm", { apiKey: "operator-litellm-key" }],
      ];
      for (const [index, [provider, body]] of refusals.entries()) {
        const reply = await call(
          "PUT",
          `/api/dashboard/keys/${encodeURIComponent(provider)}`,
          { cookie: operator, body },
        );
        assert(
          reply.status === 400 &&
            errorOf(reply).code === "DASHBOARD_VALIDATION",
          `refused own key #${index} answered ${reply.status}, expected 400 DASHBOARD_VALIDATION`,
        );
      }
      const keys = await call("GET", "/api/dashboard/keys", {
        cookie: operator,
      });
      const listed = (keys.json as { data?: unknown } | undefined)?.data;
      assert(Array.isArray(listed), "GET keys answered no list");
      const stored = listed as { provider?: string }[];
      for (const provider of [
        "openai",
        "bedrock",
        "vertex",
        "azure",
        "typesafe",
      ]) {
        assert(
          !stored.some((key) => key.provider === provider),
          `a refused own key for ${provider} was stored anyway`,
        );
      }
    });

    await test("a keyless own endpoint stored without a key never receives the house key", async () => {
      const stored = await call("PUT", "/api/dashboard/keys/litellm", {
        cookie: operator,
        body: { apiKey: "", extra: { baseURL: standIn.origin } },
      });
      assert(
        stored.status === 200,
        `storing a keyless litellm endpoint answered ${stored.status}, expected 200`,
      );
      try {
        const before = standIn.requests.length;
        const listing = await modelsOf(operator, "litellm");
        assert(
          listing.source === "live",
          `the keyless endpoint's models came from ${listing.source ?? "nowhere"}, expected live`,
        );
        const turn = await streamChat(operator, "litellm", GOOD_MODEL);
        assert(
          errorEvent(turn.events) === undefined &&
            streamedText(turn.events).includes(REPLY_TEXT),
          "a chat on the keyless own endpoint did not stream the stand-in's reply",
        );
        const seen = standIn.requests.slice(before);
        assert(
          seen.some((r) => r.path.endsWith("/chat/completions")) &&
            seen.some((r) => r.path.endsWith("/models")),
          "precondition: the listing and the chat both reached the user's endpoint",
        );
        assert(
          !seen.some((r) => r.authorization === `Bearer ${HOUSE_LITELLM_KEY}`),
          "the house key was sent to a base URL the user chose",
        );
      } finally {
        await call("DELETE", "/api/dashboard/keys/litellm", {
          cookie: operator,
        });
      }
    });

    await test("chat and stream calls are charged to the person's ledger, on the house key and on their own", async () => {
      type UsageRow = {
        provider?: string;
        model?: string;
        requests?: number;
        tokensIn?: number;
        tokensOut?: number;
        costUsd?: number;
        ownKey?: boolean;
      };
      const usageOf = async (cookie: string): Promise<UsageRow[]> => {
        const reply = await call("GET", "/api/dashboard/usage?days=1", {
          cookie,
        });
        assert(reply.status === 200, `GET usage answered ${reply.status}`);
        const rows = dataOf(reply).byProvider;
        return Array.isArray(rows) ? (rows as UsageRow[]) : [];
      };
      // The pricing table knows this model, so a call on it has a cost.
      const PRICED_MODEL = "gpt-4o";
      const rowFor = (rows: UsageRow[], ownKey: boolean) =>
        rows.find(
          (row) =>
            row.provider === "litellm" &&
            row.model === PRICED_MODEL &&
            row.ownKey === ownKey,
        );
      // A stream is recorded when it ends, which can trail the response.
      const waitFor = async (
        cookie: string,
        ownKey: boolean,
        requests: number,
      ): Promise<UsageRow | undefined> => {
        const deadline = Date.now() + 5_000;
        let row = rowFor(await usageOf(cookie), ownKey);
        while ((row?.requests ?? 0) < requests && Date.now() < deadline) {
          await delay(100);
          row = rowFor(await usageOf(cookie), ownKey);
        }
        return row;
      };

      const carol = await devLogin("carol@example.com");
      const executed = await call("POST", "/api/agent/execute", {
        cookie: carol,
        body: {
          input: { text: "Say hello." },
          provider: "litellm",
          model: PRICED_MODEL,
        },
      });
      assert(
        executed.status === 200,
        `execute on the house key answered ${executed.status}, expected 200`,
      );
      const afterExecute = await waitFor(carol, false, 1);
      assertNotNull(
        afterExecute,
        "an execute call on the house key was not recorded",
      );
      assert(
        afterExecute.requests === 1 &&
          afterExecute.tokensIn === 5 &&
          afterExecute.tokensOut === 4 &&
          (afterExecute.costUsd ?? 0) > 0,
        "the execute call was not recorded once with its tokens and a cost",
      );

      const turn = await streamChat(carol, "litellm", PRICED_MODEL);
      assert(
        errorEvent(turn.events) === undefined,
        "the house-key stream ended in an error event",
      );
      const afterStream = await waitFor(carol, false, 2);
      assert(
        afterStream?.requests === 2 &&
          afterStream.tokensIn === 10 &&
          afterStream.tokensOut === 8,
        "the stream was not recorded once with its tokens",
      );
      const budget = await call("GET", "/api/dashboard/budget", {
        cookie: carol,
      });
      assert(
        Number(dataOf(budget).spentUsd) > 0,
        "the house-key calls did not count against the budget",
      );

      // A model the pricing table does not know is never free on the house key.
      const UNPRICED_MODEL = "suite-unpriced-model";
      const unpriced = await streamChat(carol, "litellm", UNPRICED_MODEL);
      assert(
        errorEvent(unpriced.events) === undefined,
        "the unpriced house-key stream ended in an error event",
      );
      const unpricedDeadline = Date.now() + 5_000;
      let unpricedRow: UsageRow | undefined;
      while (Date.now() < unpricedDeadline) {
        unpricedRow = (await usageOf(carol)).find(
          (row) => row.model === UNPRICED_MODEL && row.ownKey === false,
        );
        if (unpricedRow) {
          break;
        }
        await delay(100);
      }
      assert(
        (unpricedRow?.costUsd ?? 0) > 0,
        "a house-key call on an unpriced model was booked at no cost",
      );

      const stored = await call("PUT", "/api/dashboard/keys/litellm", {
        cookie: operator,
        body: {
          apiKey: "operator-own-litellm-key",
          extra: { baseURL: standIn.origin },
        },
      });
      assert(
        stored.status === 200,
        `storing an own key answered ${stored.status}`,
      );
      try {
        const spentBefore = Number(
          dataOf(
            await call("GET", "/api/dashboard/budget", { cookie: operator }),
          ).spentUsd,
        );
        const own = await streamChat(operator, "litellm", PRICED_MODEL);
        assert(
          errorEvent(own.events) === undefined,
          "the own-key stream ended in an error event",
        );
        const ownRow = await waitFor(operator, true, 1);
        assert(
          ownRow?.requests === 1 &&
            ownRow.tokensIn === 5 &&
            ownRow.tokensOut === 4,
          "the own-key stream was not recorded as an own-key call with its tokens",
        );
        const spentAfter = Number(
          dataOf(
            await call("GET", "/api/dashboard/budget", { cookie: operator }),
          ).spentUsd,
        );
        assert(
          spentAfter === spentBefore,
          "an own-key call counted against the house-key budget",
        );
      } finally {
        await call("DELETE", "/api/dashboard/keys/litellm", {
          cookie: operator,
        });
      }
    });
  } finally {
    await server.stop();
    if (verbose) {
      console.log(server.output());
    }
    await standIn.close();
  }
});
