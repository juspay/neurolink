#!/usr/bin/env tsx
/**
 * Continuous Test Suite: the dashboard's Voice (Speak) routes and the chat
 * trace attribution, end to end.
 *
 * Drives the BUILT CLI, `node dist/cli/index.js serve --dashboard
 * --allow-unauthenticated`, on a loopback port and signs in through the
 * loopback-only `GET /api/auth/dev-login`. Two loopback stand-ins in this
 * process take the providers' places: an ElevenLabs REST stand-in
 * (`ELEVENLABS_API_KEY` + `ELEVENLABS_BASE_URL`) that lists two voices and
 * answers `/text-to-speech/:voice` with fixed bytes, recording every request
 * it receives, and the shared OpenAI-wire chat stand-in
 * (`OPENAI_COMPATIBLE_*`) for `POST /api/agent/stream`. Nothing here reaches
 * the network; every provider key is blanked before anything loads
 * (`credentialFreeEnv`), and the keys this suite sets are its own.
 *
 * Three server configurations, in turn:
 *   A. nothing configured — the full TTS roster with nothing configured and no
 *      voices (a 200, never a 500), the 400 that names every variable, the
 *      401s and the CSRF 403;
 *   B. ElevenLabs on the house key with a budget — the roster and voices from
 *      the wire, mp3 bytes and the ledger row at zero cost, raw PCM wrapped
 *      into a RIFF/WAV header for the Speak tab's `response_format: "wav"`,
 *      the user's own key riding the wire, the 503 for a provider failure,
 *      and a chat stream traced to the signed-in user whatever `userId` the
 *      body names;
 *   C. ElevenLabs on the house key with a zero budget — the 402 before any
 *      request leaves.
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
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { startChatStandIn } from "./helpers/chatStandIn.js";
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
const HOUSE_ELEVENLABS_KEY = "house-elevenlabs-key-for-the-suite";
const OWN_ELEVENLABS_KEY = "alice-own-elevenlabs-key-for-the-suite";
/** Text carrying this token makes the stand-in answer 500, as an outage would. */
const REFUSE_TOKEN = "__stand_in_refuse__";
const ALICE = "alice@example.com";
const BOB = "bob@example.com";

/** What the stand-in serves for an mp3 request and for a raw PCM one. */
const STAND_IN_MP3 = Buffer.from("ID3 stand-in mp3 bytes for the voice suite");
const STAND_IN_PCM = Buffer.alloc(400, 0x7f);
const STAND_IN_VOICES = [
  {
    voice_id: "voice-aria",
    name: "Aria",
    category: "premade",
    labels: { gender: "female", description: "warm" },
  },
  {
    voice_id: "voice-brian",
    name: "Brian",
    category: "premade",
    labels: { gender: "male" },
  },
];

const { test, runSuite } = defineSuite("Dashboard voice and chat traces", {
  offline: true,
  perTestTimeoutMs: 60_000,
});

// ---------------------------------------------------------------------------
// Loopback ElevenLabs stand-in
// ---------------------------------------------------------------------------

type StandInRequest = {
  method: string;
  path: string;
  apiKey: string | null;
  body: Record<string, unknown>;
};

type ElevenLabsStandIn = {
  /** `ELEVENLABS_BASE_URL`: includes the `/v1` the handler expects. */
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

async function startElevenLabsStandIn(): Promise<ElevenLabsStandIn> {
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
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const apiKeyHeader = req.headers["xi-api-key"];
    requests.push({
      method: req.method ?? "",
      path: `${url.pathname}${url.search}`,
      apiKey: typeof apiKeyHeader === "string" ? apiKeyHeader : null,
      body,
    });

    if (req.method === "GET" && url.pathname === "/v1/voices") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ voices: STAND_IN_VOICES }));
      return;
    }
    if (
      req.method === "POST" &&
      url.pathname.startsWith("/v1/text-to-speech/")
    ) {
      if (typeof body.text === "string" && body.text.includes(REFUSE_TOKEN)) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({ detail: { message: "the stand-in is down" } }),
        );
        return;
      }
      const outputFormat = url.searchParams.get("output_format") ?? "";
      if (outputFormat.startsWith("pcm")) {
        res.setHeader("content-type", "audio/pcm");
        res.end(STAND_IN_PCM);
        return;
      }
      res.setHeader("content-type", "audio/mpeg");
      res.end(STAND_IN_MP3);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolveListen());
  });
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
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
  elevenlabs?: { apiKey: string; baseURL: string };
  chat?: { apiKey: string; baseURL: string };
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
  const dbDir = join(tempDir("neurolink-dashboard-voice-db-"), "pglite");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NEUROLINK_TRUST_MCP_CONFIG: "0",
    NEUROLINK_SKIP_MCP: "true",
    FORCE_COLOR: "0",
    NEUROLINK_DASHBOARD_PUBLIC_URL: origin,
    NEUROLINK_DASHBOARD_SECRET: randomBytes(48).toString("base64"),
    NEUROLINK_DASHBOARD_DB: dbDir,
    NEUROLINK_DASHBOARD_ALLOWED_DOMAINS: "example.com",
    NEUROLINK_DASHBOARD_OPERATORS: "",
    NEUROLINK_DASHBOARD_DAILY_BUDGET_USD: String(options.budgetUsd),
    ...(options.elevenlabs
      ? {
          ELEVENLABS_API_KEY: options.elevenlabs.apiKey,
          ELEVENLABS_BASE_URL: options.elevenlabs.baseURL,
        }
      : {}),
    ...(options.chat
      ? {
          OPENAI_COMPATIBLE_API_KEY: options.chat.apiKey,
          OPENAI_COMPATIBLE_BASE_URL: options.chat.baseURL,
          OPENAI_COMPATIBLE_MODEL: "test-model",
        }
      : {}),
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
  bytes: Buffer;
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
  const bytes = Buffer.from(await response.arrayBuffer());
  let json: unknown;
  try {
    json = bytes.length > 0 ? JSON.parse(bytes.toString("utf8")) : undefined;
  } catch {
    json = undefined;
  }
  return {
    status: response.status,
    headers: response.headers,
    bytes,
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

function detailsOf(reply: Reply): Record<string, unknown> {
  const envelope = reply.json as { error?: { details?: unknown } } | undefined;
  const details = envelope?.error?.details;
  return isRecordLike(details) ? details : {};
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

function providersOf(reply: Reply): Record<string, unknown>[] {
  const providers = dataOf(reply).providers;
  return Array.isArray(providers)
    ? (providers as Record<string, unknown>[])
    : [];
}

function voicesOf(reply: Reply): Record<string, unknown>[] {
  const voices = dataOf(reply).voices;
  return Array.isArray(voices) ? (voices as Record<string, unknown>[]) : [];
}

function tracesOf(reply: Reply): Record<string, unknown>[] {
  const traces = dataOf(reply).traces;
  return Array.isArray(traces) ? (traces as Record<string, unknown>[]) : [];
}

function byProviderOf(reply: Reply): Record<string, unknown>[] {
  const rows = dataOf(reply).byProvider;
  return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
}

/** The user's trace list once `predicate` matches an entry, polled for up to `timeoutMs`. */
/**
 * The HTTP status named by the first `error` event of an SSE body, or `undefined` when the
 * stream carried none. A streaming route answers 200 and reports a refusal as such an event.
 */
function sseErrorStatus(bytes: Uint8Array): number | undefined {
  for (const line of Buffer.from(bytes).toString("utf8").split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") {
      continue;
    }
    try {
      const event = JSON.parse(line.slice(6)) as {
        type?: unknown;
        error?: { status?: unknown };
      };
      if (event.type === "error") {
        return typeof event.error?.status === "number" ? event.error.status : 0;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

async function waitForTrace(
  cookie: string,
  predicate: (trace: Record<string, unknown>) => boolean,
  timeoutMs: number,
): Promise<Record<string, unknown> | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reply = await call("GET", "/api/dashboard/traces", { cookie });
    const found = tracesOf(reply).find(predicate);
    if (found !== undefined || Date.now() >= deadline) {
      return found;
    }
    await delay(200);
  }
}

const SPEECH_TEXT = "Hello from the voice suite.";
const SPEECH_PATH = "/v1/audio/speech";
const VOICES_PATH = "/v1/audio/voices";

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

await runSuite(async () => {
  const elevenlabs = await startElevenLabsStandIn();
  const chat = await startChatStandIn();
  const spaDir = tempDir("neurolink-dashboard-voice-spa-");
  writeSpaStandIn(spaDir);
  const verbose = process.env.NEUROLINK_DASHBOARD_SUITE_VERBOSE === "1";

  try {
    // ── A. Nothing configured ─────────────────────────────────────────────
    server = await startServer(spaDir, { budgetUsd: 3.5 });
    try {
      const alice = await devLogin(ALICE);

      await test("GET /v1/audio/voices with nothing configured is a 200 roster with no voices", async () => {
        const reply = await call("GET", VOICES_PATH, { cookie: alice.cookie });
        assert(
          reply.status === 200,
          `GET /v1/audio/voices answered ${reply.status}, expected 200`,
        );
        const providers = providersOf(reply);
        const ids = providers.map((entry) => entry.id);
        assert(
          providers.length >= 7 &&
            ids.includes("google-ai") &&
            ids.includes("elevenlabs") &&
            ids.includes("cartesia") &&
            ids.includes("openai-tts"),
          "the roster does not list the shipped text-to-speech handlers",
        );
        assert(
          providers.every(
            (entry) =>
              entry.configured === false &&
              entry.default === false &&
              entry.ownKey === false &&
              typeof entry.label === "string" &&
              Array.isArray(entry.envVars),
          ),
          "a provider reads as configured, default or own-key with every key blanked",
        );
        const eleven = providers.find((entry) => entry.id === "elevenlabs");
        assert(
          Array.isArray(eleven?.envVars) &&
            eleven.envVars.includes("ELEVENLABS_API_KEY"),
          "elevenlabs does not name ELEVENLABS_API_KEY as its variable",
        );
        assert(
          voicesOf(reply).length === 0 &&
            typeof dataOf(reply).note === "string",
          "an unconfigured server listed voices, or gave no note",
        );
      });

      await test("POST /v1/audio/speech with nothing configured is a 400 DASHBOARD_VALIDATION that names the variables", async () => {
        const reply = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          origin: server.origin,
          body: { input: SPEECH_TEXT, voice: "voice-aria" },
        });
        const error = errorOf(reply);
        assert(
          reply.status === 400 && error.code === "DASHBOARD_VALIDATION",
          `a speech request with nothing configured answered ${reply.status}, expected 400 DASHBOARD_VALIDATION`,
        );
        const message = error.message ?? "";
        assert(
          message.includes("ELEVENLABS_API_KEY") &&
            message.includes("CARTESIA_API_KEY") &&
            message.includes("GOOGLE_APPLICATION_CREDENTIALS") &&
            message.includes("Settings"),
          "the refusal does not tell the person which variables to set or that an own key would do",
        );
        const named = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          origin: server.origin,
          body: { input: SPEECH_TEXT, voice: "v", provider: "cartesia" },
        });
        assert(
          named.status === 400 &&
            errorOf(named).code === "DASHBOARD_VALIDATION" &&
            (errorOf(named).message ?? "").includes("CARTESIA_API_KEY") &&
            detailsOf(named).provider === "cartesia",
          `naming an unconfigured provider answered ${named.status}, expected a 400 naming its variable`,
        );
        const unknown = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          origin: server.origin,
          body: { input: SPEECH_TEXT, voice: "v", provider: "no-such-tts" },
        });
        assert(
          unknown.status === 400 &&
            errorOf(unknown).code === "DASHBOARD_VALIDATION",
          `an unknown provider answered ${unknown.status}, expected 400 DASHBOARD_VALIDATION`,
        );
        const malformed = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          origin: server.origin,
          body: { voice: "v" },
        });
        assert(
          malformed.status === 400 &&
            errorOf(malformed).code === "DASHBOARD_VALIDATION",
          `a body without input answered ${malformed.status}, expected 400 DASHBOARD_VALIDATION`,
        );
      });

      await test("the voice routes answer 401 without a session, and a cookie POST without an Origin is a 403 DASHBOARD_CSRF", async () => {
        const [voices, speech] = await Promise.all([
          call("GET", VOICES_PATH),
          call("POST", SPEECH_PATH, {
            origin: server.origin,
            body: { input: SPEECH_TEXT, voice: "v" },
          }),
        ]);
        assert(
          voices.status === 401 &&
            errorOf(voices).code === "DASHBOARD_UNAUTHENTICATED" &&
            speech.status === 401 &&
            errorOf(speech).code === "DASHBOARD_UNAUTHENTICATED",
          `without a session the voice routes answered ${voices.status} and ${speech.status}, expected 401 DASHBOARD_UNAUTHENTICATED`,
        );
        const noOrigin = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          body: { input: SPEECH_TEXT, voice: "v" },
        });
        assert(
          noOrigin.status === 403 &&
            errorOf(noOrigin).code === "DASHBOARD_CSRF",
          `a cookie POST with no Origin answered ${noOrigin.status}, expected 403 DASHBOARD_CSRF`,
        );
        const foreign = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          origin: "https://evil.example",
          body: { input: SPEECH_TEXT, voice: "v" },
        });
        assert(
          foreign.status === 403 && errorOf(foreign).code === "DASHBOARD_CSRF",
          `a cookie POST from a foreign Origin answered ${foreign.status}, expected 403 DASHBOARD_CSRF`,
        );
      });
    } finally {
      await server.stop();
      if (verbose) {
        console.log(server.output());
      }
    }

    // ── B. ElevenLabs on the house key, chat stand-in, budget ────────────
    server = await startServer(spaDir, {
      budgetUsd: 3.5,
      elevenlabs: { apiKey: HOUSE_ELEVENLABS_KEY, baseURL: elevenlabs.baseURL },
      chat: { apiKey: "stand-in-chat-key", baseURL: chat.baseURL },
    });
    try {
      const alice = await devLogin(ALICE);
      const bob = await devLogin(BOB);

      await test("voices lists elevenlabs configured and default, with its voices from the wire", async () => {
        elevenlabs.requests.length = 0;
        const reply = await call("GET", VOICES_PATH, { cookie: alice.cookie });
        assert(
          reply.status === 200,
          `GET /v1/audio/voices answered ${reply.status}, expected 200`,
        );
        const providers = providersOf(reply);
        const eleven = providers.find((entry) => entry.id === "elevenlabs");
        assert(
          eleven?.configured === true &&
            eleven.default === true &&
            eleven.ownKey === false,
          "elevenlabs does not read as configured and the default on the house key",
        );
        assert(
          providers
            .filter((entry) => entry.id !== "elevenlabs")
            .every(
              (entry) => entry.configured === false && entry.default === false,
            ),
          "another provider reads as configured with only the ElevenLabs key set",
        );
        const voices = voicesOf(reply);
        assert(
          voices.length === 2 &&
            voices.every(
              (voice) =>
                voice.provider === "elevenlabs" &&
                voice.language === "en" &&
                typeof voice.name === "string",
            ) &&
            voices.some(
              (voice) =>
                voice.id === "voice-aria" &&
                voice.name === "Aria" &&
                voice.gender === "female",
            ) &&
            voices.some(
              (voice) => voice.id === "voice-brian" && voice.gender === "male",
            ),
          "the voices are not the stand-in's two, labelled with the provider, language and gender",
        );
        const listing = elevenlabs.requests.find(
          (request) => request.path === "/v1/voices",
        );
        assert(
          listing !== undefined &&
            listing.method === "GET" &&
            listing.apiKey === HOUSE_ELEVENLABS_KEY,
          "the stand-in saw no voices listing on the house key",
        );
        const filtered = await call(
          `GET`,
          `${VOICES_PATH}?provider=elevenlabs`,
          {
            cookie: alice.cookie,
          },
        );
        assert(
          filtered.status === 200 && voicesOf(filtered).length === 2,
          `filtering by the configured provider answered ${filtered.status} with the wrong count`,
        );
        const other = await call(`GET`, `${VOICES_PATH}?provider=cartesia`, {
          cookie: alice.cookie,
        });
        assert(
          other.status === 400 &&
            errorOf(other).code === "DASHBOARD_VALIDATION" &&
            (errorOf(other).message ?? "").includes("CARTESIA_API_KEY"),
          `filtering by an unconfigured provider answered ${other.status}, expected a 400 naming its variable`,
        );
      });

      await test("speech on the house key answers mp3 bytes, and the ledger counts it at zero cost", async () => {
        elevenlabs.requests.length = 0;
        const reply = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          origin: server.origin,
          body: {
            input: SPEECH_TEXT,
            voice: "voice-aria",
            provider: "elevenlabs",
          },
        });
        assert(
          reply.status === 200,
          `POST /v1/audio/speech answered ${reply.status}, expected 200`,
        );
        assert(
          (reply.headers.get("content-type") ?? "").startsWith("audio/mpeg") &&
            reply.headers.get("x-neurolink-tts-provider") === "elevenlabs" &&
            reply.headers.get("content-length") === String(STAND_IN_MP3.length),
          "the mp3 answer lacks its content type, provider header or length",
        );
        assert(
          reply.bytes.equals(STAND_IN_MP3),
          "the audio bytes are not the stand-in's mp3 payload",
        );
        const synthesis = elevenlabs.requests.find((request) =>
          request.path.startsWith("/v1/text-to-speech/"),
        );
        assert(
          synthesis !== undefined &&
            synthesis.method === "POST" &&
            synthesis.path ===
              "/v1/text-to-speech/voice-aria?output_format=mp3_44100_128" &&
            synthesis.apiKey === HOUSE_ELEVENLABS_KEY &&
            synthesis.body.text === SPEECH_TEXT &&
            typeof synthesis.body.model_id === "string",
          "the stand-in did not see the house-key synthesis for that voice, text and mp3 format",
        );
        const usage = await call("GET", "/api/dashboard/usage?days=1", {
          cookie: alice.cookie,
        });
        assert(
          usage.status === 200,
          `GET /api/dashboard/usage answered ${usage.status}`,
        );
        const row = byProviderOf(usage).find(
          (entry) => entry.provider === "elevenlabs" && entry.ownKey === false,
        );
        assert(
          row !== undefined && row.requests === 1 && row.costUsd === 0,
          "the ledger holds no house-key elevenlabs row with one request at zero cost",
        );
        const budget = dataOf(usage).budget as
          | Record<string, unknown>
          | undefined;
        assert(
          budget?.spentUsd === 0 && budget.dailyLimitUsd === 3.5,
          "a zero-cost speech request moved the budget's spend",
        );
      });

      await test("a wav request wraps the provider's raw PCM in a RIFF header, as the Speak tab sends it", async () => {
        elevenlabs.requests.length = 0;
        const reply = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          origin: server.origin,
          body: {
            input: SPEECH_TEXT,
            voice: "voice-brian",
            response_format: "wav",
          },
        });
        assert(
          reply.status === 200,
          `a wav speech request answered ${reply.status}, expected 200`,
        );
        assert(
          (reply.headers.get("content-type") ?? "").startsWith("audio/wav") &&
            reply.headers.get("x-neurolink-tts-format") === "pcm16",
          "the wav answer is not labelled audio/wav built from the provider's pcm16",
        );
        assert(
          reply.bytes.length === 44 + STAND_IN_PCM.length &&
            reply.bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
            reply.bytes.subarray(8, 12).toString("ascii") === "WAVE" &&
            reply.bytes.readUInt32LE(24) === 44_100 &&
            reply.bytes.readUInt16LE(22) === 1 &&
            reply.bytes.readUInt32LE(40) === STAND_IN_PCM.length &&
            reply.bytes.subarray(44).equals(STAND_IN_PCM),
          "the wav bytes are not a 44-byte mono 44.1 kHz RIFF header over the stand-in's PCM",
        );
        const synthesis = elevenlabs.requests.find((request) =>
          request.path.startsWith("/v1/text-to-speech/"),
        );
        assert(
          synthesis !== undefined &&
            synthesis.path.endsWith("?output_format=pcm_44100"),
          "the default provider was not asked for raw PCM for a wav request",
        );
      });

      await test("the user's own ElevenLabs key rides the wire and is recorded as an own-key row", async () => {
        const sameOrigin = { cookie: alice.cookie, origin: server.origin };
        const stored = await call("PUT", "/api/dashboard/keys/elevenlabs", {
          ...sameOrigin,
          body: { apiKey: OWN_ELEVENLABS_KEY },
        });
        assert(
          stored.status === 200 &&
            dataOf(stored).provider === "elevenlabs" &&
            dataOf(stored).last4 === OWN_ELEVENLABS_KEY.slice(-4),
          `storing an own ElevenLabs key answered ${stored.status}, expected 200 with the provider and last4`,
        );
        elevenlabs.requests.length = 0;
        const reply = await call("POST", SPEECH_PATH, {
          ...sameOrigin,
          body: { input: SPEECH_TEXT, voice: "voice-aria" },
        });
        assert(
          reply.status === 200 && reply.bytes.equals(STAND_IN_MP3),
          `an own-key speech request answered ${reply.status} or the wrong bytes`,
        );
        const synthesis = elevenlabs.requests.find((request) =>
          request.path.startsWith("/v1/text-to-speech/"),
        );
        assert(
          synthesis !== undefined && synthesis.apiKey === OWN_ELEVENLABS_KEY,
          "the stand-in did not see the user's own key on the synthesis",
        );
        const roster = await call("GET", VOICES_PATH, { cookie: alice.cookie });
        const eleven = providersOf(roster).find(
          (entry) => entry.id === "elevenlabs",
        );
        assert(
          eleven?.ownKey === true && eleven.configured === true,
          "the roster does not mark elevenlabs as running on the user's own key",
        );
        const usage = await call("GET", "/api/dashboard/usage?days=1", {
          cookie: alice.cookie,
        });
        const ownRow = byProviderOf(usage).find(
          (entry) => entry.provider === "elevenlabs" && entry.ownKey === true,
        );
        assert(
          ownRow !== undefined && ownRow.requests === 1,
          "the ledger holds no own-key elevenlabs row for the request",
        );
        const bobs = await call("GET", "/api/dashboard/usage?days=1", {
          cookie: bob.cookie,
        });
        assert(
          byProviderOf(bobs).length === 0,
          "bob's ledger shows alice's speech requests",
        );
        const removed = await call("DELETE", "/api/dashboard/keys/elevenlabs", {
          ...sameOrigin,
        });
        assert(
          removed.status === 200 && dataOf(removed).deleted === true,
          `removing the own key answered ${removed.status}, expected 200`,
        );
      });

      await test("a provider failure is a 503 DASHBOARD_PROVIDER_UNAVAILABLE, and over-long text a 400", async () => {
        const reply = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          origin: server.origin,
          body: {
            input: `Please read ${REFUSE_TOKEN} aloud.`,
            voice: "voice-aria",
          },
        });
        const error = errorOf(reply);
        assert(
          reply.status === 503 &&
            error.code === "DASHBOARD_PROVIDER_UNAVAILABLE",
          `a refused synthesis answered ${reply.status}, expected 503 DASHBOARD_PROVIDER_UNAVAILABLE`,
        );
        assert(
          typeof error.message === "string" &&
            error.message.length > 0 &&
            error.message.length <= 600 &&
            !error.message.includes("\n") &&
            !error.message.includes("    at ") &&
            detailsOf(reply).provider === "elevenlabs",
          "the failure message is empty, multi-line, a stack, or does not name the provider",
        );
        const tooLong = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          origin: server.origin,
          body: { input: "a".repeat(5_001), voice: "voice-aria" },
        });
        assert(
          tooLong.status === 400 &&
            errorOf(tooLong).code === "DASHBOARD_VALIDATION" &&
            detailsOf(tooLong).ttsCode === "TTS_TEXT_TOO_LONG",
          `text over the handler's cap answered ${tooLong.status}, expected 400 DASHBOARD_VALIDATION`,
        );
      });

      await test("a chat stream on a dashboard session is traced to that user, whatever userId the body names", async () => {
        const reply = await call("POST", "/api/agent/stream", {
          cookie: alice.cookie,
          origin: server.origin,
          body: {
            input: { text: "Reply OK." },
            provider: "openai-compatible",
            model: "test-model",
            userId: bob.userId,
          },
        });
        assert(
          reply.status === 200 && reply.bytes.length > 0,
          `POST /api/agent/stream answered ${reply.status}, expected a 200 event stream`,
        );
        const trace = await waitForTrace(
          alice.cookie,
          (entry) => entry.provider === "openai-compatible",
          8_000,
        );
        assertNotNull(
          trace,
          "alice's traces hold no openai-compatible generation after her chat stream",
        );
        assert(
          typeof trace.rootName === "string" &&
            trace.rootName.includes("stream") &&
            trace.status === "ok" &&
            typeof trace.traceId === "string",
          "the chat trace summary is not an ok stream generation",
        );
        const detail = await call(
          "GET",
          `/api/dashboard/traces/${encodeURIComponent(String(trace.traceId))}`,
          { cookie: alice.cookie },
        );
        assert(
          detail.status === 200,
          `GET /api/dashboard/traces/:traceId answered ${detail.status}`,
        );
        const spans = dataOf(detail).spans as Record<string, unknown>[];
        const generation = Array.isArray(spans)
          ? spans.find((span) => span.type === "model.generation")
          : undefined;
        const attributes = (generation?.attributes ?? {}) as Record<
          string,
          unknown
        >;
        assert(
          generation !== undefined &&
            attributes["user.id"] === alice.userId &&
            attributes["ai.provider"] === "openai-compatible",
          "the generation span is missing or not stamped with the signed-in user",
        );
        const bobs = await call("GET", "/api/dashboard/traces", {
          cookie: bob.cookie,
        });
        assert(
          bobs.status === 200 && tracesOf(bobs).length === 0,
          "bob sees a trace although the session, not the body, names the user",
        );
        const probe = await call(
          "GET",
          `/api/dashboard/traces/${encodeURIComponent(String(trace.traceId))}`,
          { cookie: bob.cookie },
        );
        assert(
          probe.status === 404 && errorOf(probe).code === "DASHBOARD_NOT_FOUND",
          `bob asking for alice's chat trace answered ${probe.status}, expected 404 DASHBOARD_NOT_FOUND`,
        );
      });

      await test("the chat stream accepts the dashboard's advanced settings", async () => {
        const reply = await call("POST", "/api/agent/stream", {
          cookie: alice.cookie,
          origin: server.origin,
          body: {
            input: { text: "Reply OK." },
            provider: "openai-compatible",
            model: "test-model",
            thinkingConfig: { thinkingLevel: "low" },
            schema: {
              type: "object",
              properties: { answer: { type: "string" } },
            },
            maxSteps: 3,
            toolChoice: "none",
            fallback: [{ provider: "openai-compatible", model: "test-model" }],
            timeout: 30_000,
          },
        });
        assert(
          reply.status === 200 && reply.bytes.length > 0,
          `a stream with every advanced setting answered ${reply.status}, expected a 200 event stream`,
        );
        const refused = sseErrorStatus(reply.bytes);
        assert(
          refused !== 400,
          "the stream refused the advanced settings as a malformed request",
        );
      });

      await test("the chat stream refuses out-of-range advanced settings with a 400 error event", async () => {
        const base = {
          input: { text: "Reply OK." },
          provider: "openai-compatible",
          model: "test-model",
        };
        const variants: Array<[string, Record<string, unknown>]> = [
          ["maxSteps above 50", { maxSteps: 500 }],
          ["an unknown toolChoice", { toolChoice: "always" }],
          ["a timeout under a second", { timeout: 10 }],
          [
            "six fallbacks",
            {
              fallback: Array.from({ length: 6 }, () => ({
                provider: "openai-compatible",
              })),
            },
          ],
        ];
        for (const [label, extra] of variants) {
          const reply = await call("POST", "/api/agent/stream", {
            cookie: alice.cookie,
            origin: server.origin,
            body: { ...base, ...extra },
          });
          const status = sseErrorStatus(reply.bytes);
          assert(
            reply.status === 200 && status === 400,
            `${label} answered ${reply.status} with error event status ${String(status)}, expected a 400 error event`,
          );
        }
      });
    } finally {
      await server.stop();
      if (verbose) {
        console.log(server.output());
      }
    }

    // ── C. ElevenLabs on the house key, zero budget ───────────────────────
    server = await startServer(spaDir, {
      budgetUsd: 0,
      elevenlabs: { apiKey: HOUSE_ELEVENLABS_KEY, baseURL: elevenlabs.baseURL },
    });
    try {
      const alice = await devLogin(ALICE);

      await test("a house-key speech over budget is a 402 DASHBOARD_BUDGET_EXCEEDED before any request leaves", async () => {
        elevenlabs.requests.length = 0;
        const reply = await call("POST", SPEECH_PATH, {
          cookie: alice.cookie,
          origin: server.origin,
          body: { input: SPEECH_TEXT, voice: "voice-aria" },
        });
        assert(
          reply.status === 402 &&
            errorOf(reply).code === "DASHBOARD_BUDGET_EXCEEDED" &&
            (errorOf(reply).message ?? "").includes("elevenlabs"),
          `a house-key speech on a zero budget answered ${reply.status}, expected 402 DASHBOARD_BUDGET_EXCEEDED naming the provider`,
        );
        assert(
          !elevenlabs.requests.some((request) =>
            request.path.startsWith("/v1/text-to-speech/"),
          ),
          "a synthesis request left for the provider despite the exhausted budget",
        );
        const voices = await call("GET", VOICES_PATH, { cookie: alice.cookie });
        assert(
          voices.status === 200 && voicesOf(voices).length === 2,
          "listing voices, which costs nothing, was refused on a zero budget",
        );
      });
    } finally {
      await server.stop();
      if (verbose) {
        console.log(server.output());
      }
    }
  } finally {
    await elevenlabs.close();
    await chat.close();
  }
});
