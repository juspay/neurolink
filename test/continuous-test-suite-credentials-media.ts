#!/usr/bin/env node
/**
 * NeuroLink media credentials - continuous test suite
 *
 * Per-call and instance credentials for the media handlers (TTS, realtime
 * voice, image generation, music, avatar), and strict mode over the same
 * paths. Every upstream is a loopback stand-in that records the credential
 * each request carried, so the suite is offline:
 *
 *   - the credential a call supplies is the one the handler sends, and it
 *     wins over a host key in the environment;
 *   - instance credentials apply when the call supplies none;
 *   - under `strictCredentials`, a host key in the environment is never
 *     used: the call fails with `MISSING_CREDENTIAL` and no request is made.
 *
 * Imports from the built entry — run `pnpm run build` first.
 *
 * Run with: pnpm run test:credentials:media
 */

import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import { WebSocketServer } from "ws";

import {
  AvatarProcessor,
  ImageGenService,
  MusicProcessor,
  NeuroLink,
  REALTIME_ERROR_CODES,
  RealtimeProcessor,
  SpanStatus,
  TTSProcessor,
  getMetricsAggregator,
  isMissingCredentialError,
  runWithCredentialPolicy,
} from "../dist/index.js";
import type { NeurolinkCredentials } from "../dist/index.js";

import { assertDistFresh } from "./helpers/distFreshness.js";
import { flatPng } from "./helpers/flatPng.js";
import { assert, assertEqual, defineSuite, delay } from "./helpers/harness.js";
import {
  mockOpenAICredentials,
  startMockChatServer,
} from "./helpers/mockChatServer.js";

// Fail loudly rather than silently testing a stale build.
assertDistFresh();

const { test, runSuite } = defineSuite("NeuroLink Media Credentials", {
  offline: true,
});

// =============================================================================
// STAND-IN
// =============================================================================

type SeenRequest = {
  path: string;
  authorization?: string;
  xApiKey?: string;
  xiApiKey?: string;
};

const HOST_KEY = "host-env-key-must-not-be-sent";
/** What the stand-in's `/leaky` routes put in an upstream error body. */
const LEAKED_TOKEN = "sk-standinleakedsecret0123456789";
const LEAKED_PASSWORD = "hunter2-standin-password";
const PNG = flatPng(8, 8);
const AUDIO = Buffer.from("ID3-stand-in-audio-bytes");

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * One loopback server standing in for every media vendor. It answers the
 * few routes whose handlers need a body to finish (OpenAI speech, ElevenLabs
 * sound generation and voice list, Stability image) and refuses the rest with a 400: the
 * suite asserts on the credential a request carried, which the handler has
 * already sent by then. WebSocket upgrades stand in for the realtime APIs.
 */
async function startMediaStandIn() {
  const seen: SeenRequest[] = [];
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    seen.push({
      path,
      authorization: header(req, "authorization"),
      xApiKey: header(req, "x-api-key"),
      xiApiKey: header(req, "xi-api-key"),
    });
    req.resume();
    req.on("end", () => {
      // An upstream whose error body echoes a token and a URL with
      // credentials in it, as some vendors' errors do.
      if (path.startsWith("/leaky/")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: `rejected Bearer ${LEAKED_TOKEN} from https://admin:${LEAKED_PASSWORD}@upstream.example/v1/audio`,
            },
          }),
        );
        return;
      }
      if (
        path.endsWith("/audio/speech") ||
        path.endsWith("/sound-generation")
      ) {
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        res.end(AUDIO);
        return;
      }
      if (req.method === "GET" && path.endsWith("/voices")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            voices: [{ voice_id: "stand-in-voice", name: "Stand-in" }],
          }),
        );
        return;
      }
      if (path.includes("/stable-image/generate/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            image: PNG.toString("base64"),
            finish_reason: "SUCCESS",
          }),
        );
        return;
      }
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "stand-in: refused" }));
    });
  });
  /** Every message a realtime client sent over a socket, as text. */
  const socketMessages: string[] = [];
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket, req) => {
    seen.push({
      path: req.url ?? "",
      authorization: header(req, "authorization"),
    });
    socket.on("message", (data) => {
      socketMessages.push(String(data));
    });
    // Answer the client's first message (its session update), by which
    // time the handler is listening for the reply.
    socket.once("message", () => {
      socket.send(
        JSON.stringify({
          type: "session.created",
          session: { id: "stand-in" },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    http: `http://127.0.0.1:${port}`,
    ws: `ws://127.0.0.1:${port}`,
    seen,
    socketMessages,
    count: (): number => seen.length,
    /** Requests recorded since `mark`. */
    since: (mark: number): SeenRequest[] => seen.slice(mark),
    close: async (): Promise<void> => {
      for (const client of sockets.clients) {
        client.terminate();
      }
      sockets.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const standIn = await startMediaStandIn();
const chat = await startMockChatServer();

/** Every outbound `fetch`, wherever it goes, so "no request" means none. */
let outboundFetches = 0;
/**
 * Fetches aimed anywhere but loopback (a vendor's own default address). They
 * are answered here with a refusal, never sent: the suite stays offline.
 */
let offHostFetches = 0;
const realFetch = globalThis.fetch;
const fetchUrl = (input: Parameters<typeof fetch>[0]): string =>
  input instanceof Request ? input.url : String(input);
globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
  outboundFetches += 1;
  const { hostname } = new URL(fetchUrl(args[0]));
  if (hostname !== "127.0.0.1" && hostname !== "localhost") {
    offHostFetches += 1;
    return Promise.resolve(
      new Response(JSON.stringify({ error: "stand-in: off-host refused" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
  }
  return realFetch(...args);
}) as typeof fetch;

// The host's own keys, and base URLs aimed at the stand-in: if a handler
// fell back to the environment, the stand-in would record the host key.
const HOST_ENV: Record<string, string> = {
  OPENAI_API_KEY: HOST_KEY,
  ELEVENLABS_API_KEY: HOST_KEY,
  ELEVENLABS_BASE_URL: standIn.http,
  BEATOVEN_API_KEY: HOST_KEY,
  BEATOVEN_BASE_URL: standIn.http,
  GOOGLE_AI_LYRIA_API_KEY: HOST_KEY,
  LYRIA_BASE_URL: standIn.http,
  REPLICATE_API_TOKEN: HOST_KEY,
  REPLICATE_BASE_URL: standIn.http,
  DID_API_KEY: HOST_KEY,
  DID_BASE_URL: standIn.http,
  HEYGEN_API_KEY: HOST_KEY,
  HEYGEN_BASE_URL: standIn.http,
  STABILITY_API_KEY: HOST_KEY,
  STABILITY_BASE_URL: standIn.http,
  FISH_AUDIO_API_KEY: HOST_KEY,
  FISH_AUDIO_BASE_URL: standIn.http,
  CARTESIA_API_KEY: HOST_KEY,
  CARTESIA_BASE_URL: standIn.http,
};
for (const [name, value] of Object.entries(HOST_ENV)) {
  process.env[name] = value;
}

/** Run `fn`, ignoring how it ends: the assertions are on what was sent. */
async function settle(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

function neurolink(config: Record<string, unknown> = {}): NeuroLink {
  return new NeuroLink({ conversationMemory: { enabled: false }, ...config });
}

/** The text provider every `generate`/`stream` call here needs, on loopback. */
const chatCredentials = mockOpenAICredentials(chat);

function sentHostKey(requests: SeenRequest[]): boolean {
  return requests.some((request) =>
    [request.authorization, request.xApiKey, request.xiApiKey, request.path]
      .filter((value): value is string => value !== undefined)
      .some((value) => value.includes(HOST_KEY)),
  );
}

/**
 * Assert a strict call failed for the missing credential and nothing left
 * the process: no request reached the stand-in and no `fetch` was made.
 */
async function assertStrictRefusal(
  label: string,
  fn: () => Promise<unknown>,
): Promise<void> {
  const mark = standIn.count();
  const fetchesBefore = outboundFetches;
  const error = await settle(fn);
  assert(error !== undefined, `${label}: the strict call did not fail`);
  assert(
    isMissingCredentialError(error),
    `${label}: the failure is not the missing-credential error`,
  );
  assertEqual(
    standIn.count() - mark,
    0,
    `${label}: requests reached the stand-in`,
  );
  assertEqual(
    outboundFetches - fetchesBefore,
    0,
    `${label}: outbound fetches were made`,
  );
}

// =============================================================================
// TTS
// =============================================================================

await test("TTS: per-call credentials.tts reach generate({ tts }) and beat the env key", async () => {
  const mark = standIn.count();
  const result = await neurolink().generate({
    input: { text: "Hello there." },
    provider: "openai",
    model: "gpt-4o-mini",
    tts: { enabled: true, provider: "openai-tts" },
    credentials: {
      ...chatCredentials,
      tts: { openai: { apiKey: "tts-call-key", baseURL: standIn.http } },
    },
  });
  const speech = standIn
    .since(mark)
    .filter((request) => request.path.endsWith("/audio/speech"));
  assertEqual(speech.length, 1, "speech requests made");
  assertEqual(
    speech[0]?.authorization,
    "Bearer tts-call-key",
    "the speech request did not carry the per-call key",
  );
  assert(result.audio !== undefined, "generate returned no audio");
});

await test("TTS: instance credentials apply, and a per-call slice wins over them", async () => {
  const nl = neurolink({
    credentials: {
      ...chatCredentials,
      tts: { openai: { apiKey: "tts-instance-key", baseURL: standIn.http } },
    },
  });
  let mark = standIn.count();
  await nl.generate({
    input: { text: "Instance key." },
    provider: "openai",
    model: "gpt-4o-mini",
    tts: { enabled: true, provider: "openai-tts" },
  });
  assertEqual(
    standIn.since(mark).find((r) => r.path.endsWith("/audio/speech"))
      ?.authorization,
    "Bearer tts-instance-key",
    "the instance key was not the one sent",
  );

  mark = standIn.count();
  await nl.generate({
    input: { text: "Per-call key." },
    provider: "openai",
    model: "gpt-4o-mini",
    tts: { enabled: true, provider: "openai-tts" },
    // A per-call `tts.openai` slice replaces the instance's whole (the
    // merge is per top-level key, as it is for `stt`), so it names its own
    // base URL.
    credentials: {
      tts: { openai: { apiKey: "tts-call-key", baseURL: standIn.http } },
    },
  });
  const request = standIn
    .since(mark)
    .find((r) => r.path.endsWith("/audio/speech"));
  assertEqual(
    request?.authorization,
    "Bearer tts-call-key",
    "the per-call key did not win over the instance key",
  );
});

await test("TTS: stream({ tts }) synthesizes with the call's credentials while the consumer reads", async () => {
  const mark = standIn.count();
  const result = await neurolink().stream({
    input: { text: "Say something short." },
    provider: "openai",
    model: "gpt-4o-mini",
    tts: { enabled: true, provider: "openai-tts", useAiResponse: true },
    credentials: {
      ...chatCredentials,
      tts: { openai: { apiKey: "tts-stream-key", baseURL: standIn.http } },
    },
  });
  // Consumed from outside the call's async scope, as a server would.
  await new Promise<void>((resolve) => setImmediate(resolve));
  for await (const chunk of result.stream) {
    void chunk;
  }
  const speech = standIn
    .since(mark)
    .filter((request) => request.path.endsWith("/audio/speech"));
  assert(speech.length > 0, "no speech request was made for the stream");
  assert(
    speech.every(
      (request) => request.authorization === "Bearer tts-stream-key",
    ),
    "a streamed speech request did not carry the per-call key",
  );
});

await test("TTS: TTSProcessor.synthesize and getVoices take credentials directly", async () => {
  const credentials: NeurolinkCredentials = {
    tts: { openai: { apiKey: "tts-direct-key", baseURL: standIn.http } },
  };
  const mark = standIn.count();
  const audio = await TTSProcessor.synthesize(
    "Direct call.",
    "openai-tts",
    {},
    credentials,
  );
  assert(audio.size > 0, "synthesize returned no audio");
  assertEqual(
    standIn.since(mark)[0]?.authorization,
    "Bearer tts-direct-key",
    "the direct synthesize call did not carry its key",
  );
  // OpenAI's voice list is static and makes no request, so it cannot show
  // where a key went. ElevenLabs fetches its list: the request must reach the
  // stand-in, carry the key passed here and not the host's, and the list
  // returned must be the stand-in's.
  const voicesMark = standIn.count();
  const voices = await TTSProcessor.getVoices(
    "elevenlabs",
    {},
    {
      tts: {
        elevenlabs: { apiKey: "xi-voices-direct-key", baseURL: standIn.http },
      },
    },
  );
  const voiceRequests = standIn
    .since(voicesMark)
    .filter((request) => request.path.endsWith("/voices"));
  assertEqual(voiceRequests.length, 1, "getVoices did not make one request");
  assertEqual(
    voiceRequests[0]?.xiApiKey,
    "xi-voices-direct-key",
    "the getVoices request did not carry the key passed to it",
  );
  assert(!sentHostKey(voiceRequests), "the host env key was sent");
  assertEqual(
    voices.map((voice) => voice.id).join(","),
    "stand-in-voice",
    "getVoices did not return the stand-in's list",
  );
});

await test("TTS: ElevenLabs takes its slice and the env key is not sent", async () => {
  const mark = standIn.count();
  await settle(() =>
    TTSProcessor.synthesize(
      "Eleven.",
      "elevenlabs",
      {},
      { tts: { elevenlabs: { apiKey: "xi-call-key", baseURL: standIn.http } } },
    ),
  );
  const requests = standIn.since(mark);
  assert(requests.length > 0, "no ElevenLabs request was made");
  assert(
    requests.every((request) => request.xiApiKey === "xi-call-key"),
    "an ElevenLabs request did not carry the per-call key",
  );
  assert(!sentHostKey(requests), "the host env key was sent");
});

await test("TTS strict: a handler built outside strict mode, on the env base URL, is not reused by a strict call with the same slice", async () => {
  // A slice with a key and no base URL: outside strict mode its handler
  // takes ELEVENLABS_BASE_URL (the stand-in) from the environment.
  const credentials: NeurolinkCredentials = {
    tts: { elevenlabs: { apiKey: "xi-shared-slice-key" } },
  };
  let mark = standIn.count();
  await settle(() =>
    TTSProcessor.synthesize("Not strict.", "elevenlabs", {}, credentials),
  );
  assert(
    standIn.since(mark).some((r) => r.xiApiKey === "xi-shared-slice-key"),
    "control: the call outside strict mode did not reach the env base URL",
  );

  // The same slice object in a strict call: the environment's base URL is
  // never read, so the request goes to the vendor's own address (refused
  // locally), not to the stand-in.
  mark = standIn.count();
  const offHostBefore = offHostFetches;
  await settle(() =>
    runWithCredentialPolicy({ strict: true }, () =>
      TTSProcessor.synthesize("Strict.", "elevenlabs", {}, credentials),
    ),
  );
  assertEqual(
    standIn.count() - mark,
    0,
    "the strict call reused a handler holding the env base URL",
  );
  assert(
    offHostFetches > offHostBefore,
    "the strict call did not go to the vendor's own address",
  );
});

await test("TTS: synthesizeStream started in a credential scope and read outside it sends the scope's credentials", async () => {
  async function* text(): AsyncGenerator<string> {
    yield "Streamed from a scope.";
  }
  const mark = standIn.count();
  const stream = runWithCredentialPolicy(
    {
      strict: false,
      credentials: {
        tts: {
          elevenlabs: { apiKey: "xi-scope-stream-key", baseURL: standIn.http },
        },
      },
    },
    () => TTSProcessor.synthesizeStream(text(), "elevenlabs", {}),
  );
  // Read from outside the scope, as a server's response writer would.
  await new Promise<void>((resolve) => setImmediate(resolve));
  await settle(async () => {
    for await (const chunk of stream) {
      void chunk;
    }
  });
  const requests = standIn.since(mark);
  assert(requests.length > 0, "the stream made no request to the stand-in");
  assert(
    requests.every((request) => request.xiApiKey === "xi-scope-stream-key"),
    "a streamed request did not carry the scope's key",
  );
  assert(!sentHostKey(requests), "the host env key was sent");
});

await test("TTS: a provider error's token and URL credentials are redacted in the span status", async () => {
  const before = getMetricsAggregator().getSpans().length;
  const error = await settle(() =>
    TTSProcessor.synthesize(
      "Leaky upstream.",
      "openai-tts",
      {},
      {
        tts: {
          openai: { apiKey: "tts-leaky-key", baseURL: `${standIn.http}/leaky` },
        },
      },
    ),
  );
  assert(error !== undefined, "control: the leaky upstream did not fail");
  const failed = getMetricsAggregator()
    .getSpans()
    .slice(before)
    .filter((span) => span.status === SpanStatus.ERROR);
  assert(failed.length > 0, "no failed span was recorded");
  for (const span of failed) {
    const message = String(span.statusMessage ?? "");
    assert(message.length > 0, "the failed span carries no status message");
    assert(
      !message.includes(LEAKED_TOKEN),
      "a failed span's status message carries the upstream token",
    );
    assert(
      !message.includes(LEAKED_PASSWORD),
      "a failed span's status message carries a URL's password",
    );
  }
});

await test("TTS strict: a host env key is never used", async () => {
  const strict = neurolink({
    strictCredentials: true,
    credentials: chatCredentials,
  });
  // generate() reports a TTS failure in `ttsMetadata` and returns without
  // audio; a missing credential keeps that contract and its own code.
  const mark = standIn.count();
  const result = await strict.generate({
    input: { text: "No key." },
    provider: "openai",
    model: "gpt-4o-mini",
    tts: { enabled: true, provider: "openai-tts" },
  });
  assert(result.audio === undefined, "a strict call without a key got audio");
  assertEqual(
    result.ttsMetadata?.error?.code,
    "MISSING_CREDENTIAL",
    "the TTS failure is not reported as the missing credential",
  );
  assertEqual(standIn.count() - mark, 0, "requests reached the stand-in");

  for (const provider of [
    "openai-tts",
    "elevenlabs",
    "fish-audio",
    "cartesia",
  ]) {
    await assertStrictRefusal(`TTSProcessor.synthesize("${provider}")`, () =>
      runWithCredentialPolicy({ strict: true }, () =>
        TTSProcessor.synthesize("No key.", provider, {}),
      ),
    );
  }
});

await test("TTS strict: supplied credentials are the ones sent", async () => {
  const mark = standIn.count();
  await neurolink({ strictCredentials: true }).generate({
    input: { text: "Strict, with a key." },
    provider: "openai",
    model: "gpt-4o-mini",
    tts: { enabled: true, provider: "openai-tts" },
    credentials: {
      ...chatCredentials,
      tts: { openai: { apiKey: "tts-strict-key", baseURL: standIn.http } },
    },
  });
  const requests = standIn.since(mark);
  assertEqual(
    requests.find((r) => r.path.endsWith("/audio/speech"))?.authorization,
    "Bearer tts-strict-key",
    "the strict call did not send the supplied key",
  );
  assert(!sentHostKey(requests), "the host env key was sent");
});

// =============================================================================
// REALTIME
// =============================================================================

await test("Realtime: connect() sends the credentials.realtime key, not the env key", async () => {
  const mark = standIn.count();
  const session = await RealtimeProcessor.connect(
    "openai-realtime",
    { provider: "openai-realtime", timeout: 5000 },
    undefined,
    { realtime: { openai: { apiKey: "rt-call-key", baseURL: standIn.ws } } },
  );
  assert(session.id.length > 0, "connect returned no session");
  assert(
    RealtimeProcessor.isConnected("openai-realtime"),
    "the session opened with call credentials is not the provider's session",
  );
  await RealtimeProcessor.disconnect("openai-realtime");
  assertEqual(
    standIn.since(mark)[0]?.authorization,
    "Bearer rt-call-key",
    "the realtime upgrade did not carry the per-call key",
  );
});

await test("Realtime: instance credentials reach connect() through the call scope", async () => {
  const mark = standIn.count();
  await runWithCredentialPolicy(
    {
      strict: false,
      credentials: {
        realtime: { openai: { apiKey: "rt-scope-key", baseURL: standIn.ws } },
      },
    },
    async () => {
      await RealtimeProcessor.connect("openai-realtime", {
        provider: "openai-realtime",
        timeout: 5000,
      });
      await RealtimeProcessor.disconnect("openai-realtime");
    },
  );
  assertEqual(
    standIn.since(mark)[0]?.authorization,
    "Bearer rt-scope-key",
    "the realtime upgrade did not carry the scoped key",
  );
});

await test("Realtime: a second connect while the first is still opening is refused, not raced", async () => {
  const open = (key: string) =>
    RealtimeProcessor.connect(
      "openai-realtime",
      { provider: "openai-realtime", timeout: 5000 },
      undefined,
      { realtime: { openai: { apiKey: key, baseURL: standIn.ws } } },
    );
  const outcomes = await Promise.allSettled([open("rt-a"), open("rt-b")]);
  await RealtimeProcessor.disconnect("openai-realtime");
  assertEqual(
    outcomes.map((outcome) => outcome.status).join(","),
    "fulfilled,rejected",
    "both overlapping connects ran, or neither did",
  );
  assert(
    !RealtimeProcessor.isConnected("openai-realtime"),
    "a session was left open after disconnect",
  );
});

await test("Realtime: a session opened in one tenant's credential scope is not reachable from another tenant's", async () => {
  const provider = "openai-realtime";
  const tenant = (key: string): NeurolinkCredentials => ({
    realtime: { openai: { apiKey: key, baseURL: standIn.ws } },
  });
  const sentText = (text: string): boolean =>
    standIn.socketMessages.some((message) => message.includes(text));
  try {
    await runWithCredentialPolicy(
      { strict: true, credentials: tenant("rt-tenant-a") },
      async () => {
        await RealtimeProcessor.connect(provider, { provider, timeout: 5000 });
        assert(
          RealtimeProcessor.getSession(provider) !== null,
          "tenant A's own scope cannot see the session it opened",
        );
      },
    );

    const fromB = await runWithCredentialPolicy(
      { strict: true, credentials: tenant("rt-tenant-b") },
      async () => ({
        sent: await settle(() =>
          RealtimeProcessor.sendText(provider, "tenant-b-text"),
        ),
        session: RealtimeProcessor.getSession(provider),
        connected: RealtimeProcessor.isConnected(provider),
        disconnected: await settle(() =>
          RealtimeProcessor.disconnect(provider),
        ),
      }),
    );
    assertEqual(
      (fromB.sent as { code?: unknown } | undefined)?.code,
      REALTIME_ERROR_CODES.SESSION_NOT_ACTIVE,
      "tenant B's sendText was not refused as session-not-active",
    );
    assertEqual(fromB.session, null, "tenant B can read tenant A's session");
    assert(!fromB.connected, "tenant B sees tenant A's session as connected");
    await delay(100);
    assert(!sentText("tenant-b-text"), "tenant B's text reached A's session");
    assert(
      RealtimeProcessor.isConnected(provider),
      "tenant B's disconnect closed tenant A's session",
    );

    // Tenant A, in a later call with the same credentials, still reaches it.
    await runWithCredentialPolicy(
      { strict: true, credentials: tenant("rt-tenant-a") },
      () => RealtimeProcessor.sendText(provider, "tenant-a-text"),
    );
    await delay(100);
    assert(
      sentText("tenant-a-text"),
      "tenant A's text did not reach its session",
    );
    // Host code (no credential scope) sees and can close it.
    assert(
      RealtimeProcessor.getSession(provider) !== null,
      "host code cannot see the session",
    );
  } finally {
    await RealtimeProcessor.disconnect(provider);
  }
  assert(
    !RealtimeProcessor.isConnected(provider),
    "host code's disconnect left the session open",
  );
});

await test("Realtime strict: no connection is opened without credentials", async () => {
  for (const provider of ["openai-realtime", "gemini-live"] as const) {
    await assertStrictRefusal(`RealtimeProcessor.connect("${provider}")`, () =>
      runWithCredentialPolicy({ strict: true }, () =>
        RealtimeProcessor.connect(provider, { provider, timeout: 2000 }),
      ),
    );
    assert(
      !RealtimeProcessor.isConnected(provider),
      "a refused connect left a session behind",
    );
  }
});

// =============================================================================
// IMAGE
// =============================================================================

await test("Image: per-call credentials reach an image provider and beat the env key", async () => {
  const mark = standIn.count();
  const result = await neurolink().generate({
    input: { text: "A flat square." },
    provider: "stability",
    model: "stable-image-core",
    credentials: {
      stability: { apiKey: "img-call-key", baseURL: standIn.http },
    },
  });
  const requests = standIn.since(mark);
  assertEqual(requests.length, 1, "image requests made");
  assertEqual(
    requests[0]?.authorization,
    "Bearer img-call-key",
    "the image request did not carry the per-call key",
  );
  assert(result.imageOutput?.base64 !== undefined, "no image came back");
});

await test("Image: ImageGenService passes request and service credentials through", async () => {
  const service = new ImageGenService({
    defaultProvider: "stability",
    defaultModel: "stable-image-core",
    credentials: {
      stability: { apiKey: "img-service-key", baseURL: standIn.http },
    },
  });
  let mark = standIn.count();
  const fromService = await service.generate({ prompt: "A flat square." });
  assert(fromService.success, "the service-credential request failed");
  assertEqual(
    standIn.since(mark)[0]?.authorization,
    "Bearer img-service-key",
    "the service credentials were not the ones sent",
  );

  mark = standIn.count();
  const fromRequest = await service.generate({
    prompt: "A flat square.",
    credentials: { stability: { apiKey: "img-request-key" } },
  });
  assert(fromRequest.success, "the request-credential request failed");
  assertEqual(
    standIn.since(mark)[0]?.authorization,
    "Bearer img-request-key",
    "the request credentials did not win over the service's",
  );
});

await test("Image strict: ImageGenService never falls back to the env key", async () => {
  const service = new ImageGenService({
    defaultProvider: "stability",
    defaultModel: "stable-image-core",
    strictCredentials: true,
  });
  const mark = standIn.count();
  const fetchesBefore = outboundFetches;
  const refused = await service.generate({ prompt: "A flat square." });
  assert(!refused.success, "a strict request without credentials succeeded");
  assertEqual(standIn.count() - mark, 0, "requests reached the stand-in");
  assertEqual(outboundFetches - fetchesBefore, 0, "outbound fetches were made");

  // Strictness follows the call the service runs inside when it is not
  // configured: the same service object serves a strict and a lax caller.
  const ambient = new ImageGenService({
    defaultProvider: "stability",
    defaultModel: "stable-image-core",
  });
  const strictMark = standIn.count();
  const inStrictCall = await runWithCredentialPolicy({ strict: true }, () =>
    ambient.generate({ prompt: "A flat square." }),
  );
  assert(!inStrictCall.success, "the service ignored the strict call scope");
  assertEqual(
    standIn.count() - strictMark,
    0,
    "a strict call scope still reached the stand-in",
  );
  const withCredentials = await runWithCredentialPolicy(
    {
      strict: true,
      credentials: {
        stability: { apiKey: "img-strict-key", baseURL: standIn.http },
      },
    },
    () => ambient.generate({ prompt: "A flat square." }),
  );
  assert(withCredentials.success, "a strict call with credentials failed");
  assertEqual(
    standIn.seen[standIn.seen.length - 1]?.authorization,
    "Bearer img-strict-key",
    "the strict call's credentials were not the ones sent",
  );
});

// =============================================================================
// MUSIC
// =============================================================================

await test("Music: each handler sends the credentials.music key, not the env key", async () => {
  const cases: Array<{
    provider: string;
    credentials: NeurolinkCredentials;
    sent: (request: SeenRequest) => boolean;
  }> = [
    {
      provider: "elevenlabs-music",
      credentials: {
        music: {
          elevenlabs: { apiKey: "music-xi-key", baseURL: standIn.http },
        },
      },
      sent: (request) => request.xiApiKey === "music-xi-key",
    },
    {
      provider: "beatoven",
      credentials: {
        music: { beatoven: { apiKey: "music-bv-key", baseURL: standIn.http } },
      },
      sent: (request) => request.authorization === "Bearer music-bv-key",
    },
    {
      provider: "lyria",
      credentials: {
        music: { lyria: { apiKey: "music-ly-key", baseURL: standIn.http } },
      },
      sent: (request) => request.path.includes("key=music-ly-key"),
    },
    {
      provider: "replicate",
      credentials: {
        music: {
          replicate: { apiToken: "music-rp-key", baseUrl: standIn.http },
        },
      },
      sent: (request) => request.authorization === "Token music-rp-key",
    },
  ];
  for (const { provider, credentials, sent } of cases) {
    const mark = standIn.count();
    await settle(() =>
      neurolink().generate({
        input: { text: "A short calm loop." },
        output: {
          mode: "music",
          music: { provider, prompt: "A short calm loop.", duration: 5 },
        },
        credentials,
      }),
    );
    const requests = standIn.since(mark);
    assert(requests.length > 0, `${provider}: no request was made`);
    assert(
      requests.every(sent),
      `${provider}: a request did not carry the per-call key`,
    );
    assert(!sentHostKey(requests), `${provider}: the host env key was sent`);
  }
});

await test("Music: instance credentials, the top-level Replicate slice and a direct processor call", async () => {
  let mark = standIn.count();
  const result = await neurolink({
    credentials: {
      music: {
        elevenlabs: { apiKey: "music-inst-key", baseURL: standIn.http },
      },
    },
  }).generate({
    input: { text: "A short calm loop." },
    output: {
      mode: "music",
      music: { provider: "elevenlabs-music", prompt: "calm", duration: 5 },
    },
  });
  assert(result.music !== undefined, "no music came back");
  assertEqual(
    standIn.since(mark)[0]?.xiApiKey,
    "music-inst-key",
    "the instance key was not the one sent",
  );

  mark = standIn.count();
  await settle(() =>
    MusicProcessor.generate(
      "replicate",
      { prompt: "calm", duration: 5 },
      { replicate: { apiToken: "shared-rp-key", baseUrl: standIn.http } },
    ),
  );
  assertEqual(
    standIn.since(mark)[0]?.authorization,
    "Token shared-rp-key",
    "the top-level Replicate slice did not reach the music handler",
  );
});

await test("Music strict: a host env key is never used", async () => {
  const strict = neurolink({ strictCredentials: true });
  for (const provider of [
    "elevenlabs-music",
    "beatoven",
    "lyria",
    "replicate",
  ]) {
    await assertStrictRefusal(`music provider "${provider}"`, () =>
      strict.generate({
        input: { text: "calm" },
        output: {
          mode: "music",
          music: { provider, prompt: "calm", duration: 5 },
        },
      }),
    );
  }
  const mark = standIn.count();
  await strict.generate({
    input: { text: "calm" },
    output: {
      mode: "music",
      music: { provider: "elevenlabs-music", prompt: "calm", duration: 5 },
    },
    credentials: {
      music: {
        elevenlabs: { apiKey: "music-strict-key", baseURL: standIn.http },
      },
    },
  });
  assertEqual(
    standIn.since(mark)[0]?.xiApiKey,
    "music-strict-key",
    "the strict call did not send the supplied key",
  );
});

// =============================================================================
// AVATAR
// =============================================================================

await test("Avatar: each handler sends the credentials.avatar key, not the env key", async () => {
  const cases: Array<{
    provider: string;
    credentials: NeurolinkCredentials;
    sent: (request: SeenRequest) => boolean;
    extra?: Record<string, unknown>;
  }> = [
    {
      provider: "d-id",
      credentials: {
        avatar: { did: { apiKey: "avatar-did-key", baseURL: standIn.http } },
      },
      sent: (request) => request.authorization === "Basic avatar-did-key",
    },
    {
      provider: "heygen",
      credentials: {
        avatar: { heygen: { apiKey: "avatar-hg-key", baseURL: standIn.http } },
      },
      sent: (request) => request.xApiKey === "avatar-hg-key",
      // HeyGen drives a catalog avatar from text; it takes no audio buffer.
      extra: { avatarId: "stand-in-avatar", audio: undefined },
    },
    {
      provider: "replicate",
      credentials: {
        avatar: {
          replicate: { apiToken: "avatar-rp-key", baseUrl: standIn.http },
        },
      },
      sent: (request) => request.authorization === "Token avatar-rp-key",
    },
  ];
  for (const { provider, credentials, sent, extra } of cases) {
    const mark = standIn.count();
    await settle(() =>
      neurolink().generate({
        input: { text: "Hello." },
        output: {
          mode: "avatar",
          avatar: {
            provider,
            image: PNG,
            audio: AUDIO,
            text: "Hello.",
            ...extra,
          },
        },
        credentials,
      }),
    );
    const requests = standIn.since(mark);
    assert(requests.length > 0, `${provider}: no request was made`);
    assert(
      requests.every(sent),
      `${provider}: a request did not carry the per-call key`,
    );
    assert(!sentHostKey(requests), `${provider}: the host env key was sent`);
  }
});

await test("Avatar: instance credentials and a direct processor call", async () => {
  let mark = standIn.count();
  await settle(() =>
    neurolink({
      credentials: {
        avatar: { did: { apiKey: "avatar-inst-key", baseURL: standIn.http } },
      },
    }).generate({
      input: { text: "Hello." },
      output: {
        mode: "avatar",
        avatar: { provider: "d-id", image: PNG, text: "Hello." },
      },
    }),
  );
  assertEqual(
    standIn.since(mark)[0]?.authorization,
    "Basic avatar-inst-key",
    "the instance key was not the one sent",
  );

  mark = standIn.count();
  await settle(() =>
    AvatarProcessor.generate(
      "d-id",
      { image: PNG, text: "Hello." },
      {
        avatar: { did: { apiKey: "avatar-direct-key", baseURL: standIn.http } },
      },
    ),
  );
  assertEqual(
    standIn.since(mark)[0]?.authorization,
    "Basic avatar-direct-key",
    "the direct call did not carry its key",
  );
});

await test("Avatar strict: a host env key is never used", async () => {
  const strict = neurolink({ strictCredentials: true });
  for (const provider of ["d-id", "heygen", "replicate"]) {
    await assertStrictRefusal(`avatar provider "${provider}"`, () =>
      strict.generate({
        input: { text: "Hello." },
        output: {
          mode: "avatar",
          avatar: { provider, image: PNG, audio: AUDIO, text: "Hello." },
        },
      }),
    );
  }
});

// =============================================================================
// UNCHANGED DEFAULT
// =============================================================================

await test("Not strict: a per-call baseURL without its own key is refused, and the host key goes nowhere", async () => {
  const mark = standIn.count();
  const fetchesBefore = outboundFetches;
  const error = await settle(() =>
    TTSProcessor.synthesize(
      "Hello.",
      "openai-tts",
      {},
      {
        tts: { openai: { baseURL: standIn.http } },
      },
    ),
  );
  assert(
    isMissingCredentialError(error),
    "a baseURL with no key was not refused as a missing credential",
  );
  assertEqual(standIn.count() - mark, 0, "a request reached the base URL");
  assertEqual(outboundFetches - fetchesBefore, 0, "an outbound fetch was made");
});

await test("Default (not strict): the env key is still what a call without credentials sends", async () => {
  const mark = standIn.count();
  await neurolink().generate({
    input: { text: "calm" },
    output: {
      mode: "music",
      music: { provider: "elevenlabs-music", prompt: "calm", duration: 5 },
    },
  });
  assertEqual(
    standIn.since(mark)[0]?.xiApiKey,
    HOST_KEY,
    "the env key was not used by a call without credentials",
  );
});

// =============================================================================
// TEARDOWN
// =============================================================================

globalThis.fetch = realFetch;
await standIn.close();
await chat.close();

await runSuite();
