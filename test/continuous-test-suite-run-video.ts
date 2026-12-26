#!/usr/bin/env tsx
/**
 * A registered video handler lets us close a public run while its render is
 * pending and compare the exact bytes and options with generate().
 */
import assert from "node:assert/strict";
import { NeuroLink, VideoProcessor } from "../dist/index.js";
import type {
  RunRequestEvent,
  RunVideoOptions,
  VideoGenerationResult,
} from "../dist/index.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import { defineSuite } from "./helpers/harness.js";

assertDistFresh();

const { test, runSuite } = defineSuite("Run video", {
  offline: true,
  perTestTimeoutMs: 15_000,
});

const sdk = new NeuroLink({
  conversationMemory: { enabled: false },
  credentials: {
    openaiCompatible: { apiKey: "mock", baseURL: "http://127.0.0.1:1/v1" },
  },
});

const rendered: VideoGenerationResult = {
  data: Buffer.from([0, 1, 2, 255]),
  mediaType: "video/mp4",
  metadata: {
    model: "rendered-model",
    duration: 6,
    resolution: "1080p",
    interactionId: "render-1",
    tokenUsage: { input: 7, output: 11, total: 18 },
  },
};

function options(provider: string): RunVideoOptions {
  return {
    provider: "openai-compatible",
    model: "gpt-4o-mini",
    disableInternalFallback: true,
    input: { text: "A paper boat drifting downstream" },
    output: {
      mode: "video",
      video: {
        provider,
        model: "gemini-omni-1.2-flash",
        resolution: "1080p",
        length: 6,
        aspectRatio: "16:9",
        audio: false,
        seed: 7,
      },
    },
    timeout: 10_000,
  };
}

async function collect(call: RunVideoOptions) {
  const events: RunRequestEvent<"video">[] = [];
  for await (const event of sdk.run({ kind: "video", options: call })) {
    events.push(event);
  }
  return events;
}

await test("one render preserves the native video, usage and handler options", async () => {
  const calls: unknown[] = [];
  const call = options("run-video-complete");
  VideoProcessor.registerHandler("run-video-complete", {
    isConfigured: () => true,
    generate: async (image, prompt, handlerOptions, region) => {
      const { abortSignal, ...settings } = handlerOptions;
      assert.ok(abortSignal && !abortSignal.aborted);
      calls.push({ image, prompt, settings, region });
      return rendered;
    },
  });

  const legacy = await sdk.generate(call);
  assert.equal(calls.length, 1);
  assert.deepEqual(legacy.video, rendered);
  const events = await collect(call);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "media", "usage", "finish"],
  );
  const media = events[1];
  assert.ok(media?.type === "media" && media.kind === "video");
  assert.equal(media.video, media.result.video);
  assert.deepEqual(media.video, legacy.video);
  assert.equal(media.result.provider, legacy.provider);
  assert.equal(media.result.model, legacy.model);
  const usage = events[2];
  assert.ok(usage?.type === "usage");
  assert.deepEqual(usage.usage, legacy.usage);
  assert.equal(usage.usage.total, 18);
  assert.equal(call.abortSignal, undefined);
  assert.equal(call.output.video?.abortSignal, undefined);
});

await test("closing at start and a pre-aborted video signal submit no render", async () => {
  let calls = 0;
  VideoProcessor.registerHandler("run-video-early", {
    isConfigured: () => true,
    generate: async () => {
      calls++;
      return rendered;
    },
  });
  const call = options("run-video-early");
  const iterator = sdk.run({ kind: "video", options: call });
  const start = await iterator.next();
  assert.ok(!start.done && start.value.type === "start");
  assert.equal((await iterator.return(undefined)).done, true);
  const controller = new AbortController();
  const reason = new Error("cancel before dispatch");
  controller.abort(reason);
  assert.ok(call.output.video);
  call.output.video.abortSignal = controller.signal;
  const events = await collect(call);
  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "error"],
  );
  const error = events[1];
  assert.ok(error?.type === "error");
  assert.equal(error.error, reason);
  assert.equal(calls, 0);
});

for (const source of [
  "request",
  "video",
  "return",
  "return with input: undefined",
] as const) {
  await test(`pending render stops on ${source} without a successful terminal event`, async () => {
    const provider = `run-video-${source}`;
    const call = options(provider);
    const caller = new AbortController();
    const video = new AbortController();
    call.abortSignal = caller.signal;
    assert.ok(call.output.video);
    call.output.video.abortSignal = video.signal;
    let calls = 0;
    let aborts = 0;
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    VideoProcessor.registerHandler(provider, {
      isConfigured: () => true,
      generate: async (_image, _prompt, settings) => {
        calls++;
        const signal = settings.abortSignal;
        assert.ok(signal && !signal.aborted);
        return new Promise<VideoGenerationResult>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              aborts++;
              // A completion racing cancellation must never become media.
              resolve(rendered);
            },
            { once: true },
          );
          started();
        });
      },
    });

    // An optional spread can leave `input: undefined` on the request; it
    // must get the same close-to-cancel behaviour as an omitted `input`.
    const iterator =
      source === "return with input: undefined"
        ? sdk.run({ kind: "video", input: undefined, options: call } as never)
        : sdk.run({ kind: "video", options: call });
    const start = await iterator.next();
    assert.ok(!start.done && start.value.type === "start");
    const next = iterator.next();
    try {
      await Promise.race([
        pending,
        next.then(() => {
          throw new Error("run settled before the handler started");
        }),
      ]);
      if (source === "return" || source === "return with input: undefined") {
        const closed = iterator.return(undefined);
        assert.equal(aborts, 1);
        assert.equal((await next).done, true);
        assert.equal((await closed).done, true);
        assert.equal(caller.signal.aborted, false);
        assert.equal(video.signal.aborted, false);
      } else {
        const reason = new Error("cancel pending video");
        (source === "request" ? caller : video).abort(reason);
        const terminal = await next;
        assert.ok(!terminal.done && terminal.value.type === "error");
        assert.equal(terminal.value.error, reason);
      }
      assert.equal((await iterator.next()).done, true);
      assert.equal(aborts, 1);
      assert.equal(calls, 1);
    } finally {
      caller.abort();
      video.abort();
      await iterator.return(undefined);
    }
  });
}

await test("a failed render emits a single error and is never resubmitted", async () => {
  let calls = 0;
  VideoProcessor.registerHandler("run-video-failure", {
    isConfigured: () => true,
    generate: async () => {
      calls++;
      throw new Error("render failed");
    },
  });
  const events = await collect(options("run-video-failure"));
  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "error"],
  );
  assert.equal(calls, 1);
});

await runSuite();
