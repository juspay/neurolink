#!/usr/bin/env tsx
/**
 * Tagged speech runs through the built SDK, a loopback chat endpoint and
 * registered TTS handlers. No provider credentials are required.
 */
import assert from "node:assert/strict";
import { NeuroLink, TTSProcessor } from "../dist/index.js";
import type {
  RunRequestEvent,
  RunSpeechRequest,
  TTSHandler,
} from "../dist/index.js";
import { defineSuite } from "./helpers/harness.js";
import "./helpers/requireFreshDist.js";
import { createServer } from "node:http";
import {
  chatCompletion,
  startScriptedChatServer,
} from "./helpers/mockChatServer.js";

const { test, runSuite } = defineSuite("Run speech", {
  offline: true,
  perTestTimeoutMs: 30_000,
});

const provider = "run-speech-fixture";
const originalHandlers = TTSProcessor.listProviders().map(
  (name) => [name, TTSProcessor.getHandler(name)!] as const,
);

function audioFor(text: string) {
  const buffer = Buffer.from(text);
  return { buffer, format: "mp3" as const, size: buffer.length };
}

async function withSpeech(
  reply: string,
  handler: TTSHandler,
  check: (sdk: NeuroLink, count: () => number) => Promise<void>,
) {
  const server = await startScriptedChatServer([
    chatCompletion({ content: reply }),
  ]);
  try {
    TTSProcessor.registerHandler(provider, handler);
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL: server.baseURL },
      },
    });
    await check(sdk, () => server.requestCount());
  } finally {
    await server.close();
  }
}

const options = {
  provider: "openai-compatible",
  model: "scripted-model",
  input: { text: "Speak this" },
  disableTools: true,
  disableInternalFallback: true,
  tts: { enabled: true, provider },
} as const;

async function collect(sdk: NeuroLink, request: RunSpeechRequest) {
  const events: RunRequestEvent<"speech">[] = [];
  for await (const event of sdk.run(request)) {
    events.push(event);
  }
  assert.equal(events[0]?.type, "start");
  assert.equal(events.filter((event) => event.type === "start").length, 1);
  assert.equal(
    events.filter((event) => event.type === "usage").length <= 1,
    true,
  );
  return events;
}

function payloads(events: RunRequestEvent<"speech">[]) {
  return events.filter((event) => event.type !== "usage");
}

for (const mode of ["direct", "response"] as const) {
  await test(`${mode} synthesis honours mode and speaks once`, async () => {
    const calls: string[] = [];
    await withSpeech(
      "Model answer",
      {
        isConfigured: () => true,
        synthesize: async (text) => {
          calls.push(text);
          return audioFor(text);
        },
      },
      async (sdk, count) => {
        const events = payloads(
          await collect(sdk, {
            kind: "speech",
            options: {
              ...options,
              tts: { ...options.tts, mode, useAiResponse: mode === "direct" },
            },
          }),
        );
        const expected = mode === "direct" ? "Speak this" : "Model answer";
        assert.equal(count(), mode === "direct" ? 0 : 1);
        assert.deepEqual(calls, [expected]);
        assert.deepEqual(
          events.map((event) => event.type),
          ["start", "media", "finish"],
        );
        const media = events[1];
        assert(media?.type === "media" && !media.stream);
        assert.equal(media.result.content, expected);
        assert.equal(media.result.ttsMetadata?.mode, mode);
        assert.equal(media.result.ttsMetadata?.success, true);
        assert.equal(media.audio, media.result.audio);
        assert.deepEqual(media.audio.buffer, Buffer.from(expected));
      },
    );
  });
}

for (const failMiddle of [false, true]) {
  await test(
    failMiddle
      ? "a failed segment preserves the other segments and reports one error"
      : "incremental speech delivers ordered segments and one aggregate",
    async () => {
      const calls: string[] = [];
      await withSpeech(
        "aaabbbccc",
        {
          isConfigured: () => true,
          maxTextLength: 3,
          synthesize: async (text) => {
            calls.push(text);
            if (failMiddle && text === "bbb") {
              throw new Error("fixture synthesis failed");
            }
            return audioFor(text);
          },
        },
        async (sdk, count) => {
          const events = payloads(
            await collect(sdk, {
              kind: "speech",
              stream: true,
              options: {
                ...options,
                tts: { ...options.tts, mode: "direct" },
              },
            }),
          );
          assert.equal(count(), 1);
          assert.deepEqual(calls, ["aaa", "bbb", "ccc"]);
          const expected = failMiddle ? ["aaa", "ccc"] : calls;
          assert.deepEqual(
            events.map((event) => event.type),
            [
              "start",
              ...expected.map(() => "media"),
              "media",
              failMiddle ? "error" : "finish",
            ],
          );
          for (const [index, text] of expected.entries()) {
            const event = events[index + 1];
            assert(event?.type === "media" && event.stream);
            assert(event.chunk.type === "tts_audio");
            assert.equal(event.chunk.audio.index, index);
            assert.equal(
              event.chunk.audio.isFinal,
              index === expected.length - 1,
            );
            assert.deepEqual(event.chunk.audio.data, Buffer.from(text));
          }
          const aggregate = events.at(-2);
          assert(aggregate?.type === "media" && !aggregate.stream);
          assert.equal(aggregate.result.content, "aaabbbccc");
          assert.equal(aggregate.result.audio, aggregate.audio);
          assert.deepEqual(
            aggregate.audio.buffer,
            Buffer.from(expected.join("")),
          );
          assert.equal(aggregate.audio.size, expected.length * 3);
          assert.equal(aggregate.result.ttsMetadata?.attempted, true);
          assert.equal(aggregate.result.ttsMetadata?.success, !failMiddle);
          assert.equal(typeof aggregate.result.ttsMetadata?.latency, "number");
          assert.equal(
            Boolean(aggregate.result.ttsMetadata?.error),
            failMiddle,
          );
          if (failMiddle) {
            const terminal = events.at(-1);
            assert(terminal?.type === "error");
            assert.equal(
              terminal.message,
              aggregate.result.ttsMetadata?.error?.message,
            );
          }
        },
      );
    },
  );
}

await test("total synthesis failure emits no aggregate or finish", async () => {
  await withSpeech(
    "Model answer",
    {
      isConfigured: () => true,
      synthesize: async () => {
        throw new Error("fixture synthesis failed");
      },
    },
    async (sdk) => {
      const events = await collect(sdk, {
        kind: "speech",
        stream: true,
        options,
      });
      assert.deepEqual(
        events.map((event) => event.type),
        ["start", "error"],
      );
    },
  );
});

await test("abort after an audio chunk suppresses the aggregate", async () => {
  const controller = new AbortController();
  await withSpeech(
    "aaabbbccc",
    {
      isConfigured: () => true,
      maxTextLength: 3,
      synthesize: async (text) => audioFor(text),
    },
    async (sdk) => {
      const seen: string[] = [];
      for await (const event of sdk.run({
        kind: "speech",
        stream: true,
        options: { ...options, abortSignal: controller.signal },
      })) {
        seen.push(event.type);
        if (event.type === "media") {
          assert(event.stream);
          controller.abort();
        }
      }
      assert.deepEqual(seen, ["start", "media", "error"]);
    },
  );
});

await test("abort interrupts a pending synthesis pull", async () => {
  const controller = new AbortController();
  const reason = new Error("speech deadline");
  let calls = 0;
  await withSpeech(
    "Model answer",
    {
      isConfigured: () => true,
      synthesize: async () => {
        calls++;
        controller.abort(reason);
        return new Promise<never>(() => {});
      },
    },
    async (sdk) => {
      const events = await collect(sdk, {
        kind: "speech",
        stream: true,
        options: { ...options, abortSignal: controller.signal },
      });
      assert.equal(calls, 1);
      assert.deepEqual(
        events.map((event) => event.type),
        ["start", "error"],
      );
      const terminal = events[1];
      assert.ok(
        terminal?.type === "error" && terminal.error === reason,
        "the abort reason was replaced by a generic error",
      );
    },
  );
});

await test("abort interrupts a pending non-streaming synthesis", async () => {
  const controller = new AbortController();
  const reason = new Error("speech deadline");
  let calls = 0;
  await withSpeech(
    "Model answer",
    {
      isConfigured: () => true,
      synthesize: async () => {
        calls++;
        return new Promise<never>(() => {});
      },
    },
    async (sdk) => {
      const started = Date.now();
      setTimeout(() => controller.abort(reason), 50);
      const events = await collect(sdk, {
        kind: "speech",
        stream: false,
        options: { ...options, abortSignal: controller.signal },
      });
      assert.equal(calls, 1);
      assert.deepEqual(
        events.map((event) => event.type),
        ["start", "error"],
      );
      const terminal = events[1];
      assert.ok(
        terminal?.type === "error" && terminal.error === reason,
        "the abort reason was replaced by a generic error",
      );
      assert.ok(Date.now() - started < 2000, "the abort waited for synthesis");
    },
  );
});

await test("an abort during cleanup ends the run without waiting out the release grace", async () => {
  // The chat source fails while a speech pull is still pending, so cleanup
  // waits (up to five seconds) for that pull to release. An abort arriving
  // during that wait must end the run at once.
  // One sentence, then a pause long enough for its speech pull to start, then
  // the stream fails.
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (payload: unknown) =>
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      chunk({
        id: "speech-cleanup",
        object: "chat.completion.chunk",
        created: 0,
        model: "scripted-model",
        choices: [
          {
            index: 0,
            delta: { content: "First sentence. " },
            finish_reason: null,
          },
        ],
      });
      setTimeout(() => {
        res.end(
          `data: ${JSON.stringify({ error: { message: "late source failure" } })}\n\n`,
        );
      }, 500);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseURL = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/v1`;
  const controller = new AbortController();
  let calls = 0;
  try {
    TTSProcessor.registerHandler(provider, {
      isConfigured: () => true,
      synthesize: async () => {
        calls++;
        // After the source has failed (500 ms) and cleanup is waiting.
        setTimeout(() => controller.abort(new Error("caller gave up")), 1_500);
        return new Promise<never>(() => {});
      },
    });
    const sdk = new NeuroLink({
      conversationMemory: { enabled: false },
      credentials: {
        openaiCompatible: { apiKey: "mock", baseURL },
      },
    });
    const started = Date.now();
    const events: RunRequestEvent<"speech">[] = [];
    for await (const event of sdk.run({
      kind: "speech",
      stream: true,
      options: {
        ...options,
        // Flush the first sentence at once so its pull is pending when the
        // source fails.
        tts: { ...options.tts, streamingBufferSize: 1 },
        abortSignal: controller.signal,
      },
    })) {
      events.push(event);
    }
    const elapsed = Date.now() - started;
    assert.ok(
      calls > 0,
      "no speech pull was pending, so the case proved nothing",
    );
    assert.equal(events.at(-1)?.type, "error");
    assert.ok(
      elapsed < 4_000,
      "the run waited out the release grace after the abort",
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

try {
  await runSuite();
} finally {
  TTSProcessor.clearHandlers();
  for (const [name, handler] of originalHandlers) {
    TTSProcessor.registerHandler(name, handler);
  }
}
