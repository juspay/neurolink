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
 * No API keys are needed and none are read: `credentialFreeEnv` strips every
 * credential and endpoint override (and `.env`) before anything loads, and
 * the STT and decision-provider settings are blanked at the top, so the
 * correction layer's `tryDecide` guard takes its fail-open path and records why.
 *
 * Run: pnpm run test:transcribe
 *      (or: pnpm exec tsx test/continuous-test-suite-transcribe.ts)
 */
import "./helpers/credentialFreeEnv.js";
import { spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assert,
  assertEqual,
  defineSuite,
  runCLI,
  Skip,
  tempDir,
} from "./helpers/harness.js";
import "./helpers/requireFreshDistCli.js";
import {
  NeuroLink,
  STTError,
  STTProcessor,
  STT_ERROR_CODES,
  WhistleSTT,
  createServer,
  logger,
  registerAllRoutes,
  registerDefaultSTTHandlers,
} from "../dist/index.js";
import { attachTranscribeWebSocket } from "../dist/server/index.js";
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
  TranscribeResult,
  TranscribeStreamEvent,
} from "../dist/index.js";

const { test, runSuite } = defineSuite("Transcribe (inference type)", {
  offline: true,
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

// Faint hiss, not zeros: an all-zero recording is answered as digital silence
// without reaching an OpenAI-compatible engine, and most tests need the request.
const ONE_SECOND_WAV = wavOf(
  Float32Array.from({ length: 16000 }, (_, i) => (i % 2 === 0 ? 1e-4 : -1e-4)),
);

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
// A NEUROLINK_STT_EVAL_DIR from a developer's .env would make every collector
// below replay (and append to) calls an earlier run left there.
delete process.env.NEUROLINK_STT_EVAL_DIR;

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
      // below drive it on this app. Its own directory: a NEUROLINK_STT_EVAL_DIR
      // from the environment would replay calls an earlier run left there.
      evals: { dir: mkdtempSync(join(tmpdir(), "nl-transcribe-evals-")) },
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

await test("evals: ?details=true lists full comparisons, newest first, with both transcripts when segments=true, capped by limit", async () => {
  const target = await evalApp({ evals: {} });
  for (const [k, shadow] of [
    [1, "we ship on monday"],
    [2, "we ship on friday"],
  ] as const) {
    await postEval(target, {
      call_id: `${NS}-eval-details-${k}`,
      batch: 1,
      final: true,
      models: EVAL_MODELS,
      segments: [
        evalSegment("p1", "primary", "we ship on friday", EVAL_T0 + k),
        evalSegment("s1", "shadow", shadow, EVAL_T0 + k),
      ],
    });
  }
  const listed = await readData<{
    calls: Array<{
      call_id: string;
      overall: { disagreement: number };
      segment_list?: Array<{ source: string; text: string }>;
    }>;
  }>(await target.request("/v1/evals/stt?details=true&segments=true&limit=2"));
  assertEqual(listed.calls.length, 2, "limit caps the listing");
  assertEqual(listed.calls[0].call_id, `${NS}-eval-details-2`, "newest first");
  assertEqual(
    listed.calls[0].overall.disagreement,
    0,
    "each entry carries its comparison",
  );
  assert(
    listed.calls[1].overall.disagreement > 0,
    "a differing call carries its disagreement",
  );
  assertEqual(
    listed.calls[1].segment_list?.find((s) => s.source === "shadow")?.text,
    "we ship on monday",
    "segments=true carries both transcripts",
  );
  const bare = await readData<{ calls: Array<Record<string, unknown>> }>(
    await target.request("/v1/evals/stt?details=true&limit=1"),
  );
  assert(
    bare.calls.length === 1 && bare.calls[0].segment_list === undefined,
    "without segments=true the transcripts are left out",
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
  /** Every request outside the ingestion endpoint (datasets), by path. */
  posts: Array<{ path: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
};

async function fakeLangfuse(): Promise<LangfuseCapture> {
  const auth: string[] = [];
  const events: LangfuseCapture["events"] = [];
  const posts: LangfuseCapture["posts"] = [];
  const server = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      auth.push(req.headers.authorization ?? "");
      const parsed = JSON.parse(raw || "{}") as {
        batch?: LangfuseCapture["events"];
      } & Record<string, unknown>;
      if (req.url === "/api/public/ingestion") {
        events.push(...(parsed.batch ?? []));
      } else {
        posts.push({ path: req.url ?? "", body: parsed });
      }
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
    posts,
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

await test("evals: Langfuse gets both transcripts side by side, events dated by arrival when the sender's times are offsets, and an empty side as a failure, not a disagreement", async () => {
  const langfuse = await fakeLangfuse();
  try {
    const target = await withEvalLangfuseEnv(langfuse.url, () =>
      evalApp({ evals: {} }),
    );
    // What Vaani sends: start/end are seconds into the dictation.
    const offset = (
      id: string,
      source: "primary" | "shadow",
      text: string,
    ): Record<string, unknown> => ({
      ...evalSegment(id, source, text, EVAL_T0),
      start_time: 0,
      end_time: 6.04,
      received_at: EVAL_T0 + 7,
    });
    const compared = `${NS}-eval-lf-pair`;
    await postEval(target, {
      call_id: compared,
      batch: 1,
      final: true,
      models: EVAL_MODELS,
      segments: [
        offset("p1", "primary", "All agents are killed, right?"),
        offset("s1", "shadow", "all agents are killed right"),
      ],
    });
    const empty = `${NS}-eval-lf-empty`;
    await postEval(target, {
      call_id: empty,
      batch: 1,
      final: true,
      models: EVAL_MODELS,
      segments: [
        offset("p1", "primary", "then resume now"),
        offset("s1", "shadow", ""),
      ],
    });
    const scoreOf = (call: string, name: string) =>
      langfuse.events.filter(
        (e) =>
          e.type === "score-create" &&
          e.body.name === name &&
          e.body.traceId ===
            langfuse.events.find(
              (t) =>
                t.type === "trace-create" &&
                (t.body as { sessionId?: string }).sessionId === call,
            )?.body.id,
      );
    assert(
      await waitFor(() => scoreOf(empty, "stt_shadow_missing").length > 0),
      "both calls must be exported",
    );
    const trace = langfuse.events.find(
      (e) =>
        e.type === "trace-create" &&
        (e.body as { sessionId?: string }).sessionId === compared,
    );
    assertEqual(
      JSON.stringify(trace?.body.input),
      JSON.stringify({ google: "All agents are killed, right?" }),
      "the trace input is the primary transcript, under its model's name",
    );
    assertEqual(
      JSON.stringify(trace?.body.output),
      JSON.stringify({ neurolink: "all agents are killed right" }),
      "the trace output is the shadow transcript, under its model's name",
    );
    assert(
      (trace?.body.tags as string[]).includes("google vs neurolink"),
      "the trace is tagged with the model pair",
    );
    const dated = langfuse.events.filter((e) => e.type === "event-create");
    assert(
      dated.length > 0 &&
        dated.every(
          (e) => new Date(String(e.body.startTime)).getUTCFullYear() > 2000,
        ),
      "offset times must not date an event 1970 (Langfuse drops those)",
    );
    assertEqual(
      scoreOf(empty, "stt_shadow_missing").at(-1)?.body.value,
      1,
      "an empty shadow is scored as missing",
    );
    assertEqual(
      scoreOf(empty, "stt_disagreement").length,
      0,
      "an empty side gets no disagreement score",
    );
    assertEqual(
      scoreOf(compared, "stt_shadow_missing").at(-1)?.body.value,
      0,
      "a compared call scores the shadow as present",
    );
    assert(
      scoreOf(compared, "stt_disagreement").length > 0,
      "a compared call keeps its disagreement score",
    );
    const alone = `${NS}-eval-lf-alone`;
    await postEval(target, {
      call_id: alone,
      batch: 1,
      final: true,
      models: { primary: "neurolink", shadow: "none" },
      segments: [offset("p1", "primary", "only one engine ran")],
    });
    assert(
      await waitFor(() =>
        langfuse.events.some(
          (e) =>
            e.type === "trace-create" &&
            (e.body as { sessionId?: string }).sessionId === alone,
        ),
      ),
      "a call with no shadow is still exported",
    );
    const aloneTrace = langfuse.events.find(
      (e) =>
        e.type === "trace-create" &&
        (e.body as { sessionId?: string }).sessionId === alone,
    );
    assert(
      (aloneTrace?.body.tags as string[]).includes("no-comparison") &&
        !(aloneTrace?.body.tags as string[]).includes("shadow-empty"),
      "a shadow that was never run is no comparison, not a failure",
    );
    assertEqual(
      scoreOf(alone, "stt_shadow_missing").length,
      0,
      "a shadow that was never run is not scored as missing",
    );
    // The dataset: one item per compared call, our trace linked into the
    // run named after our model, and only once even when the final batch
    // is sent again.
    await postEval(target, {
      call_id: compared,
      batch: 2,
      final: true,
      models: EVAL_MODELS,
      segments: [offset("s1", "shadow", "all agents are killed right")],
    });
    assert(
      await waitFor(() =>
        langfuse.posts.some((p) => p.path === "/api/public/dataset-run-items"),
      ),
      "the compared call is linked into a dataset run",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    const items = langfuse.posts.filter(
      (p) => p.path === "/api/public/dataset-items",
    );
    assert(
      items.length >= 1 &&
        items.every(
          (p) =>
            p.body.datasetName === "STT eval: google vs neurolink" &&
            JSON.stringify(p.body.expectedOutput) ===
              JSON.stringify({ google: "All agents are killed, right?" }),
        ),
      "the dataset item's expected output is the reference transcript",
    );
    const runs = langfuse.posts.filter(
      (p) => p.path === "/api/public/dataset-run-items",
    );
    assertEqual(runs.length, 1, "a call is linked into its run once");
    assertEqual(
      runs[0]?.body.runName,
      "neurolink",
      "the run is named after ours",
    );
    assert(
      langfuse.posts.some(
        (p) =>
          p.path === "/api/public/v2/datasets" &&
          p.body.name === "STT eval: google vs neurolink",
      ),
      "the dataset is created",
    );
  } finally {
    await langfuse.close();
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

await test("realtime: session.neurolink.format formats the completed transcript, and neurolink.corrected carries formatted", async () => {
  stub(`${NS}-rt-fmt`, () => ({
    text: "ls dash la pipe grep config",
    language: "en",
    metadata: { languageDetected: true },
  }));
  const server = await realtimeServer({
    realtimeProfiles: {
      default: { provider: `${NS}-rt-fmt`, correction: { rewrite: false } },
    },
  });
  try {
    const update = structuredClone(LIVEKIT_SESSION_UPDATE) as {
      type: string;
      session: Record<string, unknown>;
    };
    update.session.neurolink = {
      format: { target: "terminal", app: "iTerm2" },
    };
    const { events } = await realtimeSession(
      `${server.url}/v1/realtime?intent=transcription`,
      async (ws) => {
        ws.send(JSON.stringify(update));
        await appendPaced(ws, pcm24([2.5]).subarray(0, 24000 * 2 * 3), 1.5);
      },
      (evs) =>
        evs.some(
          (e) =>
            e.type === "conversation.item.input_audio_transcription.completed",
        ),
    );
    const completed = events.find(
      (e) => e.type === "conversation.item.input_audio_transcription.completed",
    );
    assertEqual(
      completed?.transcript,
      "ls -la | grep config",
      "completed must carry the formatted command",
    );
    const corrected = events.find((e) => e.type === "neurolink.corrected") as
      | (RealtimeEvent & { formatted?: { target?: string; insert?: string } })
      | undefined;
    assertEqual(
      corrected?.formatted?.target,
      "terminal",
      "neurolink.corrected must carry formatted",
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
    ) => AsyncIterable<{ index: number; text: string; isFinal: boolean }>;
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
  if (engine.transcribeStream) {
    proto.transcribeStream = function (this: unknown, audio: unknown) {
      owned.seen.add(this);
      return engine.transcribeStream!(audio as AsyncIterable<Buffer>);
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
// Restore the process-wide STT registry to what it held before this suite.
// ---------------------------------------------------------------------------
STTProcessor.clearHandlers();
for (const [name, handler] of baselineHandlers) {
  if (handler) {
    STTProcessor.registerHandler(name, handler);
  }
}

// ---------------------------------------------------------------------------
// Dictation formatting (`correction.format`)
// ---------------------------------------------------------------------------

/**
 * A stand-in OpenAI-compatible chat server for the rewrite and the list pass:
 * `answer` sees each request's system prompt and user message.
 */
async function fakeChat(
  answer: (system: string, user: string) => string,
): Promise<{
  baseURL: string;
  requests: Array<{ system: string; user: string }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ system: string; user: string }> = [];
  const server = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
        return;
      }
      const body = JSON.parse(raw || "{}") as {
        stream?: boolean;
        messages?: Array<{ role: string; content: unknown }>;
      };
      const text = (role: string): string =>
        (body.messages ?? [])
          .filter((m) => m.role === role)
          .map((m) =>
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .map((part: { text?: string }) => part.text ?? "")
                    .join("")
                : "",
          )
          .join("\n");
      const system = text("system");
      const user = text("user");
      requests.push({ system, user });
      const content = answer(system, user);
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "fake-model", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "fake-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "c1",
          object: "chat.completion",
          created: 0,
          model: "fake-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The transcript line of a rewrite request, echoed back unchanged. */
function echoTranscript(user: string): string {
  const line = user
    .split("\n")
    .reverse()
    .find((l) => l.startsWith("Transcript"));
  return (line ?? user).replace(/^Transcript[^:]*:\s*/u, "");
}

await test("NEUROLINK_STT_REWRITE_PROVIDER=none turns every writing pass off, whatever the request asks", async () => {
  stub(
    `${NS}-no-writer`,
    fixed("first deploy the dashboard bullet point check the logs"),
  );
  const previous = process.env.NEUROLINK_STT_REWRITE_PROVIDER;
  process.env.NEUROLINK_STT_REWRITE_PROVIDER = "none";
  try {
    const res = await nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-no-writer`,
      correction: {
        // Would fail fast (OPENAI_API_KEY is blank) and leave a "rewrite failed" step if it ran.
        rewrite: { provider: "openai", timeoutMs: 5000 },
        guard: "none",
        format: { target: "notes", smart: true },
      },
    });
    assert(
      !res.steps.some((step) => /^(rewrite|compose)/.test(step)),
      "a rewrite or compose step ran although the server turned writing off",
    );
    assertEqual(
      res.text,
      "First deploy the dashboard\n- Check the logs",
      "the rule-based formatting must still apply",
    );
  } finally {
    if (previous === undefined) {
      delete process.env.NEUROLINK_STT_REWRITE_PROVIDER;
    } else {
      process.env.NEUROLINK_STT_REWRITE_PROVIDER = previous;
    }
  }
});

await test("format notes: spoken breaks and bullets become lines and list items, with no model at all", async () => {
  stub(
    `${NS}-fmt-notes`,
    fixed(
      "buy milk new line eggs bullet point bread bullet point butter, new paragraph thanks",
    ),
  );
  const res = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-fmt-notes`,
    correction: { rewrite: false, format: { target: "notes" } },
  });
  assertEqual(
    res.text,
    "Buy milk\nEggs\n- Bread\n- Butter\n\nThanks",
    "commands must become line breaks, list items and a paragraph",
  );
  assertEqual(res.formatted?.text, res.text, "text must equal formatted.text");
  assertEqual(
    res.formatted?.join,
    "none",
    "a whole recording starts at the cursor",
  );
  assertEqual(
    res.formatted?.insert,
    res.text,
    "insert must be the text at the start",
  );
  assertEqual(res.raw.includes("new line"), true, "raw keeps the engine words");
  assert(
    res.formatted?.commands.every((c) => c.applied) === true &&
      res.formatted.commands.length === 4,
    "four clear commands must be applied",
  );
  assert(
    res.steps.some((st) => st.startsWith("format notes · 4 command(s)")),
    "the steps must say formatting ran",
  );
});

await test("format with correction off, per utterance: every utterance keeps its words", async () => {
  stub(`${NS}-fmt-off-utt`, fixed("alpha bravo charlie"));
  const res = await nl.transcribe({
    audio: burstsWav([1, 1]),
    provider: `${NS}-fmt-off-utt`,
    chunking: "utterances",
    correction: { enabled: false, format: { target: "notes" } },
  });
  const words = res.text.toLowerCase().match(/alpha|bravo|charlie/g) ?? [];
  assertEqual(
    words.length,
    (res.segments?.length ?? 0) * 3,
    "every utterance's words must reach the text",
  );
  assert(words.length > 0, "the text must not be empty");
});

await test("an over-long context on the OpenAI-compatible route is cut, not refused", async () => {
  stub(`${NS}-long-context`, fixed("hello there"));
  const reply = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    provider: `${NS}-long-context`,
    correct: "1",
    rewrite: "0",
    context: "background ".repeat(400),
  });
  assertEqual(reply.status, 200, "a long context must not fail the request");
  const body = (await reply.json()) as { text?: string };
  assert(
    (body.text ?? "").toLowerCase().includes("hello"),
    "the transcript must come back",
  );
});

await test("format terminal: spoken symbols become exact symbols, a spoken break never becomes a newline, no capital, no closing full stop", async () => {
  stub(
    `${NS}-fmt-term`,
    fixed(
      "Dot slash deploy dot sh dash dash env prod pipe tee log dot txt. New line",
    ),
  );
  const res = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-fmt-term`,
    correction: {
      rewrite: false,
      format: { target: "terminal", app: "iTerm2" },
    },
  });
  assertEqual(
    res.text,
    "./deploy.sh --env prod | tee log.txt",
    "the command line must be written with its symbols",
  );
  assert(!res.text.includes("\n"), "terminal text must never hold a newline");
  assert(!(res.formatted?.insert ?? "").includes("\n"), "nor may insert");
});

await test("format content: a question or a prompt typed into a terminal keeps its punctuation and capital; a command keeps its symbols", async () => {
  const said = [
    "Can you check whether the build passed? Also, why is the test failing on CI?",
    "Rename user underscore id to account underscore id in the database file.",
    "Run it with dash dash force and tell me what happens.",
    "can you check why the login test is failing",
    "git push dash dash force",
  ];
  let n = 0;
  stub(`${NS}-fmt-content-term`, () => ({ text: said[n++] ?? "" }));
  const run = () =>
    nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-content-term`,
      correction: {
        rewrite: false,
        format: { target: "terminal", app: "Warp" },
      },
    });
  const question = await run();
  assertEqual(
    question.text,
    "Can you check whether the build passed? Also, why is the test failing on CI?",
    "a question to an assistant must keep its question marks, commas and capital",
  );
  assertEqual(
    question.formatted?.content,
    "message",
    "formatted must say the text was read as a message",
  );
  assert(
    question.steps.some((st) => st.startsWith("content message")),
    "the steps must record what the text was read as",
  );
  assertEqual(
    (await run()).text,
    "Rename user_id to account_id in the database file.",
    "identifiers in a prompt are written, the sentence stays a sentence",
  );
  assertEqual(
    (await run()).text,
    "Run it with --force and tell me what happens.",
    "a flag inside a prompt is written exactly",
  );
  assertEqual(
    (await run()).text,
    "Can you check why the login test is failing?",
    "a question without its mark must get one",
  );
  const command = await run();
  assertEqual(
    command.text,
    "git push --force",
    "a command must still be written with its symbols",
  );
  assertEqual(
    command.formatted?.content,
    "command",
    "formatted must say the text was read as a command",
  );
});

await test("format content: a command dictated into a chat is written exactly in backticks; a message that names a command stays a message", async () => {
  const said = [
    "kubectl get pods dash n production",
    "Hey, can you run npm install and check?",
  ];
  let n = 0;
  stub(`${NS}-fmt-content-chat`, () => ({ text: said[n++] ?? "" }));
  const run = () =>
    nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-content-chat`,
      correction: { rewrite: false, format: { target: "chat", app: "Slack" } },
    });
  assertEqual(
    (await run()).text,
    "`kubectl get pods -n production`",
    "a command in a chat must keep its symbols, without a capital, in backticks",
  );
  assertEqual(
    (await run()).text,
    "Hey, can you run npm install and check?",
    "a question that names a command must stay a question",
  );
});

await test("format content: format.content set by the caller wins over the words, on the SDK and on the OpenAI-compatible route", async () => {
  stub(`${NS}-fmt-content-set`, fixed("git status pipe less"));
  const sdk = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-fmt-content-set`,
    correction: {
      rewrite: false,
      format: { target: "terminal", content: "message" },
    },
  });
  assertEqual(
    sdk.text,
    "Git status pipe less",
    "content message must keep the words as words",
  );
  const form = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    provider: `${NS}-fmt-content-set`,
    format_target: "notes",
    format_content: "command",
    response_format: "verbose_json",
  });
  assertEqual(form.status, 200, "the route must accept format_content");
  const verbose = (await form.json()) as {
    text: string;
    formatted?: { content?: string };
  };
  assertEqual(
    verbose.text,
    "git status | less",
    "format_content command must write the symbols in any target",
  );
  assertEqual(
    verbose.formatted?.content,
    "command",
    "verbose_json must carry the content",
  );
  const bad = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    provider: `${NS}-fmt-content-set`,
    format_target: "notes",
    format_content: "poem",
  });
  assertEqual(bad.status, 400, "an unknown content must be refused");
});

await test("rewrite=0 on the OpenAI-compatible route: dictionary only, no rewrite or formatting; without it nothing changes", async () => {
  stub(`${NS}-rewrite-off`, fixed("sentrix board git status pipe less"));
  const fields = {
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    provider: `${NS}-rewrite-off`,
    format_target: "notes",
    format_content: "command",
    dictionary: JSON.stringify([{ term: "Zentrix", heardAs: ["sentrix"] }]),
    response_format: "verbose_json",
  };
  type Verbose = { text: string; formatted?: unknown; steps?: string[] };

  // A client that does not know the field (every released app) gets exactly what it got before.
  const before = await postForm(fields);
  assertEqual(
    before.status,
    200,
    "the request without rewrite must answer 200",
  );
  const old = (await before.json()) as Verbose;
  assert(
    old.formatted !== undefined,
    "without rewrite=0 the text must still be formatted",
  );
  assert(
    old.text.includes("|"),
    "without rewrite=0 the command must still be written with symbols",
  );

  // rewrite=0: the dictionary is applied and nothing else touches the words.
  const off = await postForm({ ...fields, rewrite: "0" });
  assertEqual(off.status, 200, "rewrite=0 must answer 200");
  const plain = (await off.json()) as Verbose;
  assert(plain.formatted === undefined, "rewrite=0 must not format");
  assert(
    plain.text.includes("Zentrix") && !/\bsentrix\b/i.test(plain.text),
    "rewrite=0 must still apply the dictionary",
  );
  assert(
    plain.text.includes("pipe less") && !plain.text.includes("|"),
    "rewrite=0 must keep the spoken words as they were",
  );
  assert(
    !(plain.steps ?? []).some((step) =>
      /^(rewrite|format|compose)\b/.test(step),
    ),
    "rewrite=0 must run no rewrite, format or compose step",
  );

  // rewrite=false and rewrite=off mean the same; anything else is ignored as before.
  for (const value of ["false", "off"]) {
    const reply = (await (
      await postForm({ ...fields, rewrite: value })
    ).json()) as Verbose;
    assert(reply.formatted === undefined, `rewrite=${value} must not format`);
  }
  const auto = (await (
    await postForm({ ...fields, rewrite: "auto" })
  ).json()) as Verbose;
  assert(
    auto.formatted !== undefined,
    "an unknown rewrite value must leave the old behaviour",
  );
});

await test("format terminal with a model: a rewrite that writes Devanagari English in Latin letters is kept", async () => {
  const chat = await fakeChat(() => "Why is it getting stuck?");
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    stub(`${NS}-fmt-indic-term`, fixed("वाय इज़ इट गेटिंग स्टक"));
    const res = await local.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-indic-term`,
      correction: {
        rewrite: {
          provider: "openai-compatible",
          model: "fake-model",
          mode: "always",
        },
        format: { target: "terminal", smart: false },
      },
    });
    assertEqual(
      res.text,
      "Why is it getting stuck?",
      "vowel signs are letters: the Latin rewrite must not be discarded as a symbol change",
    );
    assert(
      !res.steps.some((st) => st.startsWith("rewrite changed spoken symbols")),
      "no symbol change may be recorded",
    );
  } finally {
    await chat.close();
  }
});

await test("rewrite: a model that answers the speaker instead of editing the dictation is not kept", async () => {
  const chat = await fakeChat(
    () => "What software engineering task can I help you with today?",
  );
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    stub(
      `${NS}-rw-reply`,
      fixed("please update the deployment notes and send them to the team"),
    );
    const res = await local.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-rw-reply`,
      correction: {
        rewrite: {
          provider: "openai-compatible",
          model: "fake-model",
          mode: "always",
        },
      },
    });
    assertEqual(
      res.text,
      "please update the deployment notes and send them to the team",
      "the dictation must be kept when the rewrite replies to it",
    );
    assert(
      res.steps.some((st) => st.startsWith("rewrite replaced what was said")),
      "the steps must record the discarded reply",
    );
  } finally {
    await chat.close();
  }
});

await test("format with a real engine's punctuation: terminal and code ignore the marks it adds to words; a list item loses its closing stop", async () => {
  // Raw text Qwen3-ASR returned for these phrases.
  const said = [
    "cd. dot. slash src. slash lib.",
    "Const total equals price star quantity semicolon.",
    "ls star dot txt",
    "Shopping list: bullet point milk, bullet point eggs, bullet point bread.",
    "What do you think? Question mark.",
    "bullet point 2nd floor meeting room",
  ];
  let n = 0;
  stub(`${NS}-fmt-engine`, () => ({ text: said[n++] ?? "" }));
  const run = (target: "terminal" | "code" | "notes") =>
    nl.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-engine`,
      correction: { rewrite: false, format: { target } },
    });
  assertEqual(
    (await run("terminal")).text,
    "cd ./src/lib",
    "engine full stops must not become text in a terminal",
  );
  assertEqual(
    (await run("code")).text,
    "const total = price * quantity;",
    "code starts lower case, star is spaced, the spoken semicolon stays",
  );
  assertEqual(
    (await run("terminal")).text,
    "ls *.txt",
    "a star before a dot is a glob",
  );
  assertEqual(
    (await run("notes")).text,
    "Shopping list:\n- Milk\n- Eggs\n- Bread",
    "short list items drop the engine's commas and closing full stop",
  );
  assertEqual(
    (await run("notes")).text,
    "What do you think?",
    "a spoken mark replaces the one the engine already wrote",
  );
  assertEqual(
    (await run("notes")).text,
    "- 2nd floor meeting room",
    "a leading ordinal is not capitalised inside (2nd, not 2Nd)",
  );
});

await test("format: an ambiguous command mid-sentence stays words without a decision provider; at the start it is a command", async () => {
  stub(`${NS}-fmt-amb`, (_c, i) =>
    i === 0
      ? { text: "the next point is that we ship on friday" }
      : { text: "next point pricing is too high" },
  );
  const literal = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-fmt-amb`,
    correction: { rewrite: false, format: { target: "notes" } },
  });
  assertEqual(
    literal.text,
    "The next point is that we ship on friday",
    "a mid-sentence 'next point' must stay words",
  );
  assertEqual(
    literal.formatted?.commands[0]?.applied,
    false,
    "the kept command must be recorded as not applied",
  );
  const command = await nl.transcribe({
    audio: ONE_SECOND_WAV,
    provider: `${NS}-fmt-amb`,
    correction: { rewrite: false, format: { target: "notes" } },
  });
  assertEqual(
    command.text,
    "- Pricing is too high",
    "at the start it must start an item",
  );
  assertEqual(
    command.formatted?.endsInList,
    true,
    "the text must end inside the list",
  );
});

await test("format across utterances: each utterance joins the one before with its own separator, and a trailing break carries over", async () => {
  const texts = [
    "shopping list new line",
    "bullet point milk",
    "and oat milk",
    "bullet point eggs",
  ];
  let n = 0;
  stub(`${NS}-fmt-utt`, () => ({
    text: texts[Math.min(n++, texts.length - 1)],
  }));
  const res = await nl.transcribe({
    audio: burstsWav([1.5, 1.5, 1.5, 1.5]),
    provider: `${NS}-fmt-utt`,
    chunking: "utterances",
    streaming: { concurrency: 1 },
    correction: { rewrite: false, format: { target: "notes" } },
  });
  assertEqual(res.segments?.length, 4, "four bursts must give four utterances");
  assertEqual(
    res.formatted?.text,
    "Shopping list\n- Milk and oat milk\n- Eggs",
    "list items must join with a newline and plain speech must continue an item",
  );
  assertEqual(res.text, res.formatted?.text, "text must be the formatted text");
});

await test("format over the routes: format_target on the OpenAI-compatible route and correction.format on the native one", async () => {
  stub(`${NS}-fmt-route`, fixed("git status pipe less"));
  const form = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    provider: `${NS}-fmt-route`,
    format_target: "terminal",
    format_app: "Ghostty",
    response_format: "verbose_json",
  });
  assertEqual(form.status, 200, "the OpenAI-compatible route must answer 200");
  const verbose = (await form.json()) as {
    text: string;
    formatted?: { target: string; insert: string };
  };
  assertEqual(
    verbose.text,
    "git status | less",
    "text must be the formatted command",
  );
  assertEqual(
    verbose.formatted?.target,
    "terminal",
    "verbose_json must carry formatted",
  );

  const bad = await postForm({
    file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
    provider: `${NS}-fmt-route`,
    format_target: "spreadsheet",
  });
  assertEqual(bad.status, 400, "an unknown target must be refused");

  const native = await postJson({
    audio: ONE_SECOND_WAV.toString("base64"),
    provider: `${NS}-fmt-route`,
    correction: { rewrite: false, format: { target: "code" } },
  });
  const body = (await native.json()) as { data?: TranscribeResult };
  assertEqual(
    body.data?.formatted?.text,
    "git status | less",
    "the native route must format too",
  );
});

await test("format notes with a model: named points become a list by meaning; the rewrite is told where the text goes and the caller's context", async () => {
  const chat = await fakeChat((system, user) =>
    system.includes("meant to type")
      ? "Two things for the launch:\n- We ship the app\n- We write the docs"
      : echoTranscript(user),
  );
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    stub(
      `${NS}-fmt-list`,
      fixed(
        "Two things for the launch: first we ship the app, second we write the docs.",
      ),
    );
    const res = await local.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-list`,
      correction: {
        rewrite: {
          provider: "openai-compatible",
          model: "fake-model",
          mode: "always",
        },
        perSentence: false,
        context: "Release planning notes.",
        format: { target: "notes", app: "Apple Notes" },
      },
    });
    assertEqual(
      res.text,
      "Two things for the launch:\n- We ship the app\n- We write the docs",
      "enumerated speech must come back as a list",
    );
    assert(
      res.steps.some((st) => st.startsWith("compose ")),
      "the steps must record the meaning pass",
    );
    // Latin text with the meaning pass on: one model call does the
    // spelling, the punctuation and the layout, so the rewrite is not run.
    const composeRequest = chat.requests.find((r) =>
      r.system.includes("meant to type"),
    );
    assert(
      composeRequest?.system.includes("Apple Notes (notes)") === true,
      "the meaning pass must name the destination",
    );
    assert(
      composeRequest?.system.includes("Release planning notes.") === true,
      "the meaning pass must carry the caller's context",
    );
    assert(
      chat.requests.every((r) => r.system.includes("meant to type")),
      "Latin text must not pay for a separate rewrite",
    );
  } finally {
    await chat.close();
  }
});

await test("format notes with a model: a composed text that loses words is not kept", async () => {
  const chat = await fakeChat((system, user) =>
    system.includes("meant to type") ? "- Ship\n- Docs" : echoTranscript(user),
  );
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    stub(
      `${NS}-fmt-list-drop`,
      fixed("first we ship the app, second we write the docs."),
    );
    const res = await local.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-list-drop`,
      correction: {
        rewrite: { provider: "openai-compatible", model: "fake-model" },
        format: { target: "notes" },
      },
    });
    assertEqual(
      res.text,
      "First we ship the app, second we write the docs.",
      "a list that lost words must be discarded",
    );
    assert(
      res.steps.some((st) => st.startsWith("compose rejected (lost words)")),
      "the steps must say why the composed text was not kept",
    );
  } finally {
    await chat.close();
  }
});

await test("format by meaning: numbers, money, a time and a web address come back in written form", async () => {
  const chat = await fakeChat((system, user) =>
    system.includes("meant to type")
      ? "Meet at 3:30 PM, the budget is 25% of ₹500, details on google.com"
      : echoTranscript(user),
  );
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    stub(
      `${NS}-fmt-itn`,
      fixed(
        "meet at three thirty pm, the budget is twenty five percent of five hundred rupees, details on google dot com",
      ),
    );
    const res = await local.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-itn`,
      correction: {
        rewrite: { provider: "openai-compatible", model: "fake-model" },
        format: { target: "chat", app: "Slack" },
      },
    });
    assertEqual(
      res.text,
      "Meet at 3:30 PM, the budget is 25% of ₹500, details on google.com",
      "written forms must be kept: nothing said was lost",
    );
    const compose = chat.requests.find((r) =>
      r.system.includes("meant to type"),
    );
    assert(
      compose?.system.includes("Slack (chat)") === true,
      "the meaning pass must be told the destination",
    );
  } finally {
    await chat.close();
  }
});

await test("format by meaning: a dropped negation, a changed number or swapped names are not kept", async () => {
  const cases = [
    {
      said: "we should not ship",
      composed: "We should ship",
      reason: "compose rejected (lost a negation)",
    },
    {
      said: "take ten milligrams",
      composed: "Take 100 milligrams",
      reason: "compose rejected (changed a number)",
    },
    {
      said: "send five thousand rupees to alice from bob",
      composed: "Send ₹50000 to Bob from Alice",
      reason: "compose rejected (",
    },
    {
      said: "send it to alice from bob today",
      composed: "Send it to Bob from Alice today",
      reason: "compose rejected (reordered words)",
    },
  ];
  for (const [index, item] of cases.entries()) {
    const chat = await fakeChat((system, user) =>
      system.includes("meant to type") ? item.composed : echoTranscript(user),
    );
    try {
      const local = new NeuroLink({
        credentials: {
          openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
        },
      });
      stub(`${NS}-fmt-meaning-${index}`, fixed(item.said));
      const res = await local.transcribe({
        audio: ONE_SECOND_WAV,
        provider: `${NS}-fmt-meaning-${index}`,
        correction: {
          rewrite: { provider: "openai-compatible", model: "fake-model" },
          format: { target: "chat" },
        },
      });
      assert(
        res.text !== item.composed,
        `case ${index}: a composed text that changed the meaning was kept`,
      );
      assert(
        res.steps.some((st) => st.startsWith(item.reason)),
        `case ${index}: the steps do not give the expected rejection reason`,
      );
    } finally {
      await chat.close();
    }
  }
});

await test("format by meaning: a composed text that adds a sentence nobody said is not kept", async () => {
  const chat = await fakeChat((system, user) =>
    system.includes("meant to type")
      ? "Ship it on Friday. Let me know if you have any questions or concerns about the plan."
      : echoTranscript(user),
  );
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    stub(`${NS}-fmt-add`, fixed("ship it on friday"));
    const res = await local.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-add`,
      correction: {
        rewrite: { provider: "openai-compatible", model: "fake-model" },
        format: { target: "email" },
      },
    });
    assertEqual(
      res.text,
      "Ship it on friday",
      "an invented sentence must be discarded",
    );
    assert(
      res.steps.some((st) => st.startsWith("compose rejected (added words)")),
      "the steps must say the composed text added words",
    );
  } finally {
    await chat.close();
  }
});

await test("format by meaning: a mis-heard command is repaired in a terminal; swapping what was said for other content is not kept", async () => {
  const chat = await fakeChat((system, user) => {
    if (!system.includes("meant to type")) {
      return echoTranscript(user);
    }
    return /cube/u.test(user)
      ? "kubectl get pods -n production"
      : "Send the invoice to Rahul today";
  });
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    let n = 0;
    const said = [
      "cube controlled at pods dash and production",
      "send the report to priya tomorrow",
    ];
    stub(`${NS}-fmt-repair`, () => ({ text: said[n++] ?? "" }));
    const run = (target: "terminal" | "chat") =>
      local.transcribe({
        audio: ONE_SECOND_WAV,
        provider: `${NS}-fmt-repair`,
        correction: {
          rewrite: { provider: "openai-compatible", model: "fake-model" },
          format: { target },
        },
      });
    assertEqual(
      (await run("terminal")).text,
      "kubectl get pods -n production",
      "the repaired command must be kept",
    );
    const swapped = await run("chat");
    assertEqual(
      swapped.text,
      "Send the report to priya tomorrow",
      "different content must be discarded",
    );
    assert(
      swapped.steps.some((st) =>
        st.startsWith("compose rejected (lost words)"),
      ),
      "the steps must say the composed text lost words",
    );
  } finally {
    await chat.close();
  }
});

await test("format by meaning: counted points become a numbered list without their counting words, in prose as in notes", async () => {
  const chat = await fakeChat((system, user) => {
    if (!system.includes("meant to type")) {
      return echoTranscript(user);
    }
    return "Let's try out all the pointers now:\n1. It should be faster\n2. It should be accurate\n3. It should have 0 latency";
  });
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    // A real dictation: the counting the recognizer wrote down.
    stub(
      `${NS}-fmt-count`,
      fixed(
        "Let's try out all the pointers now. First thing, it should be faster. 2nd thing, it should be accurate, and 3rd thing it should have 0 latency.",
      ),
    );
    const res = await local.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-count`,
      correction: {
        rewrite: { provider: "openai-compatible", model: "fake-model" },
        format: { target: "prose" },
      },
    });
    assertEqual(
      res.text,
      "Let's try out all the pointers now:\n1. It should be faster\n2. It should be accurate\n3. It should have 0 latency",
      "the counting words must give way to the numbering",
    );
    const compose = chat.requests.find((r) =>
      r.system.includes("meant to type"),
    );
    assert(
      compose?.system.includes("remove the counting words") === true,
      "the meaning pass must be told to drop counting words",
    );
  } finally {
    await chat.close();
  }
});

await test("format by meaning across utterances: the document pass lays out a list spoken over several utterances", async () => {
  const chat = await fakeChat((system, user) => {
    if (!system.includes("meant to type")) {
      return echoTranscript(user);
    }
    // Per utterance there is nothing to change; the whole dictation is a list.
    return /milk/u.test(user) && /bread/u.test(user)
      ? "For the trip I need:\n- Milk\n- Eggs\n- Bread"
      : user;
  });
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    const texts = ["For the trip I need milk", "eggs", "and bread"];
    let n = 0;
    stub(`${NS}-fmt-doc`, () => ({
      text: texts[Math.min(n++, texts.length - 1)],
    }));
    const res = await local.transcribe({
      audio: burstsWav([1.5, 1.5, 1.5]),
      provider: `${NS}-fmt-doc`,
      chunking: "utterances",
      streaming: { concurrency: 1 },
      correction: {
        rewrite: { provider: "openai-compatible", model: "fake-model" },
        format: { target: "notes" },
      },
    });
    assertEqual(
      res.segments?.length,
      3,
      "three bursts must give three utterances",
    );
    assertEqual(
      res.text,
      "For the trip I need:\n- Milk\n- Eggs\n- Bread",
      "the whole dictation must come back laid out as a list",
    );
    assert(
      res.steps.some((st) => st.startsWith("document ")),
      "the steps must record the document pass",
    );
  } finally {
    await chat.close();
  }
});

await test("format terminal with a model: a rewrite that changes the spoken symbols is not kept", async () => {
  const chat = await fakeChat(() => "ls la grep foo");
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    stub(`${NS}-fmt-sym`, fixed("ls dash la pipe grep foo"));
    const res = await local.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-sym`,
      correction: {
        rewrite: {
          provider: "openai-compatible",
          model: "fake-model",
          mode: "always",
        },
        // The ordinary rewrite and its symbol guard, without the meaning pass.
        format: { target: "terminal", smart: false },
      },
    });
    assertEqual(
      res.text,
      "ls -la | grep foo",
      "the symbols must survive the rewrite",
    );
    assert(
      res.steps.some((st) => st.startsWith("rewrite changed spoken symbols")),
      "the steps must record the discarded rewrite",
    );
    assert(
      chat.requests[0]?.system.includes("Do not add or change punctuation") ===
        true,
      "a terminal rewrite must not add punctuation by default",
    );
  } finally {
    await chat.close();
  }
});

await test("format by meaning: a list absorbs its scaffolding (counts, intros, ordinals, the last item's and/aur), and real loss is still refused", async () => {
  // [target, what the engine wrote, what the composer answers, kept?]
  const rows: Array<{
    name: string;
    target: "chat" | "notes";
    said: string;
    composed: string;
    kept: boolean;
    transliterate?: "native";
  }> = [
    {
      name: "a count ('three things') and the last item's 'and'",
      target: "chat",
      said: "hey can you pick up three things on the way milk eggs and bread",
      composed:
        "Hey, can you pick up these on the way:\n- Milk\n- Eggs\n- Bread",
      kept: true,
    },
    {
      name: "Hinglish: 'teen cheezein' and 'aur'",
      target: "notes",
      said: "bhai market se teen cheezein le aana doodh anday aur bread",
      composed: "Bhai, market se le aana:\n- Doodh\n- Anday\n- Bread",
      kept: true,
    },
    {
      name: "an intro ('the steps are') becoming numbered steps",
      target: "notes",
      said: "the steps are clone the repo install the dependencies and run the build",
      composed:
        "Steps:\n1. Clone the repo\n2. Install the dependencies\n3. Run the build",
      kept: true,
    },
    {
      name: "Hindi ordinals (pahla, doosra) becoming the numbering",
      target: "notes",
      said: "पहला रिपोर्ट भेजना दूसरा मीटिंग बुक करना",
      composed: "1. रिपोर्ट भेजना\n2. मीटिंग बुक करना",
      kept: true,
      transliterate: "native",
    },
    {
      name: "a content word dropped from the list",
      target: "chat",
      said: "hey can you pick up three things on the way milk eggs and bread",
      composed: "Hey, can you pick up these on the way:\n- Milk\n- Bread",
      kept: false,
    },
    {
      name: "a negation dropped",
      target: "notes",
      said: "things to do do not restart the server and check the logs",
      composed: "Things to do:\n- Restart the server\n- Check the logs",
      kept: false,
    },
    {
      name: "a count dropped from text that is not a list",
      target: "chat",
      said: "i need three things from you today",
      composed: "I need from you today",
      kept: false,
    },
  ];
  for (const [k, row] of rows.entries()) {
    const chat = await fakeChat((system, user) =>
      system.includes("meant to type") ? row.composed : echoTranscript(user),
    );
    try {
      const local = new NeuroLink({
        credentials: {
          openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
        },
      });
      stub(
        `${NS}-fmt-scaffold-${k}`,
        fixed(row.said, { language: row.transliterate ? "hi" : "en" }),
      );
      const res = await local.transcribe({
        audio: ONE_SECOND_WAV,
        provider: `${NS}-fmt-scaffold-${k}`,
        correction: {
          rewrite: { provider: "openai-compatible", model: "fake-model" },
          ...(row.transliterate ? { transliterate: row.transliterate } : {}),
          format: {
            target: row.target,
            app: row.target === "chat" ? "Slack" : "Notes",
          },
        },
      });
      const composedKept = res.steps.some((st) => /^compose \d+ ms$/u.test(st));
      // Refused for any reason: a dropped negation now names itself.
      const refused = res.steps.some((st) =>
        st.startsWith("compose rejected ("),
      );
      assert(
        row.kept ? composedKept && !refused : refused && !composedKept,
        `row ${k} (${row.name}) must be ${row.kept ? "kept" : "refused"}`,
      );
      if (row.kept) {
        const marker = row.target === "chat" ? "• " : "- ";
        assertEqual(
          res.text,
          row.composed.replace(/^- /gmu, marker),
          `row ${k} (${row.name}) must come back as the composed list`,
        );
      }
    } finally {
      await chat.close();
    }
  }
});

await test("format by meaning: a refused composition falls back to the ordinary rewrite, never the raw engine text", async () => {
  const chat = await fakeChat((system) =>
    system.includes("meant to type")
      ? // Loses "eggs": refused.
        "Hey, can you pick up these on the way:\n- Milk\n- Bread"
      : "Hey, can you pick up three things on the way: milk, eggs and bread",
  );
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    stub(
      `${NS}-fmt-fallback`,
      fixed("hey can you pick up three things on the way milk eggs and bread"),
    );
    const res = await local.transcribe({
      audio: ONE_SECOND_WAV,
      provider: `${NS}-fmt-fallback`,
      correction: {
        rewrite: {
          provider: "openai-compatible",
          model: "fake-model",
          mode: "always",
        },
        format: { target: "chat", app: "Slack" },
      },
    });
    assertEqual(
      res.text,
      "Hey, can you pick up three things on the way: milk, eggs and bread",
      "the punctuated rewrite must be typed, not the engine's raw words",
    );
    assert(
      res.steps.includes("compose rejected (lost words) · rewriting instead"),
      "the steps must say the composition was refused and rewritten instead",
    );
    assert(
      res.steps.some((st) => /^rewrite \d+ ms$/u.test(st)),
      "the steps must record the fallback rewrite",
    );
    assertEqual(
      chat.requests.filter((r) => !r.system.includes("meant to type")).length,
      1,
      "the fallback must make exactly one rewrite call",
    );
  } finally {
    await chat.close();
  }
});

await test("format live: the document event carries the whole dictation as one list and the text it replaces", async () => {
  const chat = await fakeChat((system, user) => {
    if (!system.includes("meant to type")) {
      return echoTranscript(user);
    }
    return /milk/u.test(user) && /bread/u.test(user)
      ? "For the trip I need:\n- Milk\n- Eggs\n- Bread"
      : user;
  });
  try {
    const local = new NeuroLink({
      credentials: {
        openaiCompatible: { baseURL: chat.baseURL, apiKey: "test-key" },
      },
    });
    // One utterance per burst; the engine tells them apart by length (a
    // pass over part of an utterance may answer anything: only finals count).
    stub(`${NS}-fmt-doc-live`, (call) => {
      const seconds = (call.audio.length - 44) / 32000;
      return {
        text:
          seconds < 2
            ? "For the trip I need milk"
            : seconds < 4
              ? "eggs"
              : "and bread",
      };
    });
    const pcm = burstsWav([0.6, 2.6, 4.6]).subarray(44);
    async function* frames(): AsyncGenerator<Buffer> {
      for (let at = 0; at < pcm.length; at += 3200) {
        yield pcm.subarray(at, at + 3200);
        await new Promise<void>((r) => setImmediate(r));
      }
    }
    const events: TranscribeStreamEvent[] = [];
    for await (const event of local.transcribeStream({
      audio: frames(),
      provider: `${NS}-fmt-doc-live`,
      correction: {
        rewrite: { provider: "openai-compatible", model: "fake-model" },
        format: { target: "notes", app: "Notes" },
      },
    })) {
      events.push(event);
    }
    const corrected = events
      .filter((e) => e.type === "corrected")
      .sort((a, b) =>
        a.type === "corrected" && b.type === "corrected"
          ? a.utterance - b.utterance
          : 0,
      );
    assertEqual(
      corrected.length,
      3,
      "three bursts must give three corrected utterances",
    );
    const documents = events.filter((e) => e.type === "document");
    assertEqual(documents.length, 1, "exactly one document event must be sent");
    const doc = documents[0];
    assert(doc?.type === "document", "the document event is missing");
    assert(
      events.indexOf(doc) > events.indexOf(corrected[corrected.length - 1]),
      "the document event must come after the last corrected utterance",
    );
    const inserted = corrected
      .map((e) =>
        e.type === "corrected" ? (e.formatted?.insert ?? e.text) : "",
      )
      .join("");
    assertEqual(
      doc.typed,
      inserted,
      "typed must be exactly what the utterances inserted",
    );
    assert(doc.changed, "a list spread over utterances must be laid out");
    assertEqual(
      doc.text,
      "For the trip I need:\n- Milk\n- Eggs\n- Bread",
      "the document must be the whole dictation as one list",
    );
    assertEqual(
      doc.utterances.length,
      3,
      "the document must cover every utterance",
    );
  } finally {
    await chat.close();
  }
});

// ---------------------------------------------------------------------------
// Meeting clean-up (`cleanup=meeting`): one batched pass after a recording
// ---------------------------------------------------------------------------

/** Fixes "Aaron" and "sentricks" on every numbered line; rewrites a line that says "rephrase". */
function meetingAnswer(user: string): string {
  return user
    .split("\n")
    .filter((line) => /^\d+\.\s/.test(line))
    .map((line) =>
      line.includes("rephrase")
        ? line.replace(
            /^(\d+\.)\s.*$/,
            "$1 A completely different sentence about nothing.",
          )
        : /^\d+\. Okay$/.test(line)
          ? `${line} Arun`
          : line
              .replace(/\bAaron\b/g, "Arun")
              .replace(/\bsentricks\b/g, "Zentrix")
              .replace(/\bshare the\b/g, "shares The"),
    )
    .join("\n");
}

async function withMeetingWriter(
  run: (chat: Awaited<ReturnType<typeof fakeChat>>) => Promise<void>,
): Promise<void> {
  const chat = await fakeChat((_system, user) => meetingAnswer(user));
  const keys = [
    "NEUROLINK_STT_REWRITE_PROVIDER",
    "NEUROLINK_STT_REWRITE_MODEL",
    "OPENAI_COMPATIBLE_BASE_URL",
    "OPENAI_COMPATIBLE_API_KEY",
  ] as const;
  const previous = keys.map((k) => process.env[k]);
  process.env.NEUROLINK_STT_REWRITE_PROVIDER = "openai-compatible";
  process.env.NEUROLINK_STT_REWRITE_MODEL = "fake-model";
  process.env.OPENAI_COMPATIBLE_BASE_URL = chat.baseURL;
  process.env.OPENAI_COMPATIBLE_API_KEY = "test-key";
  try {
    await run(chat);
  } finally {
    keys.forEach((k, i) => {
      if (previous[i] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = previous[i];
      }
    });
    await chat.close();
  }
}

stub(`${NS}-meeting`, () => ({
  text: "Aaron will share the sentricks board. Please rephrase this line for me. Okay.",
  language: "en",
  duration: 3,
  segments: [
    {
      text: "Aaron will share the sentricks board",
      start: 0,
      end: 1,
      isFinal: true,
    },
    {
      text: "Please rephrase this line for me",
      start: 1,
      end: 2,
      isFinal: true,
    },
    { text: "Okay", start: 2, end: 3, isFinal: true },
  ],
}));

await test("cleanup=meeting on an upload: names from the call fix misheard words, a rephrased line is refused, rewrite=0 still gets the pass", async () => {
  await withMeetingWriter(async (chat) => {
    const res = await postForm({
      file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
      provider: `${NS}-meeting`,
      response_format: "verbose_json",
      correct: "1",
      rewrite: "0",
      cleanup: "meeting",
      user_name: "Arun",
      names: JSON.stringify(["Ravi", "", "x", 42, "Ravi"]),
      call_title: "Zentrix sync",
      call_app: "Slack",
      dictionary: JSON.stringify([{ term: "Zentrix", heardAs: ["Sentrix"] }]),
    });
    assertEqual(res.status, 200, "a meeting upload must answer 200");
    const body = (await res.json()) as {
      segments?: Array<{ text: string }>;
      text?: string;
    };
    const lines = (body.segments ?? []).map((seg) => seg.text);
    assertEqual(
      lines[0],
      "Arun will share the Zentrix board",
      "a misheard name and term must be fixed, and a re-inflected or re-cased word put back as heard",
    );
    assertEqual(
      lines[1],
      "Please rephrase this line for me",
      "a rewritten line must be refused and kept as heard",
    );
    assertEqual(
      lines[2],
      "Okay",
      "a line the model only added a name to must stay as heard",
    );
    assertEqual(chat.requests.length, 1, "the lines must go out in one batch");
    const system = chat.requests[0]?.system ?? "";
    assert(
      system.includes("meeting transcript"),
      "the meeting rule must be in the prompt",
    );
    assert(
      system.includes("Ravi") && system.includes("Arun"),
      "the call's people must reach the prompt as terms",
    );
    assert(
      system.includes("Zentrix sync"),
      "the call title must reach the prompt",
    );
  });
});

await test("cleanup=meeting whose writer fails still returns the dictionary-corrected transcript", async () => {
  const keys = [
    "NEUROLINK_STT_REWRITE_PROVIDER",
    "NEUROLINK_STT_REWRITE_MODEL",
    "OPENAI_COMPATIBLE_BASE_URL",
    "OPENAI_COMPATIBLE_API_KEY",
  ] as const;
  const previous = keys.map((k) => process.env[k]);
  process.env.NEUROLINK_STT_REWRITE_PROVIDER = "openai-compatible";
  process.env.NEUROLINK_STT_REWRITE_MODEL = "fake-model";
  // Nothing listens here: every rewrite batch fails.
  process.env.OPENAI_COMPATIBLE_BASE_URL = "http://127.0.0.1:9/v1";
  process.env.OPENAI_COMPATIBLE_API_KEY = "test-key";
  try {
    const res = await postForm({
      file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
      provider: `${NS}-meeting`,
      response_format: "verbose_json",
      correct: "1",
      rewrite: "0",
      cleanup: "meeting",
      dictionary: JSON.stringify([{ term: "Zentrix", heardAs: ["sentricks"] }]),
    });
    assertEqual(res.status, 200, "a failed clean-up must not fail the upload");
    const body = (await res.json()) as {
      segments?: Array<{ text: string; start: number; end: number }>;
    };
    assertEqual(
      body.segments?.[0]?.text,
      "Aaron will share the Zentrix board",
      "the dictionary must still apply when the clean-up fails",
    );
    assertEqual(
      body.segments?.map((seg) => `${seg.start}-${seg.end}`).join(","),
      "0-1,1-2,2-3",
      "segment times must be unchanged",
    );
  } finally {
    keys.forEach((k, i) => {
      if (previous[i] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = previous[i];
      }
    });
  }
});

await test("without cleanup=meeting an upload with rewrite=0 makes no rewrite request, and an unknown cleanup value is ignored", async () => {
  await withMeetingWriter(async (chat) => {
    for (const cleanup of [undefined, "bogus"]) {
      const res = await postForm({
        file: new Blob([new Uint8Array(ONE_SECOND_WAV)], { type: "audio/wav" }),
        provider: `${NS}-meeting`,
        response_format: "verbose_json",
        correct: "1",
        rewrite: "0",
        user_name: "Arun",
        ...(cleanup ? { cleanup } : {}),
      });
      assertEqual(res.status, 200, "the request must answer 200");
      const body = (await res.json()) as { segments?: Array<{ text: string }> };
      assertEqual(
        body.segments?.[0]?.text,
        "Aaron will share the sentricks board",
        "nothing may rewrite the text",
      );
    }
    assertEqual(chat.requests.length, 0, "no rewrite request may be made");
  });
});

await test("cleanup=meeting with chunking=utterances: live per-utterance rewrite stays off and one batched pass runs after", async () => {
  let n = 0;
  stub(`${NS}-meeting-utt`, () => {
    n += 1;
    return {
      text: n === 1 ? "Aaron joined late" : "the sentricks board is ready",
      language: "en",
    };
  });
  await withMeetingWriter(async (chat) => {
    const res = await nl.transcribe({
      audio: burstsWav([1.2, 1.2]),
      provider: `${NS}-meeting-utt`,
      chunking: "utterances",
      dictionary: [{ term: "Zentrix" }, { term: "Arun" }],
      correction: { enabled: true, rewrite: "auto", cleanup: "meeting" },
    });
    const lines = (res.segments ?? []).map((seg) => seg.text);
    assertEqual(lines.length, 2, "both utterances must be read");
    assertEqual(lines[0], "Arun joined late", "the name must be fixed");
    assertEqual(
      lines[1],
      "the Zentrix board is ready",
      "the term must be fixed",
    );
    assertEqual(
      chat.requests.length,
      1,
      "only the batched pass may call the writer (no per-utterance rewrite)",
    );
    assert(
      (res.steps ?? []).some((s) => s.startsWith("meeting cleanup 2/2")),
      "the steps must record the meeting pass",
    );
  });
});

await runSuite();
