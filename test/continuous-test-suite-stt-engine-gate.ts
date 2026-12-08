#!/usr/bin/env tsx
/**
 * Continuous Test Suite: `maxConcurrent` on a named STT endpoint, end to end
 * against the BUILT package. A loopback stand-in plays an OpenAI-compatible
 * engine that records how many requests it holds at once and in which order
 * they arrive; each takes 300 ms.
 *
 * What is covered: with `maxConcurrent: 2`, batch work holds one slot and a
 * live pass takes the other at once; with `maxConcurrent: 1` the engine never holds two
 * requests, and a live dictation pass queued behind whole-file work is sent
 * before the batch requests that were waiting; endpoints on the same server
 * share one limit; an endpoint without the setting is unchanged (requests in
 * parallel); and the setting is ignored when it comes from per-call
 * credentials rather than the operator's `NEUROLINK_STT_ENDPOINTS`; a
 * request's timeout does not run while it waits for a slot; and an
 * all-zero recording (digital silence) is answered without the engine.
 *
 * Offline: the only upstream is the loopback stand-in.
 *
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-stt-engine-gate.ts
 */

import "./helpers/credentialFreeEnv.js";
import { createServer } from "node:http";

import { assertDistFresh } from "./helpers/distFreshness.js";
import { assert, defineSuite } from "./helpers/harness.js";
import { freePort, readRequestBody } from "./helpers/dashboardSuiteShared.js";

assertDistFresh({ entrypoints: ["dist/index.js"] });
process.env.NEUROLINK_SKIP_MCP = "true";

const RATE = 16000;
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
let inFlight = 0;
let maxInFlight = 0;
const arrivals: { path: string; bytes: number }[] = [];

const engine = createServer(async (req, res) => {
  const body = await readRequestBody(req);
  arrivals.push({ path: req.url ?? "", bytes: body.length });
  inFlight += 1;
  maxInFlight = Math.max(maxInFlight, inFlight);
  await new Promise((r) => setTimeout(r, 300));
  inFlight -= 1;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ text: "words here", language: "en" }));
});
await new Promise<void>((done) => engine.listen(port, "127.0.0.1", done));

// The operator's map, set before the package registers its endpoints.
process.env.NEUROLINK_STT_ENDPOINTS = JSON.stringify({
  gated: { baseURL: `${base}/one/v1`, model: "m", maxConcurrent: 1 },
  "gated-alias": { baseURL: `${base}/one/v1`, model: "m2" },
  open: { baseURL: `${base}/many/v1`, model: "m" },
  pair: { baseURL: `${base}/two/v1`, model: "m", maxConcurrent: 2 },
});
const { NeuroLink } = await import("../dist/index.js");
const nl = new NeuroLink();

const { test, runSuite } = defineSuite("STT engine concurrency limit", {
  offline: true,
  perTestTimeoutMs: 60_000,
});

function wav(seconds: number, kind: "hiss" | "tone" | "zero" = "hiss"): Buffer {
  const samples = Math.round(seconds * RATE);
  const out = Buffer.alloc(44 + samples * 2);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + samples * 2, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(RATE, 24);
  out.writeUInt32LE(RATE * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    // Faint hiss by default: an all-zero recording never reaches the engine.
    const v =
      kind === "tone"
        ? Math.sin((2 * Math.PI * 220 * i) / RATE) * 0.3
        : kind === "hiss"
          ? (i % 2 === 0 ? 1 : -1) / 32767
          : 0;
    out.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return out;
}

/** 1 s of tone then 1.5 s of silence, as 100 ms PCM frames. */
async function* liveFrames(): AsyncGenerator<Buffer> {
  const pcm = wav(2.5).subarray(44);
  const tone = wav(1, "tone").subarray(44);
  tone.copy(pcm, 0);
  for (let at = 0; at < pcm.length; at += RATE / 5) {
    yield pcm.subarray(at, at + RATE / 5);
    await new Promise<void>((r) => setImmediate(r));
  }
}

function reset(): void {
  arrivals.length = 0;
  maxInFlight = 0;
}

await runSuite(async () => {
  await test("maxConcurrent 1: the engine never holds two requests, and a live pass jumps the batch queue", async () => {
    reset();
    const batchAudio = wav(3);
    const batches = [1, 2, 3].map((n) =>
      nl.transcribe({
        audio: batchAudio,
        provider: n === 2 ? "gated-alias" : "gated",
      }),
    );
    await new Promise((r) => setTimeout(r, 100));
    const live = (async () => {
      for await (const event of nl.transcribeStream({
        audio: liveFrames(),
        provider: "gated",
        streaming: { vad: { engine: "energy" }, intervalMs: 60_000 },
      })) {
        void event;
      }
    })();
    await Promise.all([...batches, live]);
    assert(
      maxInFlight === 1,
      `the engine held ${maxInFlight} requests at once, expected 1`,
    );
    const liveAt = arrivals.findIndex((a) => a.bytes < batchAudio.length / 2);
    assert(
      liveAt > 0,
      "precondition: the live pass must reach the engine after the first batch request",
    );
    const batchBefore = arrivals
      .slice(0, liveAt)
      .filter((a) => a.bytes >= batchAudio.length / 2).length;
    assert(
      batchBefore === 1,
      `the live pass waited behind ${batchBefore} batch requests, expected only the one already running`,
    );
  });

  await test("a request's timeout starts when the engine takes it, not while it waits in the queue", async () => {
    reset();
    const audio = wav(1);
    // Six requests at 300 ms each on one slot: the last waits about 1.5 s,
    // longer than its own 1 s timeout, and must still be answered.
    const started = Date.now();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        nl.transcribe({ audio, provider: "gated", timeoutMs: 1000 }),
      ),
    );
    assert(
      Date.now() - started >= 1500,
      "precondition: the queue must outlast a single request's timeout",
    );
    const failed = results.filter((r) => r.status === "rejected").length;
    assert(
      failed === 0,
      `${failed} of 6 queued requests timed out while waiting for a slot`,
    );
    assert(
      arrivals.length === 6,
      `the engine received ${arrivals.length} of 6 queued requests`,
    );
  });

  await test("maxConcurrent 2: batch work holds one slot at most, so a live pass never waits behind files", async () => {
    reset();
    const batchAudio = wav(3);
    const batches = [1, 2, 3].map(() =>
      nl.transcribe({ audio: batchAudio, provider: "pair" }),
    );
    await new Promise((r) => setTimeout(r, 100));
    const live = (async () => {
      for await (const event of nl.transcribeStream({
        audio: liveFrames(),
        provider: "pair",
        streaming: { vad: { engine: "energy" }, intervalMs: 60_000 },
      })) {
        void event;
      }
    })();
    await Promise.all([...batches, live]);
    assert(
      maxInFlight === 2,
      `the engine held ${maxInFlight} at once, expected 2 (one file and the live pass)`,
    );
    const liveAt = arrivals.findIndex((a) => a.bytes < batchAudio.length / 2);
    const batchBefore = arrivals
      .slice(0, liveAt)
      .filter((a) => a.bytes >= batchAudio.length / 2).length;
    assert(
      batchBefore === 1,
      `the live pass reached the engine after ${batchBefore} files, expected only the one running`,
    );
  });

  await test("an endpoint without maxConcurrent is unchanged: requests run in parallel", async () => {
    reset();
    const audio = wav(1);
    await Promise.all(
      [1, 2, 3].map(() => nl.transcribe({ audio, provider: "open" })),
    );
    assert(
      maxInFlight === 3,
      `the ungated endpoint held ${maxInFlight} at once, expected 3`,
    );
  });

  await test("maxConcurrent from per-call credentials is ignored", async () => {
    reset();
    const audio = wav(1);
    await Promise.all(
      [1, 2, 3].map(() =>
        nl.transcribe({
          audio,
          provider: "percall",
          credentials: {
            stt: {
              endpoints: {
                percall: {
                  baseURL: `${base}/call/v1`,
                  model: "m",
                  maxConcurrent: 1,
                },
              },
            },
          },
        }),
      ),
    );
    assert(
      maxInFlight === 3,
      `a per-call limit was applied (${maxInFlight} at once), expected none`,
    );
  });

  await test("digital silence is answered without asking the engine; faint noise still goes to it", async () => {
    reset();
    const silent = await nl.transcribe({
      audio: wav(4, "zero"),
      provider: "open",
    });
    assert(silent.text === "", "an all-zero recording must come back empty");
    assert(
      arrivals.length === 0,
      "an all-zero recording must not reach the engine",
    );
    const faint = wav(1, "zero");
    faint.writeInt16LE(3, 44 + 200);
    await nl.transcribe({ audio: faint, provider: "open" });
    assert(
      arrivals.length === 1,
      "a recording with any sound must still reach the engine",
    );
  });

  await new Promise<void>((done) => engine.close(() => done()));
});
