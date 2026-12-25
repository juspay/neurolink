#!/usr/bin/env tsx
/**
 * Continuous Test Suite: the `transcribe` inference type, end to end.
 *
 * Every case drives a surface this package ships (CLAUDE.md rule 15):
 *
 *   - `new NeuroLink().transcribe()` / `.transcribeStream()` from
 *     `../dist/index.js`;
 *   - the built CLI, `node dist/cli/index.js transcribe …`, via `runCLI`;
 *   - the HTTP routes (`POST /api/agent/transcribe` and the OpenAI-compatible
 *     `POST /v1/audio/transcriptions`) mounted on an in-process Hono adapter
 *     built with the public `createServer` + `registerAllRoutes`, and driven
 *     through Hono's own `app.request()` — no port, no network.
 *
 * Engines are synthetic: `STTProcessor.registerHandler(<name>, stub)` is the
 * public injection hook (the same one `test/continuous-test-suite-stt-unit.ts`
 * uses), and it is used only as setup. Assertions read what `transcribe()`,
 * the CLI or the route returned, plus what the stub was handed — the only
 * place "language auto is not sent" or "dictionary terms reach the engine"
 * is observable.
 *
 * The CLI runs in a separate process, where a stub cannot be registered. Its
 * happy path therefore uses the built-in local engine (Whistle) on a WAV
 * spoken by macOS `say`, and only when Whistle's three files are already on
 * this machine; otherwise those cases skip and the CLI's error paths (which
 * need no engine) still run.
 *
 * No API keys are needed and none are read: every STT and decision-provider
 * key is blanked at the top, so the correction layer's `tryDecide` guard
 * takes its fail-open path and records why.
 *
 * Run: pnpm run test:transcribe
 *      (or: pnpm exec tsx test/continuous-test-suite-transcribe.ts)
 */
import { spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import { Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promiseHooks } from "node:v8";
import { Worker } from "node:worker_threads";
import {
  assert,
  assertEqual,
  defineSuite,
  runCLI,
  scaleTimeoutMs,
  Skip,
  tempDir,
} from "./helpers/harness.js";
import "./helpers/requireFreshDistCli.js";
import {
  NeuroLink,
  STTError,
  STTProcessor,
  STT_ERROR_CODES,
  SpanStatus,
  SpanType,
  WhistleSTT,
  createServer,
  getMetricsAggregator,
  logger,
  registerAllRoutes,
  registerDefaultSTTHandlers,
} from "../dist/index.js";
import { attachTranscribeWebSocket } from "../dist/server/index.js";
import { createSTTHandler } from "../dist/voice/index.js";
import {
  ENDPOINTER_DEFAULTS,
  Endpointer,
  resolveEndpointerConfig,
} from "../dist/voice/streaming/endpointer.js";
import WebSocket from "ws";
import ts from "typescript";
import type {
  ServerSTTEvalBatchResponse,
  ServerSTTEvalCallSummary,
  ServerSTTEvalReport,
  STTHandler,
  STTOptions,
  STTResult,
  TranscribeOptions,
  TranscribeResult,
  TranscribeStreamEvent,
} from "../dist/index.js";

const { test: declare, runSuite } = defineSuite("Transcribe (inference type)", {
  offline: true,
});

// No case here is live, so a connection that would leave this machine is
// refused and fails the case that made it: most of these calls fail open.
let refused = 0;
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
  // `net.connect()` hands its arguments on as one array.
  const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host =
    typeof first === "object" && first !== null && "host" in first
      ? first.host
      : typeof first === "number"
        ? args[1]
        : undefined;
  if (
    typeof host !== "string" ||
    /^(localhost|::1|0\.0\.0\.0|127(\.\d+){3})$/.test(host)
  ) {
    return Reflect.apply(connect, this, args);
  }
  refused += 1;
  process.nextTick(() =>
    this.destroy(new Error("this suite is offline: connection refused")),
  );
  return this;
} as typeof connect;

const test = (name: string, run: () => Promise<void> | void): Promise<void> =>
  declare(name, async () => {
    const before = refused;
    await run();
    assert(refused === before, "the case tried to connect off this machine");
  });

// ---------------------------------------------------------------------------
// Environment: nothing configured, so every default is the documented one.
// ---------------------------------------------------------------------------

/** Where Whistle's files are on this machine, resolved before the env is cleared. */
// The same order the SDK resolves: an explicit directory, a model root, the
// copy shipped in the repository (`models/whistle`), then the user's cache.
const REAL_WHISTLE_DIR = (() => {
  const explicit = process.env.NEUROLINK_WHISTLE_DIR?.trim();
  if (explicit) {
    return resolve(explicit);
  }
  const root = process.env.NEUROLINK_MODEL_DIR?.trim();
  if (root) {
    return resolve(root, "whistle");
  }
  const bundled = resolve("models", "whistle");
  return existsSync(join(bundled, "whistle.cact"))
    ? bundled
    : join(homedir(), ".neurolink", "models", "whistle");
})();
const WHISTLE_FILES_PRESENT = [
  "needle.js",
  "needle.wasm",
  "whistle.cact",
].every((name) => existsSync(join(REAL_WHISTLE_DIR, name)));

/** Every variable that would configure an STT or decision provider. */
const BLANKED_ENV = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "OPENAI_STT_API_KEY",
  "OPENAI_STT_BASE_URL",
  "DEEPGRAM_API_KEY",
  "DEEPGRAM_BASE_URL",
  "ELEVENLABS_API_KEY",
  "ELEVENLABS_STT_BASE_URL",
  "GOOGLE_API_KEY",
  "GOOGLE_AI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AZURE_SPEECH_KEY",
  "AZURE_SPEECH_REGION",
  "NEUROLINK_STT_PROVIDER",
  "NEUROLINK_STT_MODEL",
  "NEUROLINK_STT_LANGUAGE",
  "NEUROLINK_STT_ENDPOINTS",
  "NEUROLINK_STT_REWRITE_PROVIDER",
  "NEUROLINK_STT_REWRITE_MODEL",
  "NEUROLINK_WHISTLE_KEYWORDS",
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
/**
 * A rewrite that names no provider goes to generate(), which walks its own
 * list of providers and reaches any this machine has a credential or endpoint
 * for (`.env`, the shell, a cloud profile). Naming one whose key is blanked
 * above makes it fail before any request, as these cases expect.
 */
const OFFLINE_REWRITE_PROVIDER = "openai";
process.env.NEUROLINK_STT_REWRITE_PROVIDER = OFFLINE_REWRITE_PROVIDER;
// A provider build loads a model registry, fetched over the network unless one
// is named. CLI children inherit this.
process.env.MODEL_CONFIG_URL = resolve("config", "models.json");
const EMPTY_WHISTLE_DIR = tempDir("neurolink-whistle-empty-");
process.env.NEUROLINK_WHISTLE_AUTO_DOWNLOAD = "0";
process.env.NEUROLINK_WHISTLE_DIR = EMPTY_WHISTLE_DIR;
// The streams below feed noise bursts, which the Silero detector rightly
// scores as not-speech; the energy gate is what they drive. The detector's
// own test asks for it by name.
process.env.NEUROLINK_STT_VAD = "energy";

/**
 * Env for a CLI child. The child loads `.env` itself and dotenv does not
 * override a variable that is present, so each key is passed as "" rather
 * than left out (every reader treats a blank value as unset).
 */
function cliEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    NEUROLINK_WHISTLE_AUTO_DOWNLOAD: "0",
    NEUROLINK_WHISTLE_DIR: EMPTY_WHISTLE_DIR,
    NEUROLINK_STT_VAD: "energy",
    NEUROLINK_LOG_LEVEL: "error",
  };
  for (const name of BLANKED_ENV) {
    env[name] = "";
  }
  env.NEUROLINK_STT_REWRITE_PROVIDER = OFFLINE_REWRITE_PROVIDER;
  return { ...env, ...extra };
}

/** Per-call slice that keeps Whistle off this machine's files and off the network. */
const WHISTLE_UNAVAILABLE = {
  stt: { whistle: { modelDir: EMPTY_WHISTLE_DIR, autoDownload: false } },
};

// Register the shipped handlers now, so the snapshot below holds them and
// the end of the file can put the registry back exactly.
registerDefaultSTTHandlers();
const baselineHandlers = STTProcessor.listProviders().map(
  (name) => [name, STTProcessor.getHandler(name)] as const,
);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NS = "e2e-transcribe";
const SCRATCH = tempDir("neurolink-transcribe-");

/** 16-bit mono PCM WAV of `samples` (floats in [-1, 1]). */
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

/** Seeded noise so every run feeds the same samples. */
function noise(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000 - 0.5;
  };
}

/** Bursts of shaped noise separated by near-silence: speech-like for an energy gate. */
function burstSamples(
  bursts: number,
  burstSeconds: number,
  gapSeconds: number,
  rate = 16000,
): Float32Array {
  const rand = noise(7);
  const out: number[] = [];
  const quiet = (seconds: number) => {
    for (let i = 0; i < seconds * rate; i++) {
      out.push(rand() * 0.002); // about -60 dBFS
    }
  };
  quiet(gapSeconds);
  for (let b = 0; b < bursts; b++) {
    const n = burstSeconds * rate;
    for (let i = 0; i < n; i++) {
      const envelope = Math.min(1, i / (0.05 * rate), (n - i) / (0.05 * rate));
      out.push(rand() * 0.6 * envelope);
    }
    quiet(gapSeconds);
  }
  return Float32Array.from(out);
}

const ONE_SECOND_WAV = wavOf(new Float32Array(16000));

/** Lead-in silence, then one noise burst per entry (seconds), each followed by 1.2 s of near-silence. */
function burstsWav(bursts: number[]): Buffer {
  const rate = 16000;
  const rand = noise(23);
  const out: number[] = [];
  const quiet = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * rate); i++) {
      out.push(rand() * 0.002);
    }
  };
  quiet(0.5);
  for (const seconds of bursts) {
    const n = Math.round(seconds * rate);
    const ramp = 0.05 * rate;
    for (let i = 0; i < n; i++) {
      out.push(rand() * 0.6 * Math.min(1, i / ramp, (n - i) / ramp));
    }
    quiet(1.2);
  }
  return wavOf(Float32Array.from(out));
}

type Call = { audio: Buffer; options: STTOptions };

/** What a stub answers: an `STTResult` without the fields a stub has no use for. */
type StubResult = Omit<Partial<STTResult>, "metadata"> & {
  text: string;
  metadata?: Record<string, unknown>;
};

/** Fills the fields `STTResult` requires (confidence, metadata.latency). */
function asResult(answer: StubResult): STTResult {
  return {
    confidence: 1,
    ...answer,
    metadata: { latency: 0, ...answer.metadata },
  };
}

/** A synthetic engine that records what it was handed. */
function stub(
  name: string,
  answer: (call: Call, index: number) => StubResult | Promise<StubResult>,
  extras: Partial<Pick<STTHandler, "languageProbeModel">> = {},
): { calls: Call[] } {
  const calls: Call[] = [];
  const handler: STTHandler = {
    ...extras,
    isConfigured: () => true,
    getSupportedFormats: () => ["wav", "mp3", "ogg", "flac", "webm", "m4a"],
    transcribe: async (audio, options = {}) => {
      const call: Call = {
        audio: Buffer.isBuffer(audio) ? audio : Buffer.from(audio),
        options,
      };
      calls.push(call);
      return asResult(await answer(call, calls.length - 1));
    },
  };
  STTProcessor.registerHandler(name, handler);
  return { calls };
}

const fixed =
  (text: string, extra: Omit<StubResult, "text"> = {}) =>
  (): StubResult => ({ text, ...extra });

async function expectSTTError(
  run: () => Promise<unknown>,
): Promise<InstanceType<typeof STTError>> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof STTError)) {
      throw new Error("the error must be a typed STTError", { cause: error });
    }
    return error;
  }
  throw new Error("the call was expected to throw and did not");
}

/** A WAV of English speech from macOS `say`, or null where `say` is unavailable. */
function spokenWav(text: string, file: string): string | null {
  const out = join(SCRATCH, file);
  const run = spawnSync("say", ["-o", out, "--data-format=LEI16@16000", text], {
    stdio: "ignore",
  });
  return run.status === 0 && existsSync(out) ? out : null;
}

function requireWhistleSpeech(): string {
  if (!WHISTLE_FILES_PRESENT) {
    throw new Skip(
      "Whistle's files are not on this machine (no download in tests)",
    );
  }
  const wav = spokenWav(
    "The quick brown fox jumps over the lazy dog.",
    "fox.wav",
  );
  if (!wav) {
    throw new Skip("no `say` command to synthesize speech");
  }
  return wav;
}

const nl = new NeuroLink();

// ===========================================================================
// 1. Provider resolution
// ===========================================================================

await test("an explicit provider is used, and the result carries raw, engine, timings and steps", async () => {
  const { calls } = stub(
    `${NS}-explicit`,
    fixed("hello there", { language: "en", metadata: { model: "stub-v1" } }),
  );
  const result: TranscribeResult = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-explicit`,
  });
  assertEqual(calls.length, 1, "the named engine must be called once");
  assertEqual(result.text, "hello there", "text must be the engine text");
  assertEqual(result.raw, "hello there", "raw must be the engine text");
  assert(
    result.corrected === undefined,
    "corrected must be absent when nothing changed the text",
  );
  assertEqual(
    result.engine.provider,
    `${NS}-explicit`,
    "engine.provider must name the engine that ran",
  );
  assertEqual(
    result.engine.model,
    "stub-v1",
    "engine.model must be the model the engine reported",
  );
  assert(
    result.engine.fallbackUsed === undefined,
    "fallbackUsed must be absent when no fallback ran",
  );
  assert(
    typeof result.timings.transcribeMs === "number" &&
      typeof result.timings.totalMs === "number" &&
      result.timings.totalMs >= result.timings.transcribeMs,
    "timings must carry transcribeMs and a totalMs that covers it",
  );
  assert(
    Array.isArray(result.steps) &&
      result.steps[0] === `transcribed ${NS}-explicit`,
    "the first step must name the engine that transcribed",
  );
  assertEqual(result.language, "en", "the engine's language must survive");
});

await test("a provider alias resolves to its canonical name, case-insensitively", async () => {
  // "scribe" is an alias of the shipped elevenlabs-stt provider; a stub
  // registered under the canonical name stands in for it.
  const { calls } = stub("elevenlabs-stt", fixed("from scribe"));
  const result = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: "SCRIBE",
  });
  assertEqual(calls.length, 1, "the aliased engine must be called");
  assertEqual(
    result.engine.provider,
    "elevenlabs-stt",
    "engine.provider must be the canonical name, not the alias",
  );
});

await test("NEUROLINK_STT_PROVIDER picks the engine, and NEUROLINK_STT_MODEL applies only to it", async () => {
  const { calls } = stub("deepgram", fixed("from deepgram"));
  process.env.NEUROLINK_STT_PROVIDER = "deepgram";
  process.env.NEUROLINK_STT_MODEL = "env-model";
  try {
    const implicit = await nl.transcribe({ audio: ONE_SECOND_WAV });
    assertEqual(
      implicit.engine.provider,
      "deepgram",
      "the env-named provider must be used when none is passed",
    );
    assertEqual(
      calls[0]?.options.model,
      "env-model",
      "the env model must reach the env-picked engine",
    );

    stub(`${NS}-explicit-model`, fixed("x"));
    const explicit = await nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-explicit-model`,
    });
    assertEqual(
      explicit.engine.provider,
      `${NS}-explicit-model`,
      "an explicit provider must beat NEUROLINK_STT_PROVIDER",
    );
    assert(
      explicit.engine.model === undefined,
      "the env model must not leak onto an explicitly named provider",
    );
  } finally {
    delete process.env.NEUROLINK_STT_PROVIDER;
    delete process.env.NEUROLINK_STT_MODEL;
  }
});

await test("with no provider named, the first configured provider in descriptor order wins", async () => {
  // deepgram precedes elevenlabs-stt in STT_PROVIDER_DESCRIPTORS.
  stub("deepgram", fixed("deepgram text"));
  stub("elevenlabs-stt", fixed("elevenlabs text"));
  process.env.DEEPGRAM_API_KEY = "dg-test-not-used";
  process.env.ELEVENLABS_API_KEY = "el-test-not-used";
  try {
    const both = await nl.transcribe({ audio: ONE_SECOND_WAV });
    assertEqual(
      both.engine.provider,
      "deepgram",
      "the earlier descriptor must win when two are configured",
    );
    delete process.env.DEEPGRAM_API_KEY;
    const one = await nl.transcribe({ audio: ONE_SECOND_WAV });
    assertEqual(
      one.engine.provider,
      "elevenlabs-stt",
      "the next configured descriptor must be used once the first is gone",
    );
  } finally {
    delete process.env.DEEPGRAM_API_KEY;
    delete process.env.ELEVENLABS_API_KEY;
  }
});

await test("with nothing configured the default is Whistle, and an unusable Whistle is a typed not-configured error", async () => {
  const error = await expectSTTError(() =>
    nl.transcribe({ audio: ONE_SECOND_WAV, credentials: WHISTLE_UNAVAILABLE }),
  );
  assertEqual(
    error.code,
    STT_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
    "an unusable default engine must report PROVIDER_NOT_CONFIGURED",
  );
  assertEqual(
    (error.context as { provider?: unknown } | undefined)?.provider,
    "whistle",
    "the error must name whistle as the provider that was tried",
  );
});

await test("an unusable Whistle names the files it needs and where to fetch them", async () => {
  // docs/getting-started/providers/whistle.md promises that with auto-download
  // off the error lists each file, the directory it belongs in and its URL.
  const error = await expectSTTError(() =>
    nl.transcribe({ audio: ONE_SECOND_WAV, credentials: WHISTLE_UNAVAILABLE }),
  );
  for (const file of ["needle.js", "needle.wasm", "whistle.cact"]) {
    assert(
      error.message.includes(file),
      `the error message must name the ${file} file`,
    );
  }
  assert(
    error.message.includes("huggingface.co"),
    "the error message must say where the files are downloaded from",
  );
});

await test("an unknown NEUROLINK_STT_PROVIDER is ignored, falling to the default", async () => {
  process.env.NEUROLINK_STT_PROVIDER = `${NS}-not-a-provider`;
  try {
    const error = await expectSTTError(() =>
      nl.transcribe({
        audio: ONE_SECOND_WAV,
        credentials: WHISTLE_UNAVAILABLE,
      }),
    );
    assertEqual(
      (error.context as { provider?: unknown } | undefined)?.provider,
      "whistle",
      "an unknown env provider must fall through to the local default",
    );
  } finally {
    delete process.env.NEUROLINK_STT_PROVIDER;
  }
});

await test("an unknown explicit provider is a typed PROVIDER_NOT_SUPPORTED that lists what would configure one", async () => {
  const error = await expectSTTError(() =>
    nl.transcribe({ audio: ONE_SECOND_WAV, provider: `${NS}-missing` }),
  );
  assertEqual(
    error.code,
    STT_ERROR_CODES.PROVIDER_NOT_SUPPORTED,
    "an unknown provider must be PROVIDER_NOT_SUPPORTED",
  );
  assert(
    error.message.includes("DEEPGRAM_API_KEY"),
    "the error must name the variables that would configure a provider",
  );
});

await test("with Whistle's files present, the zero-config default transcribes real speech", async () => {
  const wav = requireWhistleSpeech();
  const result = await nl.transcribe({
    audio: wav,
    credentials: { stt: { whistle: { modelDir: REAL_WHISTLE_DIR } } },
  });
  assertEqual(
    result.engine.provider,
    "whistle",
    "the default engine must be whistle when nothing else is configured",
  );
  assert(
    /\bfox\b/i.test(result.text) && /\bdog\b/i.test(result.text),
    "the local engine must recognise the spoken sentence",
  );
  assert(
    typeof result.confidence === "number" && result.confidence > 0.5,
    "a clean recording must carry a confidence above one half",
  );
});

await test("with no directory configured and downloads off, the copy shipped in the repository makes Whistle usable offline", async () => {
  // The suite points NEUROLINK_WHISTLE_DIR at an empty directory so the
  // "nothing usable" cases above are reachable; lift that for this one call.
  const saved = {
    dir: process.env.NEUROLINK_WHISTLE_DIR,
    root: process.env.NEUROLINK_MODEL_DIR,
  };
  delete process.env.NEUROLINK_WHISTLE_DIR;
  delete process.env.NEUROLINK_MODEL_DIR;
  try {
    const result = await new NeuroLink().transcribe({
      audio: ONE_SECOND_WAV,
      credentials: { stt: { whistle: { autoDownload: false } } },
      correction: { rewrite: false },
    });
    assertEqual(
      result.engine.provider,
      "whistle",
      "the zero-config default must be Whistle, from the bundled files",
    );
    assertEqual(
      typeof result.text,
      "string",
      "a second of silence must come back as (empty) text, not an error",
    );
  } finally {
    process.env.NEUROLINK_WHISTLE_DIR = saved.dir;
    if (saved.root === undefined) {
      delete process.env.NEUROLINK_MODEL_DIR;
    } else {
      process.env.NEUROLINK_MODEL_DIR = saved.root;
    }
  }
});

// ===========================================================================
// 2. Audio input forms
// ===========================================================================

await test("Buffer, ArrayBuffer, Uint8Array, path and file:// URL all reach the engine as the same bytes", async () => {
  const { calls } = stub(`${NS}-inputs`, fixed("ok"));
  const path = join(SCRATCH, "input.wav");
  writeFileSync(path, ONE_SECOND_WAV);
  const asArrayBuffer = new Uint8Array(ONE_SECOND_WAV).buffer;
  const inputs: Array<Buffer | ArrayBuffer | Uint8Array | string> = [
    ONE_SECOND_WAV,
    asArrayBuffer,
    new Uint8Array(ONE_SECOND_WAV),
    path,
    pathToFileURL(path).href,
  ];
  for (const audio of inputs) {
    await nl.transcribe({ audio, provider: `${NS}-inputs` });
  }
  assertEqual(calls.length, inputs.length, "every input form must transcribe");
  calls.forEach((call, i) => {
    assert(
      call.audio.equals(ONE_SECOND_WAV),
      `input form ${i} must reach the engine byte for byte`,
    );
    assertEqual(
      call.options.format,
      "wav",
      `input form ${i} must reach the engine with its container detected`,
    );
  });
});

await test("a path's extension is the format hint when the caller names none", async () => {
  const { calls } = stub(`${NS}-ext`, fixed("ok"));
  const path = join(SCRATCH, "named.mp3");
  writeFileSync(path, Buffer.from("not really an mp3 but named one"));
  await nl.transcribe({ audio: path, provider: `${NS}-ext` });
  assertEqual(
    calls[0]?.options.format,
    "mp3",
    "the .mp3 extension must set the format",
  );
  await nl.transcribe({ audio: path, provider: `${NS}-ext`, format: "ogg" });
  assertEqual(
    calls[1]?.options.format,
    "ogg",
    "an explicit format must win over the extension",
  );
});

await test("an async frame stream, a missing file and an empty buffer are typed errors", async () => {
  stub(`${NS}-bad-input`, fixed("never"));
  async function* frames(): AsyncGenerator<Buffer> {
    yield Buffer.alloc(320);
  }
  const streamed = await expectSTTError(() =>
    nl.transcribe({ audio: frames(), provider: `${NS}-bad-input` }),
  );
  assertEqual(
    streamed.code,
    STT_ERROR_CODES.STREAMING_NOT_SUPPORTED,
    "a frame stream must point the caller at transcribeStream()",
  );
  const missing = await expectSTTError(() =>
    nl.transcribe({
      audio: join(SCRATCH, "does-not-exist.wav"),
      provider: `${NS}-bad-input`,
    }),
  );
  assertEqual(
    missing.code,
    STT_ERROR_CODES.INVALID_AUDIO_FORMAT,
    "an unreadable path must be a typed load failure",
  );
  const empty = await expectSTTError(() =>
    nl.transcribe({ audio: Buffer.alloc(0), provider: `${NS}-bad-input` }),
  );
  assertEqual(
    empty.code,
    STT_ERROR_CODES.AUDIO_EMPTY,
    "empty audio must be AUDIO_EMPTY",
  );
});

// ===========================================================================
// 3. What the engine is handed
// ===========================================================================

await test('language "auto" (any case) and an omitted language are not sent; a pinned one is', async () => {
  const { calls } = stub(`${NS}-lang`, fixed("ok"));
  await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-lang`,
    language: "auto",
  });
  await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-lang`,
    language: "AUTO",
  });
  await nl.transcribe({ audio: ONE_SECOND_WAV, provider: `${NS}-lang` });
  await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-lang`,
    language: "hi",
  });
  assert(
    calls.slice(0, 3).every((c) => c.options.language === undefined),
    "auto or omitted must leave the language to the engine",
  );
  assertEqual(
    calls[3]?.options.language,
    "hi",
    "a pinned language must reach the engine",
  );
});

await test("NEUROLINK_STT_LANGUAGE is the default language, and auto there is not sent either", async () => {
  const { calls } = stub(`${NS}-envlang`, fixed("ok"));
  try {
    process.env.NEUROLINK_STT_LANGUAGE = "ta";
    await nl.transcribe({ audio: ONE_SECOND_WAV, provider: `${NS}-envlang` });
    process.env.NEUROLINK_STT_LANGUAGE = "auto";
    await nl.transcribe({ audio: ONE_SECOND_WAV, provider: `${NS}-envlang` });
  } finally {
    delete process.env.NEUROLINK_STT_LANGUAGE;
  }
  assertEqual(
    calls[0]?.options.language,
    "ta",
    "the env language must reach the engine",
  );
  assert(
    calls[1]?.options.language === undefined,
    "an env auto must not be sent",
  );
});

await test("dictionary terms reach the engine as vocabulary, merged with the caller's and de-duplicated; prompt and context ride in the prompt", async () => {
  const { calls } = stub(`${NS}-vocab`, fixed("nothing to correct"));
  await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-vocab`,
    vocabulary: ["Kubernetes", "neurolink"],
    dictionary: [
      { term: "NeuroLink", heardAs: ["neural link"] },
      // Only in the dictionary, not in the caller's vocabulary: proves the merge.
      { term: "Terraform", heardAs: ["terra form"] },
    ],
    prompt: "A product meeting.",
    correction: { rewrite: false, context: "Engineers discussing a release." },
  });
  const options = calls[0]?.options ?? {};
  const vocabulary = (options.vocabulary ?? []) as string[];
  assert(
    vocabulary.includes("Kubernetes"),
    "the caller's vocabulary must be kept",
  );
  assert(
    vocabulary.includes("Terraform"),
    "every dictionary term must reach the engine",
  );
  assertEqual(
    vocabulary.filter((v) => v.toLowerCase() === "neurolink").length,
    1,
    "a term the caller already listed must not be sent twice",
  );
  const prompt = (options as { prompt?: string }).prompt ?? "";
  assert(
    prompt.includes("A product meeting."),
    "the caller's prompt must reach the engine",
  );
  assert(
    prompt.includes("Engineers discussing a release."),
    "the correction context must ride along in the prompt",
  );
  const leaked = [
    "dictionary",
    "correction",
    "fallback",
    "streaming",
    "credentials",
  ].filter((key) => key in options);
  assertEqual(
    leaked.length,
    0,
    "orchestration-only options must not reach the engine",
  );
});

// ===========================================================================
// 4. Fallback and second opinion
// ===========================================================================

await test("the fallback takes over when the primary reports metadata.languageDetected === false", async () => {
  const primary = stub(
    `${NS}-unsure`,
    fixed("garbled words", { metadata: { languageDetected: false } }),
  );
  const fallback = stub(
    `${NS}-fb`,
    fixed("the words that were said", { language: "en" }),
  );
  const result = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-unsure`,
    fallback: { provider: `${NS}-fb`, model: "fb-model" },
  });
  assertEqual(primary.calls.length, 1, "the primary must run first");
  assertEqual(fallback.calls.length, 1, "the fallback must run once");
  assertEqual(
    fallback.calls[0]?.options.model,
    "fb-model",
    "the fallback model must reach the fallback",
  );
  assertEqual(
    result.text,
    "the words that were said",
    "the fallback text must be the transcript",
  );
  assertEqual(
    result.engine.provider,
    `${NS}-fb`,
    "engine.provider must name the fallback",
  );
  assertEqual(
    result.engine.fallbackUsed,
    true,
    "engine.fallbackUsed must be set",
  );
  assert(
    result.steps.includes(`fallback ${NS}-fb (unsure)`),
    "the steps must say the fallback ran because the primary was unsure",
  );
});

await test("the fallback takes over when the primary returns no text", async () => {
  stub(`${NS}-empty`, fixed("   "));
  stub(`${NS}-fb-empty`, fixed("recovered"));
  const result = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-empty`,
    fallback: { provider: `${NS}-fb-empty` },
  });
  assertEqual(
    result.text,
    "recovered",
    "the fallback text must replace an empty primary",
  );
  assertEqual(
    result.engine.fallbackUsed,
    true,
    "engine.fallbackUsed must be set",
  );
  assert(
    result.steps.includes(`fallback ${NS}-fb-empty (empty)`),
    "the steps must say the fallback ran because the primary was empty",
  );
});

await test("a confident primary never calls the fallback, and a failing fallback keeps the primary", async () => {
  stub(
    `${NS}-sure`,
    fixed("all good", { metadata: { languageDetected: true } }),
  );
  const idle = stub(`${NS}-fb-idle`, fixed("unused"));
  const sure = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-sure`,
    fallback: { provider: `${NS}-fb-idle` },
  });
  assertEqual(
    idle.calls.length,
    0,
    "a confident primary must not call the fallback",
  );
  assert(sure.engine.fallbackUsed === undefined, "fallbackUsed must be absent");

  stub(
    `${NS}-unsure-2`,
    fixed("primary words", { metadata: { languageDetected: false } }),
  );
  stub(`${NS}-fb-broken`, () => {
    throw new Error("fallback engine exploded");
  });
  const kept = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-unsure-2`,
    fallback: { provider: `${NS}-fb-broken` },
  });
  assertEqual(
    kept.text,
    "primary words",
    "a failed fallback must keep the primary's words",
  );
  assert(
    kept.steps.includes(`fallback ${NS}-fb-broken failed · kept primary`),
    "the steps must record that the fallback failed",
  );
});

await test("a primary error reaches the fallback only when `when` includes error; otherwise it is thrown", async () => {
  stub(`${NS}-throws`, () => {
    throw new Error("primary engine down");
  });
  stub(`${NS}-fb-err`, fixed("served by fallback"));
  const thrown = await expectSTTError(() =>
    nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-throws`,
      fallback: { provider: `${NS}-fb-err` },
    }),
  );
  assertEqual(
    thrown.code,
    STT_ERROR_CODES.TRANSCRIPTION_FAILED,
    "with the default `when`, a primary error must surface as a typed failure",
  );
  const served = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-throws`,
    fallback: { provider: `${NS}-fb-err`, when: ["error"] },
  });
  assertEqual(
    served.text,
    "served by fallback",
    "when: [error] must route a failed primary to the fallback",
  );
  assertEqual(
    served.engine.fallbackUsed,
    true,
    "engine.fallbackUsed must be set",
  );
});

await test("a second opinion runs on the same audio and is reported; it leads only when the primary is unsure", async () => {
  const primary = stub(`${NS}-p2`, fixed("primary text"));
  const second = stub(`${NS}-second`, fixed("second text"));
  const result = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-p2`,
    correction: { secondOpinion: { provider: `${NS}-second` }, rewrite: false },
  });
  assertEqual(
    second.calls.length,
    1,
    "the second-opinion engine must run once",
  );
  assert(
    second.calls[0]?.audio.equals(primary.calls[0]?.audio ?? Buffer.alloc(0)),
    "the second opinion must hear the same audio as the primary",
  );
  assertEqual(
    result.engine.secondOpinion,
    `${NS}-second`,
    "engine.secondOpinion must name it",
  );
  assert(
    typeof result.timings.secondOpinionMs === "number",
    "its time must be reported",
  );
  assert(
    result.steps.includes(`second opinion ${NS}-second`),
    "the steps must record it",
  );
  assertEqual(result.text, "primary text", "a confident primary must lead");

  stub(`${NS}-p3`, fixed("noise", { metadata: { languageDetected: false } }));
  const led = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-p3`,
    correction: { secondOpinion: { provider: `${NS}-second` }, rewrite: false },
  });
  assertEqual(
    led.raw,
    "second text",
    "an unsure primary must hand the lead to the second opinion",
  );
  assertEqual(led.languageDetected, false, "languageDetected must be reported");
});

// ===========================================================================
// 5. Correction (fails open; never loses words)
// ===========================================================================

await test("rewrite:false applies the dictionary and records fail-open decisions when no decision provider is configured", async () => {
  stub(`${NS}-dict`, fixed("please call jasper tomorrow"));
  const result = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-dict`,
    dictionary: [
      { term: "Jaspr", heardAs: ["jasper"], meaning: "a colleague" },
    ],
    correction: { rewrite: false },
  });
  assertEqual(
    result.raw,
    "please call jasper tomorrow",
    "raw must keep the engine text",
  );
  assertEqual(
    result.text,
    "please call Jaspr tomorrow",
    "the dictionary must be applied",
  );
  assertEqual(
    result.corrected,
    result.text,
    "corrected must be set when the text changed",
  );
  assertEqual(
    result.decisions?.length,
    1,
    "one decision per candidate must be recorded",
  );
  const decision = result.decisions?.[0];
  assertEqual(
    decision?.heard,
    "jasper",
    "the decision must name what was heard",
  );
  assertEqual(decision?.term, "Jaspr", "the decision must name the term");
  assertEqual(decision?.choice, "term", "fail-open must apply the term");
  assert(
    typeof decision?.note === "string" && decision.note.length > 0,
    "a fail-open decision must carry a note saying why no model decided",
  );
  assert(
    decision?.probability === undefined,
    "a fail-open decision must not invent a probability",
  );
  assert(
    result.steps.some((s) => /^dictionary 1\/1 /.test(s)),
    "the steps must record the dictionary pass",
  );
  assert(
    typeof result.timings.decideMs === "number",
    "the guard's time must be reported",
  );
});

await test('guard: "none" applies the dictionary without asking, and says so', async () => {
  stub(`${NS}-guard-off`, fixed("ask jasper"));
  const result = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-guard-off`,
    dictionary: [{ term: "Jaspr", heardAs: ["jasper"] }],
    correction: { rewrite: false, guard: "none" },
  });
  assertEqual(result.text, "ask Jaspr", "the dictionary must be applied");
  assertEqual(
    result.decisions?.[0]?.note,
    "guard off",
    "the record must say the guard was off",
  );
  assert(
    result.timings.decideMs === undefined,
    "no guard time when the guard did not run",
  );
});

await test("a dictionary term the engine already heard produces no candidate and no change", async () => {
  stub(`${NS}-already`, fixed("Jaspr met jasper"));
  const result = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-already`,
    dictionary: [{ term: "Jaspr", heardAs: ["jasper"] }],
    correction: { rewrite: false },
  });
  assertEqual(
    result.text,
    "Jaspr met jasper",
    "the alias must be left alone when the term is present",
  );
  assert(result.corrected === undefined, "corrected must be absent");
});

await test("a rewrite that fails keeps the dictionary-applied text (never loses words)", async () => {
  stub(`${NS}-rewrite-fails`, fixed("we shipped neural link today"));
  const result = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-rewrite-fails`,
    dictionary: [{ term: "NeuroLink", heardAs: ["neural link"] }],
    // OPENAI_API_KEY is blank, so this rewrite fails before any request.
    correction: {
      rewrite: { provider: "openai", timeoutMs: 5000 },
      guard: "none",
    },
  });
  assertEqual(
    result.text,
    "we shipped NeuroLink today",
    "a failed rewrite must keep the dictionary-applied text",
  );
  assert(
    result.steps.some(
      (s) => s.startsWith("rewrite failed") && s.endsWith("· kept text"),
    ),
    "the steps must record that the rewrite failed and the text was kept",
  );
});

await test("rewrite auto: a clean, punctuated Latin sentence with no memory hit skips the rewrite; a Devanagari one or an unpunctuated one does not", async () => {
  // No text provider is configured in this suite, so a rewrite that runs
  // fails and is reported; one that is skipped says so. Either way no words
  // are lost, which is what makes the skip observable here.
  const clean = stub(
    `${NS}-clean`,
    fixed("The quick brown fox jumps over the lazy dog."),
  );
  const a = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-clean`,
    correction: { enabled: true },
  });
  assert(
    a.steps.some((st) => st.startsWith("rewrite skipped")),
    "a clean English sentence must skip the rewrite",
  );
  assertEqual(
    a.text,
    "The quick brown fox jumps over the lazy dog.",
    "the text must be untouched",
  );
  assertEqual(clean.calls.length, 1, "one engine call");

  const bare = stub(
    `${NS}-bare`,
    fixed("the quick brown fox jumps over the lazy dog"),
  );
  const b = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-bare`,
    correction: { enabled: true },
  });
  assert(
    !b.steps.some((st) => st.startsWith("rewrite skipped")),
    "an unpunctuated sentence must try the rewrite",
  );
  assertEqual(
    b.text,
    "the quick brown fox jumps over the lazy dog",
    "a failed rewrite keeps the text",
  );
  assert(bare.calls.length === 1, "one engine call");

  stub(`${NS}-deva`, fixed("खाल मीटिंग है एट थ्री पी एम।"));
  const c = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-deva`,
    correction: { enabled: true },
  });
  assert(
    !c.steps.some((st) => st.startsWith("rewrite skipped")),
    "Devanagari text with Latin output requested must try the rewrite",
  );
  const d = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-deva`,
    correction: { enabled: true, transliterate: "native" },
  });
  assert(
    d.steps.some((st) => st.startsWith("rewrite skipped")),
    "the same text with native script requested and the danda present has nothing to change",
  );

  const always = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-clean`,
    correction: { enabled: true, rewrite: { mode: "always" } },
  });
  assert(
    !always.steps.some((st) => st.startsWith("rewrite skipped")),
    "mode always must run the rewrite regardless",
  );
});

await test("per sentence: a multi-sentence final is corrected sentence by sentence, in order, with each sentence deciding its own rewrite", async () => {
  stub(
    `${NS}-sent`,
    fixed(
      "call jasper about it. The quick brown fox jumps over the lazy dog. khaal meeting hai at three pm",
    ),
  );
  const res = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-sent`,
    dictionary: [{ term: "Jaspr", heardAs: ["jasper"] }],
    correction: { enabled: true, rewrite: false },
  });
  assert(
    res.steps.some((st) => st === "per sentence (3)"),
    "three sentences must be corrected separately",
  );
  assertEqual(
    res.text,
    "call Jaspr about it. The quick brown fox jumps over the lazy dog. khaal meeting hai at three pm",
    "the dictionary applies in the sentence that holds the alias and the order is kept",
  );
  assertEqual(
    res.decisions?.length,
    1,
    "one decision, from the first sentence",
  );

  const withRewrite = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-sent`,
    dictionary: [{ term: "Jaspr", heardAs: ["jasper"] }],
    correction: { enabled: true },
  });
  assert(
    withRewrite.steps.some((st) => st.startsWith("rewrite skipped 1 sentence")),
    "the clean English sentence must be the one that skips the rewrite",
  );
  assertEqual(
    withRewrite.text.split(/\s+/).length,
    "call Jaspr about it. The quick brown fox jumps over the lazy dog. khaal meeting hai at three pm".split(
      /\s+/,
    ).length,
    "no sentence may lose a word when its rewrite fails",
  );

  const whole = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-sent`,
    correction: { enabled: true, rewrite: false, perSentence: false },
  });
  assert(
    !whole.steps.some((st) => st.startsWith("per sentence")),
    "perSentence false keeps the single pass",
  );
});

await test("batch language probe: an engine with a language-only model is asked first; unsure sends the audio to the fallback without a full primary pass", async () => {
  const primary = stub(
    `${NS}-probe-primary`,
    (call) =>
      call.options.model === "indic-lid"
        ? { text: "", language: "hi", metadata: { languageDetected: false } }
        : {
            text: "देव शब्द",
            language: "hi",
            metadata: { languageDetected: false },
          },
    { languageProbeModel: () => "indic-lid" },
  );
  const fallback = stub(`${NS}-probe-fallback`, fixed("english words here"));
  const res = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-probe-primary`,
    fallback: { provider: `${NS}-probe-fallback` },
    correction: { rewrite: false },
  });
  assertEqual(
    res.engine.provider,
    `${NS}-probe-fallback`,
    "the fallback must answer",
  );
  assertEqual(res.engine.fallbackUsed, true, "fallbackUsed must be set");
  assertEqual(
    res.text,
    "english words here",
    "the fallback's words are the transcript",
  );
  assertEqual(
    primary.calls.length,
    1,
    "the primary must be called once, for the probe only",
  );
  assertEqual(
    primary.calls[0]?.options.model,
    "indic-lid",
    "the probe must use the language-only model",
  );
  assertEqual(fallback.calls.length, 1, "one fallback call");
  assert(
    res.steps.some((st) => st.startsWith("language probe unsure")),
    "the probe must be reported",
  );

  // Confident probe: the primary transcribes, the fallback is never called.
  const sure = stub(
    `${NS}-probe-sure`,
    (call) =>
      call.options.model === "indic-lid"
        ? { text: "", language: "ta", metadata: { languageDetected: true } }
        : {
            text: "தமிழ் சொற்கள்",
            language: "ta",
            metadata: { languageDetected: true },
          },
    { languageProbeModel: () => "indic-lid" },
  );
  const fb2 = stub(`${NS}-probe-fb2`, fixed("never"));
  const r2 = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-probe-sure`,
    fallback: { provider: `${NS}-probe-fb2` },
    correction: { rewrite: false },
  });
  assertEqual(
    r2.engine.provider,
    `${NS}-probe-sure`,
    "the primary must answer",
  );
  assertEqual(sure.calls.length, 2, "probe plus one full pass");
  assertEqual(
    fb2.calls.length,
    0,
    "the fallback must not be called when the probe is confident",
  );

  // A pinned language or routing.probe false skips the probe entirely.
  const r3 = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-probe-sure`,
    language: "ta",
    fallback: { provider: `${NS}-probe-fb2` },
    correction: { rewrite: false },
  });
  assert(
    !r3.steps.some((st) => st.startsWith("language probe")),
    "a pinned language must skip the probe",
  );
  const r4 = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-probe-sure`,
    fallback: { provider: `${NS}-probe-fb2` },
    routing: { probe: false },
    correction: { rewrite: false },
  });
  assert(
    !r4.steps.some((st) => st.startsWith("language probe")),
    "routing.probe false must skip the probe",
  );
});

await test("an empty engine transcript stays empty rather than being invented, and correction is skipped", async () => {
  stub(`${NS}-silent`, fixed(""));
  const result = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-silent`,
    dictionary: [{ term: "Jaspr", heardAs: ["jasper"] }],
    correction: { rewrite: false },
  });
  assertEqual(result.text, "", "nothing heard must stay nothing");
  assert(result.decisions === undefined, "no candidates means no decisions");
});

// ===========================================================================
// 6. transcribeStream through the public surface
// ===========================================================================

await test("transcribeStream streams a batch engine through the chunked adapter, one final per utterance", async () => {
  // Three 2 s bursts separated by 1.2 s of near-silence; the stub reports one
  // word per half second of the audio it was handed.
  const { calls } = stub(`${NS}-stream`, (call) => {
    const seconds = (call.audio.length - 44) / 32000;
    const words = Array.from(
      { length: Math.max(1, Math.floor(seconds * 2)) },
      (_, i) => `w${i + 1}`,
    );
    return { text: words.join(" ") };
  });
  const pcm = wavOf(burstSamples(3, 2, 1.2)).subarray(44);
  async function* frames(): AsyncGenerator<Buffer> {
    for (let at = 0; at < pcm.length; at += 3200) {
      yield pcm.subarray(at, at + 3200);
      await new Promise<void>((r) => setImmediate(r));
    }
  }
  const events: TranscribeStreamEvent[] = [];
  for await (const event of nl.transcribeStream({
    audio: frames(),
    provider: `${NS}-stream`,
    language: "auto",
  })) {
    events.push(event);
  }
  const finals = events.filter((e) => e.type === "final");
  assertEqual(finals.length, 3, "three bursts must yield three finals");
  const ids = finals.map((f) => (f.type === "final" ? f.utterance : -1));
  assert(
    ids.every((id, i) => i === 0 || id > ids[i - 1]),
    "finals must arrive in utterance order",
  );
  assert(
    events.every((e) => e.type !== "error"),
    "a clean stream must not report an error",
  );
  assert(
    calls.length >= 3,
    "the engine must be called at least once per utterance",
  );
  assert(
    calls.every(
      (c) => c.options.language === undefined && c.options.format === "wav",
    ),
    "stream passes must send 16 kHz WAV and leave an auto language to the engine",
  );
});

await test("transcribeStream with the Silero detector: spoken audio makes an utterance the engine sees without its closing pause, a noise burst makes none", async () => {
  const wav = spokenWav(
    "The quick brown fox jumps over the lazy dog.",
    "fox-vad.wav",
  );
  if (!wav) {
    throw new Skip("no `say` command to synthesize speech");
  }
  // The spoken sentence between 0.5 s of lead-in and 1.5 s of closing silence,
  // so the utterance opens and closes the way a live one does.
  const file = readFileSync(wav);
  const speech = file.subarray(file.indexOf("data") + 8);
  const pcm = Buffer.concat([
    Buffer.alloc(16000),
    speech,
    Buffer.alloc(16000 * 3),
  ]);
  const wordsPerHalfSecond = (call: Call): StubResult => {
    const seconds = (call.audio.length - 44) / 32000;
    return {
      text: Array.from(
        { length: Math.max(1, Math.floor(seconds * 2)) },
        (_, i) => `w${i + 1}`,
      ).join(" "),
    };
  };
  async function* frames(bytes: Buffer): AsyncGenerator<Buffer> {
    for (let at = 0; at < bytes.length; at += 3200) {
      yield bytes.subarray(at, at + 3200);
      await new Promise<void>((r) => setImmediate(r));
    }
  }
  const stream = async (
    provider: string,
    bytes: Buffer,
  ): Promise<TranscribeStreamEvent[]> => {
    const events: TranscribeStreamEvent[] = [];
    for await (const event of nl.transcribeStream({
      audio: frames(bytes),
      provider,
      language: "auto",
      streaming: { vad: { engine: "silero" } },
    })) {
      events.push(event);
    }
    return events;
  };

  const { calls } = stub(`${NS}-vad`, wordsPerHalfSecond);
  const events = await stream(`${NS}-vad`, pcm);
  const fatal = events.find((e) => e.type === "error" && !e.recoverable);
  if (
    fatal &&
    fatal.type === "error" &&
    /onnxruntime|Silero/.test(fatal.message)
  ) {
    throw new Skip("the Silero detector cannot load on this machine");
  }
  const finals = events.filter(
    (e): e is Extract<TranscribeStreamEvent, { type: "final" }> =>
      e.type === "final",
  );
  assert(finals.length >= 1, "spoken audio must make at least one utterance");
  assert(
    finals.every((f) => f.vad === "silero"),
    "finals must say the Silero detector found them",
  );
  assert(
    finals.reduce((sum, f) => sum + (f.speechSeconds ?? 0), 0) > 1,
    "the detector must count the sentence as speech",
  );
  const lastCall = calls[calls.length - 1];
  assert(lastCall !== undefined, "the engine must have been called");
  // The recorded closing pause is replaced by digital silence: the last
  // 300 ms of what the engine got must be exact zeros, which room noise
  // never is.
  const tail = lastCall.audio.subarray(lastCall.audio.length - 9600);
  let nonZero = 0;
  for (let i = 0; i < tail.length; i += 2) {
    if (tail.readInt16LE(i) !== 0) {
      nonZero++;
    }
  }
  assertEqual(
    nonZero,
    0,
    "the closing pause must not reach the engine; the chunk must end in silence",
  );
  assert(
    events.every((e) => e.type !== "error"),
    "a clean spoken stream must not report an error",
  );

  const noise = stub(`${NS}-vad-noise`, wordsPerHalfSecond);
  const quiet = await stream(
    `${NS}-vad-noise`,
    wavOf(burstSamples(3, 2, 1.2)).subarray(44),
  );
  assertEqual(
    quiet.filter((e) => e.type === "final").length,
    0,
    "noise bursts must not make an utterance",
  );
  assertEqual(
    noise.calls.length,
    0,
    "the engine must never be called on noise",
  );
  assert(
    quiet.every((e) => e.type !== "error"),
    "a stream of noise is not an error",
  );
});

// ===========================================================================
// 7. CLI
// ===========================================================================

await test("CLI: transcribe a spoken WAV with the zero-config default and print the TranscribeResult as JSON", async () => {
  const wav = requireWhistleSpeech();
  const res = await runCLI(["transcribe", wav, "--format", "json"], {
    env: cliEnv({ NEUROLINK_WHISTLE_DIR: REAL_WHISTLE_DIR }),
    timeoutMs: 120_000,
  });
  assertEqual(
    res.exitCode,
    0,
    "the CLI must exit 0 on a successful transcription",
  );
  const start = res.stdout.indexOf("{");
  assert(start >= 0, "stdout must hold a JSON object");
  const parsed = JSON.parse(
    res.stdout.slice(start),
  ) as Partial<TranscribeResult>;
  assertEqual(
    parsed.engine?.provider,
    "whistle",
    "the CLI default engine must be whistle",
  );
  assert(
    typeof parsed.text === "string" && /\bfox\b/i.test(parsed.text),
    "the JSON text must hold the spoken words",
  );
  assert(typeof parsed.raw === "string", "the JSON must carry raw");
  assert(Array.isArray(parsed.steps), "the JSON must carry steps");
  assert(
    typeof parsed.timings?.totalMs === "number",
    "the JSON must carry timings.totalMs",
  );
});

await test("CLI: --term applies a dictionary entry with --no-rewrite, recording the fail-open decision", async () => {
  const wav = requireWhistleSpeech();
  const res = await runCLI(
    [
      "transcribe",
      wav,
      "--term",
      "Fawkes|fox|a person's name",
      "--no-rewrite",
      "--format",
      "json",
    ],
    {
      env: cliEnv({ NEUROLINK_WHISTLE_DIR: REAL_WHISTLE_DIR }),
      timeoutMs: 120_000,
    },
  );
  assertEqual(res.exitCode, 0, "the CLI must exit 0");
  const parsed = JSON.parse(
    res.stdout.slice(res.stdout.indexOf("{")),
  ) as Partial<TranscribeResult>;
  assert(
    typeof parsed.text === "string" && parsed.text.includes("Fawkes"),
    "the inline term must be applied",
  );
  assert(
    typeof parsed.raw === "string" && /\bfox\b/i.test(parsed.raw),
    "raw must keep the engine's word",
  );
  assertEqual(
    parsed.decisions?.[0]?.term,
    "Fawkes",
    "the decision must be recorded",
  );
});

await test("CLI: with nothing usable, transcribe exits 1 with a not-configured error and prints no result", async () => {
  const path = join(SCRATCH, "cli-silence.wav");
  writeFileSync(path, ONE_SECOND_WAV);
  const res = await runCLI(["transcribe", path, "--format", "json"], {
    env: cliEnv(),
    timeoutMs: 60_000,
  });
  assertEqual(res.exitCode, 1, "an unusable default engine must exit 1");
  const combined = `${res.stdout}\n${res.stderr}`;
  assert(/whistle/i.test(combined), "the error must name the engine it tried");
  assert(
    /not configured/i.test(combined),
    "the error must say the engine is not configured",
  );
  assert(
    !res.stdout.includes('"raw"'),
    "no TranscribeResult may be printed on failure",
  );
});

/** Runs the CLI on a throwaway WAV and returns exit code and combined output. */
async function cliError(
  args: string[],
): Promise<{ exitCode: number; out: string }> {
  const path = join(SCRATCH, "cli-input.wav");
  writeFileSync(path, ONE_SECOND_WAV);
  const res = await runCLI(["transcribe", path, ...args], {
    env: cliEnv(),
    timeoutMs: 60_000,
  });
  return { exitCode: res.exitCode, out: `${res.stdout}\n${res.stderr}` };
}

await test("CLI: a --term without a term is refused before any engine runs", async () => {
  const { exitCode, out } = await cliError(["--term", "|heard|meaning"]);
  assertEqual(exitCode, 1, "an empty --term must exit 1");
  assert(
    out.includes("has no term"),
    "the error must say the --term has no term",
  );
});

await test("CLI: --dictionary parsing errors are specific", async () => {
  const cases: Array<{ name: string; body: string; expect: string }> = [
    {
      name: "not-json.json",
      body: "{ nope",
      expect: "could not read --dictionary",
    },
    {
      name: "object.json",
      body: JSON.stringify({ term: "X" }),
      expect: "must hold a JSON array",
    },
    {
      name: "no-term.json",
      body: JSON.stringify([{ heardAs: ["x"] }]),
      expect: 'needs a non-empty "term"',
    },
    {
      name: "bad-heard.json",
      body: JSON.stringify([{ term: "X", heardAs: "x" }]),
      expect: '"heardAs" must be an array of strings',
    },
    {
      name: "bad-meaning.json",
      body: JSON.stringify([{ term: "X", meaning: 3 }]),
      expect: '"meaning" must be a string',
    },
  ];
  for (const c of cases) {
    const file = join(SCRATCH, c.name);
    writeFileSync(file, c.body);
    const { exitCode, out } = await cliError(["--dictionary", file]);
    assertEqual(exitCode, 1, `a malformed dictionary (${c.name}) must exit 1`);
    assert(
      out.includes(c.expect),
      `the error for ${c.name} must say what is wrong`,
    );
  }
  const { exitCode, out } = await cliError([
    "--dictionary",
    join(SCRATCH, "absent.json"),
  ]);
  assertEqual(exitCode, 1, "a missing dictionary file must exit 1");
  assert(
    out.includes("could not read --dictionary"),
    "a missing file must be reported as unreadable",
  );
});

await test("CLI: contradictory or invalid flags and an unreadable file are refused", async () => {
  const contradictory = await cliError([
    "--no-rewrite",
    "--rewrite-provider",
    "openai",
  ]);
  assertEqual(
    contradictory.exitCode,
    1,
    "--no-rewrite with --rewrite-provider must exit 1",
  );
  assert(
    contradictory.out.includes("--no-rewrite cannot be combined"),
    "the contradiction must be named",
  );

  const timeout = await cliError(["--timeout", "-5"]);
  assertEqual(timeout.exitCode, 1, "a negative --timeout must exit 1");
  assert(
    timeout.out.includes("--timeout must be a positive number"),
    "the bad timeout must be named",
  );

  const res = await runCLI(["transcribe", join(SCRATCH, "nope.wav")], {
    env: cliEnv(),
    timeoutMs: 60_000,
  });
  assertEqual(res.exitCode, 1, "an unreadable audio file must exit 1");
  assert(
    `${res.stdout}${res.stderr}`.includes("could not read audio"),
    "the unreadable file must be reported",
  );
});

// ===========================================================================
// 8. HTTP routes (in-process Hono)
// ===========================================================================

const ALLOWED_ROOT = tempDir("neurolink-transcribe-allowed-");
const OUTSIDE_ROOT = tempDir("neurolink-transcribe-outside-");
writeFileSync(join(ALLOWED_ROOT, "inside.wav"), ONE_SECOND_WAV);
writeFileSync(join(OUTSIDE_ROOT, "outside.wav"), ONE_SECOND_WAV);
const ROUTE_LIMIT = 64_000;

type HonoLike = {
  request: (path: string, init?: RequestInit) => Promise<Response>;
};
const app: HonoLike = await (async () => {
  const adapter = await createServer(new NeuroLink(), {
    framework: "hono",
    config: { port: 0, host: "127.0.0.1" },
  });
  await adapter.initialize();
  registerAllRoutes(adapter, "/api", {
    transcribe: {
      allowedAudioRoots: [ALLOWED_ROOT],
      maxAudioBytes: ROUTE_LIMIT,
      // The STT evaluation collector is off unless asked for; the eval cases
      // below drive it on this app.
      evals: {},
    },
  });
  return adapter.getFrameworkInstance() as HonoLike;
})();

const routeEngine = stub(`${NS}-route`, (call) => ({
  text: "route words here",
  language: "en",
  duration: 1,
  segments: [{ text: "route words here", start: 0, end: 1, isFinal: true }],
  words: [
    { word: "route", start: 0, end: 0.3 },
    { word: "words", start: 0.3, end: 0.6 },
    { word: "here", start: 0.6, end: 1 },
  ],
  metadata: { model: "route-model", format: call.options.format },
}));

function postJson(body: unknown): Promise<Response> {
  return app.request("/api/agent/transcribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function postForm(
  fields: Record<string, string | Blob>,
  filename = "clip.wav",
): Promise<Response> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value instanceof Blob) {
      form.append(key, value, filename);
    } else {
      form.append(key, value);
    }
  }
  return app.request("/v1/audio/transcriptions", {
    method: "POST",
    body: form,
  });
}

await test("POST /api/agent/transcribe: base64 and data: URL audio return a TranscribeResult in the envelope", async () => {
  const before = routeEngine.calls.length;
  const plain = await postJson({
    audio: ONE_SECOND_WAV.toString("base64"),
    provider: `${NS}-route`,
  });
  assertEqual(plain.status, 200, "a valid base64 request must answer 200");
  const body = (await plain.json()) as { data?: TranscribeResult };
  assertEqual(
    body.data?.text,
    "route words here",
    "the envelope must carry the transcript",
  );
  assertEqual(
    body.data?.engine.provider,
    `${NS}-route`,
    "the envelope must carry the engine",
  );
  assert(Array.isArray(body.data?.steps), "the envelope must carry steps");

  const dataUrl = await postJson({
    audio: `data:audio/ogg;base64,${ONE_SECOND_WAV.toString("base64")}`,
    provider: `${NS}-route`,
  });
  assertEqual(dataUrl.status, 200, "a data: URL must be accepted");
  assertEqual(
    routeEngine.calls.length,
    before + 2,
    "both requests must reach the engine",
  );
  assertEqual(
    routeEngine.calls[before + 1]?.options.format,
    "ogg",
    "a data: URL's MIME type must become the format",
  );
});

await test("POST /api/agent/transcribe: audioPath is refused outside the allowed roots (and through a .. traversal), accepted inside them", async () => {
  const inside = await postJson({
    audioPath: join(ALLOWED_ROOT, "inside.wav"),
    provider: `${NS}-route`,
  });
  assertEqual(
    inside.status,
    200,
    "a path inside an allowed root must be served",
  );
  const outside = await postJson({
    audioPath: join(OUTSIDE_ROOT, "outside.wav"),
    provider: `${NS}-route`,
  });
  assertEqual(
    outside.status,
    403,
    "a path outside the allowed roots must be 403",
  );
  const traversal = await postJson({
    // A literal "..", not one path.join() would normalise away.
    audioPath: `${ALLOWED_ROOT}/../${OUTSIDE_ROOT.split("/").pop() ?? ""}/outside.wav`,
    provider: `${NS}-route`,
  });
  assertEqual(
    traversal.status,
    403,
    "a .. traversal out of the root must be 403",
  );
});

await test("POST /api/agent/transcribe: 413 over the limit, 400 for bad base64, no audio or an unknown provider", async () => {
  const tooBig = await postJson({
    audio: Buffer.alloc(ROUTE_LIMIT + 1024).toString("base64"),
    provider: `${NS}-route`,
  });
  assertEqual(tooBig.status, 413, "audio over maxAudioBytes must be 413");
  const badBase64 = await postJson({
    audio: "!!!not base64!!!",
    provider: `${NS}-route`,
  });
  assertEqual(badBase64.status, 400, "invalid base64 must be 400");
  const none = await postJson({ provider: `${NS}-route` });
  assertEqual(none.status, 400, "a request with no audio must be 400");
  const unknown = await postJson({
    audio: ONE_SECOND_WAV.toString("base64"),
    provider: `${NS}-nope`,
  });
  assertEqual(
    unknown.status,
    400,
    "an unknown provider is a client error, 400",
  );
});

await test("POST /v1/audio/transcriptions: verbose_json is OpenAI's shape plus NeuroLink's extras", async () => {
  const res = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    model: `${NS}-route`,
    response_format: "verbose_json",
    "timestamp_granularities[]": "word",
  });
  assertEqual(res.status, 200, "a valid multipart request must answer 200");
  const body = (await res.json()) as Record<string, unknown>;
  assertEqual(body.task, "transcribe", "task must be transcribe");
  assertEqual(body.text, "route words here", "text must be the transcript");
  assertEqual(body.language, "en", "language must be carried");
  assertEqual(body.duration, 1, "duration must be carried");
  const segments = body.segments as Array<Record<string, unknown>> | undefined;
  assert(
    Array.isArray(segments) &&
      segments[0]?.id === 0 &&
      segments[0]?.start === 0 &&
      segments[0]?.end === 1,
    "segments must be OpenAI-shaped with id, start and end",
  );
  const words = body.words as Array<Record<string, unknown>> | undefined;
  assert(
    Array.isArray(words) &&
      words.length === 3 &&
      typeof words[0]?.start === "number",
    "words must be carried with times",
  );
  assertEqual(body.raw, "route words here", "raw must be carried");
  assert(
    typeof body.engine === "object" &&
      (body.engine as { provider?: unknown }).provider === `${NS}-route`,
    "engine must be carried",
  );
  assert(
    Array.isArray(body.steps) && typeof body.timings === "object",
    "steps and timings must be carried",
  );
  assert(
    !("data" in body),
    "the OpenAI-compatible route must not wrap its answer in the envelope",
  );
});

await test("POST /v1/audio/transcriptions: json and text formats, and OpenAI model names mean the server default", async () => {
  const json = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    model: `${NS}-route`,
  });
  assertEqual(json.status, 200, "json must answer 200");
  const parsed = (await json.json()) as Record<string, unknown>;
  assertEqual(
    Object.keys(parsed).join(","),
    "text",
    "json must carry only text, as OpenAI's does",
  );

  const text = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    model: `${NS}-route`,
    response_format: "text",
  });
  assertEqual(text.status, 200, "text must answer 200");
  assertEqual(
    await text.text(),
    "route words here",
    "text must be the bare transcript",
  );

  // With nothing configured the server default is whistle; a stub stands in
  // for it (the registry is restored at the end of the file).
  const defaultEngine = stub("whistle", fixed("served by the default engine"));
  for (const model of ["whisper-1", "gpt-4o-transcribe", "auto"]) {
    const res = await postForm({
      file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
      model,
      response_format: "verbose_json",
    });
    assertEqual(
      res.status,
      200,
      `the OpenAI model name ${model} must be served`,
    );
    const body = (await res.json()) as { engine?: { provider?: string } };
    assertEqual(
      body.engine?.provider,
      "whistle",
      `the OpenAI model name ${model} must mean the server's default engine`,
    );
  }
  assertEqual(
    defaultEngine.calls.length,
    3,
    "every OpenAI model name must reach the default engine",
  );
  const slashed = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    model: `${NS}-route/route-model-2`,
  });
  assertEqual(slashed.status, 200, "a provider/model value must be served");
  assertEqual(
    routeEngine.calls[routeEngine.calls.length - 1]?.options.model,
    "route-model-2",
    "the part after the slash must reach the engine as its model",
  );
});

await test("POST /v1/audio/transcriptions: 400 for non-multipart, missing file, bad response_format or dictionary; 413 over the limit", async () => {
  const notMultipart = await app.request("/v1/audio/transcriptions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file: "x" }),
  });
  assertEqual(notMultipart.status, 400, "a non-multipart body must be 400");
  const noFile = await postForm({ model: `${NS}-route` });
  assertEqual(noFile.status, 400, "a form without file must be 400");
  const badFormat = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    model: `${NS}-route`,
    response_format: "srt",
  });
  assertEqual(
    badFormat.status,
    400,
    "an unsupported response_format must be 400",
  );
  const badDictionary = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    model: `${NS}-route`,
    dictionary: "{ nope",
  });
  assertEqual(badDictionary.status, 400, "a malformed dictionary must be 400");
  const tooBig = await postForm({
    file: new Blob([new Uint8Array(ROUTE_LIMIT + 1)], { type: "audio/wav" }),
    model: `${NS}-route`,
  });
  assertEqual(tooBig.status, 413, "a file over maxAudioBytes must be 413");
  const err = (await tooBig.json()) as {
    error?: { type?: string; param?: string };
  };
  assertEqual(
    err.error?.type,
    "invalid_request_error",
    "errors must use OpenAI's error shape",
  );
  assertEqual(
    err.error?.param,
    "file",
    "a too-large error must name the file param",
  );
});

await test("chunking utterances: a recording goes through the live pipeline, one segment per utterance in order, each with its own engine decision", async () => {
  const wav = burstsWav([2, 2.5, 2]);
  let n = 0;
  const primary = stub(`${NS}-utt-primary`, (call) => {
    n++;
    // The second utterance (the 2.5 s burst, ~4 s with pre-roll, trailing
    // silence and the 400 ms silence pad every engine chunk ends in; the 2 s
    // bursts come to ~3.5 s) is "English": unsure here, Latin words from the
    // fallback.
    const seconds = call.audio.length / 32000;
    return seconds > 3.75
      ? { text: "देव", language: "hi", metadata: { languageDetected: false } }
      : {
          text: `hindi utterance ${n}`,
          language: "hi",
          metadata: { languageDetected: true },
        };
  });
  const fallback = stub(`${NS}-utt-fallback`, (call) => ({
    text: `english words ${Math.round(call.audio.length / 32000)}`,
  }));
  const res = await nl.transcribe({
    audio: wav,
    provider: `${NS}-utt-primary`,
    fallback: { provider: `${NS}-utt-fallback` },
    chunking: "utterances",
    correction: { rewrite: false },
  });
  assertEqual(res.segments?.length, 3, "three bursts must give three segments");
  assert(
    (res.segments ?? []).every(
      (seg, i) =>
        i === 0 || (seg.start ?? 0) >= (res.segments?.[i - 1]?.end ?? 0) - 0.01,
    ),
    "segments must be in time order",
  );
  assert(
    res.steps[0]?.startsWith("transcribed ") &&
      res.steps[0].includes("per utterance (3 utterances, 1 by"),
    "the summary must count the utterances and the hand-off",
  );
  assertEqual(
    res.engine.fallbackUsed,
    true,
    "fallbackUsed must be set when any utterance was handed over",
  );
  const texts = (res.segments ?? []).map((seg) => seg.text);
  assert(
    texts[1]?.startsWith("english words"),
    "the unsure middle utterance must come from the fallback",
  );
  assert(
    texts[0]?.startsWith("hindi utterance") &&
      texts[2]?.startsWith("hindi utterance"),
    "the confident utterances must stay on the primary",
  );
  assertEqual(
    res.text,
    texts.join(" "),
    "the text must be the segments joined in order",
  );
  assertEqual(
    primary.calls.length,
    3,
    "one primary pass per utterance: the probe is the final, no interim passes on a file",
  );
  assertEqual(
    fallback.calls.length,
    3,
    "one fallback pass per utterance (the probe)",
  );
  assert(
    typeof res.duration === "number" && res.duration > 9,
    "the duration must be the recording's",
  );
});

await test("chunking utterances: a final that fails once is retried, so a busy engine does not turn an utterance into silence", async () => {
  const wav = burstsWav([2]);
  let calls = 0;
  stub(`${NS}-utt-flaky`, () => {
    calls++;
    if (calls === 1) {
      throw new Error("gateway hiccup");
    }
    return {
      text: "recovered words",
      language: "en",
      metadata: { languageDetected: true },
    };
  });
  const res = await nl.transcribe({
    audio: wav,
    provider: `${NS}-utt-flaky`,
    chunking: "utterances",
    correction: { rewrite: false },
  });
  assertEqual(
    res.text,
    "recovered words",
    "the retried final must supply the words",
  );
  assert(
    !res.steps.some((st) => st.includes("silence")),
    "nothing may be reported as silence after a successful retry",
  );
  assertEqual(calls, 2, "exactly one retry");
});

await test("repetition guard: a decoding loop is collapsed to two occurrences, the real words around it are kept, and the step says so", async () => {
  const loop = Array.from({ length: 300 }, () => "Same one.").join(" ");
  stub(
    `${NS}-loop`,
    fixed(
      `They can be the same same one. ${loop} And you make sure that you publish it.`,
    ),
  );
  const res = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-loop`,
    correction: { rewrite: false },
  });
  const words = res.text.split(/\s+/);
  assert(words.length < 30, "the loop must be gone");
  assert(
    res.text.startsWith("They can be the same same one.") &&
      res.text.endsWith("And you make sure that you publish it."),
    "the words around the loop must survive untouched",
  );
  assertEqual(
    (res.text.match(/same one\./gi) ?? []).length,
    2,
    "two occurrences of the looped phrase are kept",
  );
  assert(
    res.steps.some((st) => st.startsWith("repetition collapsed (")),
    "the collapse must be reported",
  );

  // Natural repeats stay: three in a row is speech, not a loop.
  stub(`${NS}-noloop`, fixed("no, no, no, that is not what I meant"));
  const ok = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-noloop`,
    correction: { rewrite: false },
  });
  assertEqual(
    ok.text,
    "no, no, no, that is not what I meant",
    "a triple is kept as said",
  );
});

await test("prompt-echo guard: an output made only of the prompted terms is not a transcript", async () => {
  const dictionary = [
    { term: "NeuroLink", heardAs: ["neural link"] },
    { term: "DGX Spark" },
  ];
  stub(
    `${NS}-echo`,
    fixed(
      "NeuroLink, DGX Spark, Jira. Names and terms used: NeuroLink, DGX Spark, Jira.",
    ),
  );
  const res = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-echo`,
    dictionary,
    vocabulary: ["Jira"],
    correction: { rewrite: false },
  });
  assertEqual(res.text, "", "an echo must come back as no text");
  assert(
    res.steps.some((st) => st === "prompt echo discarded"),
    "the discard must be reported",
  );

  // The same terms inside real speech are untouched.
  stub(
    `${NS}-real`,
    fixed("we deploy NeuroLink on the DGX Spark and track it in Jira"),
  );
  const real = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-real`,
    dictionary,
    vocabulary: ["Jira"],
    correction: { rewrite: false },
  });
  assertEqual(
    real.text,
    "we deploy NeuroLink on the DGX Spark and track it in Jira",
    "speech that uses the terms is kept",
  );
});

await test("vocabulary prompt: a named endpoint receives the term list unless it opts out", async () => {
  await withRecordingServerFields(async (baseUrl, seen) => {
    const dictionary = [{ term: "NeuroLink", heardAs: ["neural link"] }];
    await nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: "local-asr",
      dictionary,
      correction: { rewrite: false },
      credentials: {
        stt: { endpoints: { "local-asr": { baseURL: `${baseUrl}/v1` } } },
      },
    });
    assert(
      (seen[0]?.prompt ?? "").includes("Names and terms used: NeuroLink"),
      "a custom endpoint gets the term list by default, as it always did",
    );
    await nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: "local-asr",
      dictionary,
      correction: { rewrite: false },
      credentials: {
        stt: {
          endpoints: {
            "local-asr": { baseURL: `${baseUrl}/v1`, vocabularyPrompt: false },
          },
        },
      },
    });
    assert(
      !(seen[1]?.prompt ?? "").includes("Names and terms used"),
      "an endpoint that opted out does not get the term list",
    );
  });
});

await test("clean mode: a clean sentence still goes to the rewrite (fillers are its job); verbatim leaves it alone", async () => {
  // No text provider is configured here, so an attempted rewrite fails and
  // keeps the text; a skipped one says so. That difference is the contract.
  stub(
    `${NS}-cleanmode`,
    fixed("So, um, the quick brown fox, like, jumps over the lazy dog."),
  );
  const verbatim = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-cleanmode`,
    correction: { enabled: true },
  });
  assert(
    verbatim.steps.some((st) => st.startsWith("rewrite skipped")),
    "verbatim mode skips a clean sentence",
  );
  const clean = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-cleanmode`,
    correction: { enabled: true, cleanup: "clean" },
  });
  assert(
    !clean.steps.some((st) => st.startsWith("rewrite skipped")),
    "clean mode must attempt the rewrite",
  );
  assertEqual(
    clean.text,
    "So, um, the quick brown fox, like, jumps over the lazy dog.",
    "with no text provider the words are kept as they were",
  );
});

await test("POST /api/agent/transcribe: output languages come back per tag, source needs no model, and a failed rendering leaves the transcript alone", async () => {
  const res = await postJson({
    audio: ONE_SECOND_WAV.toString("base64"),
    provider: `${NS}-route`,
    output: { languages: ["source", "es"], timeoutMs: 3000 },
  });
  assertEqual(
    res.status,
    200,
    "a request with output languages must answer 200",
  );
  const body = (await res.json()) as { data?: TranscribeResult };
  assertEqual(
    body.data?.text,
    "route words here",
    "the transcript must be unchanged",
  );
  assertEqual(
    body.data?.outputs?.source?.status,
    "same-language",
    "source must be the transcript itself",
  );
  assertEqual(
    body.data?.outputs?.source?.text,
    "route words here",
    "source must carry the text",
  );
  const es = body.data?.outputs?.es?.status;
  assert(
    es === "error" || es === "timeout" || es === "rejected",
    "with no text model configured the Spanish rendering must report its failure",
  );
});

await test("POST /api/agent/transcribe: an output tag that is not BCP-47 is a 400", async () => {
  const res = await postJson({
    audio: ONE_SECOND_WAV.toString("base64"),
    provider: `${NS}-route`,
    output: { languages: ["not a language"] },
  });
  assertEqual(res.status, 400, "an invalid output tag must be refused");
});

await test("POST /v1/audio/transcriptions: output_languages reaches verbose_json as outputs", async () => {
  const res = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    model: `${NS}-route`,
    response_format: "verbose_json",
    output_languages: "source",
  });
  assertEqual(res.status, 200, "the OpenAI-compatible route must answer 200");
  const body = (await res.json()) as {
    outputs?: Record<string, { status: string; text: string }>;
  };
  assertEqual(
    body.outputs?.source?.text,
    "route words here",
    "outputs.source must be the transcript",
  );
});

await test("WebSocket sessions: a listener follows a speaker in its own languages; an output control frame changes the speaker's own", async () => {
  const http = createHttpServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  stub(`${NS}-session`, () => ({
    text: "session words here",
    language: "en",
    metadata: { languageDetected: true },
  }));
  const attached = await attachTranscribeWebSocket(http, nl, { path: "/live" });
  type Ev = {
    type: string;
    speaker?: string;
    language?: string;
    status?: string;
    text?: string;
  };
  try {
    const heard: Ev[] = [];
    const listener = new WebSocket(
      `ws://127.0.0.1:${port}/live/subscribe?session=room1`,
    );
    await new Promise<void>((resolve, reject) => {
      listener.on("open", () => resolve());
      listener.on("error", reject);
    });
    listener.on("message", (m) => heard.push(JSON.parse(m.toString())));
    listener.send(JSON.stringify({ type: "subscribe", languages: ["source"] }));
    await new Promise((r) => setTimeout(r, 50));

    const spoken: Ev[] = [];
    const pcm = burstsWav([2, 2]).subarray(44);
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/live?session=room1&speaker=alice`,
      );
      ws.on("message", (m) => spoken.push(JSON.parse(m.toString())));
      ws.on("close", () => resolve());
      ws.on("error", reject);
      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            mode: "file",
            provider: `${NS}-session`,
            correction: { rewrite: false },
          }),
        );
        ws.send(JSON.stringify({ type: "output", languages: ["source"] }));
        for (let i = 0; i < pcm.length; i += 3200) {
          ws.send(pcm.subarray(i, i + 3200));
        }
        ws.send(JSON.stringify({ type: "end" }));
      });
    });
    await new Promise((r) => setTimeout(r, 100));
    const finals = heard.filter((e) => e.type === "final");
    assert(
      finals.length >= 1,
      "the listener must receive the speaker's finals",
    );
    assert(
      finals.every((e) => e.speaker === "alice"),
      "listener events must name the speaker",
    );
    const outs = heard.filter((e) => e.type === "output");
    assert(
      outs.length === finals.length &&
        outs.every(
          (e) => e.language === "source" && e.status === "same-language",
        ),
      "the listener must get one output per utterance in its language",
    );
    assert(
      spoken.some((e) => e.type === "output" && e.language === "source"),
      "the control frame must give the speaker its own outputs",
    );
    listener.close();
  } finally {
    attached.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

await test("WebSocket mode file: a whole recording streams through in one session, finals in order, no interim passes, several utterances at a time", async () => {
  const http = createHttpServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  let inFlight = 0;
  let peak = 0;
  const engine = stub(`${NS}-wsfile`, async (call) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 120));
    inFlight--;
    return {
      text: `utterance of ${Math.round(call.audio.length / 32000)} s`,
      language: "en",
      metadata: { languageDetected: true },
    };
  });
  const attached = await attachTranscribeWebSocket(http, nl, { path: "/file" });
  try {
    const wav = burstsWav([2, 2, 2, 2]);
    const pcm = wav.subarray(44);
    const events: Array<{ type: string; utterance?: number; text?: string }> =
      [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/file`);
      ws.on("message", (m) => events.push(JSON.parse(m.toString())));
      ws.on("close", () => resolve());
      ws.on("error", reject);
      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            mode: "file",
            provider: `${NS}-wsfile`,
            correction: { rewrite: false },
          }),
        );
        for (let i = 0; i < pcm.length; i += 3200) {
          ws.send(pcm.subarray(i, i + 3200));
        }
        ws.send(JSON.stringify({ type: "end" }));
      });
    });
    const finals = events.filter((e) => e.type === "final");
    assertEqual(finals.length, 4, "four bursts must give four finals");
    assert(
      finals.every(
        (e, i) =>
          i === 0 || (e.utterance ?? 0) > (finals[i - 1].utterance ?? 0),
      ),
      "finals must arrive in utterance order",
    );
    assertEqual(
      events.filter((e) => e.type === "interim").length,
      0,
      "file mode runs no interim passes",
    );
    assertEqual(engine.calls.length, 4, "one engine pass per utterance");
    assert(
      peak >= 2,
      "utterances must overlap in flight (file-mode concurrency)",
    );
  } finally {
    attached.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

await test("GET /api/agent/transcribe/providers reports the engines, the default and the correction models without secrets", async () => {
  const res = await app.request("/api/agent/transcribe/providers");
  assertEqual(res.status, 200, "the providers route must answer 200");
  const body = (await res.json()) as {
    data?: {
      default: string;
      providers: Array<{ name: string; kind: string }>;
      correction: {
        decision: unknown;
        rewrite: { provider: string | null; model: string | null };
      };
    };
  };
  const d = body.data;
  if (d === undefined) {
    throw new Error("the envelope must carry data");
  }
  assert(
    typeof d.default === "string" && d.default.length > 0,
    "a default provider must be named",
  );
  assert(
    d.providers.some(
      (p) => p.name === `${NS}-route` && p.kind === "registered",
    ),
    "a handler registered at runtime must be listed as registered",
  );
  assertEqual(
    d.correction.decision,
    null,
    "no decision provider is configured in this suite",
  );
  assert(
    "provider" in d.correction.rewrite && "model" in d.correction.rewrite,
    "the rewrite entry must carry provider and model",
  );
  assert(
    !JSON.stringify(d).match(/sk-|Bearer|apiKey/i),
    "the report must not contain a key",
  );
});

await test("POST /api/agent/transcribe: dictionary and correction ride through to the correction layer", async () => {
  const engine = stub(`${NS}-route-dict`, fixed("call jasper"));
  const res = await postJson({
    audio: ONE_SECOND_WAV.toString("base64"),
    provider: `${NS}-route-dict`,
    language: "auto",
    dictionary: [{ term: "Jaspr", heardAs: ["jasper"] }],
    correction: { rewrite: false },
  });
  assertEqual(res.status, 200, "a dictionary request must answer 200");
  const body = (await res.json()) as { data?: TranscribeResult };
  assertEqual(body.data?.raw, "call jasper", "raw must keep the engine text");
  assertEqual(body.data?.text, "call Jaspr", "the dictionary must be applied");
  assertEqual(body.data?.decisions?.length, 1, "decisions must be carried");
  assert(
    engine.calls[0]?.options.language === undefined,
    "auto must not reach the engine through the route",
  );
  assert(
    ((engine.calls[0]?.options.vocabulary ?? []) as string[]).includes("Jaspr"),
    "dictionary terms must reach the engine through the route",
  );
});

// ---------------------------------------------------------------------------
// Credential routing: which key an OpenAI-compatible endpoint receives. A local
// HTTP server stands in for the endpoint and records each request's
// Authorization header and path.
// ---------------------------------------------------------------------------

type SeenRequest = { path: string; authorization: string | undefined };

async function withRecordingServer<T>(
  fn: (baseUrl: string, seen: SeenRequest[]) => Promise<T>,
): Promise<T> {
  const seen: SeenRequest[] = [];
  const server: HttpServer = createHttpServer((req, res) => {
    seen.push({
      path: req.url ?? "",
      authorization: req.headers.authorization,
    });
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ text: "local words", language: "en" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Like withRecordingServer, but also records the multipart `prompt` field of each request. */
async function withRecordingServerFields<T>(
  fn: (
    baseUrl: string,
    seen: Array<{ path: string; prompt: string | undefined }>,
  ) => Promise<T>,
): Promise<T> {
  const seen: Array<{ path: string; prompt: string | undefined }> = [];
  const server: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("latin1");
      const m = body.match(/name="prompt"\r\n\r\n([^\r]*)/);
      seen.push({ path: req.url ?? "", prompt: m?.[1] });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ text: "local words", language: "en" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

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

await test("OPENAI_API_KEY goes only to api.openai.com: a custom whisper base URL takes OPENAI_STT_API_KEY or sends no key", async () => {
  await withRecordingServer(async (baseUrl, seen) => {
    await withEnv(
      { OPENAI_API_KEY: "sk-test-openai-credential-must-not-leak" },
      async () => {
        await nl.transcribe({
          audio: ONE_SECOND_WAV,
          provider: "whisper",
          credentials: { stt: { whisper: { baseURL: `${baseUrl}/v1` } } },
          correction: { rewrite: false },
        });
        assertEqual(seen.length, 1, "the custom base URL must be called once");
        assertEqual(
          seen[0]?.authorization,
          undefined,
          "OPENAI_API_KEY must not reach a custom base URL",
        );
      },
    );
    await withEnv(
      {
        OPENAI_API_KEY: "sk-test-openai-credential-must-not-leak",
        OPENAI_STT_API_KEY: "stt-dedicated-key",
      },
      async () => {
        await nl.transcribe({
          audio: ONE_SECOND_WAV,
          provider: "whisper",
          credentials: { stt: { whisper: { baseURL: `${baseUrl}/v1` } } },
          correction: { rewrite: false },
        });
        assertEqual(
          seen[1]?.authorization,
          "Bearer stt-dedicated-key",
          "the dedicated STT key must be the one sent to a custom base URL",
        );
      },
    );
  });
});

await test("a named endpoint sends its own key or none, and a per-call endpoint named like a shipped provider is ignored", async () => {
  await withRecordingServer(async (baseUrl, seen) => {
    await withEnv(
      {
        OPENAI_API_KEY: "sk-test-openai-credential-must-not-leak",
        OPENAI_STT_API_KEY: "stt-dedicated-key",
      },
      async () => {
        await nl.transcribe({
          audio: ONE_SECOND_WAV,
          provider: "local-asr",
          credentials: {
            stt: {
              endpoints: { "Local-ASR": { baseURL: `${baseUrl}/named/v1` } },
            },
          },
          correction: { rewrite: false },
        });
        assertEqual(seen.length, 1, "the named endpoint must be called once");
        assert(
          seen[0]?.path.startsWith("/named/v1/audio/transcriptions"),
          "a mixed-case endpoint name must resolve to its lower-cased key",
        );
        assertEqual(
          seen[0]?.authorization,
          undefined,
          "a named endpoint without a key must not borrow the whisper keys",
        );
        await nl.transcribe({
          audio: ONE_SECOND_WAV,
          provider: "local-asr",
          credentials: {
            stt: {
              endpoints: {
                "local-asr": {
                  baseURL: `${baseUrl}/named/v1`,
                  apiKey: "own-key",
                },
              },
            },
          },
          correction: { rewrite: false },
        });
        assertEqual(
          seen[1]?.authorization,
          "Bearer own-key",
          "a named endpoint's own key must be the one sent",
        );
        await nl.transcribe({
          audio: ONE_SECOND_WAV,
          provider: "whisper",
          credentials: {
            stt: {
              whisper: { baseURL: `${baseUrl}/slice/v1` },
              endpoints: { whisper: { baseURL: `${baseUrl}/collision/v1` } },
            },
          },
          correction: { rewrite: false },
        });
        assert(
          seen[2]?.path.startsWith("/slice/v1/audio/transcriptions"),
          "an endpoint named after a shipped provider must not replace it",
        );
      },
    );
  });
});

// ---------------------------------------------------------------------------
// The streaming WebSocket's gate, through the shipped `@juspay/neurolink/server`
// entry: an unlisted browser Origin is refused before the token is read, a
// listed one without the token is refused, and a non-browser client (no
// Origin) with the token is let in.
// ---------------------------------------------------------------------------

/** The upgrade's outcome: "open", or the HTTP status the server refused it with. */
function tryUpgrade(
  url: string,
  headers: Record<string, string>,
): Promise<"open" | number> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      client.terminate();
      reject(new Error("the upgrade neither opened nor was refused in time"));
    }, 5_000);
    client.once("open", () => {
      clearTimeout(timer);
      client.close();
      resolve("open");
    });
    client.once("unexpected-response", (_req, res: IncomingMessage) => {
      clearTimeout(timer);
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    client.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

await test("WebSocket upgrade: an unlisted Origin is 403, a missing token 401, a listed Origin or no Origin with the token opens", async () => {
  const http: HttpServer = createHttpServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  const url = `ws://127.0.0.1:${port}/v1/audio/transcriptions/stream`;
  const attached = await attachTranscribeWebSocket(http, nl, {
    allowedOrigins: ["http://allowed.test"],
    authToken: "stream-secret",
  });
  try {
    assertEqual(
      await tryUpgrade(url, {
        Origin: "http://other.test",
        Authorization: "Bearer stream-secret",
      }),
      403,
      "an Origin off the allow-list must be refused even with the token",
    );
    assertEqual(
      await tryUpgrade(url, { Origin: "http://allowed.test" }),
      401,
      "a listed Origin without the token must be refused",
    );
    assertEqual(
      await tryUpgrade(url, {
        Origin: "http://Allowed.test",
        Authorization: "Bearer stream-secret",
      }),
      "open",
      "a listed Origin (compared case-insensitively) with the token must open",
    );
    assertEqual(
      await tryUpgrade(url, { Authorization: "Bearer stream-secret" }),
      "open",
      "a client that sends no Origin is not a browser and must open",
    );
  } finally {
    attached.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

await test("WebSocket upgrade: with no allow-list or a wildcard, any Origin opens", async () => {
  const http: HttpServer = createHttpServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  const url = `ws://127.0.0.1:${port}/v1/audio/transcriptions/stream`;
  const wildcard = await attachTranscribeWebSocket(http, nl, {
    allowedOrigins: ["*"],
    path: "/wild",
  });
  const open = await attachTranscribeWebSocket(http, nl, { path: "/open" });
  try {
    assertEqual(
      await tryUpgrade(
        url.replace("/v1/audio/transcriptions/stream", "/wild"),
        {
          Origin: "http://anything.test",
        },
      ),
      "open",
      "a wildcard allow-list must admit any Origin",
    );
    assertEqual(
      await tryUpgrade(
        url.replace("/v1/audio/transcriptions/stream", "/open"),
        {
          Origin: "http://anything.test",
        },
      ),
      "open",
      "no allow-list must admit any Origin",
    );
  } finally {
    wildcard.close();
    open.close();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

// ---------------------------------------------------------------------------
// Review fixes: words are never dropped by a guard, failures are errors, and
// an operator's upload cap holds.
// ---------------------------------------------------------------------------

await test("prompt-echo guard: a speaker who says only one dictionary term is kept", async () => {
  stub(`${NS}-one-term`, fixed("Juspay."));
  const res = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-one-term`,
    dictionary: [{ term: "Juspay" }, { term: "Hyperswitch" }],
    correction: { rewrite: false },
  });
  assertEqual(
    res.text,
    "Juspay.",
    "a single spoken term is speech, not an echo",
  );
  assert(
    !res.steps.includes("prompt echo discarded"),
    "no discard may be reported",
  );
});

await test("repetition guard: a loop in one segment of a long file keeps every segment and the other segments' word timings", async () => {
  const loop = "yeah yeah yeah yeah yeah yeah";
  stub(`${NS}-seg-loop`, () => ({
    text: `first turn here ${loop} third turn here`,
    segments: [
      {
        text: "first turn here",
        start: 0,
        end: 1,
        speaker: "A",
        isFinal: true,
      },
      { text: loop, start: 1, end: 2, speaker: "B", isFinal: true },
      {
        text: "third turn here",
        start: 2,
        end: 3,
        speaker: "A",
        isFinal: true,
      },
    ],
    words: [
      { word: "first", start: 0, end: 0.3 },
      { word: "turn", start: 0.3, end: 0.6 },
      { word: "here", start: 0.6, end: 1 },
      { word: "yeah", start: 1.1, end: 1.3 },
      { word: "third", start: 2, end: 2.3 },
    ],
  }));
  const res = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-seg-loop`,
    correction: { rewrite: false },
  });
  assertEqual(
    res.segments?.length,
    3,
    "every segment must survive the collapse",
  );
  assertEqual(res.segments?.[1]?.speaker, "B", "speaker turns must survive");
  assert(
    (res.segments?.[1]?.text.split(/\s+/).length ?? 99) < 6,
    "the looping segment must be collapsed",
  );
  assert(
    res.words?.some((w) => w.word === "third") === true &&
      !res.words?.some((w) => w.word === "yeah"),
    "word timings are dropped only inside the collapsed segment",
  );
});

await test("chunking utterances: an engine that fails every utterance is an error, not an empty transcript", async () => {
  stub(`${NS}-utt-broken`, () => {
    throw new Error("401 invalid api key");
  });
  let failed = false;
  try {
    await nl.transcribe({
      audio: burstsWav([2, 2]),
      provider: `${NS}-utt-broken`,
      chunking: "utterances",
      correction: { rewrite: false },
    });
  } catch {
    failed = true;
  }
  assert(failed, "a call where nothing could be read must reject");
});

await test("server: an explicit bodyParser.maxSize also caps raw uploads", async () => {
  const adapter = await createServer(new NeuroLink(), {
    framework: "hono",
    config: { port: 0, host: "127.0.0.1", bodyParser: { maxSize: "1kb" } },
  });
  await adapter.initialize();
  registerAllRoutes(adapter, "/api", {});
  const capped = adapter.getFrameworkInstance() as HonoLike;
  // A fixed-length body: a streamed FormData cancelled mid-read makes
  // undici throw outside the request in this in-process harness.
  const response = await capped.request("/v1/audio/transcriptions", {
    method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=x" },
    body: new Uint8Array(ONE_SECOND_WAV),
  });
  assertEqual(
    response.status,
    413,
    "a 32 KB upload over a 1 KB maxSize must be refused",
  );
});

// ---------------------------------------------------------------------------
// STT evaluation collector: POST /v1/evals/stt, GET /v1/evals/stt[/:callId]
// ---------------------------------------------------------------------------

async function evalApp(transcribe: Record<string, unknown>): Promise<HonoLike> {
  const adapter = await createServer(new NeuroLink(), {
    framework: "hono",
    config: { port: 0, host: "127.0.0.1" },
  });
  await adapter.initialize();
  registerAllRoutes(adapter, "/api", { transcribe });
  return adapter.getFrameworkInstance() as HonoLike;
}

function evalSegment(
  id: string,
  source: "primary" | "shadow",
  text: string,
  at: number,
  speaker = "alice",
): Record<string, unknown> {
  return {
    id,
    source,
    model: source === "primary" ? "google" : "neurolink",
    participant_identity: speaker,
    participant_name: speaker === "alice" ? "Alice" : "",
    text,
    language: source === "primary" ? "en-US" : "en",
    start_time: at,
    end_time: at + 2,
    received_at: at + 2.5,
  };
}

function postEval(target: HonoLike, body: unknown): Promise<Response> {
  return target.request("/v1/evals/stt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function readData<T>(response: Response): Promise<T> {
  const body = (await response.json()) as { data?: T } & T;
  return (body.data ?? body) as T;
}

const EVAL_T0 = 1_792_000_000;
const EVAL_MODELS = { primary: "google", shadow: "neurolink" };

await test("evals: a batch is accepted, counted per source, and resent ids replace rather than double", async () => {
  const call = `${NS}-eval-upsert`;
  const first = await postEval(app, {
    call_id: call,
    room: "room-1",
    batch: 1,
    final: false,
    models: EVAL_MODELS,
    segments: [
      evalSegment("p1", "primary", "we ship the release on friday", EVAL_T0),
      evalSegment("s1", "shadow", "we ship the release on friday", EVAL_T0),
    ],
  });
  assertEqual(first.status, 200, "a valid batch must answer 200");
  const accepted = await readData<ServerSTTEvalBatchResponse>(first);
  assertEqual(accepted.inserted, 2, "both segments are new");
  assertEqual(accepted.segments.primary, 1, "one primary segment held");
  assertEqual(accepted.segments.shadow, 1, "one shadow segment held");

  const resent = await readData<ServerSTTEvalBatchResponse>(
    await postEval(app, {
      call_id: call,
      room: "room-1",
      batch: 2,
      models: EVAL_MODELS,
      segments: [
        evalSegment("s1", "shadow", "we ship the release on monday", EVAL_T0),
      ],
    }),
  );
  assertEqual(resent.inserted, 0, "a resent id is not new");
  assertEqual(resent.updated, 1, "a resent id replaces the earlier segment");
  assertEqual(resent.segments.shadow, 1, "the shadow count must not double");

  const report = await readData<ServerSTTEvalReport>(
    await app.request(`/v1/evals/stt/${encodeURIComponent(call)}`),
  );
  const alice = report.speakers_compared[0];
  assertEqual(alice?.participant_name, "Alice", "the speaker keeps their name");
  assertEqual(
    alice?.disagreement,
    Math.round((1 / 6) * 1000) / 1000,
    "one word in six differs after the resend",
  );
  assertEqual(
    alice?.primary.model,
    "google",
    "the primary side names its model",
  );
  assertEqual(
    alice?.primary.mean_latency_s,
    0.5,
    "latency is received_at minus end_time",
  );
});

await test("evals: an empty final batch marks the call final, and the list shows it", async () => {
  const call = `${NS}-eval-final`;
  await postEval(app, {
    call_id: call,
    batch: 1,
    models: EVAL_MODELS,
    segments: [evalSegment("p1", "primary", "hello there", EVAL_T0)],
  });
  const closing = await postEval(app, {
    call_id: call,
    batch: 3,
    final: true,
    models: EVAL_MODELS,
    segments: [],
  });
  assertEqual(closing.status, 200, "an empty final batch is valid");
  assertEqual(
    (await readData<ServerSTTEvalBatchResponse>(closing)).final,
    true,
    "the call is final",
  );
  const { calls } = await readData<{ calls: ServerSTTEvalCallSummary[] }>(
    await app.request("/v1/evals/stt"),
  );
  const listed = calls.find((c) => c.call_id === call);
  assert(listed !== undefined, "the call must be listed");
  assertEqual(listed?.batches, 2, "two batches seen (numbers may skip)");
  assertEqual(listed?.final, true, "the listing shows the call final");
});

await test("evals: script differences count as agreement phonetically, not on plain words", async () => {
  const call = `${NS}-eval-script`;
  await postEval(app, {
    call_id: call,
    batch: 1,
    models: EVAL_MODELS,
    segments: [
      evalSegment("p1", "primary", "namaste aap kaise hain", EVAL_T0, "bob"),
      evalSegment("s1", "shadow", "नमस्ते आप कैसे हैं", EVAL_T0, "bob"),
    ],
  });
  const report = await readData<ServerSTTEvalReport>(
    await app.request(`/v1/evals/stt/${call}?segments=true`),
  );
  const bob = report.speakers_compared[0];
  assertEqual(
    bob?.participant_name,
    "bob",
    "an empty name falls back to the identity",
  );
  assertEqual(bob?.disagreement, 1, "every plain word differs across scripts");
  assert(
    (bob?.phonetic_disagreement ?? 1) < 0.5,
    "phonetic keys must see the same words in both scripts",
  );
  assertEqual(
    report.segment_list?.length,
    2,
    "?segments=true lists the segments",
  );
});

await test("evals: an invalid batch is a 400, an unknown call a 404", async () => {
  const bad = await postEval(app, {
    call_id: `${NS}-eval-bad`,
    batch: 1,
    models: EVAL_MODELS,
    segments: [
      { ...evalSegment("x", "primary", "hi", EVAL_T0), source: "other" },
    ],
  });
  assertEqual(bad.status, 400, "an unknown source must be refused");
  const missing = await app.request(`/v1/evals/stt/${NS}-eval-never-sent`);
  assertEqual(missing.status, 404, "an unknown call must be a 404");
});

await test("evals: with a directory, calls survive a new server", async () => {
  const dir = tempDir("neurolink-stt-eval-");
  const call = `${NS}-eval-disk/with:odd chars`;
  const before = await evalApp({ evals: { dir } });
  await postEval(before, {
    call_id: call,
    batch: 1,
    final: true,
    models: EVAL_MODELS,
    segments: [
      evalSegment("p1", "primary", "the build is green", EVAL_T0),
      evalSegment("s1", "shadow", "the build is green", EVAL_T0),
    ],
  });
  const after = await evalApp({ evals: { dir } });
  const response = await after.request(
    `/v1/evals/stt/${encodeURIComponent(call)}`,
  );
  assertEqual(response.status, 200, "the call must be read back from disk");
  const report = await readData<ServerSTTEvalReport>(response);
  assertEqual(report.final, true, "the final flag survives");
  assertEqual(report.overall.disagreement, 0, "identical readings agree");
});

await test("evals: an id with a literal % round-trips, and malformed percent-encoding is not a 500", async () => {
  const call = `${NS}-eval-100%-done`;
  await postEval(app, {
    call_id: call,
    batch: 1,
    models: EVAL_MODELS,
    segments: [evalSegment("p1", "primary", "all done", EVAL_T0)],
  });
  const found = await app.request(`/v1/evals/stt/${encodeURIComponent(call)}`);
  assertEqual(found.status, 200, "a literal % in the id must find the call");
  const broken = await app.request("/v1/evals/stt/%E0%A4%A");
  assert(broken.status < 500, "malformed percent-encoding is a client error");
});

await test("evals: concurrent batches for one call persist in arrival order", async () => {
  const dir = tempDir("neurolink-stt-eval-order-");
  const call = `${NS}-eval-order`;
  const live = await evalApp({ evals: { dir } });
  const versions = ["first reading", "second reading", "third reading"];
  await Promise.all(
    versions.map((text, i) =>
      postEval(live, {
        call_id: call,
        batch: i + 1,
        models: EVAL_MODELS,
        segments: [evalSegment("p1", "primary", text, EVAL_T0)],
      }),
    ),
  );
  const replayed = await evalApp({ evals: { dir } });
  const report = await readData<ServerSTTEvalReport>(
    await replayed.request(`/v1/evals/stt/${call}?segments=true`),
  );
  assertEqual(
    report.segment_list?.[0]?.text,
    "third reading",
    "the last batch to arrive must win after a replay",
  );
  assertEqual(report.batches, 3, "every batch is recorded");
});

await test("probe: the batch language probe is skipped when an unsure verdict cannot change the path", async () => {
  const probes: string[] = [];
  stub(
    `${NS}-noprobe-primary`,
    (call) => {
      if (call.options.model === "indic-lid") {
        probes.push("probe");
      }
      return { text: "plain words", language: "hi" };
    },
    { languageProbeModel: () => "indic-lid" },
  );
  stub(`${NS}-noprobe-fallback`, fixed("fallback words"));
  const res = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-noprobe-primary`,
    fallback: { provider: `${NS}-noprobe-fallback`, when: ["error"] },
    correction: { rewrite: false },
  });
  assertEqual(res.text, "plain words", "the primary answers");
  assertEqual(
    probes.length,
    0,
    "no probe call when fallback.when excludes unsure",
  );
});

// The Langfuse export is configured by the server's environment alone. A
// fake ingestion endpoint records what arrives; the env is set only around
// the store's construction.
type LangfuseCapture = {
  url: string;
  auth: string[];
  events: Array<{ type: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
};

async function fakeLangfuse(): Promise<LangfuseCapture> {
  const auth: string[] = [];
  const events: LangfuseCapture["events"] = [];
  const server = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      auth.push(req.headers.authorization ?? "");
      const parsed = JSON.parse(raw || "{}") as {
        batch?: LangfuseCapture["events"];
      };
      events.push(...(parsed.batch ?? []));
      res.writeHead(207, { "content-type": "application/json" });
      res.end(JSON.stringify({ successes: [], errors: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    auth,
    events,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function withEvalLangfuseEnv<T>(
  url: string,
  run: () => Promise<T>,
): Promise<T> {
  const keys = {
    NEUROLINK_STT_EVAL_LANGFUSE_PUBLIC_KEY: "pk-test",
    NEUROLINK_STT_EVAL_LANGFUSE_SECRET_KEY: "sk-test",
    NEUROLINK_STT_EVAL_LANGFUSE_BASE_URL: url,
  };
  const before = Object.fromEntries(
    Object.keys(keys).map((k) => [k, process.env[k]]),
  );
  Object.assign(process.env, keys);
  try {
    return await run();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
}

async function waitFor(check: () => boolean, ms = 5000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

await test("evals: batches export to the Langfuse project in the server's env — one trace, one event per segment, scores; a resend upserts", async () => {
  const langfuse = await fakeLangfuse();
  const decoy = await fakeLangfuse();
  try {
    const target = await withEvalLangfuseEnv(langfuse.url, () =>
      evalApp({ evals: {} }),
    );
    const call = `${NS}-eval-langfuse`;
    const first = await postEval(target, {
      call_id: call,
      room: "standup",
      batch: 1,
      models: EVAL_MODELS,
      segments: [
        evalSegment("p1", "primary", "we ship on friday", EVAL_T0),
        evalSegment("s1", "shadow", "we ship on monday", EVAL_T0),
      ],
    });
    assertEqual(first.status, 200, "the batch is accepted");
    // A resend of s1, with a body field naming another endpoint: the
    // request cannot choose where evaluation data goes.
    await postEval(target, {
      call_id: call,
      batch: 2,
      final: true,
      models: EVAL_MODELS,
      segments: [evalSegment("s1", "shadow", "we ship on friday", EVAL_T0)],
      langfuse: { baseUrl: decoy.url },
    });
    const scoresOf = () =>
      langfuse.events.filter(
        (e) => e.type === "score-create" && e.body.name === "stt_disagreement",
      );
    assert(
      await waitFor(() => scoresOf().length >= 2),
      "both batches must reach the configured endpoint",
    );
    assert(
      langfuse.auth.every(
        (a) =>
          a === `Basic ${Buffer.from("pk-test:sk-test").toString("base64")}`,
      ),
      "ingestion uses the env key pair",
    );
    const traces = langfuse.events.filter((e) => e.type === "trace-create");
    assert(
      traces.every(
        (e) => e.body.name === "stt-eval" && e.body.sessionId === call,
      ) && new Set(traces.map((e) => e.body.id)).size === 1,
      "every batch upserts the one trace of its call",
    );
    const s1 = langfuse.events.filter(
      (e) =>
        e.type === "event-create" &&
        (e.body.metadata as { segment_id?: string }).segment_id === "s1",
    );
    assert(
      s1.length === 2 && s1[0].body.id === s1[1].body.id,
      "a resent segment reuses its event id, so Langfuse updates it",
    );
    assertEqual(
      scoresOf().at(-1)?.body.value,
      0,
      "the score after the resend reflects the updated reading",
    );
    assert(
      new Set(scoresOf().map((e) => e.body.id)).size === 1,
      "the score is upserted, not duplicated",
    );
    assertEqual(decoy.events.length, 0, "nothing goes where the request asked");
  } finally {
    await langfuse.close();
    await decoy.close();
  }
});

await test("evals: an unreachable Langfuse never fails the batch, and without the env nothing is exported", async () => {
  const down = await withEvalLangfuseEnv("http://127.0.0.1:9", () =>
    evalApp({ evals: {} }),
  );
  const accepted = await postEval(down, {
    call_id: `${NS}-eval-langfuse-down`,
    batch: 1,
    models: EVAL_MODELS,
    segments: [evalSegment("p1", "primary", "hello", EVAL_T0)],
  });
  assertEqual(accepted.status, 200, "the sender's batch must not fail");

  const langfuse = await fakeLangfuse();
  try {
    const plain = await evalApp({ evals: {} });
    await postEval(plain, {
      call_id: `${NS}-eval-langfuse-off`,
      batch: 1,
      models: EVAL_MODELS,
      segments: [evalSegment("p1", "primary", "hello", EVAL_T0)],
      langfuse: { baseUrl: langfuse.url },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assertEqual(langfuse.events.length, 0, "no env, no export");
  } finally {
    await langfuse.close();
  }
});

await test("evals: evals:false removes the routes", async () => {
  const off = await evalApp({ evals: false });
  const response = await postEval(off, {
    call_id: `${NS}-eval-off`,
    batch: 1,
    models: EVAL_MODELS,
    segments: [],
  });
  assertEqual(response.status, 404, "the route must not exist");
});

// ---------------------------------------------------------------------------
// The endpointer subpath: `@juspay/neurolink/voice/endpointer`.
//
// A browser app imports this module to find where a spoken turn starts and
// ends. The cases below pin what that caller can rely on: the subpath resolves
// through package.json `exports`, the shipped file stays free of imports (the
// voice entry it replaces drags in Node built-ins), and the gate behaves the
// same at the sample rates a browser delivers. The signal is seeded noise at
// known offsets, so every run feeds identical samples.
// ---------------------------------------------------------------------------

const ENDPOINTER_SUBPATH = "@juspay/neurolink/voice/endpointer";
const QUIET_AMPLITUDE = 0.002;
const SPEECH_AMPLITUDE = 0.35;
const WORKLET_BLOCK_FRAMES = 128;

type EndpointerSegment = [seconds: number, amplitude: number];
type EndpointerObservation = {
  type: string;
  reason: string | null;
  atSeconds: number;
};

function seededNoise(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000 - 0.5;
  };
}

/** Feeds the gate in AudioWorklet-sized blocks and notes the stream time of each event. */
function runEndpointer(
  segments: EndpointerSegment[],
  options: { rate?: number; endSilenceMs?: number; capSeconds?: number } = {},
): EndpointerObservation[] {
  const rate = options.rate ?? 48000;
  const gate = new Endpointer(
    resolveEndpointerConfig(
      {
        ...(options.endSilenceMs ? { endSilenceMs: options.endSilenceMs } : {}),
        ...(options.capSeconds
          ? {
              softCutSeconds: options.capSeconds,
              maxUtteranceSeconds: options.capSeconds,
            }
          : {}),
      },
      rate,
    ),
  );
  const nextNoise = seededNoise(7);
  const observed: EndpointerObservation[] = [];
  let streamed = 0;
  for (const [seconds, amplitude] of segments) {
    const frames = Math.round(seconds * rate);
    for (let done = 0; done < frames; done += WORKLET_BLOCK_FRAMES) {
      const block = new Float32Array(
        Math.min(WORKLET_BLOCK_FRAMES, frames - done),
      );
      for (let index = 0; index < block.length; index++) {
        block[index] = nextNoise() * 2 * amplitude;
      }
      streamed += block.length;
      for (const event of gate.push(block)) {
        observed.push({
          type: event.type,
          reason: event.type === "end" ? event.reason : null,
          atSeconds: streamed / rate,
        });
      }
    }
  }
  return observed;
}

/** Every module the file would load at runtime, whatever the spelling of the import. */
function runtimeDependencies(source: string): string[] {
  const file = ts.createSourceFile(
    "shipped.js",
    source,
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.JS,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      found.push(node.moduleSpecifier.getText(file));
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      found.push(node.moduleSpecifier.getText(file));
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require"))
    ) {
      found.push(node.getText(file));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

await test("the shipped-file import check catches every spelling of a runtime dependency and ignores look-alikes", () => {
  const spellings = [
    'import"node:fs";',
    'import { readFileSync } from "node:fs";',
    'import * as os from "node:os";',
    'export * from "./other.js";',
    'export { thing } from "./other.js";',
    'const loaded = await import("node:path");',
    'const legacy = require("node:crypto");',
  ];
  for (const spelling of spellings) {
    assertEqual(
      runtimeDependencies(spelling).length,
      1,
      `must report one dependency for: ${spelling}`,
    );
  }
  assertEqual(
    runtimeDependencies(
      [
        "// import { x } from 'y' in a comment",
        "const text = \"import('x') and require('y')\";",
        "export const ENGINE_SAMPLE_RATE = 16000;",
        "export class Gate {}",
      ].join("\n"),
    ).length,
    0,
    "comments, strings and plain exports are not dependencies",
  );
});

await test("the endpointer subpath resolves through package.json exports and ships without imports", () => {
  const shipped = fileURLToPath(import.meta.resolve(ENDPOINTER_SUBPATH));
  const expected = fileURLToPath(
    new URL("../dist/voice/streaming/endpointer.js", import.meta.url),
  );
  assertEqual(
    shipped,
    expected,
    "the subpath must resolve to the built endpointer file",
  );
  // Type-only imports are erased from the built file, so any dependency left
  // is one the browser would have to bundle.
  assertEqual(
    runtimeDependencies(readFileSync(shipped, "utf8")).length,
    0,
    "the shipped endpointer must not import anything at runtime",
  );
  assertEqual(
    ENDPOINTER_DEFAULTS.endSilenceMs,
    750,
    "the documented end-of-speech wait is 750 ms",
  );
});

await test("one spoken turn starts near its onset and ends endSilenceMs after it stops, at 16, 44.1 and 48 kHz", () => {
  for (const rate of [16000, 44100, 48000]) {
    const observed = runEndpointer(
      [
        [1.0, QUIET_AMPLITUDE],
        [1.2, SPEECH_AMPLITUDE],
        [1.5, QUIET_AMPLITUDE],
      ],
      { rate },
    );
    assertEqual(
      observed.map((event) => event.type).join(","),
      "start,end",
      `exactly one turn at ${rate} Hz`,
    );
    assertEqual(
      observed[1].reason,
      "silence",
      `turn ends on silence at ${rate} Hz`,
    );
    assert(
      observed[0].atSeconds >= 1.0 && observed[0].atSeconds <= 1.1,
      `start is reported within 100 ms of the onset at ${rate} Hz`,
    );
    const waited = observed[1].atSeconds - 2.2;
    assert(
      waited >= 0.7 && waited <= 0.8,
      `end follows the last speech by about 750 ms at ${rate} Hz`,
    );
  }
});

await test("a click is dropped, quiet input starts nothing, and a pause splits a turn unless endSilenceMs is raised", () => {
  assertEqual(
    runEndpointer([[5.0, QUIET_AMPLITUDE]]).length,
    0,
    "quiet input must not start a turn",
  );
  const click = runEndpointer([
    [1.0, QUIET_AMPLITUDE],
    [0.08, SPEECH_AMPLITUDE],
    [1.5, QUIET_AMPLITUDE],
  ]);
  assertEqual(
    click.map((event) => event.type).join(","),
    "start,drop",
    "an 80 ms click starts a turn and is then dropped, never ended",
  );
  const withPause: EndpointerSegment[] = [
    [1.0, QUIET_AMPLITUDE],
    [1.0, SPEECH_AMPLITUDE],
    [0.9, QUIET_AMPLITUDE],
    [1.0, SPEECH_AMPLITUDE],
    [1.5, QUIET_AMPLITUDE],
  ];
  assertEqual(
    runEndpointer(withPause).filter((event) => event.type === "end").length,
    2,
    "a 0.9 s pause is longer than the default wait, so the turn splits",
  );
  assertEqual(
    runEndpointer(withPause, { endSilenceMs: 1200 }).filter(
      (event) => event.type === "end",
    ).length,
    1,
    "a 1.2 s wait keeps the same speech as one turn",
  );
});

await test("a turn that never pauses is cut at the cap the caller sets", () => {
  const talk: EndpointerSegment[] = [[1.0, QUIET_AMPLITUDE]];
  for (let index = 0; index < 107; index++) {
    // 150 ms dips stay under the 320 ms gap a soft cut needs
    talk.push([0.5, SPEECH_AMPLITUDE], [0.15, QUIET_AMPLITUDE]);
  }
  const byDefault = runEndpointer(talk).find((event) => event.type === "end");
  assert(
    byDefault?.reason === "hardCut" &&
      byDefault.atSeconds > 27 &&
      byDefault.atSeconds < 30,
    "by default a non-stop turn is hard-cut near 28 s",
  );
  const raised = runEndpointer(talk, { capSeconds: 60 }).find(
    (event) => event.type === "end",
  );
  assert(
    raised?.reason === "hardCut" &&
      raised.atSeconds > 59 &&
      raised.atSeconds < 62,
    "with the cap raised to 60 s the turn is cut near 60 s",
  );
});

// ---------------------------------------------------------------------------
// OpenAI Realtime transcription (`/v1/realtime?intent=transcription`): the
// frames below are the ones the stock LiveKit `openai.STT(use_realtime=True)`
// plugin (livekit-plugins-openai 1.3.11) sends — its session.update, 24 kHz
// PCM16 in 50 ms base64 appends, and no commit.
// ---------------------------------------------------------------------------

type RealtimeEvent = {
  type: string;
  item_id?: string;
  delta?: string;
  transcript?: string;
  previous_item_id?: string | null;
  error?: { code?: string };
  session?: Record<string, unknown>;
};

/** 24 kHz PCM16: 0.5 s near-silence, then each burst followed by 1.2 s of near-silence. */
function pcm24(bursts: number[]): Buffer {
  const rate = 24000;
  const rand = noise(31);
  const out: number[] = [];
  const quiet = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * rate); i++) {
      out.push(rand() * 0.002);
    }
  };
  quiet(0.5);
  for (const seconds of bursts) {
    const n = Math.round(seconds * rate);
    const ramp = 0.05 * rate;
    for (let i = 0; i < n; i++) {
      out.push(rand() * 0.6 * Math.min(1, i / ramp, (n - i) / ramp));
    }
    quiet(1.2);
  }
  const pcm = Buffer.alloc(out.length * 2);
  out.forEach((v, i) =>
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 0x7fff), i * 2),
  );
  return pcm;
}

async function realtimeServer(
  options: Record<string, unknown>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const http = createHttpServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  // An upgrade no handler claims (a path that is turned off) keeps its
  // socket open for some other listener, so the server destroys its own
  // sockets on close instead of waiting for them.
  const sockets = new Set<import("node:net").Socket>();
  http.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  const attached = await attachTranscribeWebSocket(http, nl, options);
  return {
    url: `ws://127.0.0.1:${port}`,
    close: async () => {
      attached.close();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

/** Runs one realtime session; resolves with every event once `until` holds or the server closes. */
function realtimeSession(
  url: string,
  drive: (ws: WebSocket) => Promise<void>,
  until: (events: RealtimeEvent[]) => boolean,
  init: { headers?: Record<string, string>; protocols?: string[] } = {},
): Promise<{ events: RealtimeEvent[]; closeCode?: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, init.protocols ?? [], {
      headers: init.headers ?? {},
    });
    const events: RealtimeEvent[] = [];
    let done = false;
    const finish = (closeCode?: number) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(guard);
      resolve({ events, closeCode });
      ws.close();
    };
    const guard = setTimeout(() => finish(), 20_000);
    ws.on("message", (m) => {
      events.push(JSON.parse(m.toString()) as RealtimeEvent);
      if (until(events)) {
        finish();
      }
    });
    ws.on("close", (code) => finish(code));
    ws.on("error", (err) => (done ? undefined : reject(err)));
    ws.on("open", () => {
      drive(ws).catch(reject);
    });
  });
}

const LIVEKIT_SESSION_UPDATE = {
  type: "session.update",
  session: {
    type: "transcription",
    audio: {
      input: {
        format: { type: "audio/pcm", rate: 24000 },
        transcription: { model: "gpt-4o-mini-transcribe", language: "en" },
        turn_detection: {
          type: "server_vad",
          threshold: 0.5,
          prefix_padding_ms: 600,
          silence_duration_ms: 350,
        },
      },
    },
  },
};

async function appendPaced(
  ws: WebSocket,
  pcm: Buffer,
  speed = 1,
): Promise<void> {
  const chunk = 2400 * 2; // 50 ms at 24 kHz
  for (let i = 0; i < pcm.length; i += chunk) {
    ws.send(
      JSON.stringify({
        type: "input_audio_buffer.append",
        audio: pcm.subarray(i, i + chunk).toString("base64"),
      }),
    );
    await new Promise((r) => setTimeout(r, 50 / speed));
  }
}

await test("realtime: the LiveKit plugin's own frames get speech_started, deltas, committed and a completed transcript, with no commit sent", async () => {
  stub(`${NS}-rt-live`, () => ({
    text: "realtime words arrive here",
    language: "en",
    metadata: { languageDetected: true },
  }));
  const server = await realtimeServer({
    realtimeProfiles: {
      default: { provider: `${NS}-rt-live`, correction: { rewrite: false } },
    },
  });
  try {
    const { events } = await realtimeSession(
      `${server.url}/v1/realtime?intent=transcription`,
      async (ws) => {
        ws.send(JSON.stringify(LIVEKIT_SESSION_UPDATE));
        // Speech, then the mic simply stops: no commit, no close.
        await appendPaced(ws, pcm24([2.5]).subarray(0, 24000 * 2 * 3), 1.5);
      },
      (evs) =>
        evs.some(
          (e) =>
            e.type === "conversation.item.input_audio_transcription.completed",
        ),
    );
    assertEqual(
      events[0]?.type,
      "session.created",
      "session.created comes first",
    );
    assert(
      events.some((e) => e.type === "session.updated"),
      "the session.update is acknowledged",
    );
    const types = events.map((e) => e.type);
    const at = (type: string) => types.indexOf(type);
    const completed = events.find(
      (e) => e.type === "conversation.item.input_audio_transcription.completed",
    );
    assertEqual(
      completed?.transcript,
      "realtime words arrive here",
      "completed carries the utterance's text",
    );
    assert(
      at("input_audio_buffer.speech_started") >= 0 &&
        at("input_audio_buffer.speech_started") <
          at("input_audio_buffer.speech_stopped") &&
        at("input_audio_buffer.speech_stopped") <
          at("input_audio_buffer.committed") &&
        at("input_audio_buffer.committed") <
          at("conversation.item.input_audio_transcription.completed"),
      "item events go out in OpenAI's order",
    );
    const deltas = events
      .filter(
        (e) => e.type === "conversation.item.input_audio_transcription.delta",
      )
      .map((e) => e.delta ?? "")
      .join("");
    assert(
      "realtime words arrive here".startsWith(deltas.trim()),
      "concatenated deltas are a prefix of the transcript (nothing to retract)",
    );
    assert(
      events.every((e) => !e.item_id || e.item_id === completed?.item_id),
      "one utterance, one item id",
    );
    assert(
      events.some((e) => e.type === "neurolink.final"),
      "NeuroLink's own final rides along as an extra event",
    );
  } finally {
    await server.close();
  }
});

await test("realtime: the beta dialect, a model naming a provider, a commit closing each utterance, and items completing strictly in order", async () => {
  let n = 0;
  stub(`${NS}-rt-beta`, () => {
    n++;
    return {
      text: `utterance number ${n}`,
      language: "en",
      metadata: { languageDetected: true },
    };
  });
  const server = await realtimeServer({});
  try {
    const { events } = await realtimeSession(
      `${server.url}/v1/realtime?intent=transcription`,
      async (ws) => {
        ws.send(
          JSON.stringify({
            type: "transcription_session.update",
            session: {
              input_audio_format: "pcm16",
              input_audio_transcription: { model: `${NS}-rt-beta` },
            },
          }),
        );
        await appendPaced(ws, pcm24([1.5, 1.5]), 8);
        ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
      },
      (evs) =>
        evs.filter(
          (e) =>
            e.type === "conversation.item.input_audio_transcription.completed",
        ).length >= 2,
    );
    assert(
      events.some((e) => e.type === "transcription_session.updated"),
      "the beta update is answered in its own dialect",
    );
    const completed = events.filter(
      (e) => e.type === "conversation.item.input_audio_transcription.completed",
    );
    assertEqual(completed.length, 2, "two utterances, two items");
    assert(
      completed.every((e) => /^utterance number \d$/u.test(e.transcript ?? "")),
      "the model name selected the provider",
    );
    const firstDone = events.indexOf(completed[0]);
    const second = completed[1].item_id;
    assert(
      events.findIndex((e) => e.item_id === second) > firstDone,
      "no event of the second item goes out before the first completes",
    );
    const committed = events.filter(
      (e) => e.type === "input_audio_buffer.committed",
    );
    assertEqual(
      committed[1]?.previous_item_id,
      completed[0].item_id,
      "committed chains previous_item_id",
    );
  } finally {
    await server.close();
  }
});

await test("realtime: Bearer or the OpenAI browser subprotocol key is required; another intent is refused; realtimePath:false turns the path off", async () => {
  stub(`${NS}-rt-auth`, () => ({ text: "x", language: "en" }));
  const server = await realtimeServer({ authToken: "rt-secret" });
  const off = await realtimeServer({ realtimePath: false });
  // An upgrade nobody serves is left for another listener and never
  // answered, so a quiet second counts as "not opened".
  const upgrade = (
    url: string,
    init: { headers?: Record<string, string>; protocols?: string[] },
  ) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(url, init.protocols ?? [], {
        headers: init.headers ?? {},
      });
      const quiet = setTimeout(() => {
        ws.terminate();
        resolve("unanswered");
      }, 1000);
      const done = (result: string) => {
        clearTimeout(quiet);
        resolve(result);
      };
      ws.on("open", () => {
        ws.close();
        done("open");
      });
      ws.on("unexpected-response", (_req, res) => done(String(res.statusCode)));
      ws.on("error", () => done("error"));
    });
  try {
    const path = `${server.url}/v1/realtime?intent=transcription`;
    assertEqual(await upgrade(path, {}), "401", "no token is refused");
    assertEqual(
      await upgrade(path, { headers: { Authorization: "Bearer rt-secret" } }),
      "open",
      "the Bearer header opens",
    );
    assertEqual(
      await upgrade(path, {
        protocols: ["realtime", "openai-insecure-api-key.rt-secret"],
      }),
      "open",
      "the browser subprotocol key opens",
    );
    const wrong = await realtimeSession(
      `${server.url}/v1/realtime?intent=conversation`,
      async () => undefined,
      () => false,
      { headers: { Authorization: "Bearer rt-secret" } },
    );
    assertEqual(
      wrong.events[0]?.error?.code,
      "unsupported_intent",
      "a conversation intent gets an OpenAI-shaped error",
    );
    assertEqual(wrong.closeCode, 1008, "and the socket closes 1008");
    assert(
      (await upgrade(`${off.url}/v1/realtime?intent=transcription`, {})) !==
        "open",
      "realtimePath:false leaves the path unserved",
    );
  } finally {
    await server.close();
    await off.close();
  }
});

// ===========================================================================
// 7. Handlers built for one call are disposed; the registry's are not
// ===========================================================================

const SLICE_MARK = "slice-marker-not-to-be-logged";
const SLICE = {
  whistle: { modelDir: `/nonexistent/${SLICE_MARK}`, autoDownload: false },
};

/**
 * Makes every Whistle handler synthetic and records which instances the SDK
 * built (`seen`) and which of them it disposed (`disposed`). The patch is on
 * the prototype because the handlers built from a credentials slice are never
 * visible to the caller. A confident language probe sends the call on to the
 * primary pass, so one request builds a lookup handler, a probe handler and a
 * primary handler.
 */
async function withOwnedWhistle(
  engine: {
    transcribe?: (options: STTOptions) => Promise<STTResult>;
    dispose?: (handler: unknown, nth: number) => Promise<void> | void;
    transcribeStream?: (
      audio: AsyncIterable<Buffer>,
      options?: STTOptions,
      context?: { signal?: AbortSignal },
    ) => AsyncIterable<{ index: number; text: string; isFinal: boolean }>;
    /**
     * Stands in for the worker a real `transcribeStream` builds, leaving
     * `WhistleSTT.transcribeStream` itself in place.
     */
    createStreamEngine?: () => unknown;
  },
  run: (owned: {
    seen: Set<unknown>;
    disposed: Set<unknown>;
    attempts: number;
  }) => Promise<void>,
): Promise<void> {
  const proto = WhistleSTT.prototype as unknown as Record<string, unknown>;
  const keys = [
    "isConfigured",
    "languageProbeModel",
    "transcribe",
    "transcribeStream",
    "createStreamEngine",
    "dispose",
  ];
  const originals = new Map(keys.map((key) => [key, proto[key]]));
  const owned = {
    seen: new Set<unknown>(),
    disposed: new Set<unknown>(),
    attempts: 0,
  };
  proto.isConfigured = function (this: unknown) {
    owned.seen.add(this);
    return true;
  };
  proto.languageProbeModel = function (this: unknown) {
    owned.seen.add(this);
    return "indic-lid";
  };
  proto.transcribe = async function (this: unknown, ...args: unknown[]) {
    owned.seen.add(this);
    const options = (args[1] ?? {}) as STTOptions;
    if (options.model === "indic-lid") {
      return asResult({
        text: "",
        language: "en",
        metadata: { languageDetected: true },
      });
    }
    return engine.transcribe
      ? engine.transcribe(options)
      : asResult({ text: "spoken words" });
  };
  if (engine.createStreamEngine) {
    proto.createStreamEngine = async () => engine.createStreamEngine!();
  } else if (engine.transcribeStream) {
    proto.transcribeStream = function (
      this: unknown,
      audio: unknown,
      options?: STTOptions,
      context?: { signal?: AbortSignal },
    ) {
      owned.seen.add(this);
      return engine.transcribeStream!(
        audio as AsyncIterable<Buffer>,
        options,
        context,
      );
    };
  } else {
    proto.transcribeStream = undefined;
  }
  proto.dispose = async function (this: unknown) {
    owned.seen.add(this);
    owned.attempts += 1;
    owned.disposed.add(this);
    await engine.dispose?.(this, owned.attempts);
  };
  try {
    await run(owned);
  } finally {
    for (const [key, original] of originals) {
      proto[key] = original;
    }
  }
}

const slicedBatch = (fallback: string) => ({
  audio: ONE_SECOND_WAV,
  provider: "whistle",
  fallback: { provider: fallback },
  credentials: { stt: SLICE },
  correction: { rewrite: false as const },
});

await test("run transcribe preserves the whole recording, word timings and engine result", async () => {
  const provider = `${NS}-run-recording`;
  const { calls } = stub(
    provider,
    fixed("hello there", {
      language: "en",
      duration: 1,
      words: [
        { word: "hello", startTime: 0, endTime: 0.4 },
        { word: "there", startTime: 0.5, endTime: 0.9 },
      ],
      metadata: { model: "recording-v1" },
    }),
  );
  const types: string[] = [];
  let result: TranscribeResult | undefined;
  for await (const event of nl.run({
    kind: "transcribe",
    options: { audio: ONE_SECOND_WAV, provider, wordTimestamps: true },
  })) {
    types.push(event.type);
    if (event.type === "transcript" && !event.stream) {
      result = event.result;
    }
  }
  assertEqual(
    types.join(","),
    "start,transcript,finish",
    "recording lifecycle",
  );
  assertEqual(calls.length, 1, "one whole-recording engine call");
  assert(calls[0].audio.equals(ONE_SECOND_WAV), "recording bytes must survive");
  assertEqual(result?.text, "hello there", "recording text");
  assertEqual(result?.raw, "hello there", "raw engine text");
  assertEqual(result?.language, "en", "recording language");
  assertEqual(result?.duration, 1, "recording duration");
  assertEqual(result?.words?.[1]?.startTime, 0.5, "word start time");
  assertEqual(result?.words?.[1]?.endTime, 0.9, "word end time");
  assertEqual(result?.engine.provider, provider, "resolved engine");
  assertEqual(result?.engine.model, "recording-v1", "resolved model");
  assertEqual(result?.steps[0], `transcribed ${provider}`, "engine trail");
  assert(typeof result?.timings.totalMs === "number", "recording timings");
});

await test("run transcribe keeps utterance collection and dictionary correction", async () => {
  const provider = `${NS}-run-utterances`;
  stub(provider, fixed("please call jasper tomorrow", { language: "en" }));
  const types: string[] = [];
  let result: TranscribeResult | undefined;
  for await (const event of nl.run({
    kind: "transcribe",
    options: {
      audio: burstsWav([2, 2]),
      provider,
      chunking: "utterances",
      streaming: { vad: { engine: "energy" } },
      dictionary: [{ term: "Jaspr", heardAs: ["jasper"] }],
      correction: { rewrite: false, guard: "none" },
    },
  })) {
    types.push(event.type);
    if (event.type === "transcript" && !event.stream) {
      result = event.result;
    }
  }
  assertEqual(
    types.join(","),
    "start,transcript,finish",
    "collected lifecycle",
  );
  assertEqual(result?.segments?.length, 2, "one segment per utterance");
  assert(result?.raw.includes("jasper") === true, "keep the original words");
  assert(
    result?.text.includes("Jaspr") === true,
    "keep dictionary corrections",
  );
});

async function* runPcmFrames(): AsyncGenerator<Buffer> {
  const pcm = wavOf(burstSamples(1, 2, 1.2)).subarray(44);
  for (let at = 0; at < pcm.length; at += 3200) {
    yield pcm.subarray(at, at + 3200);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

await test("run transcribe forwards native captions, corrections and outputs in order", async () => {
  await withOwnedWhistle(
    {
      transcribeStream: async function* () {
        yield { index: 0, text: "please call", isFinal: false, language: "en" };
        yield {
          index: 1,
          text: "please call jasper tomorrow. We meet at noon.",
          isFinal: true,
          language: "en",
        };
      },
    },
    async (owned) => {
      const types: string[] = [];
      for await (const event of nl.run({
        kind: "transcribe",
        stream: true,
        options: {
          audio: runPcmFrames(),
          provider: "whistle",
          credentials: { stt: SLICE },
          dictionary: [{ term: "Jaspr", heardAs: ["jasper"] }],
          correction: { rewrite: false, guard: "none" },
          output: { languages: ["source"] },
        },
      })) {
        if (event.type !== "transcript" || !event.stream) {
          types.push(event.type);
          continue;
        }
        const native = event.event;
        types.push(native.type);
        if (native.type === "interim") {
          assertEqual(native.text, "please call", "interim text");
        } else if (native.type === "final") {
          assert(
            native.text.includes("jasper"),
            "final keeps the engine words",
          );
          assertEqual(native.segment.isFinal, true, "native segment");
        } else if (native.type === "corrected") {
          assert(native.raw.includes("jasper"), "uncorrected text survives");
          assert(
            native.text.includes("Jaspr"),
            "dictionary correction survives",
          );
          assert(native.decisions.length > 0, "correction decisions survive");
        } else if (native.type === "output") {
          assertEqual(native.basedOn, "corrected", "output follows correction");
          assert(
            native.text.includes("Jaspr"),
            "source output uses corrected text",
          );
        }
      }
      assertEqual(
        types.join(","),
        "start,language,interim,final,correcting,correcting,corrected,output,finish",
        "native stream event order",
      );
      assert(owned.seen.size > 0, "native stream builds a handler");
      assertEqual(
        owned.disposed.size,
        owned.seen.size,
        "all handlers released",
      );
      assertEqual(owned.attempts, owned.seen.size, "one disposal per handler");
    },
  );
});

await test("run transcribe keeps recoverable errors and reports unreadable audio as silence", async () => {
  const provider = `${NS}-run-recoverable`;
  stub(provider, () => {
    throw new Error("unreadable utterance");
  });
  const types: string[] = [];
  for await (const event of nl.run({
    kind: "transcribe",
    stream: true,
    options: {
      audio: runPcmFrames(),
      provider,
      streaming: { mode: "chunked", vad: { engine: "energy" } },
    },
  })) {
    if (event.type === "transcript" && event.stream) {
      const native = event.event;
      types.push(native.type);
      if (native.type === "error") {
        assert(native.recoverable, "engine pass failures are recoverable");
      } else if (native.type === "silence") {
        assert(native.seconds > 0, "silence carries the unreadable duration");
      }
    } else {
      types.push(`run-${event.type}`);
    }
  }
  assertEqual(types[0], "run-start", "start precedes engine events");
  assert(types.includes("error"), "a recoverable error must reach the caller");
  assertEqual(types.at(-2), "silence", "the failed utterance stays visible");
  assertEqual(types.at(-1), "run-finish", "a recoverable error permits finish");
  assert(!types.includes("run-error"), "recoverable errors stay in the stream");
});

await test("run transcribe releases native handlers once on failure or early return", async () => {
  for (const stopEarly of [false, true]) {
    await withOwnedWhistle(
      {
        transcribeStream: async function* () {
          yield { index: 0, text: "first words", isFinal: false };
          throw new Error("native transcription failed");
        },
      },
      async (owned) => {
        const types: string[] = [];
        for await (const event of nl.run({
          kind: "transcribe",
          stream: true,
          options: {
            audio: runPcmFrames(),
            provider: "whistle",
            credentials: { stt: SLICE },
          },
        })) {
          types.push(event.type);
          if (event.type === "transcript" && event.stream) {
            assertEqual(event.event.type, "interim", "first live event");
            if (stopEarly) {
              break;
            }
          } else if (event.type === "error") {
            assertEqual(
              event.message,
              "native transcription failed",
              "failure",
            );
          }
        }
        assertEqual(
          types.join(","),
          stopEarly ? "start,transcript" : "start,transcript,error",
          "native stream terminal events",
        );
        assert(owned.seen.size > 0, "the stream builds a handler");
        assertEqual(
          owned.disposed.size,
          owned.seen.size,
          "all handlers released",
        );
        assertEqual(
          owned.attempts,
          owned.seen.size,
          "one disposal per handler",
        );
      },
    );
  }
});

await test("run transcribe cancellation wakes a live reader waiting for audio", async () => {
  const controller = new AbortController();
  const reason = new Error("live transcription cancelled");
  let resume!: () => void;
  const parked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await withOwnedWhistle(
    {
      transcribeStream: async function* () {
        yield { index: 0, text: "first words", isFinal: false };
        setImmediate(() => controller.abort(reason));
        await parked;
      },
    },
    async (owned) => {
      const types: string[] = [];
      // The timer only frees the parked source so a broken run cannot hang
      // the suite; it must never be what ends the stream.
      let rescued = false;
      const timer = setTimeout(() => {
        rescued = true;
        resume();
      }, 2000);
      try {
        for await (const event of nl.run({
          kind: "transcribe",
          stream: true,
          signal: controller.signal,
          options: {
            audio: runPcmFrames(),
            provider: "whistle",
            credentials: { stt: SLICE },
          },
        })) {
          types.push(event.type);
          if (event.type === "error") {
            assert(event.error === reason, "preserve the cancellation reason");
          }
        }
        assertEqual(types.join(","), "start,transcript,error", "cancelled run");
        assert(!rescued, "the rescue timer, not the abort, ended the stream");
        assert(owned.seen.size > 0, "the stream builds a handler");
        assertEqual(
          owned.disposed.size,
          owned.seen.size,
          "all handlers released",
        );
        assertEqual(
          owned.attempts,
          owned.seen.size,
          "one disposal per handler",
        );
      } finally {
        clearTimeout(timer);
        resume();
      }
    },
  );
});

await test("run transcribe aborts a non-streaming call that never settles with the caller's reason", async () => {
  const provider = `${NS}-run-hang`;
  const controller = new AbortController();
  const reason = new Error("transcription deadline");
  stub(provider, () => new Promise<never>(() => {}));
  const types: string[] = [];
  let terminal: unknown;
  const started = Date.now();
  setTimeout(() => controller.abort(reason), 50);
  for await (const event of nl.run({
    kind: "transcribe",
    signal: controller.signal,
    options: { audio: ONE_SECOND_WAV, provider },
  })) {
    types.push(event.type);
    if (event.type === "error") {
      terminal = event.error;
    }
  }
  assertEqual(types.join(","), "start,error", "aborted recording lifecycle");
  assert(terminal === reason, "preserve the cancellation reason");
  assert(Date.now() - started < 2000, "the abort must not wait for the engine");
});

/** Waits up to `ms` for `done()`; the release is asynchronous by a few ticks. */
async function waitUntil(done: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (!done() && Date.now() < until) {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

await test("run transcribe cancellation releases a native source that is parked waiting for audio", async () => {
  const controller = new AbortController();
  let released = false;
  let sawSignal = false;
  let resume!: () => void;
  const parked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await withOwnedWhistle(
    {
      transcribeStream: async function* (_audio, _options, context) {
        sawSignal = context?.signal !== undefined;
        context?.signal?.addEventListener("abort", resume, { once: true });
        try {
          yield { index: 0, text: "first words", isFinal: false };
          setImmediate(() => controller.abort(new Error("cancelled")));
          await parked;
        } finally {
          released = true;
        }
      },
    },
    async () => {
      let rescued = false;
      const timer = setTimeout(() => {
        rescued = true;
        resume();
      }, 2000);
      try {
        for await (const _event of nl.run({
          kind: "transcribe",
          stream: true,
          signal: controller.signal,
          options: {
            audio: runPcmFrames(),
            provider: "whistle",
            credentials: { stt: SLICE },
          },
        })) {
          // drain until the run ends
        }
        await waitUntil(() => released, 500);
        assert(sawSignal, "the engine must be handed a release signal");
        assert(released, "the parked source must be released by the abort");
        assert(!rescued, "the rescue timer, not the abort, released it");
      } finally {
        clearTimeout(timer);
        resume();
      }
    },
  );
});

await test("transcribeStream over a source whose iterator method returns undefined fails on the first read, as for await did", async () => {
  // for await throws a TypeError when [Symbol.asyncIterator]() returns
  // something that is not an object; the SDK must not end quietly instead.
  const broken = {
    [Symbol.asyncIterator]: () => undefined,
  } as unknown as AsyncIterable<Buffer>;
  let reads = 0;
  await withOwnedWhistle(
    {
      transcribeStream: async function* (audio) {
        for await (const _frame of audio) {
          reads += 1;
        }
        yield { index: 0, text: "never", isFinal: true };
      },
    },
    async () => {
      let failure: string | undefined;
      let events = 0;
      try {
        for await (const event of nl.transcribeStream({
          audio: broken,
          provider: "whistle",
          credentials: { stt: SLICE },
        })) {
          if (event.type === "error") {
            failure = event.message;
          }
          events += 1;
        }
      } catch (caught) {
        failure = caught instanceof Error ? caught.message : String(caught);
      }
      assertEqual(
        reads,
        0,
        "no frame can be read from a source with no iterator",
      );
      assert(
        failure !== undefined && /iterator/i.test(failure),
        `a source whose iterator method returns undefined must fail on its iterator, not end quietly (${events} event(s), failure: ${failure ?? "none"})`,
      );
    },
  );
});

await test("transcribeStream releases a native source when the consumer breaks, with no caller signal", async () => {
  let released = false;
  let resume!: () => void;
  const parked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await withOwnedWhistle(
    {
      transcribeStream: async function* (_audio, _options, context) {
        context?.signal?.addEventListener("abort", resume, { once: true });
        try {
          yield { index: 0, text: "first words", isFinal: false };
          await parked;
        } finally {
          released = true;
        }
      },
    },
    async () => {
      let rescued = false;
      const timer = setTimeout(() => {
        rescued = true;
        resume();
      }, 2000);
      try {
        for await (const _event of nl.transcribeStream({
          audio: runPcmFrames(),
          provider: "whistle",
          credentials: { stt: SLICE },
        })) {
          break;
        }
        await waitUntil(() => released, 500);
        assert(released, "breaking out must release the parked source");
        assert(!rescued, "the rescue timer, not the break, released it");
      } finally {
        clearTimeout(timer);
        resume();
      }
    },
  );
});

await test("run transcribe cancellation returns the audio source of a chunked stream parked on the next frame", async () => {
  const provider = `${NS}-chunked-cancel`;
  stub(provider, fixed("unused"));
  const controller = new AbortController();
  let released = false;
  let calls = 0;
  const secondRead = deferred();
  const frame = Buffer.alloc(3200);
  // A live feed: one frame, then silence on the wire. Like a generator, it
  // is only released by return(); next() never settles on its own.
  const audio: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          calls += 1;
          if (calls === 1) {
            return Promise.resolve({ done: false as const, value: frame });
          }
          secondRead.resolve();
          return new Promise<IteratorResult<Buffer>>(() => undefined);
        },
        return: async () => {
          released = true;
          return { done: true as const, value: undefined };
        },
      };
    },
  };
  const run = (async () => {
    for await (const _event of nl.run({
      kind: "transcribe",
      stream: true,
      signal: controller.signal,
      options: {
        audio,
        provider,
        streaming: { mode: "chunked", vad: { engine: "energy" } },
      },
    })) {
      // drain until the run ends
    }
  })();
  // Abort only once the pump is parked inside its second read, so what is
  // tested is the return of a source with a read pending.
  await withinMs(1500, "the second frame read", secondRead.promise, () =>
    controller.abort(new Error("rescue")),
  );
  assert(!released, "the source was returned before the abort");
  controller.abort(new Error("cancelled"));
  await withinMs(1500, "the cancelled chunked run", run, () => undefined);
  await waitUntil(() => released, 500);
  assert(released, "the audio source must be returned on cancellation");
});

await test("run transcribe cancellation makes the real Whistle handler dispose a stand-in worker with an engine pass in flight, and its stream unwinds", async () => {
  const controller = new AbortController();
  let disposeCalls = 0;
  let rescued = false;
  const passStarted = deferred();
  let failPass: ((error: Error) => void) | undefined;
  // A wedged stand-in worker: its pass never answers by itself. Like the
  // real WhistleEngine.dispose(), disposing it rejects the pass in flight.
  const fakeEngine = {
    streamProcess: () =>
      new Promise<never>((_, reject) => {
        failPass = reject;
        passStarted.resolve();
      }),
    streamStop: async () => ({
      text: "",
      words: [],
      pending: "",
      language: null,
    }),
    dispose: async () => {
      disposeCalls += 1;
      failPass?.(new Error("Whistle engine disposed"));
    },
  };
  let disposedAtAbort = -1;
  let unwoundBeforeRescue = false;
  const unwound = deferred();
  await withOwnedWhistle({ createStreamEngine: () => fakeEngine }, async () => {
    // The real handler, wrapped to see when its own stream ends; the run
    // itself ends at once on abort whatever the handler does.
    const proto = WhistleSTT.prototype as unknown as Record<string, unknown>;
    const real = proto.transcribeStream as (
      ...args: unknown[]
    ) => AsyncIterable<unknown>;
    proto.transcribeStream = async function* (
      this: unknown,
      ...args: unknown[]
    ) {
      try {
        yield* real.apply(this, args);
      } finally {
        unwoundBeforeRescue = !rescued;
        unwound.resolve();
      }
    };
    const run = (async () => {
      for await (const _event of nl.run({
        kind: "transcribe",
        stream: true,
        signal: controller.signal,
        options: {
          audio: runPcmFrames(),
          provider: "whistle",
          credentials: { stt: SLICE },
        },
      })) {
        // drain until the run ends
      }
    })();
    const rescue = () => {
      rescued = true;
      failPass?.(new Error("rescued by the test"));
    };
    try {
      await withinMs(1500, "the engine pass", passStarted.promise, () =>
        controller.abort(new Error("rescue")),
      );
      disposedAtAbort = disposeCalls;
      controller.abort(new Error("cancelled"));
      await withinMs(
        1500,
        "the cancelled Whistle stream",
        unwound.promise,
        rescue,
      );
      await withinMs(1500, "the cancelled run", run, rescue);
    } finally {
      rescue();
    }
  });
  assertEqual(disposedAtAbort, 0, "the worker was disposed before the abort");
  assert(controller.signal.aborted, "the run must have been aborted");
  assert(disposeCalls > 0, "the worker must be disposed on abort");
  assert(
    unwoundBeforeRescue,
    "the stream unwound only when the rescue released the pass",
  );
});

/** A stand-in Whistle worker that counts how many times it was (re)started. */
function countingWorker(text = "") {
  const worker = {
    running: false,
    started: 0,
    disposed: 0,
    callsAfterDispose: 0,
    streamProcess: async () => {
      if (worker.disposed > 0) {
        worker.callsAfterDispose += 1;
      }
      if (!worker.running) {
        worker.running = true;
        worker.started += 1;
      }
      return { text, words: [], pending: "", language: null };
    },
    streamStop: async () => worker.streamProcess(),
    dispose: async () => {
      worker.disposed += 1;
      worker.running = false;
    },
  };
  return worker;
}

/** A promise and the function that settles it, to order a case by events rather than by time. */
function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/**
 * A case whose failure mode is a hang (a worker or source that is never
 * released) fails here, with a reason, instead of stalling the suite. On
 * expiry `release` aborts the case's signal and frees its fixtures, and the
 * work is given a moment to unwind, so the caller's cleanup (restoring
 * prototypes and hooks) never runs under a stream that is still live. The
 * deadline stays under half the per-test budget, so it is what reports.
 */
async function withinMs<T>(
  ms: number,
  what: string,
  work: Promise<T>,
  release: () => void,
): Promise<T> {
  const limit = Math.min(ms, Math.floor(scaleTimeoutMs(240_000) / 2));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => resolve("expired"), limit);
  });
  const settled = work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  const outcome = await Promise.race([settled, expired]);
  clearTimeout(timer);
  if (outcome !== "expired") {
    if ("error" in outcome) {
      throw outcome.error;
    }
    return outcome.value;
  }
  release();
  const grace = new Promise<"pending">((resolve) => {
    timer = setTimeout(() => resolve("pending"), 200);
  });
  const after = await Promise.race([settled, grace]);
  clearTimeout(timer);
  throw new Error(
    `${what} did not finish within ${limit}ms${after === "pending" ? ", and was still pending after its release" : ""}`,
  );
}

await test("a Whistle stream cancelled during engine creation never starts a worker after the abort, and leaks none", async () => {
  const controller = new AbortController();
  const worker = countingWorker("words");
  // Every read is an already-fulfilled promise, so a read can win the race
  // against the abort. The handler is driven directly: nothing in front of it
  // delays the source. The source is finite: a stream that ignores the abort
  // then ends on its own and fails the assertions below, instead of spinning
  // through reads that never yield to a timer.
  let frames = 0;
  const eager: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        Promise.resolve(
          frames++ < 20
            ? { done: false as const, value: Buffer.alloc(32000) }
            : { done: true as const, value: undefined },
        ),
      return: () => Promise.resolve({ done: true as const, value: undefined }),
    }),
  };
  await withOwnedWhistle(
    {
      createStreamEngine: async () => {
        controller.abort(new Error("cancelled"));
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        return worker;
      },
    },
    async () => {
      const handler = new WhistleSTT();
      await withinMs(
        3000,
        "the cancelled Whistle stream",
        (async () => {
          for await (const _segment of handler.transcribeStream(
            eager,
            {},
            { signal: controller.signal },
          )) {
            // a cancelled stream ends quietly
          }
        })(),
        () => {
          frames = Number.POSITIVE_INFINITY;
        },
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      assertEqual(
        worker.callsAfterDispose,
        0,
        "no engine call after the worker was disposed",
      );
      assert(!worker.running, "a worker started after the abort leaked");
    },
  );
});

await test("a Whistle stream cancelled during engine creation leaves no abort listener on the caller's signal", async () => {
  const controller = new AbortController();
  const worker = countingWorker("words");
  // Count the listeners the stream leaves on the caller's signal.
  let live = 0;
  const add = controller.signal.addEventListener.bind(controller.signal);
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === "abort") {
      live += 1;
    }
    add(type, listener, options);
  }) as typeof controller.signal.addEventListener;
  controller.signal.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === "abort") {
      live -= 1;
    }
    remove(type, listener, options);
  }) as typeof controller.signal.removeEventListener;
  const audio: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true as const, value: undefined }),
      return: () => Promise.resolve({ done: true as const, value: undefined }),
    }),
  };
  await withOwnedWhistle(
    {
      createStreamEngine: async () => {
        controller.abort(new Error("cancelled"));
        return worker;
      },
    },
    async () => {
      const handler = new WhistleSTT();
      await withinMs(
        3000,
        "the stream cancelled during engine creation",
        (async () => {
          for await (const _segment of handler.transcribeStream(
            audio,
            {},
            { signal: controller.signal },
          )) {
            // a cancelled stream ends quietly
          }
        })(),
        () => undefined,
      );
      // The stream does not wait for a worker it no longer needs; that worker
      // is disposed as soon as it arrives.
      await waitUntil(() => worker.disposed > 0, 500);
      assert(worker.disposed > 0, "the worker must be disposed");
      assertEqual(live, 0, "no abort listener is left on the caller's signal");
    },
  );
});

await test("a long Whistle stream with a signal keeps no reaction or listener per frame read", async () => {
  // Each frame read races the run's cancellation. A cancellation promise
  // shared by every read keeps one reaction per frame until the stream ends;
  // a per-read subscription leaves at most one on each promise. Counted
  // directly through the promise hooks, so the check does not depend on heap
  // size or garbage collection.
  const total = 20_000;
  let sent = 0;
  const source: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        Promise.resolve(
          sent++ < total
            ? { done: false as const, value: Buffer.alloc(2) }
            : { done: true as const, value: undefined },
        ),
      return: () => Promise.resolve({ done: true as const, value: undefined }),
    }),
  };
  const controller = new AbortController();
  const signal = controller.signal;
  let live = 0;
  let maxLive = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  const registered = new Set<unknown>();
  signal.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === "abort" && !registered.has(listener)) {
      registered.add(listener);
      live += 1;
      maxLive = Math.max(maxLive, live);
    }
    add(type, listener, options);
  };
  signal.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === "abort" && registered.delete(listener)) {
      live -= 1;
    }
    remove(type, listener, options);
  };
  const children = new WeakMap<Promise<unknown>, number>();
  let maxChildren = 0;
  const worker = countingWorker("");
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    const handler = new WhistleSTT();
    const stopHook = promiseHooks.onInit((_promise, parent) => {
      if (!parent) {
        return;
      }
      const n = (children.get(parent) ?? 0) + 1;
      children.set(parent, n);
      maxChildren = Math.max(maxChildren, n);
    });
    try {
      await withinMs(
        20_000,
        "the long Whistle stream",
        (async () => {
          for await (const _segment of handler.transcribeStream(
            source,
            {},
            { signal },
          )) {
            // segments are not under test here
          }
        })(),
        () => controller.abort(new Error("the long stream stalled")),
      );
    } finally {
      stopHook();
    }
  });
  assert(sent > total, "the whole source must have been read");
  assert(
    maxChildren <= 16,
    `a promise collected ${maxChildren} reactions over ${total} reads; per-read cancellation keeps it bounded`,
  );
  assert(
    maxLive <= 2,
    `${maxLive} abort listeners were live at once; at most the worker's and one read's`,
  );
  assertEqual(live, 0, "every abort listener is removed when the stream ends");
});

await test("a Whistle stream closed early with no signal calls a source return() that throws synchronously, reports it as for await did, and still disposes its worker", async () => {
  const worker = countingWorker("words");
  let returnCalls = 0;
  // The fixture's own release: no signal here, so a stall is freed by ending
  // the source.
  let ended = false;
  const audio: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]() {
      let n = 0;
      return {
        next: async () =>
          n++ === 0 && !ended
            ? { done: false as const, value: Buffer.alloc(32000) }
            : { done: true as const, value: undefined },
        return: () => {
          returnCalls += 1;
          throw new Error("return() threw synchronously");
        },
      };
    },
  };
  const release = () => {
    ended = true;
  };
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    // A direct caller has no signal, so the finally block is the only release.
    const handler = new WhistleSTT();
    const stream = handler.transcribeStream(audio, {});
    const iterator = stream[Symbol.asyncIterator]();
    const first = await withinMs(
      1500,
      "the first segment",
      iterator.next(),
      release,
    );
    assert(
      first.done !== true && first.value.text === "words",
      "the first next() must yield a segment before the early close",
    );
    // The generator is left mid-stream, as a consumer that stops early does.
    let closeError: unknown;
    await withinMs(
      1500,
      "the early-stopped Whistle stream",
      Promise.resolve(iterator.return?.(undefined as never)).then(
        () => undefined,
        (error: unknown) => {
          closeError = error;
        },
      ),
      release,
    );
    assertEqual(returnCalls, 1, "the source's return() must be called once");
    // As with `for await`, the source's failure to close is the stream's.
    assert(
      closeError instanceof STTError &&
        closeError.message.includes("return() threw synchronously"),
      "the early close must report the source's failed return()",
    );
    assert(worker.disposed > 0, "the worker must be disposed");
  });
});

/**
 * Counts the abort listeners live on `signal`. A listener counts from its
 * first add until it is explicitly removed, so one that fired and was never
 * removed still counts.
 */
function countAbortListeners(signal: AbortSignal): () => number {
  const registered = new Set<unknown>();
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === "abort") {
      registered.add(listener);
    }
    add(type, listener, options);
  };
  signal.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === "abort") {
      registered.delete(listener);
    }
    remove(type, listener, options);
  };
  return () => registered.size;
}

/** The iterator a consumer drives by hand. */
function iterate<T>(stream: AsyncIterable<T>): AsyncIterator<T> {
  return stream[Symbol.asyncIterator]();
}

/** A finite source of `sizes.length` frames; it counts its reads and return() calls. */
function countedSource(
  sizes: number[],
  onReturn: () => Promise<IteratorResult<Buffer>> = async () => ({
    done: true,
    value: undefined,
  }),
): AsyncIterable<Buffer> & { reads: number; returns: number } {
  const source = {
    reads: 0,
    returns: 0,
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<Buffer>> => {
        const size = sizes[source.reads++];
        return size === undefined
          ? { done: true, value: undefined }
          : { done: false, value: Buffer.alloc(size) };
      },
      return: () => {
        source.returns += 1;
        return onReturn();
      },
    }),
  };
  return source;
}

await test("a Whistle stream whose asset preparation fails after its signal aborted ends quietly; without an abort the asset error surfaces unchanged", async () => {
  // The real preparation, with no files and downloads off: it fails with
  // PROVIDER_NOT_CONFIGURED and writes nothing.
  const slice = {
    modelDir: `/nonexistent/${SLICE_MARK}-assets`,
    autoDownload: false,
  };
  for (const context of [undefined, { signal: new AbortController().signal }]) {
    let error: unknown;
    try {
      for await (const _segment of new WhistleSTT(slice).transcribeStream(
        countedSource([32000]),
        {},
        context,
      )) {
        // not reached
      }
    } catch (caught) {
      error = caught;
    }
    assert(
      error instanceof STTError &&
        error.code === STT_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
      `${context ? "a signal that never aborts" : "no signal"}: the asset error must surface unchanged`,
    );
  }
  const controller = new AbortController();
  const iterator = iterate(
    new WhistleSTT(slice).transcribeStream(
      countedSource([32000]),
      {},
      { signal: controller.signal },
    ),
  );
  // next() runs the stream up to its asset check; the abort lands while the
  // check is pending, and the check then fails.
  const pending = iterator.next();
  controller.abort(new Error("cancelled"));
  let error: unknown;
  const result = await withinMs(
    1500,
    "the stream cancelled during asset preparation",
    pending.catch((caught: unknown) => {
      error = caught;
      return undefined;
    }),
    () => undefined,
  );
  assert(
    error === undefined,
    "a stream cancelled during asset preparation must not report the asset error",
  );
  assert(result?.done === true, "the cancelled stream ends quietly");
});

await test("a Whistle stream cancelled while its worker is still being prepared ends at once, and disposes that worker when it arrives", async () => {
  const worker = countingWorker("words");
  const controller = new AbortController();
  const live = countAbortListeners(controller.signal);
  const preparing = deferred();
  const ready = deferred<typeof worker>();
  await withOwnedWhistle(
    {
      createStreamEngine: () => {
        preparing.resolve();
        return ready.promise;
      },
    },
    async () => {
      const iterator = iterate(
        new WhistleSTT().transcribeStream(
          countedSource([32000]),
          {},
          {
            signal: controller.signal,
          },
        ),
      );
      const pending = iterator.next();
      try {
        await withinMs(1500, "the worker preparation", preparing.promise, () =>
          controller.abort(new Error("rescue")),
        );
        controller.abort(new Error("cancelled"));
        const result = await withinMs(
          1500,
          "the stream cancelled during worker preparation",
          pending,
          () => ready.resolve(worker),
        );
        assert(result.done === true, "the cancelled stream ends quietly");
        assertEqual(worker.disposed, 0, "the worker has not arrived yet");
      } finally {
        ready.resolve(worker);
      }
      await waitUntil(() => worker.disposed > 0, 500);
      assert(worker.disposed > 0, "the late worker must be disposed");
      assertEqual(worker.started, 0, "the late worker must never run a pass");
      assertEqual(live(), 0, "no abort listener is left on the signal");
    },
  );
});

await test("a Whistle stream whose source cannot give an iterator reports a stream error, disposes its worker and leaves no listener", async () => {
  const worker = countingWorker("words");
  const controller = new AbortController();
  const live = countAbortListeners(controller.signal);
  const broken: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]() {
      throw new Error("the source has no iterator");
    },
  };
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    for (const context of [undefined, { signal: controller.signal }]) {
      let error: unknown;
      await withinMs(
        1500,
        "the stream over a broken source",
        (async () => {
          try {
            for await (const _segment of new WhistleSTT().transcribeStream(
              broken,
              {},
              context,
            )) {
              // not reached
            }
          } catch (caught) {
            error = caught;
          }
        })(),
        () => controller.abort(new Error("rescue")),
      );
      const label = context ? "with a signal" : "no signal";
      assert(
        error instanceof STTError &&
          error.code === STT_ERROR_CODES.STREAM_ERROR &&
          error.message.includes("the source has no iterator"),
        `${label}: the failure must be a stream error, as for await reported it`,
      );
    }
  });
  assertEqual(worker.disposed, 2, "each stream must dispose its worker");
  assertEqual(live(), 0, "no abort listener is left on the signal");
});

await test("a Whistle stream still takes a plain array of frames, as for await did", async () => {
  const worker = countingWorker("words");
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    for (const context of [
      undefined,
      { signal: new AbortController().signal },
    ]) {
      const frames = [Buffer.alloc(32000)];
      const texts: string[] = [];
      await withinMs(
        1500,
        "the stream over an array",
        (async () => {
          for await (const segment of new WhistleSTT().transcribeStream(
            // A JavaScript caller can pass any iterable for await accepted.
            frames as unknown as AsyncIterable<Buffer>,
            {},
            context,
          )) {
            texts.push(segment.text);
          }
        })(),
        () => undefined,
      );
      assert(
        texts.includes("words"),
        `${context ? "with a signal" : "no signal"}: the array's frames must be transcribed`,
      );
    }
  });
});

await test("a Whistle stream cancelled between segments reads no more audio", async () => {
  const worker = countingWorker("words");
  const controller = new AbortController();
  const source = countedSource([32000, 32000, 32000]);
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    const iterator = iterate(
      new WhistleSTT().transcribeStream(
        source,
        {},
        { signal: controller.signal },
      ),
    );
    const first = await withinMs(
      1500,
      "the first segment",
      iterator.next(),
      () => controller.abort(new Error("rescue")),
    );
    assert(first.done !== true, "the first next() must yield a segment");
    assertEqual(source.reads, 1, "one frame read for the first segment");
    controller.abort(new Error("cancelled"));
    const after = await withinMs(
      1500,
      "the cancelled stream",
      iterator.next(),
      () => undefined,
    );
    assert(after.done === true, "the cancelled stream ends quietly");
    assertEqual(source.reads, 1, "no frame is read after the abort");
    assert(worker.disposed > 0, "the worker must be disposed");
  });
});

await test("a Whistle stream closed early with no signal, or a signal that never aborts, waits for its source's return() and reports its failure", async () => {
  const worker = countingWorker("words");
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    for (const context of [
      undefined,
      { signal: new AbortController().signal },
    ]) {
      const label = context ? "a signal that never aborts" : "no signal";
      // An asynchronous return(): the close must wait for it.
      let cleaned = false;
      const slow = countedSource([32000, 32000], async () => {
        await tick();
        await tick();
        cleaned = true;
        return { done: true, value: undefined };
      });
      let iterator = iterate(
        new WhistleSTT().transcribeStream(slow, {}, context),
      );
      const first = await withinMs(
        1500,
        "the first segment",
        iterator.next(),
        () => undefined,
      );
      assert(first.done !== true, `${label}: the first next() must yield`);
      await withinMs(
        1500,
        "the early close",
        Promise.resolve(iterator.return?.(undefined as never)),
        () => undefined,
      );
      assertEqual(slow.returns, 1, `${label}: the source's return() is called`);
      assert(
        cleaned,
        `${label}: the close must wait for the source's return()`,
      );
      // A return() that rejects: the close reports it.
      const failing = countedSource([32000, 32000], async () => {
        await tick();
        throw new Error("the source failed to close");
      });
      iterator = iterate(
        new WhistleSTT().transcribeStream(failing, {}, context),
      );
      await withinMs(
        1500,
        "the first segment",
        iterator.next(),
        () => undefined,
      );
      let closeError: unknown;
      await withinMs(
        1500,
        "the failed close",
        Promise.resolve(iterator.return?.(undefined as never)).then(
          () => undefined,
          (error: unknown) => {
            closeError = error;
          },
        ),
        () => undefined,
      );
      assertEqual(
        failing.returns,
        1,
        `${label}: the source's return() is called`,
      );
      assert(
        closeError instanceof STTError &&
          closeError.message.includes("the source failed to close"),
        `${label}: the close must report the source's failure`,
      );
    }
  });
  assertEqual(worker.disposed, 4, "every stream disposes its worker");
});

await test("a Whistle stream whose engine pass fails closes its source and waits for it, as for await did, and reports the engine's error, not the source's", async () => {
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const worker = {
    streamProcess: async () => {
      throw new Error("the engine broke");
    },
    streamStop: async () => ({
      text: "",
      words: [],
      pending: "",
      language: null,
    }),
    disposed: 0,
    dispose: async () => {
      worker.disposed += 1;
    },
  };
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    for (const context of [
      undefined,
      { signal: new AbortController().signal },
    ]) {
      const label = context ? "a signal that never aborts" : "no signal";
      let cleaned = false;
      const source = countedSource([32000, 32000], async () => {
        await tick();
        cleaned = true;
        throw new Error("the source failed to close");
      });
      let error: unknown;
      let cleanedAtError = false;
      await withinMs(
        1500,
        "the failing stream",
        (async () => {
          try {
            for await (const _segment of new WhistleSTT().transcribeStream(
              source,
              {},
              context,
            )) {
              // not reached
            }
          } catch (caught) {
            error = caught;
            cleanedAtError = cleaned;
          }
        })(),
        () => undefined,
      );
      assert(
        error instanceof STTError && error.message.includes("the engine broke"),
        `${label}: the engine's error is the stream's`,
      );
      assertEqual(
        source.returns,
        1,
        `${label}: the source's return() is called`,
      );
      assert(
        cleanedAtError,
        `${label}: the error waits for the source's close`,
      );
    }
  });
  assertEqual(worker.disposed, 2, "every stream disposes its worker");
});

await test("a cancelled Whistle stream does not wait for a source return() that never settles, aborted before or during the close", async () => {
  const worker = countingWorker("words");
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    for (const when of ["before the close", "during the close"] as const) {
      const controller = new AbortController();
      const live = countAbortListeners(controller.signal);
      const returning = deferred();
      // Like a generator parked on a read: its return() never settles.
      const source = countedSource([32000, 32000], () => {
        returning.resolve();
        return new Promise<never>(() => undefined);
      });
      const iterator = iterate(
        new WhistleSTT().transcribeStream(
          source,
          {},
          { signal: controller.signal },
        ),
      );
      await withinMs(1500, "the first segment", iterator.next(), () =>
        controller.abort(new Error("rescue")),
      );
      if (when === "before the close") {
        controller.abort(new Error("cancelled"));
      }
      const closing = Promise.resolve(iterator.return?.(undefined as never));
      await withinMs(1500, "the return() request", returning.promise, () =>
        controller.abort(new Error("rescue")),
      );
      if (when === "during the close") {
        controller.abort(new Error("cancelled"));
      }
      const closed = await withinMs(
        1500,
        `the stream cancelled ${when}`,
        closing,
        () => undefined,
      );
      assert(closed?.done === true, `${when}: the close ends quietly`);
      assertEqual(source.returns, 1, `${when}: return() is asked for once`);
      assertEqual(live(), 0, `${when}: no abort listener is left`);
    }
  });
  assertEqual(worker.disposed, 2, "every stream disposes its worker");
});

await test("a Whistle stream cancelled while parked on a frame read ends at once and asks its source to return", async () => {
  const worker = countingWorker("words");
  const controller = new AbortController();
  const live = countAbortListeners(controller.signal);
  const secondRead = deferred();
  let reads = 0;
  let returns = 0;
  // A live feed: one frame, then a read that never settles, and a return()
  // queued behind it, as a generator's is.
  const audio: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        reads += 1;
        if (reads === 1) {
          return Promise.resolve({
            done: false as const,
            value: Buffer.alloc(32000),
          });
        }
        secondRead.resolve();
        return new Promise<IteratorResult<Buffer>>(() => undefined);
      },
      return: () => {
        returns += 1;
        return new Promise<IteratorResult<Buffer>>(() => undefined);
      },
    }),
  };
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    const iterator = iterate(
      new WhistleSTT().transcribeStream(
        audio,
        {},
        { signal: controller.signal },
      ),
    );
    await withinMs(1500, "the first segment", iterator.next(), () =>
      controller.abort(new Error("rescue")),
    );
    const parked = iterator.next();
    await withinMs(1500, "the second frame read", secondRead.promise, () =>
      controller.abort(new Error("rescue")),
    );
    controller.abort(new Error("cancelled"));
    const result = await withinMs(
      1500,
      "the stream parked on a read",
      parked,
      () => undefined,
    );
    assert(result.done === true, "the cancelled stream ends quietly");
    await waitUntil(() => returns > 0, 500);
    assertEqual(returns, 1, "the source's return() is asked for once");
    assert(worker.disposed > 0, "the worker must be disposed");
    assertEqual(live(), 0, "no abort listener is left on the signal");
  });
});

await test("a Whistle stream cancelled during an engine pass, the tail pass or the final flush ends quietly and starts no further engine call", async () => {
  for (const parkOn of ["pass", "tail", "stop"] as const) {
    const controller = new AbortController();
    const live = countAbortListeners(controller.signal);
    const entered = deferred();
    let failParked: ((error: Error) => void) | undefined;
    const calls = { pass: 0, stop: 0, afterDispose: 0, disposed: 0 };
    const step = { text: "", words: [], pending: "", language: null };
    // A stand-in worker that parks on one call; like the real
    // WhistleEngine.dispose(), disposing it rejects the call in flight.
    const park = () =>
      new Promise<never>((_, reject) => {
        failParked = reject;
        entered.resolve();
      });
    const worker = {
      streamProcess: async (pcm: Float32Array) => {
        if (calls.disposed > 0) {
          calls.afterDispose += 1;
        }
        calls.pass += 1;
        const isTail = pcm.length < 16000;
        if ((parkOn === "pass" && !isTail) || (parkOn === "tail" && isTail)) {
          return park();
        }
        return step;
      },
      streamStop: async () => {
        if (calls.disposed > 0) {
          calls.afterDispose += 1;
        }
        calls.stop += 1;
        return parkOn === "stop" ? park() : step;
      },
      dispose: async () => {
        calls.disposed += 1;
        failParked?.(new Error("Whistle engine disposed"));
      },
    };
    // One full block then a short tail; "pass" parks on the block.
    const source = countedSource(parkOn === "pass" ? [32000, 1000] : [1000]);
    await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
      const iterator = iterate(
        new WhistleSTT().transcribeStream(
          source,
          {},
          { signal: controller.signal },
        ),
      );
      const pending = iterator.next();
      await withinMs(1500, `the parked ${parkOn}`, entered.promise, () =>
        controller.abort(new Error("rescue")),
      );
      const passes = calls.pass;
      controller.abort(new Error("cancelled"));
      let error: unknown;
      const result = await withinMs(
        1500,
        `the stream cancelled during the ${parkOn}`,
        pending.catch((caught: unknown) => {
          error = caught;
          return undefined;
        }),
        () => failParked?.(new Error("rescued by the test")),
      );
      assert(
        error === undefined,
        `${parkOn}: a cancelled stream reports nothing`,
      );
      assert(result?.done === true, `${parkOn}: the stream ends quietly`);
      assertEqual(calls.pass, passes, `${parkOn}: no pass after the abort`);
      assertEqual(
        calls.stop,
        parkOn === "stop" ? 1 : 0,
        `${parkOn}: the final flush runs only if it was what parked`,
      );
      assertEqual(calls.afterDispose, 0, `${parkOn}: no call after dispose`);
      assert(calls.disposed > 0, `${parkOn}: the worker must be disposed`);
      await waitUntil(() => source.returns > 0, 100);
      assertEqual(
        source.returns,
        parkOn === "pass" ? 1 : 0,
        `${parkOn}: return() is owed only to a source that has not ended`,
      );
      assertEqual(live(), 0, `${parkOn}: no abort listener is left`);
    });
  }
});

await test("a Whistle stream aborted after a final segment does not yield that step's interim, from a block pass, the tail pass or the final flush; without the abort both arrive", async () => {
  const rich = {
    text: "settled words",
    words: [],
    pending: "unsettled tail",
    language: null,
  };
  const empty = { text: "", words: [], pending: "", language: null };
  const wrong: string[] = [];
  for (const place of ["block", "tail", "stop"] as const) {
    for (const abort of [true, false]) {
      const label = `${place}, ${abort ? "aborted" : "not aborted"}`;
      const controller = new AbortController();
      const worker = {
        streamProcess: async () => (place === "stop" ? empty : rich),
        streamStop: async () => (place === "stop" ? rich : empty),
        disposed: 0,
        dispose: async () => {
          worker.disposed += 1;
        },
      };
      // A full block, or only a short tail.
      const source = countedSource(place === "block" ? [32000] : [1000]);
      await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
        const iterator = iterate(
          new WhistleSTT().transcribeStream(
            source,
            {},
            { signal: controller.signal },
          ),
        );
        const first = await withinMs(
          1500,
          `${label}: the first segment`,
          iterator.next(),
          () => controller.abort(new Error("rescue")),
        );
        assert(
          first.done !== true && first.value.isFinal,
          `${label}: the first segment is the final`,
        );
        if (abort) {
          controller.abort(new Error("cancelled"));
        }
        const second = await withinMs(
          1500,
          `${label}: the next segment`,
          iterator.next(),
          () => controller.abort(new Error("rescue")),
        );
        if (abort) {
          if (second.done !== true) {
            wrong.push(`${label}: a segment arrived after the abort`);
            await iterator.return?.(undefined as never);
          }
        } else if (second.done === true || second.value.isFinal) {
          wrong.push(`${label}: no interim followed the final`);
        } else {
          await iterator.return?.(undefined as never);
        }
        assert(worker.disposed > 0, `${label}: the worker must be disposed`);
      });
    }
  }
  assertEqual(wrong.join("; "), "", `wrong cases: ${wrong.join("; ")}`);
});

await test("a Whistle stream whose engine pass fails and is then aborted while its source closes ends quietly", async () => {
  const worker = {
    streamProcess: async () => {
      throw new Error("the engine broke");
    },
    streamStop: async () => ({
      text: "",
      words: [],
      pending: "",
      language: null,
    }),
    disposed: 0,
    dispose: async () => {
      worker.disposed += 1;
    },
  };
  const controller = new AbortController();
  const live = countAbortListeners(controller.signal);
  const returning = deferred();
  // Its return() never settles, as a generator's does behind a parked read.
  const source = countedSource([32000, 32000], () => {
    returning.resolve();
    return new Promise<never>(() => undefined);
  });
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    const iterator = iterate(
      new WhistleSTT().transcribeStream(
        source,
        {},
        { signal: controller.signal },
      ),
    );
    let error: unknown;
    const pending = iterator.next().catch((caught: unknown) => {
      error = caught;
      return undefined;
    });
    await withinMs(1500, "the source's close", returning.promise, () =>
      controller.abort(new Error("rescue")),
    );
    controller.abort(new Error("cancelled"));
    const result = await withinMs(
      1500,
      "the stream aborted during the close",
      pending,
      () => undefined,
    );
    assert(error === undefined, "an aborted stream reports nothing");
    assert(result?.done === true, "the aborted stream ends quietly");
    assertEqual(source.returns, 1, "return() is asked for once");
    assert(worker.disposed > 0, "the worker must be disposed");
    assertEqual(live(), 0, "no abort listener is left");
  });
});

/**
 * A caller's live source: `frames` frames, then a read that never settles.
 * It counts reads and return() calls; `parked` resolves on the stalled read.
 */
function liveCallerSource(frames: number): {
  audio: AsyncIterable<Buffer>;
  reads: () => number;
  returns: () => number;
  parked: Promise<void>;
} {
  let reads = 0;
  let returns = 0;
  const parked = deferred();
  const audio: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        reads += 1;
        if (reads <= frames) {
          return Promise.resolve({
            done: false as const,
            value: Buffer.alloc(32000),
          });
        }
        parked.resolve();
        return new Promise<IteratorResult<Buffer>>(() => undefined);
      },
      return: () => {
        returns += 1;
        return Promise.resolve({ done: true as const, value: undefined });
      },
    }),
  };
  return {
    audio,
    reads: () => reads,
    returns: () => returns,
    parked: parked.promise,
  };
}

/** A native Whistle run over `audio`, cancelled by `controller`; never rejects. */
function nativeWhistleRun(
  audio: AsyncIterable<Buffer>,
  controller: AbortController,
): Promise<void> {
  return (async () => {
    try {
      for await (const _event of nl.run({
        kind: "transcribe",
        stream: true,
        signal: controller.signal,
        options: {
          audio,
          provider: "whistle",
          credentials: { stt: SLICE },
        },
      })) {
        // drain until the run ends
      }
    } catch {
      // The cancelled run rejects with its reason.
    }
  })();
}

await test("run transcribe cancellation on the native Whistle path returns the caller's source while it is parked on a read", async () => {
  const worker = countingWorker("words");
  const controller = new AbortController();
  const source = liveCallerSource(1);
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    const run = nativeWhistleRun(source.audio, controller);
    await withinMs(1500, "the parked read", source.parked, () =>
      controller.abort(new Error("rescue")),
    );
    assertEqual(
      source.returns(),
      0,
      "the source was returned before the abort",
    );
    controller.abort(new Error("cancelled"));
    await withinMs(1500, "the cancelled run", run, () => undefined);
    await waitUntil(() => source.returns() > 0, 500);
    assertEqual(source.returns(), 1, "the caller's return() is called once");
    assertEqual(source.reads(), 2, "no frame is read after the abort");
  });
});

await test("run transcribe cancellation on the native Whistle path during worker creation returns the caller's source", async () => {
  const worker = countingWorker("words");
  const controller = new AbortController();
  const source = liveCallerSource(1);
  const creating = deferred();
  const arrive = deferred();
  await withOwnedWhistle(
    {
      createStreamEngine: async () => {
        creating.resolve();
        await arrive.promise;
        return worker;
      },
    },
    async () => {
      const run = nativeWhistleRun(source.audio, controller);
      try {
        await withinMs(1500, "the worker creation", creating.promise, () =>
          controller.abort(new Error("rescue")),
        );
        controller.abort(new Error("cancelled"));
        await withinMs(1500, "the cancelled run", run, () => undefined);
        await waitUntil(() => source.returns() > 0, 500);
        assertEqual(
          source.returns(),
          1,
          "the caller's return() is called once",
        );
        assertEqual(source.reads(), 0, "no frame is read");
      } finally {
        arrive.resolve();
      }
    },
  );
});

await test("a Whistle stream with a signal reads a custom iterator whose next() returns a plain result, as for await did", async () => {
  const worker = countingWorker("words");
  let reads = 0;
  const audio: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]: () =>
      ({
        next: () => {
          reads += 1;
          return reads <= 2
            ? { done: false, value: Buffer.alloc(32000) }
            : { done: true, value: undefined };
        },
      }) as unknown as AsyncIterator<Buffer>,
  };
  await withOwnedWhistle({ createStreamEngine: () => worker }, async () => {
    let error: unknown;
    const texts: string[] = [];
    await withinMs(
      1500,
      "the stream",
      (async () => {
        try {
          for await (const segment of new WhistleSTT().transcribeStream(
            audio,
            {},
            { signal: new AbortController().signal },
          )) {
            texts.push(segment.text);
          }
        } catch (caught) {
          error = caught;
        }
      })(),
      () => undefined,
    );
    assert(
      error === undefined,
      "a plain next() result must not fail the stream",
    );
    assert(texts.includes("words"), "the frames must be transcribed");
  });
});

await test("run transcribe cancellation survives a chunked audio source whose return() throws synchronously", async () => {
  const provider = `${NS}-chunked-throwing-return`;
  stub(provider, fixed("unused"));
  const controller = new AbortController();
  const reason = new Error("cancelled");
  let uncaught: unknown;
  const onUncaught = (error: unknown) => {
    uncaught = error;
  };
  process.on("uncaughtException", onUncaught);
  let calls = 0;
  let returnCalls = 0;
  const secondRead = deferred();
  const audio: AsyncIterable<Buffer> = {
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          calls += 1;
          if (calls === 1) {
            return Promise.resolve({
              done: false as const,
              value: Buffer.alloc(3200),
            });
          }
          secondRead.resolve();
          return new Promise<IteratorResult<Buffer>>(() => undefined);
        },
        return: () => {
          returnCalls += 1;
          throw new Error("return() threw synchronously");
        },
      };
    },
  };
  let surfaced: unknown;
  try {
    const run = (async () => {
      for await (const event of nl.run({
        kind: "transcribe",
        stream: true,
        signal: controller.signal,
        options: {
          audio,
          provider,
          streaming: { mode: "chunked", vad: { engine: "energy" } },
        },
      })) {
        if (event.type === "error") {
          surfaced = event.error;
        }
      }
    })();
    // Abort only once the pump is parked inside its second read.
    await withinMs(1500, "the second frame read", secondRead.promise, () =>
      controller.abort(new Error("rescue")),
    );
    controller.abort(reason);
    await withinMs(1500, "the cancelled chunked run", run, () => undefined);
    await waitUntil(() => returnCalls > 0, 500);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off("uncaughtException", onUncaught);
  }
  assertEqual(returnCalls, 1, "the source's return() must be called once");
  assert(
    uncaught === undefined,
    "a throwing return() must not crash the process",
  );
  assert(surfaced === reason, "the run must end with the abort reason");
});

await test("transcribe disposes every handler a credentials slice builds: on success, on an engine error and on an aborted engine call", async () => {
  stub(`${NS}-owned-fallback`, fixed("unused"));
  const failures: Array<[string, Error | undefined]> = [
    ["success", undefined],
    ["engine error", new Error("engine failed")],
    ["aborted", Object.assign(new Error("aborted"), { name: "AbortError" })],
  ];
  for (const [label, failure] of failures) {
    await withOwnedWhistle(
      {
        transcribe: async () => {
          if (failure) {
            throw failure;
          }
          return asResult({ text: "spoken words" });
        },
      },
      async (owned) => {
        let failed = false;
        try {
          await nl.transcribe(slicedBatch(`${NS}-owned-fallback`));
        } catch {
          failed = true;
        }
        assertEqual(failed, failure !== undefined, `${label}: outcome`);
        assert(
          owned.seen.size >= 3,
          `${label}: the call must build a lookup, a probe and a primary handler`,
        );
        assertEqual(
          owned.disposed.size,
          owned.seen.size,
          `${label}: every handler built for the call must be disposed`,
        );
      },
    );
  }
});

await test("transcribeStream disposes its handlers when the consumer stops early", async () => {
  await withOwnedWhistle(
    {
      transcribeStream: async function* (audio) {
        yield { index: 0, text: "first words", isFinal: false };
        for await (const _frame of audio) {
          // keep the engine busy until the consumer leaves
          await new Promise<void>((r) => setImmediate(r));
        }
        yield { index: 1, text: "never read", isFinal: true };
      },
    },
    async (owned) => {
      async function* frames(): AsyncGenerator<Buffer> {
        for (let i = 0; i < 200; i++) {
          yield Buffer.alloc(3200);
          await new Promise<void>((r) => setImmediate(r));
        }
      }
      for await (const _event of nl.transcribeStream({
        audio: frames(),
        provider: "whistle",
        language: "auto",
        credentials: { stt: SLICE },
      })) {
        break;
      }
      assert(owned.seen.size >= 1, "the stream must build a handler");
      assertEqual(
        owned.disposed.size,
        owned.seen.size,
        "the handler built for the stream must be disposed when the consumer returns early",
      );
    },
  );
});

await test("a handler registered with the registry is shared: calls never dispose it and it keeps working", async () => {
  let disposed = 0;
  const handler: STTHandler = {
    isConfigured: () => true,
    getSupportedFormats: () => ["wav"],
    transcribe: async () => asResult({ text: "shared engine" }),
    dispose: async () => {
      disposed += 1;
    },
  };
  STTProcessor.registerHandler(`${NS}-shared`, handler);
  for (let i = 0; i < 2; i++) {
    const res = await nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-shared`,
      credentials: { stt: SLICE },
      correction: { rewrite: false },
    });
    assertEqual(res.text, "shared engine", `call ${i + 1} still works`);
  }
  assertEqual(disposed, 0, "the shared handler must never be disposed");
});

await test("a failing disposal does not stop the others or fail the call, and is logged without the credentials slice", async () => {
  stub(`${NS}-owned-fallback`, fixed("unused"));
  const warnings: string[] = [];
  const warn = logger.warn;
  logger.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    await withOwnedWhistle(
      {
        dispose: async (_handler, nth) => {
          // Every disposal fails, some at once and some late
          if (nth % 2 === 1) {
            throw new Error("worker would not stop");
          }
          await new Promise<void>((r) => setTimeout(r, 5));
          throw new Error("late failure");
        },
      },
      async (owned) => {
        const res = await nl.transcribe(slicedBatch(`${NS}-owned-fallback`));
        assertEqual(res.text, "spoken words", "the transcript is unaffected");
        assertEqual(
          owned.disposed.size,
          owned.seen.size,
          "every handler is still disposed after one fails",
        );
      },
    );
  } finally {
    logger.warn = warn;
  }
  const disposalWarnings = warnings.filter((w) => w.includes("dispose"));
  assert(
    disposalWarnings.some((w) => w.includes("worker would not stop")),
    "a failed disposal must stay observable",
  );
  assert(
    disposalWarnings.some((w) => w.includes("[NeuroLink]")),
    "the handlers released by the SDK report their failures too",
  );
  assert(
    disposalWarnings.every((w) => !w.includes(SLICE_MARK)),
    "the credentials slice must not reach the log",
  );
});

// ---------------------------------------------------------------------------
// Cancelling a live transcription aborts the provider requests already in flight.
// ---------------------------------------------------------------------------

/** One request the holding server received. `dropped`: the client closed before an answer was written. */
type HeldRequest = {
  path: string;
  body: string;
  dropped: boolean;
  answered: boolean;
  answer: (status: number, json: unknown) => void;
};

/**
 * A local HTTP server that holds every response until the case answers it, so
 * a request stays in flight for as long as the case wants. `reply` answers one
 * at once; returning undefined holds it.
 */
async function withHoldingServer(
  reply: (
    request: HeldRequest,
    index: number,
  ) => { status?: number; json: unknown } | undefined,
  run: (url: string, seen: HeldRequest[]) => Promise<void>,
): Promise<void> {
  const seen: HeldRequest[] = [];
  const server: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const request: HeldRequest = {
        path: req.url ?? "",
        body: Buffer.concat(chunks).toString("latin1"),
        dropped: false,
        answered: false,
        answer: (status, json) => {
          if (request.dropped || request.answered) {
            return;
          }
          request.answered = true;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(json));
        },
      };
      res.on("close", () => {
        request.dropped = !res.writableFinished;
      });
      const index = seen.push(request) - 1;
      const now = reply(request, index);
      if (now) {
        request.answer(now.status ?? 200, now.json);
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, seen);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}

/** One utterance of `seconds` as a finite list of 100 ms PCM16 frames. */
function utteranceFrames(seconds: number): Buffer[] {
  const pcm = burstsWav([seconds]).subarray(44);
  const frames: Buffer[] = [];
  for (let from = 0; from < pcm.length; from += 3200) {
    frames.push(pcm.subarray(from, from + 3200));
  }
  return frames;
}

/** Every error and warning logged while `work` runs. */
async function loggedDuring(work: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const { error, warn } = logger;
  logger.error = (...args: unknown[]) =>
    void lines.push(args.map(String).join(" "));
  logger.warn = (...args: unknown[]) =>
    void lines.push(args.map(String).join(" "));
  try {
    await work();
  } finally {
    logger.error = error;
    logger.warn = warn;
  }
  // Span export is telemetry's own business, on whatever timer it runs, and
  // generate()'s retry helper warns about any aborted call of its own.
  return lines.filter(
    (line) =>
      !line.startsWith("[langfuse]") && !line.startsWith("[providerRetry]"),
  );
}

type LiveRunOptions = Parameters<NeuroLink["transcribeStream"]>[0];

/** A `run()` transcription under `controller`, collecting its events and how it ended. */
function liveRun(
  options: Omit<LiveRunOptions, "audio" | "streaming">,
  controller: AbortController,
  seconds = 2,
): {
  done: Promise<void>;
  events: TranscribeStreamEvent[];
  error: () => unknown;
} {
  const events: TranscribeStreamEvent[] = [];
  let failure: unknown;
  const done = (async () => {
    try {
      for await (const out of nl.run({
        kind: "transcribe",
        stream: true,
        signal: controller.signal,
        options: {
          audio: (async function* () {
            yield* utteranceFrames(seconds);
          })(),
          // An infinite cadence: no interim passes, so the only engine calls
          // are each utterance's final.
          streaming: { intervalMs: Number.POSITIVE_INFINITY, mode: "chunked" },
          ...options,
        },
      })) {
        if (out.type === "transcript" && out.stream) {
          events.push(out.event);
        } else if (out.type === "error") {
          // `run()` reports a failed run as an event, not a rejection.
          failure = out.error;
        }
      }
    } catch (error) {
      failure = error;
    }
  })();
  return { done, events, error: () => failure };
}

const pathsOf = (seen: HeldRequest[]) => seen.map((r) => r.path).join(", ");

/**
 * Waits for the request(s) under test to be in flight, cancels, and asserts
 * what a cancel promises: the client closes those connections, nothing else is
 * sent, the stream ends with the caller's reason, nothing is logged as a
 * failure and no listener stays on the caller's signal.
 */
async function assertCancelAborts(
  what: string,
  seen: HeldRequest[],
  expected: { total: number; held: number },
  options: Omit<LiveRunOptions, "audio" | "streaming">,
  seconds = 2,
): Promise<void> {
  const controller = new AbortController();
  const live = countAbortListeners(controller.signal);
  const run = liveRun(options, controller, seconds);
  const reason = new Error(`cancelled: ${what}`);
  try {
    await waitUntil(() => seen.length >= expected.total, 3000);
    assertEqual(
      seen.length,
      expected.total,
      `${what}: requests in flight before the cancel (${pathsOf(seen)}; ${String(run.error())})`,
    );
    // Time for a call queued behind the held one to reach its queue.
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    const held = seen.filter((r) => !r.answered);
    assertEqual(held.length, expected.held, `${what}: held requests`);
    assert(
      held.every((r) => !r.dropped),
      `${what}: still open before the cancel`,
    );
    const logged = await loggedDuring(async () => {
      controller.abort(reason);
      await withinMs(
        1500,
        `${what}: the cancelled run`,
        run.done,
        () => undefined,
      );
      await waitUntil(() => held.every((r) => r.dropped), 1000);
      // Time for a retry or a fallback that must not happen.
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    });
    assertEqual(
      held.filter((r) => r.dropped).length,
      expected.held,
      `${what}: the client must close every request in flight`,
    );
    assertEqual(seen.length, expected.total, `${what}: nothing sent after`);
    assert(run.error() === reason, `${what}: ends with the caller's reason`);
    assertEqual(
      logged.length,
      0,
      `${what}: no failure logged (${logged.join(" | ")})`,
    );
    assertEqual(live(), 0, `${what}: no listener left on the caller's signal`);
  } finally {
    controller.abort(reason);
    seen.forEach((r) => r.answer(200, { text: "released" }));
    await run.done;
  }
}

/** Deepgram's answer shape carrying `transcript`. */
function deepgramReply(transcript: string): unknown {
  return {
    metadata: { duration: 2 },
    results: {
      channels: [{ alternatives: [{ transcript, confidence: 1, words: [] }] }],
    },
  };
}

/** A named OpenAI-compatible endpoint per path prefix, all on one server. */
function endpointsOn(url: string) {
  return {
    "local-asr": { baseURL: `${url}/a/v1` },
    "local-b": { baseURL: `${url}/b/v1` },
  };
}

await test("cancel aborts the main engine request in flight", async () => {
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      await assertCancelAborts(
        "main",
        seen,
        { total: 1, held: 1 },
        {
          provider: "local-asr",
          credentials: { stt: { endpoints: endpointsOn(url) } },
        },
      );
    },
  );
});

await test("cancel aborts the fallback request in flight with the primary", async () => {
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      await assertCancelAborts(
        "fallback",
        seen,
        { total: 2, held: 2 },
        {
          provider: "local-asr",
          fallback: { provider: "local-b" },
          credentials: { stt: { endpoints: endpointsOn(url) } },
        },
      );
    },
  );
});

await test("cancel aborts both halves of a split retry", async () => {
  await withHoldingServer(
    (_request, index) =>
      index === 0
        ? { status: 500, json: { error: { message: "decoding loop" } } }
        : undefined,
    async (url, seen) => {
      await assertCancelAborts(
        "split retry",
        seen,
        { total: 3, held: 2 },
        {
          provider: "local-asr",
          credentials: { stt: { endpoints: endpointsOn(url) } },
        },
        4.5,
      );
    },
  );
});

await test("cancel aborts a routed-language request", async () => {
  await withHoldingServer(
    (request) =>
      request.path.startsWith("/a/")
        ? { json: { text: "namaste dosto", language: "hi" } }
        : undefined,
    async (url, seen) => {
      await assertCancelAborts(
        "routing",
        seen,
        { total: 2, held: 1 },
        {
          provider: "local-asr",
          routing: { engines: { hi: "local-b" } },
          credentials: { stt: { endpoints: endpointsOn(url) } },
        },
      );
    },
  );
});

await test("cancel aborts a second-opinion request", async () => {
  await withHoldingServer(
    (request) =>
      request.path.startsWith("/a/")
        ? { json: { text: "the main reading" } }
        : undefined,
    async (url, seen) => {
      await assertCancelAborts(
        "second opinion",
        seen,
        { total: 2, held: 1 },
        {
          provider: "local-asr",
          correction: {
            enabled: true,
            rewrite: false,
            secondOpinion: { provider: "local-b" },
          },
          credentials: { stt: { endpoints: endpointsOn(url) } },
        },
      );
    },
  );
});

await test("cancel aborts the correction guard's decision request", async () => {
  stub(`${NS}-cancel-decide`, fixed("please deploy the neural link today"));
  getMetricsAggregator().reset();
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      await assertCancelAborts(
        "decide",
        seen,
        { total: 1, held: 1 },
        {
          provider: `${NS}-cancel-decide`,
          dictionary: [{ term: "NeuroLink", heardAs: ["neural link"] }],
          correction: { rewrite: false },
          credentials: { typesafe: { apiKey: "test", baseURL: url } },
        },
      );
    },
  );
  assertEqual(
    getMetricsAggregator()
      .getSpans()
      .filter(
        (s) =>
          s.type === SpanType.MODEL_DECISION && s.status === SpanStatus.ERROR,
      ).length,
    0,
    "no failed decision span",
  );
});

await test("cancel aborts the correction rewrite request", async () => {
  stub(`${NS}-cancel-rewrite`, fixed("so um the quick brown fox jumps over"));
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      await assertCancelAborts(
        "rewrite",
        seen,
        { total: 1, held: 1 },
        {
          provider: `${NS}-cancel-rewrite`,
          correction: {
            cleanup: "clean",
            rewrite: { provider: "openai-compatible", model: "local-model" },
          },
          credentials: {
            openaiCompatible: { apiKey: "test", baseURL: `${url}/v1` },
          },
        },
      );
    },
  );
});

await test("cancel aborts the output rendering request", async () => {
  stub(`${NS}-cancel-render`, fixed("the quick brown fox", { language: "en" }));
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      await assertCancelAborts(
        "render",
        seen,
        { total: 1, held: 1 },
        {
          provider: `${NS}-cancel-render`,
          output: {
            languages: ["es"],
            provider: "openai-compatible",
            model: "local-model",
          },
          credentials: {
            openaiCompatible: { apiKey: "test", baseURL: `${url}/v1` },
          },
        },
      );
    },
  );
});

/** One server that takes one request at a time, under two endpoint names. */
function oneAtATimeOn(url: string) {
  const endpoint = { baseURL: `${url}/v1`, maxConcurrent: 1 };
  return { "local-asr": endpoint, "local-b": endpoint };
}

await test("cancel drops a request waiting for an endpoint's concurrency slot: it is never sent", async () => {
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      // The fallback's call waits behind the primary's for the only slot.
      await assertCancelAborts(
        "queued",
        seen,
        { total: 1, held: 1 },
        {
          provider: "local-asr",
          fallback: { provider: "local-b" },
          credentials: { stt: { endpoints: oneAtATimeOn(url) } },
        },
      );
    },
  );
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      const stt = { endpoints: oneAtATimeOn(url) };
      // Handled at once: a failing case closes the server under both calls.
      const first = STTProcessor.transcribe(
        ONE_SECOND_WAV,
        "local-asr",
        {},
        stt,
      ).catch((error: unknown) => error);
      await waitUntil(() => seen.length >= 1, 3000);
      const controller = new AbortController();
      const live = countAbortListeners(controller.signal);
      const reason = new Error("cancelled in the queue");
      const queued = STTProcessor.transcribe(
        ONE_SECOND_WAV,
        "local-b",
        {},
        stt,
        { signal: controller.signal },
      ).catch((error: unknown) => error);
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      assertEqual(seen.length, 1, "the second request is waiting for the slot");
      controller.abort(reason);
      assert(
        (await withinMs(1500, "the queued call", queued, () => undefined)) ===
          reason,
        "the queued call rejects with the reason",
      );
      seen[0]?.answer(200, { text: "the first one" });
      await first;
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      assertEqual(seen.length, 1, "the queued request is never sent");
      assertEqual(live(), 0, "no listener left on the signal");
    },
  );
});

/** A dictation whose correction makes exactly the model call under test. */
async function assertDictationCallAborts(
  what: string,
  text: string,
  options: (url: string) => Omit<LiveRunOptions, "audio" | "streaming">,
): Promise<void> {
  const name = `${NS}-cancel-${what.replaceAll(" ", "-")}`;
  stub(name, fixed(text));
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      await assertCancelAborts(
        what,
        seen,
        { total: 1, held: 1 },
        {
          ...options(url),
          provider: name,
        },
      );
    },
  );
}

const decisionOn = (url: string) => ({
  typesafe: { apiKey: "test", baseURL: url },
});
const textModelOn = (url: string) => ({
  openaiCompatible: { apiKey: "test", baseURL: `${url}/v1` },
});
const TEXT_MODEL = { provider: "openai-compatible", model: "local-model" };

await test("cancel aborts the formatting pass's decision request", async () => {
  await assertDictationCallAborts(
    "format decision",
    "add the new line here period then stop",
    (url) => ({
      correction: {
        rewrite: false,
        format: { target: "notes", ...TEXT_MODEL },
      },
      credentials: decisionOn(url),
    }),
  );
});

await test("cancel aborts the formatting pass's text request", async () => {
  await assertDictationCallAborts(
    "format text",
    "send the report to the team today",
    (url) => ({
      correction: {
        rewrite: false,
        guard: "none",
        format: { target: "notes", ...TEXT_MODEL },
      },
      credentials: textModelOn(url),
    }),
  );
});

await test("cancel aborts the document pass's decision request", async () => {
  await assertDictationCallAborts(
    "document decision",
    "send the report to the team today",
    (url) => ({
      document: { ...TEXT_MODEL },
      credentials: decisionOn(url),
    }),
  );
});

await test("cancel aborts the document pass's text request", async () => {
  await assertDictationCallAborts(
    "document text",
    "send the report to the team today",
    (url) => ({
      document: { ...TEXT_MODEL, gate: false },
      credentials: textModelOn(url),
    }),
  );
});

/**
 * Sends requests for a fixed vendor host to the local server instead, keeping
 * the request's own init (and so its signal): these handlers have no base URL.
 */
async function withRedirectedHost(
  host: RegExp,
  url: string,
  run: () => Promise<void>,
): Promise<void> {
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) =>
    real(String(input).replace(host, url), init);
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
}

await test("cancel aborts the HTTP request of every hosted STT handler", async () => {
  const failures: string[] = [];
  const cases: Array<[string, (url: string) => Record<string, unknown>]> = [
    [
      "whisper",
      (url) => ({ whisper: { apiKey: "test", baseURL: `${url}/v1` } }),
    ],
    [
      "deepgram",
      (url) => ({ deepgram: { apiKey: "test", baseURL: `${url}/v1` } }),
    ],
    [
      "elevenlabs-stt",
      (url) => ({ elevenlabs: { apiKey: "test", baseURL: `${url}/v1` } }),
    ],
    ["google-stt", () => ({ google: { apiKey: "test" } })],
    ["azure-stt", () => ({ azure: { apiKey: "test", region: "eastus" } })],
  ];
  for (const [provider, slice] of cases) {
    await withHoldingServer(
      () => undefined,
      async (url, seen) => {
        await withRedirectedHost(
          /^https:\/\/[a-z.]*(speech\.googleapis\.com|speech\.microsoft\.com)/,
          url,
          async () => {
            try {
              await assertCancelAborts(
                provider,
                seen,
                { total: 1, held: 1 },
                {
                  provider,
                  credentials: { stt: slice(url) },
                },
              );
            } catch (error) {
              failures.push(
                error instanceof Error ? error.message : String(error),
              );
            }
          },
        );
      },
    );
  }
  assertEqual(failures.join("\n"), "", "hosted handlers that did not abort");
});

await test("an uncancelled run with a signal lets the request complete and keeps its words", async () => {
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      const controller = new AbortController();
      const live = countAbortListeners(controller.signal);
      const run = liveRun(
        {
          provider: "local-asr",
          credentials: { stt: { endpoints: endpointsOn(url) } },
        },
        controller,
      );
      await waitUntil(() => seen.length >= 1, 3000);
      assertEqual(seen.length, 1, "the request is in flight");
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      seen[0]?.answer(200, { text: "nothing may lose words" });
      await withinMs(3000, "the run", run.done, () => controller.abort());
      assert(!seen[0]?.dropped, "the request must complete");
      assertEqual(run.error(), undefined, "the run succeeds");
      assert(
        run.events.some(
          (e) => e.type === "final" && e.text === "nothing may lose words",
        ),
        "the final carries the engine's words",
      );
      assertEqual(live(), 0, "no listener left on the caller's signal");
    },
  );
});

await test("a consumer that stops reading, with no abort, leaves the request in flight to finish", async () => {
  for (const withSignal of [false, true]) {
    await withHoldingServer(
      (_request, index) =>
        index === 0 ? { json: deepgramReply("first words") } : undefined,
      async (url, seen) => {
        const controller = new AbortController();
        const live = countAbortListeners(controller.signal);
        const options = {
          audio: (async function* () {
            yield* utteranceFrames(2);
            yield* utteranceFrames(2);
          })(),
          provider: "deepgram",
          streaming: {
            intervalMs: Number.POSITIVE_INFINITY,
            mode: "chunked" as const,
          },
          credentials: {
            stt: { deepgram: { apiKey: "test", baseURL: `${url}/v1` } },
          },
        };
        const stream = withSignal
          ? nl.run({
              kind: "transcribe",
              stream: true,
              signal: controller.signal,
              options,
            })
          : nl.transcribeStream(options);
        const iterator = iterate<unknown>(stream);
        // Read up to the first utterance's text (`run()` starts with an event
        // of its own), then leave with the second utterance's pass held.
        await withinMs(
          3000,
          "the first final",
          (async () => {
            for (;;) {
              const next = await iterator.next();
              if (
                next.done ||
                JSON.stringify(next.value).includes("first words")
              ) {
                return;
              }
            }
          })(),
          () => seen.forEach((r) => r.answer(200, { text: "released" })),
        );
        await waitUntil(() => seen.length >= 2, 3000);
        assertEqual(seen.length, 2, "the second request is in flight");
        const left = iterator.return?.();
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
        assert(!seen[1]?.dropped, "leaving must not abort the request");
        seen[1]?.answer(200, deepgramReply("finished unseen"));
        await withinMs(
          3000,
          "the consumer's return",
          Promise.resolve(left),
          () => undefined,
        );
        assert(!seen[1]?.dropped, "the request completes");
        assertEqual(live(), 0, "no listener left on the caller's signal");
      },
    );
  }
});

await test("a custom STT handler is handed the cancel signal, and one that ignores it behaves as before", async () => {
  const name = `${NS}-cancel-ignores`;
  const controller = new AbortController();
  const live = countAbortListeners(controller.signal);
  const called = deferred();
  const answer = deferred<STTResult>();
  let context: { signal?: AbortSignal } | undefined;
  let calls = 0;
  STTProcessor.registerHandler(name, {
    isConfigured: () => true,
    getSupportedFormats: () => ["wav"],
    transcribe: (_audio, _options, given) => {
      calls += 1;
      context = given;
      called.resolve();
      return answer.promise;
    },
  });
  const run = liveRun(
    { provider: name, fallback: { provider: name } },
    controller,
  );
  const reason = new Error("cancelled");
  await withinMs(3000, "the engine call", called.promise, () =>
    controller.abort(),
  );
  const callsBefore = calls;
  controller.abort(reason);
  await withinMs(1500, "the cancelled run", run.done, () => undefined);
  assert(
    run.error() === reason,
    `ends with the caller's reason, got ${String(run.error())}`,
  );
  answer.resolve(asResult({ text: "late" }));
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  assertEqual(calls, callsBefore, "no call after the cancel");
  assertEqual(live(), 0, "no listener left on the caller's signal");
  assert(
    context?.signal?.aborted === true,
    "the handler was handed the signal",
  );
});

await test("a handler that cancels the run from inside its own call ends the stream with that reason", async () => {
  const name = `${NS}-cancel-inside`;
  const controller = new AbortController();
  const reason = new Error("cancelled from inside");
  stub(name, () => {
    controller.abort(reason);
    throw new Error("engine gave up");
  });
  const run = liveRun({ provider: name }, controller);
  const logged = await loggedDuring(() =>
    withinMs(3000, "the run", run.done, () => undefined),
  );
  assert(run.error() === reason, "ends with the caller's reason");
  assertEqual(logged.length, 0, `no failure logged (${logged.join(" | ")})`);
});

await test("STTProcessor.transcribe with an already aborted signal never calls the handler", async () => {
  const { calls } = stub(`${NS}-cancel-preaborted`, fixed("never"));
  const reason = new Error("cancelled before");
  const outcome = await STTProcessor.transcribe(
    ONE_SECOND_WAV,
    `${NS}-cancel-preaborted`,
    {},
    undefined,
    { signal: AbortSignal.abort(reason) },
  ).catch((error: unknown) => error);
  assert(outcome === reason, "rejects with the reason");
  assertEqual(calls.length, 0, "no engine call");
});

// ---------------------------------------------------------------------------
// The other ways a caller cancels: `abortSignal`, and a non-streamed `run()`.
// ---------------------------------------------------------------------------

/** The `stt.*` spans recorded as failures since the aggregator was reset. */
const failedSttSpans = () =>
  getMetricsAggregator()
    .getSpans()
    .filter((s) => s.name.startsWith("stt.") && s.status === SpanStatus.ERROR)
    .map((s) => s.name)
    .join();

/** How a direct `transcribeStream()` call ended, with no `run()` around it. */
function directRun(
  options: Omit<LiveRunOptions, "audio" | "streaming">,
  seconds: number,
): { done: Promise<void>; error: () => unknown } {
  let failure: unknown;
  const done = (async () => {
    try {
      for await (const _event of nl.transcribeStream({
        audio: (async function* () {
          yield* utteranceFrames(seconds);
        })(),
        streaming: {
          intervalMs: Number.POSITIVE_INFINITY,
          mode: "chunked",
        },
        ...options,
      })) {
        // drain until the stream ends
      }
    } catch (error) {
      failure = error;
    }
  })();
  return { done, error: () => failure };
}

await test("options.abortSignal alone ends the stream with its reason: no retry, no split, no fallback", async () => {
  for (const provider of ["local-asr", "deepgram"]) {
    await withHoldingServer(
      () => undefined,
      async (url, seen) => {
        const controller = new AbortController();
        const live = countAbortListeners(controller.signal);
        const reason = new Error("cancelled by abortSignal");
        getMetricsAggregator().reset();
        const run = directRun(
          {
            provider,
            abortSignal: controller.signal,
            fallback: { provider: "local-b", when: ["error"] },
            routing: { probe: false },
            credentials: {
              stt: {
                endpoints: endpointsOn(url),
                deepgram: { apiKey: "test", baseURL: `${url}/v1` },
              },
            },
          },
          4.5,
        );
        try {
          await waitUntil(() => seen.length >= 1, 3000);
          assertEqual(seen.length, 1, `${provider}: the request is in flight`);
          const logged = await loggedDuring(async () => {
            controller.abort(reason);
            await withinMs(1500, "the stream", run.done, () => undefined);
            await waitUntil(() => seen.every((r) => r.dropped), 1000);
            await new Promise<void>((resolve) => setTimeout(resolve, 200));
          });
          assert(seen[0]?.dropped, `${provider}: the request is closed`);
          assertEqual(seen.length, 1, `${provider}: nothing sent after`);
          assert(
            run.error() === reason,
            `${provider}: ends with the reason, got ${String(run.error())}`,
          );
          assertEqual(logged.length, 0, `no failure (${logged.join(" | ")})`);
          assertEqual(live(), 0, "no listener left on abortSignal");
          assertEqual(failedSttSpans(), "", `${provider}: not a failed span`);
        } finally {
          seen.forEach((r) => r.answer(200, { text: "released" }));
          await run.done;
        }
      },
    );
  }
});

await test("with both run()'s signal and abortSignal, the first to abort gives the reason", async () => {
  for (const first of ["abortSignal", "run"] as const) {
    await withHoldingServer(
      () => undefined,
      async (url, seen) => {
        const signals = {
          run: new AbortController(),
          abortSignal: new AbortController(),
        };
        const liveRunSignal = countAbortListeners(signals.run.signal);
        const liveOptions = countAbortListeners(signals.abortSignal.signal);
        const reason = new Error(`first: ${first}`);
        const run = liveRun(
          {
            provider: "local-asr",
            abortSignal: signals.abortSignal.signal,
            credentials: { stt: { endpoints: endpointsOn(url) } },
          },
          signals.run,
        );
        try {
          await waitUntil(() => seen.length >= 1, 3000);
          signals[first].abort(reason);
          signals[first === "run" ? "abortSignal" : "run"].abort(
            new Error("second"),
          );
          await withinMs(1500, "the run", run.done, () => undefined);
          await waitUntil(() => seen.every((r) => r.dropped), 1000);
          assert(seen[0]?.dropped, "the request is closed");
          assert(
            run.error() === reason,
            `${first} first: got ${String(run.error())}`,
          );
          assertEqual(liveRunSignal(), 0, "no listener on run()'s signal");
          assertEqual(liveOptions(), 0, "no listener on abortSignal");
        } finally {
          seen.forEach((r) => r.answer(200, { text: "released" }));
          await run.done;
        }
      },
    );
  }
});

await test("an already aborted abortSignal sends nothing and rejects with its reason", async () => {
  await withHoldingServer(
    () => ({ json: { text: "never" } }),
    async (url, seen) => {
      const reason = new Error("aborted before the call");
      const run = directRun(
        {
          provider: "local-asr",
          abortSignal: AbortSignal.abort(reason),
          credentials: { stt: { endpoints: endpointsOn(url) } },
        },
        2,
      );
      await withinMs(3000, "the stream", run.done, () => undefined);
      assert(run.error() === reason, `got ${String(run.error())}`);
      assertEqual(seen.length, 0, "no request");
    },
  );
});

await test("an already aborted signal never reaches fetch with a multipart body", async () => {
  // Node's fetch can throw an uncatchable error when handed a FormData body
  // and a signal that has already aborted, which ends the process.
  await withHoldingServer(
    () => ({ json: { text: "never" } }),
    async (url, seen) => {
      const slices = {
        whisper: { apiKey: "test", baseURL: `${url}/v1` },
        elevenlabs: { apiKey: "test", baseURL: `${url}/v1` },
      };
      for (const provider of ["whisper", "elevenlabs-stt"]) {
        const reason = new Error(`aborted before ${provider}`);
        const handler = createSTTHandler(provider, slices);
        const outcomes = [
          await handler
            .transcribe(
              ONE_SECOND_WAV,
              {},
              { signal: AbortSignal.abort(reason) },
            )
            .catch((error: unknown) => error),
        ];
        if (provider === "whisper") {
          outcomes.push(
            await handler
              .transcribe(ONE_SECOND_WAV, {
                abortSignal: AbortSignal.abort(reason),
              })
              .catch((error: unknown) => error),
          );
        }
        assert(
          outcomes.every((o) => o instanceof Error),
          `${provider}: rejects`,
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      assertEqual(seen.length, 0, "no request");
    },
  );
});

/**
 * A non-streamed `run()` transcription, cancelled once its first held request
 * is in flight: that request closes, nothing else is sent and the run ends
 * with the reason.
 */
async function assertBatchCancelAborts(
  what: string,
  url: string,
  seen: HeldRequest[],
  options: Omit<TranscribeOptions, "audio">,
  audio: Buffer,
): Promise<void> {
  const controller = new AbortController();
  const live = countAbortListeners(controller.signal);
  const reason = new Error(`cancelled: ${what}`);
  getMetricsAggregator().reset();
  let failure: unknown;
  const done = (async () => {
    try {
      for await (const out of nl.run({
        kind: "transcribe",
        stream: false,
        signal: controller.signal,
        options: { audio, ...options },
      })) {
        if (out.type === "error") {
          failure = out.error;
        }
      }
    } catch (error) {
      failure = error;
    }
  })();
  try {
    await waitUntil(() => seen.some((r) => !r.answered), 3000);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    const held = seen.filter((r) => !r.answered);
    assertEqual(held.length, 1, `${what}: one request in flight at ${url}`);
    const sent = seen.length;
    const logged = await loggedDuring(async () => {
      controller.abort(reason);
      await withinMs(1500, `${what}: the run`, done, () => undefined);
      await waitUntil(() => held.every((r) => r.dropped), 1000);
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
    });
    assert(held[0]?.dropped, `${what}: the request in flight is closed`);
    assertEqual(seen.length, sent, `${what}: nothing sent after`);
    assert(failure === reason, `${what}: got ${String(failure)}`);
    assertEqual(logged.length, 0, `${what}: ${logged.join(" | ")}`);
    assertEqual(live(), 0, `${what}: no listener left`);
    assertEqual(failedSttSpans(), "", `${what}: not a failed span`);
  } finally {
    controller.abort(reason);
    seen.forEach((r) => r.answer(200, { text: "released" }));
    await done;
  }
}

await test("cancelling a non-streamed run() over utterances sends nothing more and closes what is in flight", async () => {
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      await assertBatchCancelAborts(
        "utterances",
        url,
        seen,
        {
          provider: "local-asr",
          chunking: "utterances",
          streaming: { concurrency: 1 },
          correction: { cleanup: "clean", rewrite: TEXT_MODEL },
          credentials: {
            stt: { endpoints: endpointsOn(url) },
            ...textModelOn(url),
          },
        },
        burstsWav([2, 2, 2]),
      );
    },
  );
});

await test("cancelling a non-streamed run() over a whole file closes the engine request and tries no fallback", async () => {
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      await assertBatchCancelAborts(
        "whole file",
        url,
        seen,
        {
          provider: "local-asr",
          fallback: { provider: "local-b", when: ["error"] },
          credentials: { stt: { endpoints: endpointsOn(url) } },
        },
        ONE_SECOND_WAV,
      );
    },
  );
});

await test("cancelling a non-streamed run() closes the correction request in flight", async () => {
  const name = `${NS}-batch-cancel-rewrite`;
  stub(name, fixed("so um the quick brown fox jumps over"));
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      await assertBatchCancelAborts(
        "batch rewrite",
        url,
        seen,
        {
          provider: name,
          correction: { cleanup: "clean", rewrite: TEXT_MODEL },
          credentials: textModelOn(url),
        },
        ONE_SECOND_WAV,
      );
    },
  );
});

/** A plain `transcribe()` call, with how it ended. */
function batchCall(options: TranscribeOptions): {
  done: Promise<void>;
  text: () => string | undefined;
  error: () => unknown;
} {
  let text: string | undefined;
  let failure: unknown;
  const done = nl.transcribe(options).then(
    (result) => {
      text = result.text;
    },
    (error: unknown) => {
      failure = error;
    },
  );
  return { done, text: () => text, error: () => failure };
}

await test("a whole-file transcribe() cancelled by options.abortSignal closes the request and tries no fallback, for every hosted engine", async () => {
  const failures: string[] = [];
  for (const provider of [
    "local-asr",
    "whisper",
    "deepgram",
    "elevenlabs-stt",
    "google-stt",
    "azure-stt",
  ]) {
    await withHoldingServer(
      () => undefined,
      async (url, seen) => {
        const controller = new AbortController();
        const live = countAbortListeners(controller.signal);
        const reason = new Error(`cancelled: ${provider}`);
        await withRedirectedHost(
          /^https:\/\/[a-z.]*(speech\.googleapis\.com|speech\.microsoft\.com)/,
          url,
          async () => {
            getMetricsAggregator().reset();
            const call = batchCall({
              audio: ONE_SECOND_WAV,
              provider,
              abortSignal: controller.signal,
              fallback: {
                provider: "local-b",
                when: ["error", "empty", "unsure"],
              },
              credentials: {
                stt: {
                  endpoints: endpointsOn(url),
                  whisper: { apiKey: "test", baseURL: `${url}/v1` },
                  deepgram: { apiKey: "test", baseURL: `${url}/v1` },
                  elevenlabs: { apiKey: "test", baseURL: `${url}/v1` },
                  google: { apiKey: "test" },
                  azure: { apiKey: "test", region: "eastus" },
                },
              },
            });
            try {
              await waitUntil(() => seen.length >= 1, 3000);
              assertEqual(seen.length, 1, "the request is in flight");
              const logged = await loggedDuring(async () => {
                controller.abort(reason);
                await withinMs(1500, "the call", call.done, () => undefined);
                await waitUntil(() => seen.every((r) => r.dropped), 1000);
                await new Promise<void>((resolve) => setTimeout(resolve, 200));
              });
              assert(seen[0]?.dropped, "the request is closed");
              assertEqual(seen.length, 1, "the fallback receives no request");
              assert(
                call.error() === reason,
                `rejects with the reason, got ${String(call.error() ?? call.text())}`,
              );
              assertEqual(logged.length, 0, `no failure (${logged.join()})`);
              assertEqual(failedSttSpans(), "", "no failed span");
              assertEqual(live(), 0, "no listener left");
            } catch (error) {
              failures.push(
                `${provider}: ${error instanceof Error ? error.message : String(error)}`,
              );
            } finally {
              seen.forEach((r) => r.answer(200, { text: "released" }));
              await call.done;
            }
          },
        );
      },
    );
  }
  assert(
    failures.length === 0,
    `engines that were not cancelled: ${failures.join("; ")}`,
  );
});

await test("an uncancelled whole-file transcribe() with an abortSignal completes, and its fallback still covers a failure", async () => {
  await withHoldingServer(
    (request) =>
      request.path.startsWith("/a/")
        ? { status: 500, json: { error: { message: "engine down" } } }
        : { json: { text: "from the fallback" } },
    async (url, seen) => {
      const controller = new AbortController();
      const live = countAbortListeners(controller.signal);
      const call = batchCall({
        audio: ONE_SECOND_WAV,
        provider: "local-asr",
        abortSignal: controller.signal,
        fallback: { provider: "local-b", when: ["error"] },
        credentials: { stt: { endpoints: endpointsOn(url) } },
      });
      await withinMs(3000, "the call", call.done, () => controller.abort());
      assertEqual(call.text(), "from the fallback", String(call.error()));
      assertEqual(seen.length, 2, "primary, then fallback");
      assertEqual(live(), 0, "no listener left");
    },
  );
});

await test("a whole-file transcribe() takes the first of both signals, and sends nothing once aborted", async () => {
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      const options = {
        audio: ONE_SECOND_WAV,
        provider: "local-asr",
        fallback: { provider: "local-b", when: ["error" as const] },
        credentials: { stt: { endpoints: endpointsOn(url) } },
      };
      const early = new Error("aborted before the call");
      const before = batchCall({
        ...options,
        abortSignal: AbortSignal.abort(early),
      });
      await withinMs(3000, "the call", before.done, () => undefined);
      assert(before.error() === early, `got ${String(before.error())}`);
      assertEqual(seen.length, 0, "no request");

      // Under run(), abortSignal aborting first gives the reason.
      const run = new AbortController();
      const own = new AbortController();
      const live = countAbortListeners(own.signal);
      const reason = new Error("abortSignal first");
      let failure: unknown;
      const done = (async () => {
        for await (const out of nl.run({
          kind: "transcribe",
          stream: false,
          signal: run.signal,
          options: { ...options, abortSignal: own.signal },
        })) {
          if (out.type === "error") {
            failure = out.error;
          }
        }
      })();
      await waitUntil(() => seen.length >= 1, 3000);
      own.abort(reason);
      await withinMs(1500, "the run", done, () => run.abort());
      await waitUntil(() => seen.every((r) => r.dropped), 1000);
      assert(seen[0]?.dropped, "the request is closed");
      assertEqual(seen.length, 1, "no fallback");
      assert(failure === reason, `got ${String(failure)}`);
      assertEqual(live(), 0, "no listener left");
    },
  );
});

await test("a decision cancelled by its caller is not recorded as a failed span; one that runs past its deadline still is", async () => {
  await withHoldingServer(
    () => undefined,
    async (url, seen) => {
      const decisionSpans = () =>
        getMetricsAggregator()
          .getSpans()
          .filter((s) => s.type === SpanType.MODEL_DECISION);
      const controller = new AbortController();
      for (const [signal, cancel] of [
        [controller.signal, () => controller.abort(new Error("cancelled"))],
        [AbortSignal.timeout(300), () => undefined],
      ] as const) {
        getMetricsAggregator().reset();
        const sent = seen.length;
        const call = nl
          .decide({
            state: { transcript: "deploy the neural link" },
            questions: {
              ready: { type: "boolean", instructions: "Is it ready?" },
            },
            signal,
            credentials: decisionOn(url),
          })
          .catch((error: unknown) => error);
        await waitUntil(() => seen.length > sent, 3000);
        cancel();
        await withinMs(3000, "the decision", call, () => undefined);
        const [span, ...rest] = decisionSpans();
        assertEqual(rest.length, 0, "one span");
        if (signal === controller.signal) {
          assertEqual(span?.status, SpanStatus.WARNING, "cancelled");
          assertEqual(span?.statusMessage, "cancelled");
        } else {
          assertEqual(
            span?.status,
            SpanStatus.ERROR,
            "a deadline is a failure",
          );
        }
      }
    },
  );
});

await test("a consumer that stops reading records the dropped call as release does, not as cancelled", async () => {
  await withHoldingServer(
    (_request, index) =>
      index === 0 ? { json: { text: "first words" } } : undefined,
    async (url, seen) => {
      getMetricsAggregator().reset();
      const iterator = iterate(
        nl.transcribeStream({
          audio: (async function* () {
            yield* utteranceFrames(2);
            yield* utteranceFrames(2);
          })(),
          provider: "local-asr",
          streaming: {
            intervalMs: Number.POSITIVE_INFINITY,
            mode: "chunked",
          },
          credentials: { stt: { endpoints: endpointsOn(url) } },
        }),
      );
      await withinMs(3000, "the first event", iterator.next(), () =>
        seen.forEach((r) => r.answer(200, { text: "released" })),
      );
      await waitUntil(() => seen.length >= 2, 3000);
      assertEqual(seen.length, 2, "the second request is in flight");
      await withinMs(
        3000,
        "the consumer's return",
        Promise.resolve(iterator.return?.()),
        () => undefined,
      );
      const spans = () =>
        getMetricsAggregator()
          .getSpans()
          .filter((s) => s.name === "stt.transcribe");
      await waitUntil(() => spans().length >= 2, 2000);
      assertEqual(
        spans()
          .map((s) => s.status)
          .sort()
          .join(),
        [SpanStatus.OK, SpanStatus.ERROR].sort().join(),
        `statuses (${spans()
          .map((s) => s.statusMessage)
          .join()})`,
      );
    },
  );
});

await test("under run(), the signal that aborts first keeps its reason when the other follows", async () => {
  for (const stream of [false, true]) {
    await withHoldingServer(
      (_request, index) =>
        stream && index < 2 ? { json: { text: "words" } } : undefined,
      async (url, seen) => {
        const run = new AbortController();
        const own = new AbortController();
        const liveRunSignal = countAbortListeners(run.signal);
        const liveOwn = countAbortListeners(own.signal);
        const reason = new Error("abortSignal first");
        const abortBoth = () => {
          own.abort(reason);
          run.abort(new Error("run() second"));
        };
        const common = {
          provider: "local-asr",
          abortSignal: own.signal,
          credentials: { stt: { endpoints: endpointsOn(url) } },
        };
        const events = iterate(
          stream
            ? nl.run({
                kind: "transcribe",
                stream: true,
                signal: run.signal,
                options: {
                  ...common,
                  audio: (async function* () {
                    yield* utteranceFrames(2);
                    yield* utteranceFrames(2);
                    yield* utteranceFrames(2);
                  })(),
                  streaming: {
                    intervalMs: Number.POSITIVE_INFINITY,
                    mode: "chunked",
                  },
                },
              })
            : nl.run({
                kind: "transcribe",
                stream: false,
                signal: run.signal,
                options: { ...common, audio: ONE_SECOND_WAV },
              }),
        );
        let failure: unknown;
        const read = async (): Promise<string | undefined> => {
          const next = await events.next();
          if (next.done) {
            return undefined;
          }
          if (next.value.type === "error") {
            failure = next.value.error;
          }
          return JSON.stringify(next.value);
        };
        const readAll = async () => {
          while ((await read()) !== undefined) {
            // drain
          }
        };
        const release = () =>
          seen.forEach((r) => r.answer(200, { text: "released" }));
        if (stream) {
          // Stop pulling after the first final, so later events queue up
          // ahead of the cancel.
          await withinMs(
            3000,
            "the first final",
            (async () => {
              for (;;) {
                const event = await read();
                if (event === undefined || event.includes('"final"')) {
                  return;
                }
              }
            })(),
            release,
          );
          await waitUntil(() => seen.length >= 3, 3000);
          assertEqual(seen.length, 3, "the third request is in flight");
          abortBoth();
          await withinMs(3000, "the run", readAll(), release);
        } else {
          const done = readAll();
          await waitUntil(() => seen.length >= 1, 3000);
          abortBoth();
          await withinMs(3000, "the run", done, release);
        }
        const label = stream ? "stream" : "non-stream";
        assert(failure === reason, `${label}: got ${String(failure)}`);
        assertEqual(liveRunSignal(), 0, `${label}: run() listener left`);
        assertEqual(liveOwn(), 0, `${label}: abortSignal listener left`);
      },
    );
  }
});

await test("under run(), an abort between the start event and the next read is ordered too", async () => {
  // Which of the two signals abort, in what order, whether before the first
  // read, and whose reason the run must end with.
  const cases = [
    { name: "abortSignal then run()", order: ["own", "run"], wins: "own" },
    { name: "run() then abortSignal", order: ["run", "own"], wins: "run" },
    { name: "only abortSignal", order: ["own"], wins: "own" },
    { name: "only run()", order: ["run"], wins: "run" },
    // Nothing was listening yet, so no order can be told: run()'s is used.
    {
      name: "both before the first read",
      order: ["own", "run"],
      wins: "run",
      early: true,
    },
  ] as const;
  for (const stream of [false, true]) {
    for (const item of cases) {
      await withHoldingServer(
        () => undefined,
        async (url, seen) => {
          const label = `${stream ? "stream" : "non-stream"}, ${item.name}`;
          const controllers = {
            run: new AbortController(),
            own: new AbortController(),
          };
          const reasons = {
            run: new Error("run()"),
            own: new Error("abortSignal"),
          };
          const liveRun = countAbortListeners(controllers.run.signal);
          const liveOwn = countAbortListeners(controllers.own.signal);
          const abort = () =>
            item.order.forEach((who) => controllers[who].abort(reasons[who]));
          const common = {
            provider: "local-asr",
            abortSignal: controllers.own.signal,
            credentials: { stt: { endpoints: endpointsOn(url) } },
          };
          const events = iterate(
            stream
              ? nl.run({
                  kind: "transcribe",
                  stream: true,
                  signal: controllers.run.signal,
                  options: {
                    ...common,
                    audio: (async function* () {
                      yield* utteranceFrames(2);
                    })(),
                    streaming: { mode: "chunked" },
                  },
                })
              : nl.run({
                  kind: "transcribe",
                  stream: false,
                  signal: controllers.run.signal,
                  options: { ...common, audio: ONE_SECOND_WAV },
                }),
          );
          const release = () =>
            seen.forEach((r) => r.answer(200, { text: "released" }));
          if ("early" in item) {
            abort();
          }
          const first = await events.next();
          assertEqual(first.value?.type, "start", `${label}: first event`);
          if (!("early" in item)) {
            abort();
          }
          const next = await withinMs(3000, label, events.next(), release);
          assert(
            next.value?.type === "error" &&
              next.value.error === reasons[item.wins],
            `${label}: got ${String(
              next.value?.type === "error"
                ? next.value.error
                : next.value?.type,
            )}`,
          );
          assert(
            (await events.next()).done === true,
            `${label}: the run is over`,
          );
          assertEqual(seen.length, 0, `${label}: no request is sent`);
          assertEqual(liveRun(), 0, `${label}: run() listener left`);
          assertEqual(liveOwn(), 0, `${label}: abortSignal listener left`);
        },
      );
    }
  }
});

await test("under run(), aborts after a whole-file transcript keep their order", async () => {
  for (const order of [["own", "run"], ["own"]] as const) {
    await withHoldingServer(
      () => ({ json: { text: "words" } }),
      async (url) => {
        const controllers = {
          run: new AbortController(),
          own: new AbortController(),
        };
        const reason = new Error("abortSignal first");
        const events = iterate(
          nl.run({
            kind: "transcribe",
            stream: false,
            signal: controllers.run.signal,
            options: {
              provider: "local-asr",
              audio: ONE_SECOND_WAV,
              abortSignal: controllers.own.signal,
              credentials: { stt: { endpoints: endpointsOn(url) } },
            },
          }),
        );
        await events.next();
        assertEqual((await events.next()).value?.type, "transcript", "text");
        order.forEach((who) =>
          controllers[who].abort(
            who === "own" ? reason : new Error("run() second"),
          ),
        );
        const last = (await events.next()).value;
        if (order.length === 2) {
          assert(
            last?.type === "error" && last.error === reason,
            `got ${String(last?.type === "error" ? last.error : last?.type)}`,
          );
        } else {
          // The work was done, and run()'s signal never aborted.
          assertEqual(last?.type, "finish", "the run still finishes");
        }
      },
    );
  }
});

await test("a run() closed at its start event leaves no abort listener", async () => {
  const run = new AbortController();
  const own = new AbortController();
  const liveRun = countAbortListeners(run.signal);
  const liveOwn = countAbortListeners(own.signal);
  const events = iterate(
    nl.run({
      kind: "transcribe",
      stream: false,
      signal: run.signal,
      options: {
        provider: "local-asr",
        audio: ONE_SECOND_WAV,
        abortSignal: own.signal,
      },
    }),
  );
  await events.next();
  await events.return?.(undefined);
  assertEqual(liveRun(), 0, "run() listener left");
  assertEqual(liveOwn(), 0, "abortSignal listener left");
});

await test("a run() request with no options ends with an error event", async () => {
  const seen: string[] = [];
  for await (const event of nl.run({
    kind: "transcribe",
    options: undefined as unknown as { audio: Buffer },
  })) {
    seen.push(event.type);
  }
  assertEqual(seen.join(), "error", "events");
});

await test("a Whistle call cancelled while its worker starts never hands it the audio", async () => {
  if (!WHISTLE_FILES_PRESENT) {
    throw new Skip("Whistle's files are not on this machine");
  }
  const controller = new AbortController();
  const reason = new Error("cancelled while the worker started");
  const proto = Worker.prototype;
  const { on, postMessage, unref } = proto;
  const posted: string[] = [];
  let unrefs = 0;
  // start() subscribes to the new worker before it can report ready.
  proto.on = function (this: Worker, event: string, listener: never) {
    if (event === "message") {
      controller.abort(reason);
    }
    return on.call(this, event, listener);
  } as typeof proto.on;
  proto.postMessage = function (
    this: Worker,
    ...args: Parameters<typeof postMessage>
  ) {
    posted.push(String((args[0] as { op?: unknown }).op));
    return postMessage.apply(this, args);
  };
  proto.unref = function (this: Worker) {
    unrefs += 1;
    return unref.call(this);
  };
  const handler = new WhistleSTT({ modelDir: REAL_WHISTLE_DIR });
  try {
    const outcome = await handler
      .transcribe(ONE_SECOND_WAV, {}, { signal: controller.signal })
      .catch((error: unknown) => error);
    assert(controller.signal.aborted, "the worker was started");
    assertEqual(posted.join(), "", "nothing is handed to the worker");
    assert(outcome === reason, `got ${String(outcome)}`);
    assert(unrefs > 0, "an idle worker must not keep the process alive");
    await handler.transcribe(ONE_SECOND_WAV, {});
    assertEqual(posted.join(), "transcribe", "the engine still serves");
  } finally {
    proto.on = on;
    proto.postMessage = postMessage;
    proto.unref = unref;
    await handler.dispose();
  }
});

await test("a cancelled STTProcessor call is not recorded as a failed span", async () => {
  const name = `${NS}-cancel-span`;
  const failOnAbort = (signal: AbortSignal | undefined) =>
    new Promise<STTResult>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("dropped")), {
        once: true,
      });
    });
  STTProcessor.registerHandler(name, {
    isConfigured: () => true,
    getSupportedFormats: () => ["wav"],
    transcribe: (_audio, options, context) =>
      failOnAbort(context?.signal ?? options.abortSignal),
  });
  for (const via of ["context", "abortSignal"]) {
    getMetricsAggregator().reset();
    const controller = new AbortController();
    const call = STTProcessor.transcribe(
      ONE_SECOND_WAV,
      name,
      via === "abortSignal" ? { abortSignal: controller.signal } : {},
      undefined,
      via === "context" ? { signal: controller.signal } : undefined,
    ).catch(() => undefined);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    controller.abort(new Error("cancelled"));
    await withinMs(1500, "the call", call, () => undefined);
    const spans = getMetricsAggregator().getSpans();
    assertEqual(spans.length, 1, `${via}: one span`);
    assert(spans[0]?.status !== SpanStatus.ERROR, `${via}: not an error`);
    assertEqual(spans[0]?.statusMessage, "cancelled", via);
  }
});

await test("a Whistle call cancelled while its engine loads never decodes", async () => {
  const proto = WhistleSTT.prototype as unknown as Record<string, unknown>;
  const { getEngine, isConfigured } = proto;
  const controller = new AbortController();
  const reason = new Error("cancelled while loading");
  let decodes = 0;
  proto.isConfigured = () => true;
  proto.getEngine = async () => {
    controller.abort(reason);
    return {
      transcribe: async () => {
        decodes += 1;
        return { text: "", words: [] };
      },
      dispose: async () => undefined,
    };
  };
  try {
    const outcome = await new WhistleSTT()
      .transcribe(ONE_SECOND_WAV, {}, { signal: controller.signal })
      .catch((error: unknown) => error);
    assertEqual(decodes, 0, "no decode after the cancel");
    assert(outcome === reason, "rejects with the reason");
  } finally {
    proto.getEngine = getEngine;
    proto.isConfigured = isConfigured;
  }
});

// ---------------------------------------------------------------------------
// Speech features asked for by option: preferences weighed by the server, one
// text call for rewrite and formatting, a named decision provider, the
// sentence pass. One loopback server is the engine, the text model and the
// decision model.
// ---------------------------------------------------------------------------

type FeatureChat = {
  model: string;
  user: string;
  system: string;
  maxTokens: number;
};
const feature = {
  forms: [] as string[],
  chats: [] as FeatureChat[],
  decisions: [] as Array<Record<string, unknown>>,
  /** How long the engine takes to answer. */
  engineMs: 0,
  engine: (): Record<string, unknown> => ({ text: "ok", language: "en" }),
  chat: (_request: FeatureChat): string => "",
  /** The pick of every choice question, by its options. */
  pick: (options: string[]): string => options[0],
};
const featureServer = createHttpServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const send = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const raw = Buffer.concat(chunks);
    if (req.url?.includes("/audio/transcriptions")) {
      feature.forms.push(raw.toString("latin1"));
      setTimeout(() => send(feature.engine()), feature.engineMs);
      return;
    }
    const body = JSON.parse(raw.toString("utf8") || "{}") as {
      model?: string;
      messages?: Array<{ role?: string; content?: unknown }>;
      questions?: Record<string, { criteria?: Record<string, string> }>;
      max_tokens?: number;
      max_completion_tokens?: number;
    };
    if (req.url?.endsWith("/predict")) {
      feature.decisions.push(body);
      send({
        model: "stand-in-decider",
        answers: Object.fromEntries(
          Object.entries(body.questions ?? {}).map(([name, q]) => {
            const options = Object.keys(q.criteria ?? {});
            const choice = feature.pick(options);
            return [
              name,
              {
                type: "choice",
                choice,
                probabilities: Object.fromEntries(
                  options.map((o) => [o, o === choice ? 0.97 : 0.01]),
                ),
              },
            ];
          }),
        ),
        usage: { input_tokens: 21, output_tokens: 1 },
      });
      return;
    }
    const said = (user: boolean): string =>
      (body.messages ?? [])
        .filter((m) => (m.role === "user") === user)
        .map((m) =>
          typeof m.content === "string" ? m.content : JSON.stringify(m.content),
        )
        .join("\n");
    const request = {
      model: body.model ?? "",
      user: said(true),
      system: said(false),
      maxTokens: body.max_tokens ?? body.max_completion_tokens ?? 0,
    };
    feature.chats.push(request);
    send({
      id: "stand-in",
      object: "chat.completion",
      created: 1,
      model: request.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: feature.chat(request) },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
    });
  });
});
await new Promise<void>((done) => featureServer.listen(0, "127.0.0.1", done));
const FEATURE_URL = `http://127.0.0.1:${(featureServer.address() as AddressInfo).port}`;
const FEATURE_TEXT = {
  openai: { apiKey: "sk-stand-in", baseURL: `${FEATURE_URL}/v1` },
};
const FEATURE_DECIDER = {
  laya: { apiKey: "stand-in", baseURL: FEATURE_URL },
};
const FORMAT_MODEL = { provider: "openai", model: "format-model" };
const REWRITE_MODEL = { provider: "openai", model: "rewrite-model" };
const formField = (form: string, key: string): string | undefined =>
  form.match(new RegExp(`name="${key}"\\r\\n\\r\\n([^\\r]*)`, "u"))?.[1];

await test("preferences sent to a server that weighs them: no guessed prior, no second weighing, and history and candidates go with them", async () => {
  feature.engine = () => ({
    text: "namaste",
    language: "hi",
    language_source: "preferred",
    language_scores: [
      { language: "hi", score: 0.5 },
      { language: "en", score: 0.45 },
    ],
  });
  const credentials = {
    stt: {
      endpoints: {
        weighs: {
          baseURL: `${FEATURE_URL}/v1`,
          languagePreferences: true,
          priorLanguageForm: "auto-{lang}",
        },
        prior: {
          baseURL: `${FEATURE_URL}/v1`,
          priorLanguageForm: "auto-{lang}",
        },
      },
    },
  };
  const nl = new NeuroLink();
  const request = {
    audio: ONE_SECOND_WAV,
    credentials,
    languagePreferences: { en: 1, hi: 0.5 },
    languageHistory: "hi",
    languageCandidates: ["en", "hi", "hi", "not a code"],
  };
  feature.forms.length = 0;
  const weighed = await nl.transcribe({ ...request, provider: "weighs" });
  const guessed = await nl.transcribe({ ...request, provider: "prior" });
  const pinned = { ...request, provider: "weighs", language: "en" };
  await nl.transcribe(pinned);
  assertEqual(feature.forms.length, 3, "each call must reach the engine once");
  const [own, other, fixedLanguage] = feature.forms;
  assertEqual(formField(own, "preferences"), "en:1,hi:0.5");
  assertEqual(formField(own, "language"), undefined, "no guessed prior");
  assertEqual(formField(own, "history"), "hi");
  assertEqual(formField(own, "candidates"), "en,hi");
  assertEqual(weighed.language, "hi", "the server's own choice must stand");
  assertEqual(
    formField(other, "language"),
    "auto-en",
    "an endpoint that only takes a prior still gets one",
  );
  assertEqual(formField(other, "history"), undefined);
  assertEqual(formField(other, "candidates"), undefined);
  assertEqual(guessed.language, "en", "unsent preferences are weighed here");
  assertEqual(formField(fixedLanguage, "history"), undefined);
  assertEqual(formField(fixedLanguage, "candidates"), undefined);
});

await test("correction.decideWith names the decision model, and stt:decision says what each decision used", async () => {
  stub(`${NS}-decide-with`, fixed("please ask jasper today"));
  feature.decisions.length = 0;
  feature.pick = (options) =>
    options.includes("literal") ? "literal" : options[0];
  const nl = new NeuroLink();
  const seen: unknown[] = [];
  nl.getEventEmitter().on("stt:decision", (event: unknown) => {
    seen.push(event);
    throw new Error("a listener's own failure");
  });
  const request = {
    audio: ONE_SECOND_WAV,
    provider: `${NS}-decide-with`,
    dictionary: [{ term: "Jaspr", heardAs: ["jasper"] }],
    credentials: FEATURE_DECIDER,
  };
  const result = await nl.transcribe({
    ...request,
    correction: {
      rewrite: false,
      decideWith: { provider: "laya", model: "multilingual" },
    },
  });
  assertEqual(feature.decisions.length, 1, "one decision request");
  assertEqual(feature.decisions[0].model, "multilingual");
  assertEqual(
    result.text,
    "please ask jasper today",
    "the answer must be used even when a listener throws",
  );
  assertEqual(seen.length, 1, "one event per decision");
  const event = seen[0] as {
    provider?: string;
    usage?: Record<string, unknown>;
  };
  assertEqual(event.provider, "laya");
  assert(
    Object.values(event.usage ?? {}).includes(21),
    "the event must carry the decision's usage",
  );
  assert(
    !JSON.stringify(event).includes("jasper"),
    "the event must not carry the transcript",
  );
  await nl.transcribe({ ...request, correction: { rewrite: false } });
  assert(
    feature.decisions[1].model !== "multilingual",
    "without decideWith the default model must be asked",
  );
});

await test("format.replacesRewrite: one text call does both, the rewrite runs when that call is refused, and it is off by default", async () => {
  const heard = "um so i think we should uh ship the parser on friday";
  stub(`${NS}-one-call`, fixed(heard, { language: "en" }));
  const nl = new NeuroLink();
  const run = (replacesRewrite?: boolean) => {
    feature.chats.length = 0;
    return nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-one-call`,
      credentials: FEATURE_TEXT,
      correction: {
        cleanup: "clean",
        rewrite: REWRITE_MODEL,
        format: {
          target: "chat",
          ...FORMAT_MODEL,
          ...(replacesRewrite === undefined ? {} : { replacesRewrite }),
        },
      },
    });
  };
  const models = () => feature.chats.map((c) => c.model).join(",");
  const clean = "So I think we should ship the parser on Friday.";
  feature.chat = () => clean;
  const folded = await run(true);
  assertEqual(models(), "format-model", "one text call, the formatting one");
  assertEqual(folded.text, folded.formatted?.text, "text is the pass's text");
  assert(folded.text.startsWith("So I think"), "the pass's text must be used");

  feature.chat = ({ model }) => (model === "format-model" ? "No." : clean);
  const refused = await run(true);
  assert(
    models().startsWith("format-model") && models().endsWith("rewrite-model"),
    "a refused pass must be followed by the rewrite",
  );
  assert(
    refused.text.startsWith("So I think"),
    "the rewrite's text must be used, never the raw words",
  );
  assertEqual(refused.passes?.[0]?.status, "error", "the refusal is reported");

  feature.chat = () => clean;
  await run();
  assert(
    models().includes("rewrite-model"),
    "without the option the rewrite keeps its own call",
  );
});

await test("format.replacesRewrite: a text the decision model calls ready makes no text call", async () => {
  stub(
    `${NS}-ready`,
    fixed("We should ship the parser on Friday.", { language: "en" }),
  );
  feature.chats.length = 0;
  feature.pick = (options) =>
    options.includes("ready") ? "ready" : options[0];
  const nl = new NeuroLink();
  let decisions = 0;
  nl.getEventEmitter().on("stt:decision", () => {
    decisions += 1;
  });
  const result = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-ready`,
    credentials: { ...FEATURE_TEXT, ...FEATURE_DECIDER },
    correction: {
      rewrite: REWRITE_MODEL,
      format: { target: "chat", ...FORMAT_MODEL, replacesRewrite: true },
    },
  });
  assert(decisions > 0, "the gate must have been asked");
  assertEqual(feature.chats.length, 0, "a ready text needs no text call");
  assert(result.text.includes("ship the parser"), "the text must stand");
});

await test("correction.strictMeaning: a number nobody said and words in another order are refused, a number said in words is kept", async () => {
  stub(`${NS}-numbers`, fixed("please take ten milligrams twice every day"));
  const nl = new NeuroLink();
  const run = async (written: string, strictMeaning: boolean) => {
    feature.chat = () => written;
    const result = await nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-numbers`,
      credentials: FEATURE_TEXT,
      correction: {
        rewrite: false,
        strictMeaning,
        format: { target: "chat", ...FORMAT_MODEL },
      },
    });
    return result.formatted?.text ?? "";
  };
  const wrong = "Please take 100 milligrams twice every day.";
  const right = "Please take 10 milligrams twice every day.";
  assert(
    (await run(wrong, false)).includes("100"),
    "precondition: the checks that always run do not see this one",
  );
  assert(!(await run(wrong, true)).includes("100"), "it must be refused");
  assert((await run(right, true)).includes("10 "), "the said number is kept");
  stub(`${NS}-numbers`, fixed("send the invoice to alice from bob today"));
  const swapped = "Send the invoice to Bob from Alice today.";
  assert(
    (await run(swapped, false)).includes("to Bob"),
    "precondition: the checks that always run do not see the swap",
  );
  assert(!(await run(swapped, true)).includes("to Bob"), "it must be refused");
  const refused: Array<[said: string, written: string]> = [
    ["send five thousand rupees today", "Send 5 rupees today."],
    [
      "alice pays bob and bob thanks alice",
      "Bob pays Alice and Alice thanks Bob.",
    ],
  ];
  for (const [i, [said, written]] of refused.entries()) {
    stub(`${NS}-numbers`, fixed(said));
    assertEqual(await run(written, false), written, `precondition ${i}`);
    assert((await run(written, true)) !== written, `${i} must be refused`);
  }
  stub(`${NS}-numbers`, fixed("send five thousand rupees today"));
  const amount = "Send 5,000 rupees today.";
  assertEqual(await run(amount, true), amount, "the whole amount is kept");
});

await test("correction.strictMeaning: a call's line keeps its text when its correction changes a number or a negation", async () => {
  const lines: Array<[said: string, written: string, kept: boolean]> = [
    [
      "we will not ship to pria on friday",
      "We will ship to Priya on Friday.",
      true,
    ],
    ["the bill is five thousand rupees", "The bill is 50000 rupees.", true],
    ["the bill is 5000 rupees today", "The bill is 500 rupees today.", true],
    ["we need fifteen people for this", "We need fifty people for this.", true],
    ["i do not know pria that well", "I don't know Priya that well.", false],
    [
      "it costs five thousand two hundred rupees for the whole team this month",
      "It costs 5,200 rupees for the whole team this month.",
      false,
    ],
    ["हम कल नहीं आएंगे", "Hum kal nahi aayenge.", false],
    // Whole values: decimals, signs, any script's digits, and never rounded.
    ["the ratio is 1.5 today", "The ratio is 5.1 today.", true],
    ["it is -5 degrees outside", "It is 5 degrees outside.", true],
    ["take room \u0661 upstairs", "Take room \u0662 upstairs.", true],
    ["id 9007199254740992 failed", "ID 9007199254740993 failed.", true],
    ["move it from 5 to 10", "Move it from 10 to 5.", true],
    [
      "add one point five litres of water to the big tank",
      "Add 1.5 litres of water to the big tank.",
      false,
    ],
    ["meet me at five thirty", "Meet me at 5:30.", false],
    // A word every object has as a property is not a number.
    ["open the konstruktor file", "Open the constructor file.", false],
  ];
  stub(
    `${NS}-call`,
    fixed(lines.map(([said]) => said).join(" "), {
      segments: lines.map(([text], i) => ({
        text,
        start: i,
        end: i + 1,
        isFinal: true,
        speaker: `speaker_${i % 2}`,
      })),
    }),
  );
  feature.chat = () =>
    lines.map(([, written], i) => `${i + 1}. ${written}`).join("\n");
  const run = async (strictMeaning: boolean) => {
    const result = await new NeuroLink().transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-call`,
      credentials: FEATURE_TEXT,
      correction: {
        rewrite: { ...REWRITE_MODEL, mode: "always" },
        strictMeaning,
      },
    });
    return {
      texts: (result.segments ?? []).map((segment) => segment.text),
      steps: result.steps,
    };
  };
  const loose = await run(false);
  assert(
    loose.texts.every((text, i) => text === lines[i][1]),
    "precondition: without it every correction is taken",
  );
  const strict = await run(true);
  lines.forEach(([said, written, kept], i) =>
    assertEqual(strict.texts[i], kept ? said : written, `line ${i + 1}`),
  );
  assert(
    strict.steps.some((step) => step.startsWith("9 line(s) changed")),
    "the steps must say how many were refused",
  );
});

await test("correction.strictMeaning: a long count said aloud is checked without holding up the process", async () => {
  // Not a repeated phrase, which would be taken for an engine's loop.
  const words = ["one", "two", "three", "four", "six", "seven", "nine"];
  const said = Array.from(
    { length: 400 },
    (_, i) => words[(i * i + Math.floor(i / 7)) % words.length],
  ).join(" ");
  const written = `${said}.`;
  stub(
    `${NS}-count`,
    fixed(said, {
      segments: [said, "that is all"].map((text, i) => ({
        text,
        start: i,
        end: i + 1,
        isFinal: true,
        speaker: `speaker_${i}`,
      })),
    }),
  );
  feature.chat = () => `1. ${written}\n2. That is all.`;
  const started = performance.now();
  const result = await new NeuroLink().transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-count`,
    credentials: FEATURE_TEXT,
    correction: {
      rewrite: { ...REWRITE_MODEL, mode: "always" },
      strictMeaning: true,
    },
  });
  const spent = performance.now() - started;
  assertEqual(result.segments?.[0]?.text, written, "the corrected line");
  assert(spent < 2000, "checking 400 number words took over two seconds");
});

await test("streaming.sentencePass: the dictation is read again as one clip, its seconds are announced, and the sentences are the document", async () => {
  const pieces = ["please send the", "report to alice today"];
  const whole = "please send the report to alice today";
  const engine = stub(`${NS}-sentence`, ({ audio }, i) => ({
    text: (audio.length - 44) / 32000 > 4 ? whole : (pieces[i] ?? "again"),
    language: "en",
  }));
  feature.chat = () => "Please send the report to Alice today.";
  const nl = new NeuroLink();
  const pcm = burstsWav([2, 2]).subarray(44);
  const run = async (on: boolean) => {
    engine.calls.length = 0;
    feature.chats.length = 0;
    const events: TranscribeStreamEvent[] = [];
    for await (const event of nl.transcribeStream({
      audio: (async function* () {
        for (let at = 0; at < pcm.length; at += 3200) {
          yield pcm.subarray(at, at + 3200);
          await new Promise<void>((next) => setImmediate(next));
        }
      })(),
      provider: `${NS}-sentence`,
      credentials: FEATURE_TEXT,
      correction: {
        rewrite: REWRITE_MODEL,
        format: { target: "chat", ...FORMAT_MODEL, replacesRewrite: true },
      },
      streaming: {
        intervalMs: 60_000,
        ...(on ? { sentencePass: { enabled: true, whole: true } } : {}),
      },
    })) {
      events.push(event);
    }
    return events;
  };
  const events = await run(true);
  const rereads = events.filter((e) => e.type === "reread");
  assertEqual(rereads.length, 1, "one clip is sent again");
  const [reread] = rereads;
  assert(reread.type === "reread", "a reread event");
  assertEqual(reread.pass, "whole");
  assertEqual(reread.utterances.length, 2);
  assertEqual(reread.engine, `${NS}-sentence`);
  const sent =
    (engine.calls[engine.calls.length - 1].audio.length - 44) / 32000;
  assert(
    Math.abs(reread.seconds - sent) < 0.001,
    "the event must carry the seconds the engine was sent",
  );
  const documents = events.filter((e) => e.type === "document");
  assertEqual(documents.length, 1, "one document");
  assertEqual(events[events.length - 1].type, "document", "sent last");
  const [doc] = documents;
  assert(doc.type === "document", "a document event");
  assertEqual(doc.text, "Please send the report to Alice today.");
  assertEqual(doc.report.calls, 1, "the sentence's one text call");
  assertEqual(feature.chats.length, 1, "no call per piece, none for the whole");
  assertEqual(events.filter((e) => e.type === "corrected").length, 2);

  const off = await run(false);
  assert(
    off.every((e) => e.type !== "reread" && e.type !== "document"),
    "without the option nothing is read again and no document is sent",
  );
});

await test("document.minUtterances: one utterance already written by meaning ends without a document; formatting by rule, two utterances, or no option keep it", async () => {
  stub(
    `${NS}-one-piece`,
    fixed("send the report to alice", { language: "en" }),
  );
  feature.chat = () => "Send the report to Alice.";
  const nl = new NeuroLink();
  const run = async (
    bursts: number[],
    minUtterances: number | undefined,
    smart: boolean,
  ) => {
    feature.chats.length = 0;
    const pcm = burstsWav(bursts).subarray(44);
    const events: TranscribeStreamEvent[] = [];
    for await (const event of nl.transcribeStream({
      audio: (async function* () {
        for (let at = 0; at < pcm.length; at += 3200) {
          yield pcm.subarray(at, at + 3200);
          await new Promise<void>((next) => setImmediate(next));
        }
      })(),
      provider: `${NS}-one-piece`,
      credentials: FEATURE_TEXT,
      correction: {
        rewrite: false,
        format: { target: "chat", ...FORMAT_MODEL, smart },
      },
      document: {
        ...FORMAT_MODEL,
        gate: false,
        ...(minUtterances === undefined ? {} : { minUtterances }),
      },
      streaming: { intervalMs: 60_000 },
    })) {
      events.push(event);
    }
    return {
      documents: events.filter((e) => e.type === "document").length,
      corrected: events.filter((e) => e.type === "corrected").length,
      calls: feature.chats.length,
    };
  };
  const skipped = await run([2], 2, true);
  assertEqual(skipped.corrected, 1, "precondition: one utterance was written");
  assertEqual(skipped.documents, 0, "no document event");
  assertEqual(skipped.calls, 1, "only the utterance's own call");
  const byRule = await run([2], 2, false);
  assertEqual(byRule.documents, 1, "nothing has read it by meaning yet");
  assertEqual(byRule.calls, 1, "the document's call");
  assertEqual((await run([2, 2], 2, true)).documents, 1, "two are re-read");
  // The utterance's own pass is refused, so only a rule has written it.
  let asked = 0;
  feature.chat = () =>
    asked++ === 0 ? "How can I help you?" : "Send the report to Alice.";
  const failed = await run([2], 2, true);
  assertEqual(failed.documents, 1, "a failed pass does not count as written");
  assertEqual(failed.calls, 2);
  feature.chat = () => "Send the report to Alice.";
  const plain = await run([2], undefined, true);
  assertEqual(plain.documents, 1, "without the option the pass always runs");
  assertEqual(plain.calls, 2);
});

await test("skipDigitalSilence: audio that is all zeros is answered without a request; one real sample, or no option, sends it", async () => {
  feature.engine = () => ({ text: "heard", language: "en" });
  const nl = new NeuroLink();
  const send = async (audio: Buffer, skipDigitalSilence?: boolean) => {
    feature.forms.length = 0;
    const result = await nl.transcribe({
      audio,
      provider: "quiet",
      credentials: {
        stt: {
          endpoints: {
            quiet: {
              baseURL: `${FEATURE_URL}/v1`,
              ...(skipDigitalSilence ? { skipDigitalSilence } : {}),
            },
          },
        },
      },
    });
    return { text: result.text, requests: feature.forms.length };
  };
  const skipped = await send(ONE_SECOND_WAV, true);
  assertEqual(skipped.requests, 0, "silence must not be sent");
  assertEqual(skipped.text, "");
  const quiet = new Float32Array(16000);
  quiet[8000] = 1 / 32767;
  const real = await send(wavOf(quiet), true);
  assertEqual(real.requests, 1, "the faintest real sample is sent");
  assertEqual(real.text, "heard");
  assertEqual((await send(ONE_SECOND_WAV)).requests, 1, "off by default");
});

await test("timeoutExcludesQueue: waiting behind another request does not time a call out, an abort still leaves the queue, and by default the wait counts", async () => {
  feature.engine = () => ({ text: "heard", language: "en" });
  feature.engineMs = 700;
  const nl = new NeuroLink();
  // One base URL per run: the concurrency limit is kept per server.
  const call = (
    path: string,
    timeoutExcludesQueue: boolean,
    abortSignal?: AbortSignal,
  ) =>
    nl
      .transcribe({
        audio: ONE_SECOND_WAV,
        provider: "single",
        ...(abortSignal ? { abortSignal } : {}),
        credentials: {
          stt: {
            endpoints: {
              single: {
                baseURL: `${FEATURE_URL}/${path}/v1`,
                timeoutMs: 1000,
                maxConcurrent: 1,
                timeoutExcludesQueue,
              },
            },
          },
        },
      })
      .then(
        () => "answered",
        () => "failed",
      );
  try {
    feature.forms.length = 0;
    const controller = new AbortController();
    const waiting = [call("own", true), call("own", true)];
    const dropped = call("own", true, controller.signal);
    setTimeout(() => controller.abort(), 100);
    assertEqual((await Promise.all(waiting)).join(","), "answered,answered");
    assertEqual(await dropped, "failed", "an aborted call must not wait");
    assertEqual(feature.forms.length, 2, "nor reach the engine");
    const counted = await Promise.all([call("all", false), call("all", false)]);
    assertEqual(counted.join(","), "answered,failed", "by default it counts");
    feature.engineMs = 1500;
    assertEqual(
      await call("slow", true),
      "failed",
      "the engine itself is still timed",
    );
  } finally {
    feature.engineMs = 0;
  }
});

await test("format.replacesRewrite: after a refused pass each block is rewritten with its spoken commands applied, keeping symbols and a closing question mark", async () => {
  const nl = new NeuroLink();
  const run = async (
    heard: string,
    target: "chat" | "terminal",
    rewritten: (user: string) => string,
  ) => {
    stub(`${NS}-blocks`, fixed(heard, { language: "en" }));
    feature.chats.length = 0;
    feature.chat = ({ model, user }) =>
      model === "format-model" ? "No." : rewritten(user);
    const result = await nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-blocks`,
      credentials: FEATURE_TEXT,
      correction: {
        cleanup: "clean",
        rewrite: REWRITE_MODEL,
        format: { target, ...FORMAT_MODEL, replacesRewrite: true },
      },
    });
    const rewrites = feature.chats.filter((c) => c.model === "rewrite-model");
    assert(rewrites.length > 0, "precondition: the rewrite ran after all");
    assertEqual(result.text, result.formatted?.text, "text is what is typed");
    return { text: result.text, rewrites };
  };
  const list = await run(
    "um please buy some milk new line um call mom tomorrow morning",
    "chat",
    (user) =>
      user.includes("milk")
        ? "Please buy some milk."
        : "Call mom tomorrow morning.",
  );
  assertEqual(list.rewrites.length, 2, "one rewrite per block");
  assert(
    list.rewrites.every((c) => !c.user.includes("new line")),
    "the spoken command must not reach the rewrite",
  );
  assertEqual(list.text.split("\n").length, 2, "the break must stand");
  const command = await run(
    "git push dash dash force origin main",
    "terminal",
    () => "git push force origin main",
  );
  assert(command.text.includes("--force"), "a spoken symbol must not be lost");
  const question = await run(
    "um so the report is really due today?",
    "chat",
    () => "So the report is really due today.",
  );
  assert(question.text.endsWith("today?"), "a question must stay one");
});

/** One dictation through `correction`, with every text call it made. */
async function dictate(
  heard: string,
  correction: NonNullable<TranscribeOptions["correction"]>,
  extra: Partial<TranscribeOptions> = {},
  language = "en",
) {
  stub(`${NS}-dictate`, fixed(heard, { language }));
  feature.chats.length = 0;
  feature.decisions.length = 0;
  const result = await new NeuroLink().transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-dictate`,
    credentials: FEATURE_TEXT,
    correction,
    ...extra,
  });
  return {
    result,
    typed: result.formatted?.text ?? "",
    rewrites: feature.chats.filter((c) => c.model === "rewrite-model"),
    formats: feature.chats.filter((c) => c.model === "format-model"),
  };
}
const DICTATION = { profile: "dictation" as const };

await test("correction.profile dictation: the rewrite is told the destination and context, has room to think, and may not replace what was said", async () => {
  const heard = "the parser fails on empty input so please check it today";
  const run = (
    profile: { profile?: "dictation" },
    target: "chat" | "terminal",
    answer: string,
  ) => {
    feature.chat = () => answer;
    return dictate(heard, {
      ...profile,
      cleanup: "clean",
      context: "Asha talks about release planning.",
      rewrite: REWRITE_MODEL,
      format: { target, app: "Relay", smart: false },
    });
  };
  const kept = "The parser fails on empty input, so please check it today.";
  const own = await run(DICTATION, "chat", kept);
  const plain = await run({}, "chat", kept);
  assertEqual(own.rewrites.length, 1);
  assertEqual(plain.rewrites.length, 1);
  assert(own.rewrites[0].system.includes("Relay (chat)"), "the destination");
  assert(own.rewrites[0].system.includes("release planning"), "the context");
  assert(!plain.rewrites[0].system.includes("Relay"), "off by default");
  assert(
    !plain.rewrites[0].system.includes("release planning"),
    "nor the context",
  );
  assertEqual(own.rewrites[0].maxTokens - plain.rewrites[0].maxTokens, 1024);

  const noMarks = "Do not add or change punctuation";
  assert(
    own.rewrites[0].system.includes("Add natural punctuation"),
    "punctuation is asked for",
  );
  const shell = await run(DICTATION, "terminal", kept);
  assert(shell.rewrites[0].system.includes(noMarks), "none for a terminal");
  const release = await run({}, "terminal", kept);
  assert(!release.rewrites[0].system.includes(noMarks), "off by default");

  const answered = "What software engineering task can I help you with now?";
  assert(
    !(await run(DICTATION, "chat", answered)).result.text.includes("task can"),
    "an answer to the speaker must be refused",
  );
  assert(
    (await run({}, "chat", answered)).result.text.includes("task can"),
    "precondition: the checks that always run do not see it",
  );
});

await test("correction.profile dictation: the decision model hears where a dictionary term comes from", async () => {
  feature.pick = (options) => options[0];
  const ask = async (profile: { profile?: "dictation" }) => {
    await dictate(
      "please ask jasper today",
      { ...profile, rewrite: false },
      {
        dictionary: [
          { term: "Jaspr", heardAs: ["jasper"], meaning: "our web framework" },
        ],
        credentials: FEATURE_DECIDER,
      },
    );
    assertEqual(feature.decisions.length, 1, "one decision request");
    return JSON.stringify(feature.decisions[0]);
  };
  const own = await ask(DICTATION);
  assert(own.includes("from the speaker's own dictionary"), "its origin");
  assert(own.includes("(our web framework)"), "its meaning");
  assert(!(await ask({})).includes("speaker's own dictionary"), "off");
});

await test("correction.profile dictation: spoken commands are applied before the rewrite of Indian script and of a second opinion", async () => {
  const correction = (profile: { profile?: "dictation" }) => ({
    ...profile,
    rewrite: REWRITE_MODEL,
    format: {
      target: "notes" as const,
      ...FORMAT_MODEL,
      replacesRewrite: true,
    },
  });
  feature.chat = ({ model, user }) =>
    model === "format-model"
      ? user
      : user.includes("भेज")
        ? "Report bhej dena."
        : user.includes("मीटिंग")
          ? "Kal meeting hai."
          : "Please send the report to Alice.";
  const hindi = "कल मीटिंग है new line रिपोर्ट भेज देना";
  const own = await dictate(hindi, correction(DICTATION), {}, "hi");
  assertEqual(own.rewrites.length, 2, "one rewrite per block");
  assert(
    own.rewrites.every((c) => !c.user.includes("new line")),
    "the command must not reach the rewrite",
  );
  assertEqual(own.typed.split("\n").length, 2, "the break must stand");
  assertEqual(own.result.text, own.typed, "text is what is typed");
  assert(own.typed.includes("bhej dena"), "the rewrites are used");
  const release = await dictate(hindi, correction({}), {}, "hi");
  assert(
    release.rewrites.some((c) => c.user.includes("new line")),
    "by default the text is rewritten first",
  );

  stub(`${NS}-other`, fixed("please send the report comma to alice"));
  const second = await dictate("please send the report comma to alice", {
    ...correction(DICTATION),
    secondOpinion: { provider: `${NS}-other` },
  });
  assertEqual(second.rewrites.length, 1, "two readings are reconciled");
  assert(second.rewrites[0].user.includes("Transcript 2"), "both are given");
  assert(!second.rewrites[0].user.includes("comma"), "commands are applied");

  // The engine was unsure of the language: the other reading leads, and the
  // engine's own is still there to reconcile.
  stub(
    `${NS}-unsure`,
    fixed("plis sand da riport tu elis", {
      metadata: { latency: 1, languageDetected: false },
    }),
  );
  feature.chats.length = 0;
  const unsure = await new NeuroLink().transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-unsure`,
    credentials: FEATURE_TEXT,
    correction: {
      ...correction(DICTATION),
      secondOpinion: { provider: `${NS}-other` },
    },
  });
  const [asked] = feature.chats.filter((c) => c.model !== "format-model");
  assert(asked !== undefined, "two readings are reconciled");
  const lead = asked.user.indexOf("send the report");
  assert(
    lead >= 0 && asked.user.indexOf("sand da riport") > lead,
    "the sure reading leads and the unsure one is kept",
  );
  assert(
    unsure.steps.some((step) => step.includes("second opinion led")),
    "the steps say which one led",
  );

  // A plain block has no rewrite of its own unless the meaning pass fails.
  const plain = "um please buy milk new line um call mom tomorrow";
  const one = await dictate(plain, correction(DICTATION));
  assertEqual(one.rewrites.length, 0);
  assertEqual(one.formats.length, 1);
  feature.chat = ({ model, user }) =>
    model === "format-model"
      ? "No."
      : user.includes("milk")
        ? "Please buy milk."
        : "Call mom tomorrow.";
  const refused = await dictate(plain, correction(DICTATION));
  assertEqual(refused.rewrites.length, 2, "then each block is rewritten");
  assert(!refused.typed.toLowerCase().includes("um "), "and used");
});

await test("correction.profile dictation: word endings and repeats pass the answer check; fragments, negations and numbers do not", async () => {
  const run = async (
    heard: string,
    written: string,
    profile: { profile?: "dictation" } = DICTATION,
  ) => {
    feature.chat = () => written;
    const { typed, formats } = await dictate(heard, {
      ...profile,
      rewrite: false,
      format: { target: "chat", ...FORMAT_MODEL },
    });
    assertEqual(formats.length, 1, "precondition: the pass was asked");
    return typed === written;
  };
  const ending = [
    "please check the email and the report and test the build",
    "Please check the emails and the reports and tested the builds",
  ] as const;
  assert(await run(...ending), "endings are forms of the words said");
  assert(!(await run(...ending, {})), "the release's check refuses them");
  const repeat = ["wait wait look at this page", "Wait, look at this page"];
  assert(await run(repeat[0], repeat[1]), "a repeat may be written once");
  assert(!(await run(repeat[0], repeat[1], {})), "refused by default");
  const fragments = [
    "understand the important application here",
    "Under stand port cation the important application here understand",
  ];
  assert(!(await run(fragments[0], fragments[1])), "pieces are new words");
  assert(
    !(await run("do not call alex and email sam", "Call Alex and email Sam")),
    "a lost negation",
  );
  assert(
    !(await run(
      "do not call alex but email sam",
      "Call Alex but do not email Sam",
    )),
    "a negation moved to another word",
  );
  assert(
    !(await run(
      "send six boxes to the office",
      "Send sixty boxes to the office",
    )),
    "another number",
  );
  assert(
    !(await run("take ten tablets every day", "Take 100 tablets every day")),
    "strictMeaning is on",
  );
});

await test("correction.profile dictation: the meaning pass has its own wording", async () => {
  feature.chat = ({ user }) => user;
  const ask = async (profile: { profile?: "dictation" }) => {
    const { formats } = await dictate("why is the build so slow today", {
      ...profile,
      rewrite: false,
      format: { target: "terminal", content: "message", ...FORMAT_MODEL },
    });
    assertEqual(formats.length, 1);
    return formats[0];
  };
  const own = await ask(DICTATION);
  const release = await ask({});
  for (const words of ["five hundred rupees", "AI coding assistant"]) {
    assert(own.system.includes(words), "the dictation wording");
    assert(!release.system.includes(words), "off by default");
  }
  assert(own.maxTokens >= release.maxTokens, "never less room");
});

await new Promise<void>((done) => {
  featureServer.close(() => done());
  featureServer.closeAllConnections();
});

// ---------------------------------------------------------------------------
// Restore the process-wide STT registry to what it held before this suite.
// ---------------------------------------------------------------------------
STTProcessor.clearHandlers();
for (const [name, handler] of baselineHandlers) {
  if (handler) {
    STTProcessor.registerHandler(name, handler);
  }
}

await runSuite();
