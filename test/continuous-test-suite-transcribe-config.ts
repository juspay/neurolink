#!/usr/bin/env tsx
/**
 * Continuous Test Suite: speech-to-text settings as configuration.
 *
 * A host that serves several tenants from one process cannot set
 * `process.env` per request, so every STT setting has to be reachable from
 * the `NeuroLink` constructor or from the `transcribe()` /
 * `transcribeStream()` call. For each setting this suite proves four things
 * through the public surface (`NeuroLink` from `../dist/index.js`):
 *
 *   1. the environment variable alone still works;
 *   2. the option wins over a conflicting variable;
 *   3. the constructor default is used when the call omits the option;
 *   4. the per-call option wins over the constructor default.
 *
 * Engines and text models are loopback HTTP stand-ins that record what
 * reached them, so "which base URL was called" is an observation and not an
 * inference: every case names the stand-in that must receive the request and
 * checks that the others received nothing. Two cases use a synthetic engine
 * registered through `STTProcessor.registerHandler` (the public injection
 * hook), where the thing under test is what the pipeline does with the
 * engine's answer rather than where the request goes.
 *
 * No API key is read and nothing leaves this machine.
 *
 * Run: pnpm run test:transcribe:config
 *      (or: pnpm exec tsx test/continuous-test-suite-transcribe-config.ts)
 */
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  assert,
  assertEqual,
  defineSuite,
  tempDir,
} from "./helpers/harness.js";
import "./helpers/requireFreshDist.js";
import {
  NeuroLink,
  STTError,
  STTProcessor,
  isSTTProviderConfigured,
  registerDefaultSTTHandlers,
  resolveDefaultSTTProvider,
} from "../dist/index.js";
import type {
  STTHandler,
  STTOptions,
  STTResult,
  TranscribeStreamEvent,
} from "../dist/index.js";

const { test, runSuite } = defineSuite("Transcribe (settings as options)", {
  offline: true,
});

// ---------------------------------------------------------------------------
// Environment: nothing configured except what a case sets for itself.
// ---------------------------------------------------------------------------

const BLANKED_ENV = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_STT_API_KEY",
  "OPENAI_STT_BASE_URL",
  "OPENAI_STT_MODEL",
  "OPENAI_STT_TIMEOUT_MS",
  "OPENAI_STT_LID_MODEL",
  "OPENAI_STT_PRIOR_LANGUAGE_FORM",
  "OPENAI_STT_VOCABULARY_PROMPT",
  "DEEPGRAM_API_KEY",
  "DEEPGRAM_BASE_URL",
  "ELEVENLABS_API_KEY",
  "ELEVENLABS_BASE_URL",
  "ELEVENLABS_STT_BASE_URL",
  "GOOGLE_API_KEY",
  "GOOGLE_AI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AZURE_SPEECH_KEY",
  "AZURE_SPEECH_REGION",
  "LITELLM_API_KEY",
  "LITELLM_BASE_URL",
  "NEUROLINK_STT_PROVIDER",
  "NEUROLINK_STT_MODEL",
  "NEUROLINK_STT_LANGUAGE",
  "NEUROLINK_STT_ENDPOINTS",
  "NEUROLINK_STT_REWRITE_PROVIDER",
  "NEUROLINK_STT_REWRITE_MODEL",
  "NEUROLINK_STT_OUTPUT_PROVIDER",
  "NEUROLINK_STT_OUTPUT_MODEL",
  "NEUROLINK_STT_CORRECT_WHOLE",
  "NEUROLINK_STT_VAD",
  "TYPESAFE_API_KEY",
  "AI_GATEWAY_API_KEY",
  "LAYA_API_KEY",
  "LAYA_BASE_URL",
  "XOR_API_KEY",
  "XOR_BASE_URL",
  "PERPLEXITY_API_KEY",
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "SUBQ_API_KEY",
  "OPENAI_DECISIONS_BASE_URL",
  "OPENAI_DECISIONS_MODEL",
  "SCALEDOWN_API_KEY",
  "SCALEDOWN_BASE_URL",
  "SCALEDOWN_MODEL",
] as const;
for (const name of BLANKED_ENV) {
  delete process.env[name];
}
// The built-in local engine must never answer for a request that was meant
// for a stand-in: an explicit empty directory and no download.
process.env.NEUROLINK_WHISTLE_AUTO_DOWNLOAD = "0";
process.env.NEUROLINK_WHISTLE_DIR = tempDir("neurolink-whistle-empty-");

async function withEnv<T>(
  values: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, process.env[name]);
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Loopback stand-ins
// ---------------------------------------------------------------------------

type Seen = {
  path: string;
  authorization: string | undefined;
  model: string | undefined;
  language: string | undefined;
  prompt: string | undefined;
};

type StandIn = {
  readonly name: string;
  readonly url: string;
  readonly seen: Seen[];
  close(): Promise<void>;
};

const REWRITTEN = "We shipped the release today.";

/**
 * One server that answers every wire this suite uses, by path: an
 * OpenAI-compatible `/audio/transcriptions`, ElevenLabs' `/speech-to-text`,
 * Deepgram's `/listen` and an OpenAI-wire `/chat/completions`. A path
 * containing `/slow/` is answered 700 ms late.
 */
async function startStandIn(name: string): Promise<StandIn> {
  const seen: Seen[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = req.url ?? "";
      const body = Buffer.concat(chunks).toString("latin1");
      const field = (key: string): string | undefined =>
        body.match(new RegExp(`name="${key}"\\r\\n\\r\\n([^\\r]*)`))?.[1];
      let reply: unknown;
      let sse: string | undefined;
      let model = field("model");
      if (path.includes("/chat/completions")) {
        let streamed = false;
        try {
          const parsed: { model?: unknown; stream?: unknown } =
            JSON.parse(body);
          model = typeof parsed.model === "string" ? parsed.model : undefined;
          streamed = parsed.stream === true;
        } catch {
          model = undefined;
        }
        if (streamed) {
          // A provider that asks for a stream gets one: the same answer as
          // one content delta, a finish reason and the terminal marker.
          const chunk = (delta: object, finish: string | null): string =>
            `data: ${JSON.stringify({
              id: "stand-in",
              object: "chat.completion.chunk",
              created: 1,
              model: model ?? "stand-in",
              choices: [{ index: 0, delta, finish_reason: finish }],
            })}\n\n`;
          sse =
            chunk({ role: "assistant", content: REWRITTEN }, null) +
            chunk({}, "stop") +
            "data: [DONE]\n\n";
        }
        reply = {
          id: "stand-in",
          object: "chat.completion",
          created: 1,
          model: model ?? "stand-in",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: REWRITTEN },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        };
      } else if (path.includes("/listen")) {
        model =
          new URL(path, "http://stand-in").searchParams.get("model") ?? "";
        reply = {
          metadata: {
            request_id: "stand-in",
            created: "2026-01-01T00:00:00Z",
            duration: 1,
            channels: 1,
            models: [],
          },
          results: {
            channels: [
              {
                alternatives: [
                  { transcript: `${name} words`, confidence: 0.9, words: [] },
                ],
              },
            ],
          },
        };
      } else if (path.includes("/speech-to-text")) {
        model = field("model_id");
        reply = { text: `${name} words`, language_code: "en", words: [] };
      } else if (path.includes("/models")) {
        reply = { object: "list", data: [] };
      } else {
        reply = { text: `${name} words`, language: "en" };
      }
      seen.push({
        path,
        authorization: req.headers.authorization,
        model,
        language: field("language"),
        prompt: field("prompt"),
      });
      const send = () => {
        if (sse !== undefined) {
          res.setHeader("content-type", "text/event-stream");
          res.end(sse);
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(reply));
      };
      if (path.includes("/slow/")) {
        setTimeout(send, 700);
      } else {
        send();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    name,
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The engine each level of configuration points at. */
const ENV = await startStandIn("env");
const CTOR = await startStandIn("ctor");
const CALL = await startStandIn("call");
/** Two text models, reached as two different providers. */
const CHAT_OPENAI = await startStandIn("chat-openai");
const CHAT_LITELLM = await startStandIn("chat-litellm");
const ALL = [ENV, CTOR, CALL, CHAT_OPENAI, CHAT_LITELLM];

const transcriptions = (s: StandIn): Seen[] =>
  s.seen.filter((r) => !r.path.includes("/chat/completions"));
const chats = (s: StandIn): Seen[] =>
  s.seen.filter((r) => r.path.includes("/chat/completions"));

/**
 * Runs `fn` and returns the engine requests `target` received during it,
 * after checking that there was at least one and that no other stand-in
 * received an engine request.
 */
async function expectEngine(
  target: StandIn,
  what: string,
  fn: () => Promise<unknown>,
): Promise<Seen[]> {
  const before = new Map(ALL.map((s) => [s, transcriptions(s).length]));
  await fn();
  for (const s of ALL) {
    const got = transcriptions(s).length - (before.get(s) ?? 0);
    if (s === target) {
      assert(got >= 1, `${what}: the ${s.name} stand-in must be called`);
    } else {
      assertEqual(got, 0, `${what}: the ${s.name} stand-in must not be called`);
    }
  }
  return transcriptions(target).slice(before.get(target) ?? 0);
}

/** As `expectEngine`, for the text-model requests of the two chat stand-ins. */
async function expectChat(
  target: StandIn,
  what: string,
  fn: () => Promise<unknown>,
): Promise<Seen[]> {
  const before = new Map(ALL.map((s) => [s, chats(s).length]));
  await fn();
  for (const s of ALL) {
    const got = chats(s).length - (before.get(s) ?? 0);
    if (s === target) {
      assert(got >= 1, `${what}: the ${s.name} model must be called`);
    } else {
      assertEqual(got, 0, `${what}: the ${s.name} model must not be called`);
    }
  }
  return chats(target).slice(before.get(target) ?? 0);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function wavOf(samples: Float32Array, sampleRate = 16000): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const AUDIO = wavOf(new Float32Array(16000));

/**
 * Three seconds of synthetic voiced speech: a glottal pulse train at a
 * wandering ~110 Hz pitch, shaped by three vowel formants that change every
 * 250 ms syllable. Both detectors call it speech, so each one reports a final
 * of its own and the label on it names the detector that ran.
 */
function voicedSamples(): number[] {
  const rate = 16000;
  const vowels = [
    [730, 1090, 2440],
    [270, 2290, 3010],
    [300, 870, 2240],
    [530, 1840, 2480],
    [570, 840, 2410],
  ];
  const bandwidths = [80, 100, 120];
  const state = bandwidths.map(() => [0, 0]);
  const raw: number[] = [];
  let phase = 0;
  for (let i = 0; i < 3 * rate; i++) {
    const t = i / rate;
    const formants = vowels[Math.floor(t / 0.25) % vowels.length];
    const pitch =
      110 +
      25 * Math.sin(2 * Math.PI * 0.7 * t) +
      10 * Math.sin(6 * Math.PI * t);
    phase += pitch / rate;
    let pulse = 0;
    if (phase >= 1) {
      phase -= 1;
      pulse = 1;
    }
    let y = 0;
    for (let k = 0; k < 3; k++) {
      const r = Math.exp((-Math.PI * bandwidths[k]) / rate);
      const a1 = 2 * r * Math.cos((2 * Math.PI * formants[k]) / rate);
      const yk =
        (1 - r) * pulse * (k === 0 ? 1 : 0.5) +
        a1 * state[k][0] -
        r * r * state[k][1];
      state[k][1] = state[k][0];
      state[k][0] = yk;
      y += yk;
    }
    raw.push(y * Math.pow(Math.sin(Math.PI * ((t % 0.25) / 0.25)), 0.6));
  }
  const peak = raw.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  return raw.map((v) => (v / peak) * 0.5);
}

/**
 * PCM16 frames of two shaped-noise bursts: speech for the energy gate, not for
 * Silero. With `voiced`, a stretch of synthetic speech follows, which both
 * detectors find.
 */
function burstFrames(voiced = false): AsyncGenerator<Buffer> {
  let state = 7;
  const rand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000 - 0.5;
  };
  const rate = 16000;
  const out: number[] = [];
  const quiet = (seconds: number) => {
    for (let i = 0; i < seconds * rate; i++) {
      out.push(rand() * 0.002);
    }
  };
  quiet(1.2);
  for (let b = 0; b < 2; b++) {
    const n = 2 * rate;
    for (let i = 0; i < n; i++) {
      out.push(
        rand() * 0.6 * Math.min(1, i / (0.05 * rate), (n - i) / (0.05 * rate)),
      );
    }
    quiet(1.2);
  }
  if (voiced) {
    out.push(...voicedSamples());
    quiet(1.5);
  }
  const pcm = wavOf(Float32Array.from(out)).subarray(44);
  return (async function* frames() {
    for (let at = 0; at < pcm.length; at += 3200) {
      yield pcm.subarray(at, at + 3200);
      await new Promise<void>((r) => setImmediate(r));
    }
  })();
}

/** A synthetic engine: records the options it was handed and answers `result`. */
function stub(
  name: string,
  result: Omit<Partial<STTResult>, "metadata"> & { text: string },
): { calls: STTOptions[] } {
  const calls: STTOptions[] = [];
  const handler: STTHandler = {
    isConfigured: () => true,
    getSupportedFormats: () => ["wav"],
    transcribe: async (_audio, options = {}) => {
      calls.push(options);
      return { confidence: 1, ...result, metadata: { latency: 0 } };
    },
  };
  STTProcessor.registerHandler(name, handler);
  return { calls };
}

async function expectSTTError(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    assert(error instanceof STTError, "the failure must be a typed STTError");
    return;
  }
  throw new Error("the call was expected to throw and did not");
}

// The environment's own named endpoints, as a deployment would declare them.
// They are registered once, the way the first transcription of a process
// registers them, before any case changes another variable.
const ENV_ENDPOINTS = JSON.stringify({
  "env-asr": { baseURL: `${ENV.url}/env-asr/v1` },
  "shared-asr": { baseURL: `${ENV.url}/shared/v1` },
});
process.env.NEUROLINK_STT_ENDPOINTS = ENV_ENDPOINTS;
STTProcessor.clearHandlers();
registerDefaultSTTHandlers();
stub("config-warmup", { text: "warm" });
// The first transcription registers the shipped handlers from the
// environment as it is at that moment; doing it here keeps a case's own
// variables out of the process-wide registry.
await new NeuroLink().transcribe({ audio: AUDIO, provider: "config-warmup" });

const noRewrite = { rewrite: false as const, guard: "none" as const };

/** An instance with nothing configured: every setting comes from the environment. */
const plain = new NeuroLink();

// ---------------------------------------------------------------------------
// Fallback engine (no environment name; constructor default, then the call)
// ---------------------------------------------------------------------------

await test("fallback: the constructor's stt.fallback takes a call whose engine fails, and the call's own fallback replaces it", async () => {
  // Nothing listens on port 1, so the primary engine always fails.
  const tenant = new NeuroLink({
    stt: {
      provider: "dead-asr",
      fallback: { provider: "ctor-fallback", when: ["error"] },
    },
    credentials: {
      stt: {
        endpoints: {
          "dead-asr": { baseURL: "http://127.0.0.1:1/v1" },
          "ctor-fallback": { baseURL: `${CTOR.url}/v1` },
          "call-fallback": { baseURL: `${CALL.url}/v1` },
        },
      },
    },
  });
  let fromDefault: { engine?: { fallbackUsed?: boolean } } = {};
  await expectEngine(CTOR, "constructor fallback", async () => {
    fromDefault = await tenant.transcribe({
      audio: AUDIO,
      correction: noRewrite,
      routing: { probe: false },
    });
  });
  assertEqual(
    fromDefault.engine?.fallbackUsed,
    true,
    "the result must say the fallback engine took the request",
  );

  await expectEngine(CALL, "call fallback over constructor", () =>
    tenant.transcribe({
      audio: AUDIO,
      correction: noRewrite,
      routing: { probe: false },
      fallback: { provider: "call-fallback", when: ["error"] },
    }),
  );
});

// ---------------------------------------------------------------------------
// NEUROLINK_STT_PROVIDER
// ---------------------------------------------------------------------------

await test("provider: NEUROLINK_STT_PROVIDER alone, then the constructor's stt.provider over it, then the call's provider over both", async () => {
  const tenant = new NeuroLink({
    stt: { provider: "ctor-asr" },
    credentials: {
      stt: { endpoints: { "ctor-asr": { baseURL: `${CTOR.url}/v1` } } },
    },
  });
  await withEnv({ NEUROLINK_STT_PROVIDER: "env-asr" }, async () => {
    const env = await expectEngine(ENV, "env alone", () =>
      plain.transcribe({ audio: AUDIO }),
    );
    assert(
      env[0].path.startsWith("/env-asr/v1/audio/transcriptions"),
      "the variable must pick the endpoint it names",
    );

    await expectEngine(CTOR, "constructor over env", () =>
      tenant.transcribe({ audio: AUDIO }),
    );

    await expectEngine(CALL, "call over constructor", () =>
      tenant.transcribe({
        audio: AUDIO,
        provider: "call-asr",
        credentials: {
          stt: { endpoints: { "call-asr": { baseURL: `${CALL.url}/v1` } } },
        },
      }),
    );

    await expectEngine(CTOR, "an empty call provider is the default", () =>
      tenant.transcribe({ audio: AUDIO, provider: "  " }),
    );
  });
});

await test("provider: the constructor default also picks the engine of a stream, and an unknown one fails the call", async () => {
  const { calls } = stub("config-stream", { text: "stream words" });
  const tenant = new NeuroLink({
    stt: { provider: "config-stream", vad: { engine: "energy" } },
  });
  await withEnv({ NEUROLINK_STT_PROVIDER: "env-asr" }, async () => {
    const engines = new Set<string>();
    const before = ALL.reduce((n, s) => n + transcriptions(s).length, 0);
    for await (const event of tenant.transcribeStream({
      audio: burstFrames(),
    })) {
      if (event.type === "final") {
        engines.add(event.engine);
      }
    }
    assertEqual(
      ALL.reduce((n, s) => n + transcriptions(s).length, 0),
      before,
      "the env provider's endpoint must not hear the stream",
    );
    assert(calls.length >= 1, "the constructor's engine must hear the stream");
    assertEqual(
      [...engines].join(","),
      "config-stream",
      "every final must come from the constructor's engine",
    );
  });
  await expectSTTError(() =>
    new NeuroLink({ stt: { provider: "no-such-engine" } }).transcribe({
      audio: AUDIO,
    }),
  );
});

// ---------------------------------------------------------------------------
// NEUROLINK_STT_ENDPOINTS
// ---------------------------------------------------------------------------

await test("endpoints: the env list alone, a constructor endpoint of the same name over it, a per-call one over both, and no state shared between instances", async () => {
  const tenant = new NeuroLink({
    credentials: {
      stt: { endpoints: { "shared-asr": { baseURL: `${CTOR.url}/v1` } } },
    },
  });
  const env = await expectEngine(ENV, "env alone", () =>
    plain.transcribe({ audio: AUDIO, provider: "shared-asr" }),
  );
  assert(
    env[0].path.startsWith("/shared/v1/audio/transcriptions"),
    "the env endpoint must be called at its own base URL",
  );

  await expectEngine(CTOR, "constructor over env", () =>
    tenant.transcribe({ audio: AUDIO, provider: "shared-asr" }),
  );

  await expectEngine(CALL, "call over constructor", () =>
    tenant.transcribe({
      audio: AUDIO,
      provider: "Shared-ASR",
      credentials: {
        stt: { endpoints: { "shared-asr": { baseURL: `${CALL.url}/v1` } } },
      },
    }),
  );

  await expectEngine(ENV, "another instance afterwards", () =>
    plain.transcribe({ audio: AUDIO, provider: "shared-asr" }),
  );
  await expectEngine(CTOR, "the same instance afterwards", () =>
    tenant.transcribe({ audio: AUDIO, provider: "shared-asr" }),
  );
  assertEqual(
    process.env.NEUROLINK_STT_ENDPOINTS,
    ENV_ENDPOINTS,
    "a configured endpoint list must not be written to the environment",
  );
});

await test("endpoints: a configured list resolves as the default provider and keeps its own key, model and settings", async () => {
  const configured = {
    endpoints: {
      "tenant-asr": {
        baseURL: `${CTOR.url}/tenant/v1`,
        apiKey: "tenant-key",
        model: "tenant-model",
        priorLanguageForm: "prior-{lang}",
        vocabularyPrompt: false,
      },
    },
  };
  await withEnv(
    {
      NEUROLINK_STT_PROVIDER: "tenant-asr",
      OPENAI_STT_API_KEY: "env-whisper-key",
      OPENAI_STT_MODEL: "env-whisper-model",
    },
    async () => {
      assertEqual(
        resolveDefaultSTTProvider(configured),
        "tenant-asr",
        "a name from the configured list must resolve as the default",
      );
      assert(
        resolveDefaultSTTProvider() !== "tenant-asr",
        "without the configured list the name is not an endpoint",
      );
      assert(
        !isSTTProviderConfigured("tenant-asr"),
        "an endpoint is not a shipped provider",
      );
      const tenant = new NeuroLink({ credentials: { stt: configured } });
      const seen = await expectEngine(CTOR, "configured default", () =>
        tenant.transcribe({
          audio: AUDIO,
          languagePrior: "hi",
          dictionary: [{ term: "NeuroLink", heardAs: ["neural link"] }],
          correction: noRewrite,
        }),
      );
      assertEqual(seen[0].authorization, "Bearer tenant-key");
      assertEqual(seen[0].model, "tenant-model");
      assertEqual(seen[0].language, "prior-hi");
      assertEqual(
        seen[0].prompt,
        undefined,
        "vocabularyPrompt: false must keep the dictionary off the wire",
      );
    },
  );
});

// ---------------------------------------------------------------------------
// NEUROLINK_STT_MODEL, NEUROLINK_STT_LANGUAGE
// ---------------------------------------------------------------------------

await test("model: NEUROLINK_STT_MODEL alone, stt.model over it, the call's model over both, and neither default follows a per-call provider", async () => {
  const tenant = new NeuroLink({ stt: { model: "ctor-model" } });
  await withEnv(
    { NEUROLINK_STT_PROVIDER: "env-asr", NEUROLINK_STT_MODEL: "env-model" },
    async () => {
      const env = await expectEngine(ENV, "env alone", () =>
        plain.transcribe({ audio: AUDIO }),
      );
      assertEqual(env[0].model, "env-model");

      const ctor = await expectEngine(ENV, "constructor over env", () =>
        tenant.transcribe({ audio: AUDIO }),
      );
      assertEqual(ctor[0].model, "ctor-model");

      const call = await expectEngine(ENV, "call over constructor", () =>
        tenant.transcribe({ audio: AUDIO, model: "call-model" }),
      );
      assertEqual(call[0].model, "call-model");

      const other = await expectEngine(ENV, "per-call provider", () =>
        tenant.transcribe({ audio: AUDIO, provider: "shared-asr" }),
      );
      assert(
        other[0].model !== "ctor-model" && other[0].model !== "env-model",
        "a call that names its own provider must not inherit a default model",
      );
    },
  );
});

await test("language: NEUROLINK_STT_LANGUAGE alone, stt.language over it, the call's language over both", async () => {
  const tenant = new NeuroLink({ stt: { language: "ta" } });
  await withEnv(
    { NEUROLINK_STT_PROVIDER: "env-asr", NEUROLINK_STT_LANGUAGE: "hi" },
    async () => {
      const env = await expectEngine(ENV, "env alone", () =>
        plain.transcribe({ audio: AUDIO }),
      );
      assertEqual(env[0].language, "hi");

      const ctor = await expectEngine(ENV, "constructor over env", () =>
        tenant.transcribe({ audio: AUDIO }),
      );
      assertEqual(ctor[0].language, "ta");

      const call = await expectEngine(ENV, "call over constructor", () =>
        tenant.transcribe({ audio: AUDIO, language: "en" }),
      );
      assertEqual(call[0].language, "en");

      const auto = await expectEngine(ENV, "call asks for detection", () =>
        tenant.transcribe({ audio: AUDIO, language: "auto" }),
      );
      assertEqual(
        auto[0].language,
        undefined,
        "an explicit auto must leave the language to the engine",
      );
    },
  );
});

// ---------------------------------------------------------------------------
// OPENAI_STT_* (the OpenAI-compatible handler)
// ---------------------------------------------------------------------------

await test("OPENAI_STT_BASE_URL / _API_KEY / _MODEL: the variables alone, credentials.stt.whisper on the constructor over them, per call over both, merged field by field", async () => {
  const tenant = new NeuroLink({
    credentials: {
      stt: {
        whisper: {
          baseURL: `${CTOR.url}/v1`,
          apiKey: "ctor-key",
          model: "ctor-whisper",
        },
      },
    },
  });
  await withEnv(
    {
      OPENAI_STT_BASE_URL: `${ENV.url}/v1`,
      OPENAI_STT_API_KEY: "env-key",
      OPENAI_STT_MODEL: "env-whisper",
    },
    async () => {
      const env = await expectEngine(ENV, "env alone", () =>
        plain.transcribe({ audio: AUDIO, provider: "whisper" }),
      );
      assertEqual(env[0].authorization, "Bearer env-key");
      assertEqual(env[0].model, "env-whisper");

      const ctor = await expectEngine(CTOR, "constructor over env", () =>
        tenant.transcribe({ audio: AUDIO, provider: "whisper" }),
      );
      assertEqual(ctor[0].authorization, "Bearer ctor-key");
      assertEqual(ctor[0].model, "ctor-whisper");

      const call = await expectEngine(CALL, "call over constructor", () =>
        tenant.transcribe({
          audio: AUDIO,
          provider: "whisper",
          credentials: {
            stt: {
              whisper: {
                baseURL: `${CALL.url}/v1`,
                apiKey: "call-key",
                model: "call-whisper",
              },
            },
          },
        }),
      );
      assertEqual(call[0].authorization, "Bearer call-key");
      assertEqual(call[0].model, "call-whisper");

      const merged = await expectEngine(CTOR, "call sets one field", () =>
        tenant.transcribe({
          audio: AUDIO,
          provider: "whisper",
          credentials: { stt: { whisper: { model: "call-whisper" } } },
        }),
      );
      assertEqual(merged[0].authorization, "Bearer ctor-key");
      assertEqual(merged[0].model, "call-whisper");
    },
  );
});

await test("OPENAI_STT_PRIOR_LANGUAGE_FORM / _VOCABULARY_PROMPT: the variables alone, the whisper slice over them on the constructor and per call", async () => {
  const dictionary = [{ term: "NeuroLink", heardAs: ["neural link"] }];
  const request = {
    audio: AUDIO,
    provider: "whisper",
    languagePrior: "hi",
    dictionary,
    correction: noRewrite,
  };
  const tenant = new NeuroLink({
    credentials: {
      stt: {
        whisper: { priorLanguageForm: "ctor-{lang}", vocabularyPrompt: true },
      },
    },
  });
  await withEnv(
    {
      OPENAI_STT_BASE_URL: `${ENV.url}/v1`,
      OPENAI_STT_PRIOR_LANGUAGE_FORM: "env-{lang}",
      OPENAI_STT_VOCABULARY_PROMPT: "0",
    },
    async () => {
      const env = await expectEngine(ENV, "env alone", () =>
        plain.transcribe(request),
      );
      assertEqual(env[0].language, "env-hi");
      assertEqual(
        env[0].prompt,
        undefined,
        "the variable turns the prompt off",
      );

      const ctor = await expectEngine(ENV, "constructor over env", () =>
        tenant.transcribe(request),
      );
      assertEqual(ctor[0].language, "ctor-hi");
      assert(
        ctor[0].prompt?.includes("NeuroLink") === true,
        "the slice must turn the vocabulary prompt back on",
      );

      const call = await expectEngine(ENV, "call over constructor", () =>
        tenant.transcribe({
          ...request,
          credentials: {
            stt: {
              whisper: {
                priorLanguageForm: "call-{lang}",
                vocabularyPrompt: false,
              },
            },
          },
        }),
      );
      assertEqual(call[0].language, "call-hi");
      assertEqual(call[0].prompt, undefined, "the call turns it off again");
    },
  );
});

await test("OPENAI_STT_TIMEOUT_MS: the variable alone, the whisper slice's timeoutMs over it on the constructor and per call", async () => {
  // The stand-in answers `/slow/` after 700 ms: a 150 ms budget fails, a
  // 10 s one succeeds.
  const slow = `${ENV.url}/slow/v1`;
  const patient = new NeuroLink({
    credentials: { stt: { whisper: { timeoutMs: 10_000 } } },
  });
  const request = { audio: AUDIO, provider: "whisper" };
  await withEnv(
    { OPENAI_STT_BASE_URL: slow, OPENAI_STT_TIMEOUT_MS: "150" },
    async () => {
      await expectSTTError(() => plain.transcribe(request));
      const ctor = await patient.transcribe(request);
      assertEqual(ctor.text, "env words", "the constructor budget must win");
      await expectSTTError(() =>
        patient.transcribe({
          ...request,
          credentials: { stt: { whisper: { timeoutMs: 150 } } },
        }),
      );
    },
  );
  await withEnv(
    { OPENAI_STT_BASE_URL: slow, OPENAI_STT_TIMEOUT_MS: "10000" },
    async () => {
      const env = await plain.transcribe(request);
      assertEqual(env.text, "env words", "the variable alone must apply");
    },
  );
});

// ---------------------------------------------------------------------------
// ELEVENLABS_STT_BASE_URL, DEEPGRAM_BASE_URL
// ---------------------------------------------------------------------------

for (const engine of [
  {
    provider: "elevenlabs-stt",
    slice: "elevenlabs" as const,
    keyEnv: "ELEVENLABS_API_KEY",
    baseEnv: "ELEVENLABS_STT_BASE_URL",
    path: "/v1/speech-to-text",
  },
  {
    provider: "deepgram",
    slice: "deepgram" as const,
    keyEnv: "DEEPGRAM_API_KEY",
    baseEnv: "DEEPGRAM_BASE_URL",
    path: "/v1/listen",
  },
]) {
  await test(`${engine.baseEnv}: the variable alone, credentials.stt.${engine.slice}.baseURL on the constructor over it, per call over both`, async () => {
    const tenant = new NeuroLink({
      credentials: {
        stt: { [engine.slice]: { baseURL: `${CTOR.url}/v1` } },
      },
    });
    await withEnv(
      { [engine.keyEnv]: "test-key", [engine.baseEnv]: `${ENV.url}/v1` },
      async () => {
        const env = await expectEngine(ENV, "env alone", () =>
          plain.transcribe({ audio: AUDIO, provider: engine.provider }),
        );
        assert(
          env[0].path.startsWith(engine.path),
          "the request must use the engine's own route",
        );

        await expectEngine(CTOR, "constructor over env", () =>
          tenant.transcribe({ audio: AUDIO, provider: engine.provider }),
        );

        await expectEngine(CALL, "call over constructor", () =>
          tenant.transcribe({
            audio: AUDIO,
            provider: engine.provider,
            credentials: {
              stt: { [engine.slice]: { baseURL: `${CALL.url}/v1` } },
            },
          }),
        );
      },
    );
  });
}

// ---------------------------------------------------------------------------
// NEUROLINK_STT_REWRITE_* and NEUROLINK_STT_OUTPUT_*
// ---------------------------------------------------------------------------

/** Two text providers, each at its own stand-in, for an instance to choose between. */
const TEXT_CREDENTIALS = {
  openai: { apiKey: "sk-stand-in", baseURL: `${CHAT_OPENAI.url}/v1` },
  litellm: { apiKey: "sk-stand-in", baseURL: `${CHAT_LITELLM.url}/v1` },
};
stub("config-rewrite", { text: "we shipped the release today" });

await test("rewrite: NEUROLINK_STT_REWRITE_PROVIDER / _MODEL alone, stt.rewrite over them, the call's correction.rewrite over both", async () => {
  const envOnly = new NeuroLink({ credentials: TEXT_CREDENTIALS });
  const tenant = new NeuroLink({
    credentials: TEXT_CREDENTIALS,
    stt: { rewrite: { provider: "openai", model: "ctor-rewrite" } },
  });
  const request = {
    audio: AUDIO,
    provider: "config-rewrite",
    correction: {
      guard: "none" as const,
      rewrite: { mode: "always" as const },
    },
  };
  await withEnv(
    {
      NEUROLINK_STT_REWRITE_PROVIDER: "litellm",
      NEUROLINK_STT_REWRITE_MODEL: "env-rewrite",
    },
    async () => {
      const env = await expectChat(CHAT_LITELLM, "env alone", async () => {
        const result = await envOnly.transcribe(request);
        assertEqual(result.text, REWRITTEN, "the rewrite must be applied");
      });
      assertEqual(env[0].model, "env-rewrite");

      const ctor = await expectChat(CHAT_OPENAI, "constructor over env", () =>
        tenant.transcribe(request),
      );
      assertEqual(ctor[0].model, "ctor-rewrite");

      const call = await expectChat(CHAT_LITELLM, "call over constructor", () =>
        tenant.transcribe({
          ...request,
          correction: {
            guard: "none",
            rewrite: {
              mode: "always",
              provider: "litellm",
              model: "call-rewrite",
            },
          },
        }),
      );
      assertEqual(call[0].model, "call-rewrite");
    },
  );
});

await test("output: NEUROLINK_STT_OUTPUT_PROVIDER / _MODEL alone, stt.output over them, the call's output over both, and the rewrite's setting as the last resort", async () => {
  const envOnly = new NeuroLink({ credentials: TEXT_CREDENTIALS });
  const tenant = new NeuroLink({
    credentials: TEXT_CREDENTIALS,
    stt: { output: { provider: "openai", model: "ctor-output" } },
  });
  const rewriteOnly = new NeuroLink({
    credentials: TEXT_CREDENTIALS,
    stt: { rewrite: { provider: "openai", model: "ctor-rewrite" } },
  });
  const request = {
    audio: AUDIO,
    provider: "config-rewrite",
    correction: { enabled: false },
    output: { languages: ["es"], timeoutMs: 5000 },
  };
  await withEnv(
    {
      NEUROLINK_STT_OUTPUT_PROVIDER: "litellm",
      NEUROLINK_STT_OUTPUT_MODEL: "env-output",
    },
    async () => {
      const env = await expectChat(CHAT_LITELLM, "env alone", () =>
        envOnly.transcribe(request),
      );
      assertEqual(env[0].model, "env-output");

      const ctor = await expectChat(CHAT_OPENAI, "constructor over env", () =>
        tenant.transcribe(request),
      );
      assertEqual(ctor[0].model, "ctor-output");

      const call = await expectChat(CHAT_LITELLM, "call over constructor", () =>
        tenant.transcribe({
          ...request,
          output: {
            languages: ["es"],
            timeoutMs: 5000,
            provider: "litellm",
            model: "call-output",
          },
        }),
      );
      assertEqual(call[0].model, "call-output");

      const own = await expectChat(
        CHAT_LITELLM,
        "the env output setting over the constructor's rewrite",
        () => rewriteOnly.transcribe(request),
      );
      assertEqual(own[0].model, "env-output");
    },
  );
  const fallback = await expectChat(
    CHAT_OPENAI,
    "the constructor's rewrite when nothing names an output model",
    () => rewriteOnly.transcribe(request),
  );
  assertEqual(fallback[0].model, "ctor-rewrite");
});

// ---------------------------------------------------------------------------
// NEUROLINK_STT_CORRECT_WHOLE
// ---------------------------------------------------------------------------

await test("whole-transcript correction: NEUROLINK_STT_CORRECT_WHOLE alone, stt.wholeTranscript over it, the call's correction.wholeTranscript over both", async () => {
  stub("config-segments", {
    text: "we shipped neural link. neural link is fast.",
    segments: [
      { index: 0, text: "we shipped neural link.", isFinal: true },
      { index: 1, text: "neural link is fast.", isFinal: true },
    ],
  });
  const request = {
    audio: AUDIO,
    provider: "config-segments",
    dictionary: [{ term: "NeuroLink", heardAs: ["neural link"] }],
    correction: noRewrite,
  };
  /** Per-segment correction rewrites the segments; a whole-transcript one leaves them as the engine wrote them. */
  const segmentsCorrected = async (
    instance: InstanceType<typeof NeuroLink>,
    wholeTranscript?: boolean,
  ): Promise<boolean> => {
    const result = await instance.transcribe({
      ...request,
      correction:
        wholeTranscript === undefined
          ? noRewrite
          : { ...noRewrite, wholeTranscript },
    });
    assert(
      result.text.includes("NeuroLink") && !result.text.includes("neural link"),
      "the transcript itself must be corrected either way",
    );
    return (result.segments ?? []).every((s) => s.text.includes("NeuroLink"));
  };
  const whole = new NeuroLink({ stt: { wholeTranscript: true } });
  const perSegment = new NeuroLink({ stt: { wholeTranscript: false } });

  assertEqual(await segmentsCorrected(plain), true, "default: per segment");
  assertEqual(await segmentsCorrected(whole), false, "constructor default");
  assertEqual(await segmentsCorrected(whole, false), true, "call over ctor");
  assertEqual(await segmentsCorrected(plain, true), false, "call alone");
  await withEnv({ NEUROLINK_STT_CORRECT_WHOLE: "1" }, async () => {
    assertEqual(await segmentsCorrected(plain), false, "env alone");
    assertEqual(await segmentsCorrected(perSegment), true, "ctor over env");
    assertEqual(await segmentsCorrected(plain, false), true, "call over env");
    assertEqual(await segmentsCorrected(perSegment, true), false, "call wins");
  });
});

// ---------------------------------------------------------------------------
// NEUROLINK_STT_VAD
// ---------------------------------------------------------------------------

await test("speech detector: NEUROLINK_STT_VAD alone, stt.vad over it, the call's streaming.vad over both", async () => {
  stub("config-vad", { text: "burst words" });
  /**
   * The detectors that produced the stream's finals. A stream that reports an
   * error, or ends with no final at all, fails the case: an empty answer must
   * never pass for "not the energy gate".
   */
  const detectors = async (
    instance: InstanceType<typeof NeuroLink>,
    engine?: "silero" | "energy",
  ): Promise<string> => {
    const events: TranscribeStreamEvent[] = [];
    for await (const event of instance.transcribeStream({
      audio: burstFrames(true),
      provider: "config-vad",
      ...(engine ? { streaming: { vad: { engine } } } : {}),
    })) {
      events.push(event);
    }
    assertEqual(
      events.filter((e) => e.type === "error").length,
      0,
      "the stream reported an error",
    );
    const finals = events.flatMap((e) => (e.type === "final" ? [e.vad] : []));
    assert(finals.length > 0, "the stream produced no final");
    return [...new Set(finals)].sort().join(",");
  };
  const energy = new NeuroLink({ stt: { vad: { engine: "energy" } } });
  const silero = new NeuroLink({ stt: { vad: { engine: "silero" } } });

  // The audio is two noise bursts, then synthetic voiced speech. The energy
  // gate finds all three and labels its finals "energy"; Silero finds only the
  // voiced stretch and labels its final "silero". Each answer is exact.
  await withEnv({ NEUROLINK_STT_VAD: "energy" }, async () => {
    assertEqual(await detectors(plain), "energy", "env alone");
  });
  await withEnv({ NEUROLINK_STT_VAD: "silero" }, async () => {
    assertEqual(await detectors(plain), "silero", "env alone picks silero");
    assertEqual(await detectors(energy), "energy", "constructor over env");
    assertEqual(await detectors(plain, "energy"), "energy", "call over env");
  });
  await withEnv({ NEUROLINK_STT_VAD: "energy" }, async () => {
    assertEqual(await detectors(silero), "silero", "constructor over env");
    assertEqual(await detectors(silero, "energy"), "energy", "call over ctor");
    assertEqual(
      await detectors(energy, "silero"),
      "silero",
      "call over constructor",
    );
  });
});

// ---------------------------------------------------------------------------
// strictCredentials: the host's environment is never a credential source
// ---------------------------------------------------------------------------

/** Whether `error`, or anything on its cause chain, is MISSING_CREDENTIAL. */
function isMissingCredential(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 10 && current; depth += 1) {
    if (typeof current !== "object") {
      return false;
    }
    if (Reflect.get(current, "code") === "MISSING_CREDENTIAL") {
      return true;
    }
    current = Reflect.get(current, "cause");
  }
  return false;
}

/** Runs `fn` and checks that no stand-in received a request of any kind. */
async function expectNoRequest(
  what: string,
  fn: () => Promise<unknown>,
): Promise<void> {
  const before = ALL.reduce((n, s) => n + s.seen.length, 0);
  await fn();
  assertEqual(
    ALL.reduce((n, s) => n + s.seen.length, 0) - before,
    0,
    `${what}: no server may be contacted`,
  );
}

/** Runs a call that must be refused for a missing credential. */
async function refused(run: () => Promise<unknown>): Promise<void> {
  let error: unknown;
  try {
    await run();
  } catch (caught) {
    error = caught;
  }
  assert(error !== undefined, "the call must be refused");
  assert(
    isMissingCredential(error),
    "the refusal must be the MISSING_CREDENTIAL error",
  );
}

await test("strictCredentials: an endpoint only NEUROLINK_STT_ENDPOINTS names is refused without a request, and the caller's own endpoint of that name is used", async () => {
  const strict = new NeuroLink({ strictCredentials: true });
  // Control: the same call on an ordinary instance reaches the host's server.
  await expectEngine(ENV, "not strict", () =>
    plain.transcribe({
      audio: AUDIO,
      provider: "env-asr",
      correction: noRewrite,
    }),
  );
  await expectNoRequest("strict, explicit provider", () =>
    refused(() =>
      strict.transcribe({
        audio: AUDIO,
        provider: "env-asr",
        correction: noRewrite,
      }),
    ),
  );
  await withEnv({ NEUROLINK_STT_PROVIDER: "env-asr" }, () =>
    expectNoRequest("strict, provider from the variable", async () => {
      let failed = false;
      try {
        await strict.transcribe({ audio: AUDIO, correction: noRewrite });
      } catch {
        failed = true;
      }
      assert(failed, "the host's endpoint must not answer a strict call");
    }),
  );
  await expectNoRequest("strict, stream", async () => {
    // A stream reports the refusal as its fatal error event, or throws it.
    let refusal = false;
    let finals = 0;
    try {
      for await (const event of strict.transcribeStream({
        audio: burstFrames(),
        provider: "env-asr",
        correction: noRewrite,
        streaming: { vad: { engine: "energy" } },
      })) {
        if (event.type === "final") {
          finals += 1;
        }
        if (
          event.type === "error" &&
          event.message.includes("credentials.stt.endpoints.env-asr")
        ) {
          refusal = true;
        }
      }
    } catch (error) {
      refusal = isMissingCredential(error);
    }
    assert(refusal, "the stream must end with the missing-credential refusal");
    assertEqual(finals, 0, "a refused stream must transcribe nothing");
  });
  await expectEngine(CALL, "strict, the caller's endpoint", () =>
    strict.transcribe({
      audio: AUDIO,
      provider: "env-asr",
      correction: noRewrite,
      credentials: {
        stt: { endpoints: { "env-asr": { baseURL: `${CALL.url}/v1` } } },
      },
    }),
  );
});

await test("strictCredentials: a shipped engine never takes its key or base URL from the environment", async () => {
  const strict = new NeuroLink({ strictCredentials: true });
  await withEnv(
    {
      OPENAI_STT_BASE_URL: `${ENV.url}/v1`,
      OPENAI_STT_API_KEY: "sk-host-stt",
      DEEPGRAM_API_KEY: "host-deepgram",
      DEEPGRAM_BASE_URL: `${ENV.url}/deepgram`,
    },
    async () => {
      // Control: an ordinary instance does use the host's settings.
      const host = await expectEngine(ENV, "not strict", () =>
        plain.transcribe({
          audio: AUDIO,
          provider: "whisper",
          correction: noRewrite,
        }),
      );
      assertEqual(host[0].authorization, "Bearer sk-host-stt");

      for (const provider of ["whisper", "deepgram"]) {
        await expectNoRequest(`strict ${provider}`, () =>
          refused(() =>
            strict.transcribe({
              audio: AUDIO,
              provider,
              correction: noRewrite,
            }),
          ),
        );
      }
      const own = await expectEngine(CALL, "strict, the caller's slice", () =>
        strict.transcribe({
          audio: AUDIO,
          provider: "whisper",
          correction: noRewrite,
          credentials: {
            stt: {
              whisper: { baseURL: `${CALL.url}/v1`, apiKey: "sk-tenant-stt" },
            },
          },
        }),
      );
      assertEqual(own[0].authorization, "Bearer sk-tenant-stt");
    },
  );
});

await test("strictCredentials: credentials.stt.google.credentialsPath alone does not configure Google STT", async () => {
  // A path names a file on the host's disk, which may hold the host's own
  // service account: under strict credentials it is not a credential. The
  // file does not exist, so a handler that tried to use it would fail with
  // a file error rather than the missing-credential refusal.
  const strict = new NeuroLink({ strictCredentials: true });
  const credentialsPath = `${tempDir("neurolink-stt-google-")}/host-sa.json`;
  await expectNoRequest("strict google, per call", () =>
    refused(() =>
      strict.transcribe({
        audio: AUDIO,
        provider: "google-stt",
        correction: noRewrite,
        credentials: { stt: { google: { credentialsPath } } },
      }),
    ),
  );
  const instance = new NeuroLink({
    strictCredentials: true,
    credentials: { stt: { google: { credentialsPath } } },
  });
  await expectNoRequest("strict google, instance", () =>
    refused(() =>
      instance.transcribe({
        audio: AUDIO,
        provider: "google-stt",
        correction: noRewrite,
      }),
    ),
  );
});

await test("strictCredentials: a present but empty STT slice for a shipped engine is MISSING_CREDENTIAL, not PROVIDER_NOT_CONFIGURED", async () => {
  // A slice that is present (even empty) builds a fresh handler for the call;
  // that path must apply the same strict gate as the shared handlers.
  const strict = new NeuroLink({ strictCredentials: true });
  await withEnv(
    { DEEPGRAM_API_KEY: "host-deepgram", ELEVENLABS_API_KEY: "host-eleven" },
    async () => {
      for (const [provider, slice] of [
        ["deepgram", { deepgram: {} }],
        ["elevenlabs-stt", { elevenlabs: {} }],
        ["google-stt", { google: {} }],
      ] as const) {
        await expectNoRequest(`strict ${provider}, empty slice`, () =>
          refused(() =>
            strict.transcribe({
              audio: AUDIO,
              provider,
              correction: noRewrite,
              credentials: { stt: slice },
            }),
          ),
        );
      }
    },
  );
});

await test("transcribeStream returns an async generator: manual next() reaches the end, and return() stops it early", async () => {
  stub("config-manual", { text: "manual words" });
  // Both an ordinary and a strict instance: the result is bound to the
  // call's credential scope either way, and must still be a generator.
  for (const instance of [
    plain,
    new NeuroLink({ strictCredentials: true }),
    new NeuroLink({ credentials: TEXT_CREDENTIALS }),
  ]) {
    const request = {
      audio: burstFrames(),
      provider: "config-manual",
      correction: noRewrite,
      streaming: { vad: { engine: "energy" as const } },
    };
    const stream = instance.transcribeStream(request);
    const generator = stream as Partial<
      AsyncGenerator<TranscribeStreamEvent, unknown, undefined>
    >;
    assertEqual(typeof generator.next, "function", "next is not callable");
    assertEqual(typeof generator.return, "function", "return is not callable");
    assertEqual(typeof generator.throw, "function", "throw is not callable");
    const manual = stream as AsyncGenerator<
      TranscribeStreamEvent,
      unknown,
      undefined
    >;
    let finals = 0;
    let errors = 0;
    for (let step = 0; step < 1000; step += 1) {
      const item = await manual.next();
      if (item.done) {
        break;
      }
      finals += item.value.type === "final" ? 1 : 0;
      errors += item.value.type === "error" ? 1 : 0;
    }
    assertEqual(errors, 0, "the manually iterated stream reported an error");
    assert(finals > 0, "manual next() produced no final");
    assertEqual(
      (await manual.next()).done,
      true,
      "a finished stream yielded again",
    );

    const early = instance.transcribeStream({
      ...request,
      audio: burstFrames(),
    }) as AsyncGenerator<TranscribeStreamEvent, unknown, undefined>;
    await early.next();
    const ended = await early.return(undefined);
    assertEqual(ended.done, true, "return() did not end the stream");
    assertEqual(
      (await early.next()).done,
      true,
      "the stream yielded after return()",
    );

    // throw() reaches the bound generator: it rejects with the thrown error
    // and leaves the stream finished.
    const thrown = instance.transcribeStream({
      ...request,
      audio: burstFrames(),
    }) as AsyncGenerator<TranscribeStreamEvent, unknown, undefined>;
    await thrown.next();
    const reason = new Error("stop the stream");
    const rejected: unknown = await thrown.throw(reason).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert(rejected === reason, "throw() did not reject with its error");
    assertEqual(
      (await thrown.next()).done,
      true,
      "the stream yielded after throw()",
    );
  }
});

await test("rewrite credentials: the call's credentials reach the rewrite, and a strict instance never falls back to the host's key", async () => {
  const request = {
    audio: AUDIO,
    provider: "config-rewrite",
    correction: {
      guard: "none" as const,
      rewrite: { mode: "always" as const, provider: "openai", model: "m" },
    },
  };
  const tenantKey = {
    openai: { apiKey: "sk-tenant", baseURL: `${CHAT_LITELLM.url}/v1` },
  };

  // Not strict: the call's slice wins over the instance's.
  const shared = new NeuroLink({ credentials: TEXT_CREDENTIALS });
  const perCall = await expectChat(CHAT_LITELLM, "call over instance", () =>
    shared.transcribe({ ...request, credentials: tenantKey }),
  );
  assertEqual(perCall[0].authorization, "Bearer sk-tenant");

  const strict = new NeuroLink({ strictCredentials: true });
  await withEnv(
    {
      OPENAI_API_KEY: "sk-host",
      OPENAI_BASE_URL: `${CHAT_OPENAI.url}/v1`,
    },
    async () => {
      // Control: an ordinary instance does rewrite on the host's key.
      const host = await expectChat(CHAT_OPENAI, "not strict", () =>
        plain.transcribe(request),
      );
      assertEqual(host[0].authorization, "Bearer sk-host");

      await expectNoRequest("strict, no credentials", async () => {
        // Correction fails open, so the transcript comes back without the
        // rewrite, and the result says which pass was skipped and why.
        const result = await strict.transcribe(request);
        assert(
          result.text !== REWRITTEN,
          "the host's model must not rewrite it",
        );
        assertEqual(
          (result.missingCredentials ?? []).join(","),
          "rewrite",
          "the result must say the rewrite was skipped for missing credentials",
        );
      });

      let withKey: { missingCredentials?: string[] } = {};
      const own = await expectChat(
        CHAT_LITELLM,
        "strict, call key",
        async () => {
          withKey = await strict.transcribe({
            ...request,
            credentials: tenantKey,
          });
        },
      );
      assertEqual(own[0].authorization, "Bearer sk-tenant");
      assertEqual(
        withKey.missingCredentials,
        undefined,
        "a rewrite that ran must not be reported as skipped",
      );

      // A stream reports the same thing as one coded event at its end.
      await expectNoRequest("strict stream, no credentials", async () => {
        const codes: string[] = [];
        for await (const event of strict.transcribeStream({
          ...request,
          audio: burstFrames(),
          streaming: { vad: { engine: "energy" } },
        })) {
          if (event.type === "error" && event.code) {
            codes.push(
              `${event.code}:${(event.missingCredentials ?? []).join(",")}`,
            );
          }
        }
        assertEqual(
          codes.join("|"),
          "MISSING_CREDENTIAL:rewrite",
          "the stream must end with one event naming the skipped pass",
        );
      });

      let streamed = "";
      const fromStream = await expectChat(
        CHAT_LITELLM,
        "strict stream, call key",
        async () => {
          for await (const event of strict.transcribeStream({
            ...request,
            audio: burstFrames(),
            credentials: tenantKey,
            streaming: { vad: { engine: "energy" } },
          })) {
            if (event.type === "corrected") {
              streamed = event.text;
            }
          }
        },
      );
      assertEqual(fromStream[0].authorization, "Bearer sk-tenant");
      assertEqual(streamed, REWRITTEN, "the stream's rewrite must be applied");
    },
  );
});

await Promise.all(ALL.map((s) => s.close()));
await runSuite();
