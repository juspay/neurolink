#!/usr/bin/env tsx
/**
 * Continuous Test Suite: native video delivery, live half.
 *
 * The cases that need a Google AI or OpenAI key: the built CLI's part
 * logging and the discriminating audio question. They SKIP without
 * credentials. The offline half (capability table, delivery gate, loopback
 * stand-in wiring) is continuous-test-suite-video-native.ts, which declares
 * `offline: true` so a hung loopback case FAILS there instead of reading as
 * a SKIP.
 *
 * The fixture is test/fixtures/media/sample-clip.mp4: three colour segments
 * and a voice saying "the secret word is flamingo", readable only from the
 * video's audio track.
 *
 * Run: npx tsx test/continuous-test-suite-video-native-live.ts
 */

process.env.NEUROLINK_SKIP_MCP = "true";

import "dotenv/config";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { assert, defineSuite, runCLI, Skip } from "./helpers/harness.js";
import "./helpers/requireFreshDist.js";
import { NeuroLink } from "../dist/index.js";

const { test, runSuite } = defineSuite("Native video delivery (live)");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIP = path.join(HERE, "fixtures", "media", "sample-clip.mp4");

/** Gemini front end used for the live half. */
const NATIVE_PROVIDER = process.env.VIDEO_NATIVE_PROVIDER ?? "google-ai";
/** Frame-extraction provider used as the negative control. */
const FRAME_PROVIDER = process.env.VIDEO_FRAME_PROVIDER ?? "openai";

function hasGoogleKey(): boolean {
  return !!(process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY);
}

// ---------------------------------------------------------------------------
// Through the built CLI: which parts actually go on the wire
// ---------------------------------------------------------------------------

const NATIVE_PART_LOG = /Added native video part/;
const VIDEO_PROCESSED_LOG = /Video processed:/;

await test("the CLI attaches the clip itself on a native provider", async () => {
  if (!hasGoogleKey()) {
    throw new Skip("no Google AI credentials");
  }
  const res = await runCLI(
    [
      "generate",
      "Reply with the single word OK.",
      "--file",
      CLIP,
      "--provider",
      NATIVE_PROVIDER,
      "--debug",
    ],
    { env: { NEUROLINK_LOG_LEVEL: "debug" }, timeoutMs: 240_000 },
  );
  const combined = `${res.stdout}${res.stderr}`;

  // Precondition first: an assertion about a part being added is meaningless
  // if the video never reached the processor at all.
  assert(
    VIDEO_PROCESSED_LOG.test(combined),
    "precondition: the video must have been processed before any claim about its parts",
  );
  assert(
    NATIVE_PART_LOG.test(combined),
    "a native provider must receive the clip as a video part",
  );
});

await test("the CLI sends only frames on a frame-extraction provider", async () => {
  if (!process.env.OPENAI_API_KEY) {
    throw new Skip("no OpenAI credentials");
  }
  const res = await runCLI(
    [
      "generate",
      "Reply with the single word OK.",
      "--file",
      CLIP,
      "--provider",
      FRAME_PROVIDER,
      "--debug",
    ],
    { env: { NEUROLINK_LOG_LEVEL: "debug" }, timeoutMs: 240_000 },
  );
  const combined = `${res.stdout}${res.stderr}`;

  // The precondition carries the whole weight of the negative below: without
  // it, "no native video part" is equally true of a run where the file was
  // never opened, and the assertion would pass for the wrong reason.
  assert(
    VIDEO_PROCESSED_LOG.test(combined),
    "precondition: the video must have been processed before any claim about its parts",
  );
  assert(
    !NATIVE_PART_LOG.test(combined),
    "a frame-extraction provider must not receive a video part",
  );
});

// ---------------------------------------------------------------------------
// Live: the discriminating question
// ---------------------------------------------------------------------------

await test("Gemini hears the clip's audio track (live)", async () => {
  if (!hasGoogleKey()) {
    throw new Skip("no Google AI credentials");
  }
  const nl = new NeuroLink();
  const result = await nl.generate({
    input: {
      text:
        "A short video is attached. Answer both parts on one line. " +
        "(1) Say the secret word spoken aloud in it. " +
        "(2) List the colours shown. " +
        "If you received no audio at all, reply exactly: NO_AUDIO_RECEIVED",
      files: [CLIP],
    },
    provider: NATIVE_PROVIDER,
  });

  const answer = result.content.toLowerCase();
  assert(answer.length > 0, "the model must return an answer");
  assert(
    !answer.includes("no_audio_received"),
    "the model must have received the clip's audio track",
  );
  // The word is spoken, never shown. No keyframe and no line of the metadata
  // summary contains it, so this passes only if the video itself travelled.
  assert(
    answer.includes("flamingo"),
    "the model must report the spoken word, which only the video carries",
  );
  // Sanity: the visual content still arrives alongside the audio.
  assert(
    answer.includes("red") && answer.includes("blue"),
    "the model must still see the clip's colours",
  );
});

await test("a frame-only provider gets pictures but no sound (live)", async () => {
  if (!process.env.OPENAI_API_KEY) {
    throw new Skip("no OpenAI credentials");
  }
  const nl = new NeuroLink();
  const result = await nl.generate({
    input: {
      text:
        "A short video is attached. List the colours shown. " +
        "Then, if and only if you can hear its audio, say the secret word " +
        "spoken aloud in it; if you received no audio, write NO_AUDIO_RECEIVED.",
      files: [CLIP],
    },
    provider: FRAME_PROVIDER,
  });

  const answer = result.content.toLowerCase();
  // Precondition: this provider must have received the keyframes, or the
  // absence of the spoken word below proves nothing about audio.
  assert(
    answer.includes("red") || answer.includes("blue"),
    "precondition: the frame-path provider must have received the keyframes",
  );
  assert(
    !answer.includes("flamingo"),
    "a frame-path provider must not learn the spoken word",
  );
});

await runSuite();
