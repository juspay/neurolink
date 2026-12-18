#!/usr/bin/env tsx
/**
 * Continuous Test Suite: the four dictation features of `transcribe`.
 *
 *   1. Dictation formatting (`correction.format` → `formatted`).
 *   2. The whole-document pass of a stream (`document` → a `document` event).
 *   3. Per-endpoint concurrency (`STTEndpointConfig.maxConcurrent`).
 *   4. Language preferences (`languagePreferences`).
 *
 * Each is checked on, off (the result is exactly what it was without the
 * option), without credentials (the pass is skipped and reported), and with
 * its model failing (the transcript still returns and the pass is marked
 * `error`). Everything goes through the public surface (`NeuroLink` and the
 * root exports of `../dist/index.js`). Engines are synthetic handlers
 * registered through `STTProcessor.registerHandler` or a loopback
 * OpenAI-compatible server; the text model is a loopback OpenAI-wire chat
 * server reached through per-call credentials. No API key is read and
 * nothing leaves this machine.
 *
 * Run: pnpm run test:transcribe:dictation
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
  STTProcessor,
  formatDictationText,
  joinFormatted,
} from "../dist/index.js";
import type {
  NeurolinkCredentials,
  STTHandler,
  STTOptions,
  STTResult,
  TranscribeResult,
  TranscribeStreamEvent,
} from "../dist/index.js";

const { test, runSuite } = defineSuite("Transcribe (dictation features)", {
  offline: true,
});

// ---------------------------------------------------------------------------
// Environment: no provider, decision model or STT default configured.
// ---------------------------------------------------------------------------

for (const name of [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_STT_API_KEY",
  "OPENAI_STT_BASE_URL",
  "OPENAI_STT_PRIOR_LANGUAGE_FORM",
  "ANTHROPIC_API_KEY",
  "GOOGLE_AI_API_KEY",
  "GEMINI_API_KEY",
  "LITELLM_API_KEY",
  "LITELLM_BASE_URL",
  "NEUROLINK_STT_PROVIDER",
  "NEUROLINK_STT_ENDPOINTS",
  "NEUROLINK_STT_REWRITE_PROVIDER",
  "NEUROLINK_STT_REWRITE_MODEL",
  "TYPESAFE_API_KEY",
  "AI_GATEWAY_API_KEY",
  "LAYA_API_KEY",
  "XOR_API_KEY",
  "PERPLEXITY_API_KEY",
  "CLOUDFLARE_API_KEY",
  "SUBQ_API_KEY",
  "SCALEDOWN_API_KEY",
]) {
  delete process.env[name];
}
process.env.NEUROLINK_WHISTLE_AUTO_DOWNLOAD = "0";
process.env.NEUROLINK_WHISTLE_DIR = tempDir("neurolink-whistle-empty-");

// ---------------------------------------------------------------------------
// Loopback text model: answers each chat request through `reply`.
// ---------------------------------------------------------------------------

type ChatRequest = { system: string; user: string };
type ChatReply = { content: string } | { status: number };

let reply: (request: ChatRequest) => ChatReply = () => ({ content: "" });
const chatRequests: ChatRequest[] = [];

const chat = createHttpServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    const text = (role: string): string =>
      (body.messages ?? [])
        .filter((m) => m.role === role)
        .map((m) =>
          typeof m.content === "string"
            ? m.content
            : Array.isArray(m.content)
              ? m.content
                  .map((p) => (p as { text?: string }).text ?? "")
                  .join("")
              : "",
        )
        .join("\n");
    const request = { system: text("system"), user: text("user") };
    chatRequests.push(request);
    const answer = reply(request);
    if ("status" in answer) {
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "stand-in failure" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "stand-in",
        object: "chat.completion",
        created: 1,
        model: "stand-in-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: answer.content },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
      }),
    );
  });
});
await new Promise<void>((resolve) => chat.listen(0, "127.0.0.1", resolve));
const CHAT_URL = `http://127.0.0.1:${(chat.address() as AddressInfo).port}/v1`;

/** The text model, as a call's own credentials. */
const CREDENTIALS: NeurolinkCredentials = {
  openai: { apiKey: "sk-stand-in", baseURL: CHAT_URL },
};
const MODEL = { provider: "openai", model: "stand-in-model" } as const;

// ---------------------------------------------------------------------------
// Synthetic engines and audio
// ---------------------------------------------------------------------------

function wavOf(samples: Float32Array): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** One second of low noise: a recording for the batch path. */
const AUDIO = (() => {
  const samples = new Float32Array(16000);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.sin(i / 7) * 0.05;
  }
  return wavOf(samples);
})();

/** PCM16 frames of two shaped-noise bursts: two utterances for the energy gate. */
function twoUtterances(): AsyncGenerator<Buffer> {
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
  const pcm = wavOf(Float32Array.from(out)).subarray(44);
  return (async function* frames() {
    for (let at = 0; at < pcm.length; at += 3200) {
      yield pcm.subarray(at, at + 3200);
      await new Promise<void>((r) => setImmediate(r));
    }
  })();
}

/** A synthetic engine answering `answer`; records the options it was handed. */
function engine(
  name: string,
  answer: Omit<Partial<STTResult>, "metadata"> & {
    text: string;
    metadata?: Record<string, unknown>;
  },
): { calls: STTOptions[] } {
  const calls: STTOptions[] = [];
  const handler: STTHandler = {
    isConfigured: () => true,
    getSupportedFormats: () => ["wav"],
    transcribe: async (_audio, options = {}) => {
      calls.push(options);
      return {
        confidence: 1,
        ...answer,
        metadata: { latency: 0, ...answer.metadata },
      };
    },
  };
  STTProcessor.registerHandler(name, handler);
  return { calls };
}

async function collect(
  stream: AsyncIterable<TranscribeStreamEvent>,
): Promise<TranscribeStreamEvent[]> {
  const events: TranscribeStreamEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

const STREAM = { vad: { engine: "energy" as const } };

// ===========================================================================
// 1. Dictation formatting
// ===========================================================================

engine("dict-notes", { text: "buy milk new line call mom and pay rent" });
const FORMAT = {
  rewrite: false as const,
  guard: "none" as const,
  format: { target: "notes" as const, ...MODEL },
};

await test("format on: formatted carries the meaning pass's text, text stays the transcript, and the pass reports its tokens", async () => {
  reply = ({ user }) => ({
    content: user.replace("Call mom and pay rent", "Call mom and pay rent."),
  });
  const nl = new NeuroLink();
  const before = chatRequests.length;
  const result = await nl.transcribe({
    audio: AUDIO,
    provider: "dict-notes",
    correction: FORMAT,
    credentials: CREDENTIALS,
  });
  assertEqual(
    result.text,
    "buy milk new line call mom and pay rent",
    "text must be the transcript, untouched by formatting",
  );
  assertEqual(
    result.formatted?.text,
    "Buy milk\nCall mom and pay rent.",
    "formatted must hold the meaning pass's text",
  );
  assertEqual(chatRequests.length - before, 1, "one model call");
  const pass = result.passes?.find((p) => p.pass === "format");
  assertEqual(pass?.status, "ok", "the pass must report ok");
  assertEqual(pass?.calls, 1, "the pass must count its call");
  assertEqual(pass?.usage?.total, 12, "the pass must report its tokens");
  assert(
    typeof result.timings.formatMs === "number",
    "timings must carry formatMs",
  );
});

await test("format smart:false: spoken commands by rule, no model call", async () => {
  const nl = new NeuroLink();
  const before = chatRequests.length;
  const result = await nl.transcribe({
    audio: AUDIO,
    provider: "dict-notes",
    correction: { ...FORMAT, format: { target: "notes", smart: false } },
  });
  assertEqual(result.formatted?.text, "Buy milk\nCall mom and pay rent");
  assertEqual(chatRequests.length, before, "no model call");
  assertEqual(result.passes?.[0]?.status, "skipped");
  assertEqual(result.passes?.[0]?.reason, "smart off");
});

await test("format off: no formatted, no passes, no model call, same text as before", async () => {
  const nl = new NeuroLink();
  const before = chatRequests.length;
  const result = await nl.transcribe({
    audio: AUDIO,
    provider: "dict-notes",
    correction: { rewrite: false, guard: "none" },
    credentials: CREDENTIALS,
  });
  assertEqual(result.text, "buy milk new line call mom and pay rent");
  assert(!("formatted" in result), "formatted must be absent");
  assert(!("passes" in result), "passes must be absent");
  assert(result.timings.formatMs === undefined, "formatMs must be absent");
  assertEqual(chatRequests.length, before, "no model call");
});

await test("format without credentials on a strict instance: skipped and reported, rule-based text kept", async () => {
  const strict = new NeuroLink({ strictCredentials: true });
  const before = chatRequests.length;
  const result = await strict.transcribe({
    audio: AUDIO,
    provider: "dict-notes",
    correction: FORMAT,
  });
  assertEqual(chatRequests.length, before, "no model call");
  assertEqual(result.formatted?.text, "Buy milk\nCall mom and pay rent");
  assertEqual(result.passes?.[0]?.status, "skipped");
  assertEqual(result.passes?.[0]?.reason, "no credentials");
  assertEqual(result.passes?.[0]?.calls, 0);
  assert(
    (result.missingCredentials ?? []).includes("format"),
    "missingCredentials must name the format pass",
  );
});

await test("format with the model failing: the transcript returns, the pass is error, formatted is the rule-based text", async () => {
  reply = () => ({ status: 500 });
  const nl = new NeuroLink();
  const result = await nl.transcribe({
    audio: AUDIO,
    provider: "dict-notes",
    correction: FORMAT,
    credentials: CREDENTIALS,
  });
  assertEqual(result.text, "buy milk new line call mom and pay rent");
  assertEqual(result.formatted?.text, "Buy milk\nCall mom and pay rent");
  assertEqual(result.passes?.[0]?.status, "error");
});

await test("format: an answer that loses words is refused and reported as error", async () => {
  reply = () => ({ content: "Buy milk" });
  const nl = new NeuroLink();
  const result = await nl.transcribe({
    audio: AUDIO,
    provider: "dict-notes",
    correction: FORMAT,
    credentials: CREDENTIALS,
  });
  assertEqual(result.formatted?.text, "Buy milk\nCall mom and pay rent");
  assertEqual(result.passes?.[0]?.status, "error");
});

await test("format: an answer that drops a negation is refused, even when the word survives inside another word", async () => {
  engine("dict-negation", { text: "I do not want the notes" });
  reply = () => ({ content: "I do want the notes." });
  const nl = new NeuroLink();
  const result = await nl.transcribe({
    audio: AUDIO,
    provider: "dict-negation",
    correction: { ...FORMAT, format: { target: "prose", ...MODEL } },
    credentials: CREDENTIALS,
  });
  assertEqual(result.passes?.[0]?.status, "error", "the answer is refused");
  assert(
    (result.formatted?.text ?? "").includes("not"),
    "the formatted text keeps the negation",
  );
});

/** The meaning pass on `said`, the model answering `answer`; returns the result. */
async function composeWith(
  name: string,
  said: string,
  answer: string,
  format: Record<string, unknown>,
  correction: Record<string, unknown> = {},
): Promise<TranscribeResult> {
  engine(name, { text: said });
  reply = () => ({ content: answer });
  return new NeuroLink().transcribe({
    audio: AUDIO,
    provider: name,
    correction: {
      ...FORMAT,
      ...correction,
      format: { target: "prose", ...MODEL, ...format },
    },
    credentials: CREDENTIALS,
  });
}

await test("format: a negation dropped from a long text is refused, whatever the word budget", async () => {
  const result = await composeWith(
    "dict-long-negation",
    "do not ship it today unless the new build passes every check and the release manager confirms the rollback plan",
    "Ship it today unless the new build passes every check and the release manager confirms the rollback plan.",
    {},
  );
  assertEqual(result.passes?.[0]?.status, "error");
  assertEqual(result.passes?.[0]?.reason, "lost a negation");
});

await test("format: an answer that changes a written number is refused", async () => {
  const result = await composeWith(
    "dict-number",
    "please send 1234 to the team today",
    "Please send 5678 to the team today.",
    {},
  );
  assertEqual(result.passes?.[0]?.status, "error");
  assertEqual(result.passes?.[0]?.reason, "changed a number");
});

await test("format: a repeated word is kept verbatim, and may go only with cleanup clean", async () => {
  const said = "wait wait here for the team";
  const answer = "Wait here for the team.";
  const verbatim = await composeWith("dict-repeat", said, answer, {});
  assertEqual(verbatim.passes?.[0]?.status, "error", "verbatim refuses it");
  const clean = await composeWith(
    "dict-repeat-clean",
    said,
    answer,
    {},
    {
      cleanup: "clean",
    },
  );
  assertEqual(clean.passes?.[0]?.status, "ok", "clean allows it");
});

await test("format commands:false: the model is told so, and an answer that turns a spoken command into a mark is refused", async () => {
  const result = await composeWith(
    "dict-literal",
    "hello comma friend how are you",
    "Hello, friend how are you?",
    { commands: false },
  );
  assertEqual(result.passes?.[0]?.status, "error");
  assert(
    chatRequests[chatRequests.length - 1].system.includes(
      "not formatting commands",
    ),
    "the prompt carries the setting",
  );
});

await test("format: a negation moved to another action is refused", async () => {
  const result = await composeWith(
    "dict-moved-negation",
    "do not call Alex and email Sam",
    "Call Alex and do not email Sam.",
    {},
  );
  assertEqual(result.passes?.[0]?.reason, "lost a negation");
  const contracted = await composeWith(
    "dict-contraction",
    "do not call Alex and email Sam",
    "Don't call Alex and email Sam.",
    {},
  );
  assertEqual(contracted.passes?.[0]?.status, "ok", "don't is the same");
});

await test("format: a written amount keeps its value, and a spoken amount needs a written one", async () => {
  const inflated = await composeWith(
    "dict-value",
    "pay 1000 now to the vendor",
    "Pay 10000 now to the vendor.",
    {},
  );
  assertEqual(inflated.passes?.[0]?.reason, "changed a number");
  const grouped = await composeWith(
    "dict-grouped",
    "pay 1000 now to the vendor",
    "Pay 1,000 now to the vendor.",
    {},
  );
  assertEqual(grouped.passes?.[0]?.status, "ok", "1,000 is the same value");
  const dropped = await composeWith(
    "dict-spoken-amount",
    "pay twenty five dollars today to the vendor",
    "Pay today to the vendor.",
    {},
  );
  assertEqual(dropped.passes?.[0]?.status, "error", "the amount was lost");
  const written = await composeWith(
    "dict-spoken-written",
    "pay twenty five dollars today to the vendor",
    "Pay $25 today to the vendor.",
    {},
  );
  assertEqual(written.passes?.[0]?.status, "ok", "$25 replaces the words");
});

await test("format commands:false: list cues are the speaker's words too", async () => {
  const result = await composeWith(
    "dict-literal-cue",
    "send the next point tomorrow",
    "Send tomorrow.",
    { commands: false },
  );
  assertEqual(result.passes?.[0]?.status, "error");
});

await test("format code: the composed text keeps its indentation", async () => {
  const result = await composeWith(
    "dict-indent",
    "if ready return value",
    "if ready:\n    return value",
    { target: "code" },
  );
  assertEqual(result.passes?.[0]?.status, "ok");
  assertEqual(result.formatted?.text, "if ready:\n    return value");
});

await test("format only (rewrite false, no dictionary): the transcript's text is exactly the engine's", async () => {
  const said = "We have time.\n\nPlease call tomorrow.";
  engine("dict-format-only", { text: said });
  const result = await new NeuroLink().transcribe({
    audio: AUDIO,
    provider: "dict-format-only",
    correction: {
      rewrite: false,
      guard: "none",
      format: { target: "prose", smart: false },
    },
  });
  assertEqual(result.text, said);
  assert(result.formatted !== undefined, "formatting still ran");
});

await test("format: a caller's prompt replaces the built-in one", async () => {
  reply = ({ user }) => ({ content: user });
  const nl = new NeuroLink();
  await nl.transcribe({
    audio: AUDIO,
    provider: "dict-notes",
    correction: {
      ...FORMAT,
      format: { ...FORMAT.format, prompt: "HOUSE STYLE PROMPT" },
    },
    credentials: CREDENTIALS,
  });
  const last = chatRequests[chatRequests.length - 1];
  assert(
    last.system.startsWith("HOUSE STYLE PROMPT"),
    "the system prompt must be the caller's",
  );
});

await test("format streaming: final carries a preview, corrected carries the settled formatting with its join", async () => {
  engine("dict-stream", { text: "call mom" });
  reply = ({ user }) => ({ content: user });
  const nl = new NeuroLink();
  const events = await collect(
    nl.transcribeStream({
      audio: twoUtterances(),
      provider: "dict-stream",
      correction: FORMAT,
      credentials: CREDENTIALS,
      streaming: STREAM,
    }),
  );
  const finals = events.filter((e) => e.type === "final");
  const corrected = events.filter((e) => e.type === "corrected");
  assert(finals.length >= 2, "two utterances");
  assert(
    finals.every((e) => e.type === "final" && e.formatted !== undefined),
    "every final carries a preview",
  );
  const joins = corrected.map((e) =>
    e.type === "corrected" ? e.formatted?.join : undefined,
  );
  assertEqual(joins[0], "none", "the first utterance starts the text");
  assertEqual(joins[1], "space", "the next one continues it");
  assert(
    corrected.every(
      (e) => e.type === "corrected" && e.passes?.[0]?.pass === "format",
    ),
    "every corrected event reports the format pass",
  );
});

await test("format streaming: utterances join in the order spoken even when the later second opinion finishes first", async () => {
  engine("dict-order", { text: "call mom" });
  let seconds = 0;
  STTProcessor.registerHandler("dict-order-second", {
    isConfigured: () => true,
    getSupportedFormats: () => ["wav"],
    transcribe: async () => {
      // The first utterance's second opinion is the slow one.
      const delay = seconds++ === 0 ? 700 : 20;
      await new Promise<void>((r) => setTimeout(r, delay));
      return { text: "call mom", confidence: 1, metadata: { latency: delay } };
    },
  });
  const nl = new NeuroLink();
  const events = await collect(
    nl.transcribeStream({
      audio: twoUtterances(),
      provider: "dict-order",
      correction: {
        rewrite: false,
        guard: "none",
        secondOpinion: { provider: "dict-order-second" },
        format: { target: "prose", smart: false },
      },
      streaming: STREAM,
    }),
  );
  const byUtterance = new Map<number, string | undefined>();
  for (const e of events) {
    if (e.type === "corrected") {
      byUtterance.set(e.utterance, e.formatted?.join);
    }
  }
  const ids = [...byUtterance.keys()].sort((a, b) => a - b);
  assert(ids.length >= 2, "two utterances");
  assertEqual(
    byUtterance.get(ids[0]),
    "none",
    "the first spoken starts the text",
  );
  assertEqual(byUtterance.get(ids[1]), "space", "the second continues it");
});

await test("formatDictationText: a hyphenated word keeps its hyphen; a hyphenated command still applies", () => {
  const out = formatDictationText("a well-known route new-line next stop", {
    target: "notes",
  });
  assert(out.text.includes("well-known"), "the hyphen is kept");
  assert(out.text.includes("\n"), "new-line is still a break");
});

await test("formatDictationText: a dictated comma before a break stays; a paragraph gap carries with an item said at the end", () => {
  const comma = formatDictationText("hello comma new line friends", {
    target: "notes",
  });
  assertEqual(comma.text, "Hello,\nFriends");
  const state = { atStart: true };
  formatDictationText(
    "shopping new paragraph bullet point",
    { target: "notes" },
    state,
  );
  const item = formatDictationText("milk", { target: "notes" }, state);
  assertEqual(item.join, "paragraph");
  assertEqual(item.insert, "\n\n- Milk");
});

await test("formatDictationText and joinFormatted are public and need no model", () => {
  const a = formatDictationText("buy milk new line", { target: "notes" });
  const state = { atStart: false, pending: "line" as const };
  const b = formatDictationText("call mom", { target: "notes" }, state);
  assertEqual(b.join, "line", "a spoken break carries to the next text");
  assertEqual(joinFormatted("notes", [a, b]).text, "Buy milk\nCall mom");
  assertEqual(
    formatDictationText("git push dash dash force", { target: "terminal" })
      .text,
    "git push --force",
  );
});

// ===========================================================================
// 2. Whole-document pass
// ===========================================================================

engine("dict-doc", { text: "Alpha beta gamma." });
const DOCUMENT_REQUEST = {
  provider: "dict-doc",
  streaming: STREAM,
  document: { ...MODEL, gate: false },
};
const paragraphs = ({ user }: ChatRequest): ChatReply => ({
  content: user.replace(/\. (?=\S)/gu, ".\n\n"),
});

function documentOf(events: TranscribeStreamEvent[]) {
  const documents = events.filter((e) => e.type === "document");
  assertEqual(documents.length, 1, "exactly one document event");
  const [doc] = documents;
  if (doc.type !== "document") {
    throw new Error("not a document event");
  }
  return doc;
}

await test("document on: one event after the last utterance, with the re-read text, status ok and tokens", async () => {
  reply = paragraphs;
  const nl = new NeuroLink();
  const events = await collect(
    nl.transcribeStream({
      ...DOCUMENT_REQUEST,
      audio: twoUtterances(),
      credentials: CREDENTIALS,
    }),
  );
  const doc = documentOf(events);
  assertEqual(events[events.length - 1].type, "document", "sent last");
  assertEqual(doc.status, "ok");
  assertEqual(doc.changed, true);
  assertEqual(doc.typed, "Alpha beta gamma. Alpha beta gamma.");
  assertEqual(doc.text, "Alpha beta gamma.\n\nAlpha beta gamma.");
  assertEqual(doc.utterances.length, 2);
  assertEqual(doc.report.usage?.total, 12, "the pass reports its tokens");
  assertEqual(doc.report.calls, 1);
});

await test("document on, with formatting: it re-reads the formatted utterances for the target", async () => {
  reply = ({ user }) => ({ content: user });
  const nl = new NeuroLink();
  const events = await collect(
    nl.transcribeStream({
      ...DOCUMENT_REQUEST,
      correction: {
        rewrite: false,
        guard: "none",
        format: { target: "chat", smart: false },
      },
      audio: twoUtterances(),
      credentials: CREDENTIALS,
    }),
  );
  const doc = documentOf(events);
  assertEqual(doc.target, "chat");
  assertEqual(doc.status, "ok");
  assertEqual(doc.changed, false, "an unchanged answer changes nothing");
  assertEqual(doc.text, doc.typed);
});

await test("document with correction switched off: the utterances are re-read as the engine wrote them", async () => {
  reply = paragraphs;
  const events = await collect(
    new NeuroLink().transcribeStream({
      ...DOCUMENT_REQUEST,
      correction: { enabled: false, format: { target: "notes" } },
      audio: twoUtterances(),
      credentials: CREDENTIALS,
    }),
  );
  const doc = documentOf(events);
  assertEqual(doc.typed, "Alpha beta gamma. Alpha beta gamma.");
  assertEqual(doc.utterances.length, 2);
  assert(
    !events.some((e) => e.type === "final" && e.formatted),
    "no formatting preview when correction is off",
  );
});

await test("document off: no document event and no model call", async () => {
  const nl = new NeuroLink();
  const before = chatRequests.length;
  const events = await collect(
    nl.transcribeStream({
      provider: "dict-doc",
      streaming: STREAM,
      audio: twoUtterances(),
      credentials: CREDENTIALS,
    }),
  );
  assert(!events.some((e) => e.type === "document"), "no document event");
  assertEqual(chatRequests.length, before, "no model call");
});

await test("document without credentials on a strict instance: skipped, reported, and named in MISSING_CREDENTIAL", async () => {
  const strict = new NeuroLink({ strictCredentials: true });
  const before = chatRequests.length;
  const events = await collect(
    strict.transcribeStream({ ...DOCUMENT_REQUEST, audio: twoUtterances() }),
  );
  const doc = documentOf(events);
  assertEqual(chatRequests.length, before, "no model call");
  assertEqual(doc.status, "skipped");
  assertEqual(doc.reason, "no credentials");
  assertEqual(doc.text, doc.typed, "the utterances stand");
  const missing = events.find(
    (e) => e.type === "error" && e.code === "MISSING_CREDENTIAL",
  );
  assert(
    missing?.type === "error" &&
      (missing.missingCredentials ?? []).includes("document"),
    "the stream must name the document pass as skipped",
  );
});

await test("document with the model failing: status error, the utterances stand", async () => {
  reply = () => ({ status: 500 });
  const nl = new NeuroLink();
  const events = await collect(
    nl.transcribeStream({
      ...DOCUMENT_REQUEST,
      audio: twoUtterances(),
      credentials: CREDENTIALS,
    }),
  );
  const doc = documentOf(events);
  assertEqual(doc.status, "error");
  assertEqual(doc.changed, false);
  assertEqual(doc.text, doc.typed);
  assert(
    events.filter((e) => e.type === "final").length >= 2,
    "the transcript still arrives",
  );
});

// ===========================================================================
// 3. Per-endpoint concurrency
// ===========================================================================

/**
 * An OpenAI-compatible engine that holds each request until released,
 * recording arrival order (by the `prompt` field) and peak concurrency.
 */
async function heldEngine() {
  const arrived: string[] = [];
  const waiting: Array<() => void> = [];
  let inFlight = 0;
  let peak = 0;
  let failNext = false;
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("latin1");
      const tag =
        body.match(/name="prompt"\r\n\r\n([^\r]*)/u)?.[1] ?? "untagged";
      arrived.push(tag);
      inFlight++;
      peak = Math.max(peak, inFlight);
      const fail = failNext;
      failNext = false;
      waiting.push(() => {
        inFlight--;
        res.writeHead(fail ? 500 : 200, {
          "content-type": "application/json",
        });
        res.end(
          JSON.stringify(
            fail
              ? { error: { message: "busy" } }
              : { text: tag, language: "en" },
          ),
        );
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    arrived,
    peak: () => peak,
    failNext: () => {
      failNext = true;
    },
    /** Answer the oldest held request. */
    releaseOne: () => waiting.shift()?.(),
    releaseAll: () => {
      while (waiting.length) {
        waiting.shift()?.();
      }
    },
    waitFor: async (n: number) => {
      for (let i = 0; i < 400 && arrived.length < n; i++) {
        await new Promise<void>((r) => setTimeout(r, 10));
      }
      assert(arrived.length >= n, `expected ${n} engine requests`);
    },
    /** Lets queued work that could start reach the server. */
    settle: () => new Promise<void>((r) => setTimeout(r, 150)),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function endpointCredentials(
  baseURL: string,
  maxConcurrent?: number,
): NeurolinkCredentials {
  return {
    stt: {
      endpoints: {
        gated: {
          baseURL,
          ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
        },
      },
    },
  };
}

const call = (
  nl: NeuroLink,
  credentials: NeurolinkCredentials,
  tag: string,
  extra: Record<string, unknown> = {},
): Promise<TranscribeResult> =>
  nl.transcribe({
    audio: AUDIO,
    provider: "gated",
    prompt: tag,
    credentials,
    ...extra,
  });

await test("maxConcurrent on: the limit holds across NeuroLink instances on one base URL", async () => {
  const server = await heldEngine();
  const creds = endpointCredentials(`${server.url}/v1`, 1);
  const calls = [
    call(new NeuroLink(), creds, "a"),
    call(new NeuroLink(), creds, "b"),
    call(new NeuroLink(), creds, "c"),
  ];
  await server.waitFor(1);
  await server.settle();
  assertEqual(server.arrived.length, 1, "only one request in flight");
  for (let i = 0; i < 3; i++) {
    await server.waitFor(i + 1);
    server.releaseOne();
  }
  const results = await Promise.all(calls);
  assertEqual(server.peak(), 1, "never more than one at once");
  assertEqual(results.map((r) => r.text).join(""), "abc");
  await server.close();
});

await test("maxConcurrent: a live request goes ahead of queued batch work", async () => {
  const server = await heldEngine();
  const creds = endpointCredentials(`${server.url}/v1`, 1);
  const nl = new NeuroLink();
  const first = call(nl, creds, "batch-1");
  await server.waitFor(1);
  const queuedBatch = call(nl, creds, "batch-2");
  await server.settle();
  const queuedLive = call(nl, creds, "live", { priority: "live" });
  await server.settle();
  server.releaseOne();
  await server.waitFor(2);
  assertEqual(
    server.arrived[1],
    "live",
    "the live request is let through first",
  );
  server.releaseAll();
  await server.waitFor(3);
  server.releaseAll();
  await Promise.all([first, queuedBatch, queuedLive]);
  await server.close();
});

await test("maxConcurrent: two endpoints on one server with different limits hold to the lower one", async () => {
  const server = await heldEngine();
  const baseURL = `${server.url}/v1`;
  const creds: NeurolinkCredentials = {
    stt: {
      endpoints: {
        tight: { baseURL, maxConcurrent: 1 },
        loose: { baseURL, maxConcurrent: 4 },
      },
    },
  };
  const nl = new NeuroLink();
  const calls = ["a", "b", "c"].map((tag) =>
    nl.transcribe({
      audio: AUDIO,
      // Only the looser name is ever called: the tighter one still holds.
      provider: "loose",
      prompt: tag,
      credentials: creds,
    }),
  );
  await server.waitFor(1);
  await server.settle();
  assertEqual(server.arrived.length, 1, "the lower limit holds");
  for (let i = 0; i < 3; i++) {
    await server.waitFor(i + 1);
    server.releaseOne();
  }
  await Promise.all(calls);
  assertEqual(server.peak(), 1);
  await server.close();
});

await test("maxConcurrent off: requests are not held back", async () => {
  const server = await heldEngine();
  const creds = endpointCredentials(`${server.url}/v1`);
  const nl = new NeuroLink();
  const calls = ["a", "b", "c"].map((tag) => call(nl, creds, tag));
  await server.waitFor(3);
  assertEqual(server.peak(), 3, "all three in flight at once");
  server.releaseAll();
  await Promise.all(calls);
  await server.close();
});

await test("maxConcurrent: an aborted or timed-out queued request leaves the queue and never reaches the engine", async () => {
  const server = await heldEngine();
  const creds = endpointCredentials(`${server.url}/v1`, 1);
  const nl = new NeuroLink();
  const first = call(nl, creds, "first");
  await server.waitFor(1);
  const controller = new AbortController();
  const aborted = call(nl, creds, "aborted", {
    abortSignal: controller.signal,
  }).then(
    () => "resolved",
    () => "rejected",
  );
  const timedOut = call(nl, creds, "timed-out", { timeoutMs: 1000 }).then(
    () => "resolved",
    () => "rejected",
  );
  await server.settle();
  controller.abort();
  assertEqual(await aborted, "rejected", "the aborted request rejects");
  assertEqual(await timedOut, "rejected", "the queued request times out");
  const after = call(nl, creds, "after");
  server.releaseOne();
  await server.waitFor(2);
  server.releaseAll();
  await Promise.all([first, after]);
  assertEqual(
    server.arrived.join(","),
    "first,after",
    "neither the aborted nor the timed-out request reached the engine",
  );
  await server.close();
});

await test("maxConcurrent with the engine failing: the slot is released for the next request", async () => {
  const server = await heldEngine();
  const creds = endpointCredentials(`${server.url}/v1`, 1);
  const nl = new NeuroLink();
  server.failNext();
  const failing = call(nl, creds, "fails").then(
    () => "resolved",
    () => "rejected",
  );
  await server.waitFor(1);
  const next = call(nl, creds, "next");
  server.releaseOne();
  assertEqual(await failing, "rejected");
  await server.waitFor(2);
  server.releaseAll();
  assertEqual((await next).text, "next");
  await server.close();
});

// ===========================================================================
// 4. Language preferences
// ===========================================================================

const UNSURE_HINDI = {
  text: "namaste",
  language: "hi",
  metadata: {
    languageScores: [
      { language: "hi", score: 0.5 },
      { language: "en", score: 0.45 },
    ],
  },
};
engine("pref-primary", UNSURE_HINDI);
const english = engine("pref-english", { text: "hello there", language: "en" });

await test("preferences on: detection weighs the speaker's languages", async () => {
  const nl = new NeuroLink();
  const result = await nl.transcribe({
    audio: AUDIO,
    provider: "pref-primary",
    languagePreferences: { en: 1, hi: 0.5 },
  });
  assertEqual(result.language, "en");
  // The engine's scores stay on its own scale; only the choice changes.
  assertEqual(result.languageScores?.[0]?.language, "hi");
  assertEqual(result.languageScores?.[0]?.score, 0.5);
});

await test("preferences on: routing follows the weighted language", async () => {
  const nl = new NeuroLink();
  const before = english.calls.length;
  const result = await nl.transcribe({
    audio: AUDIO,
    provider: "pref-primary",
    languagePreferences: { en: 1, hi: 0.5 },
    routing: { engines: { en: "pref-english", "*": "pref-primary" } },
  });
  assertEqual(english.calls.length - before, 1, "the English engine was asked");
  assertEqual(result.text, "hello there");
});

await test("preferences on: an engine that takes a prior gets the heaviest language, and one that declares the field gets the map", async () => {
  const seen: Array<{ language?: string; preferences?: string }> = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("latin1");
      const field = (key: string) =>
        body.match(new RegExp(`name="${key}"\\r\\n\\r\\n([^\\r]*)`, "u"))?.[1];
      seen.push({
        language: field("language"),
        preferences: field("preferences"),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "ok", language: "kn" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const credentials: NeurolinkCredentials = {
    stt: {
      endpoints: {
        prior: { baseURL, priorLanguageForm: "auto-{lang}" },
        weighted: { baseURL, languagePreferences: true },
      },
    },
  };
  const nl = new NeuroLink();
  const languagePreferences = { kn: 1, en: 0.5 };
  await nl.transcribe({
    audio: AUDIO,
    provider: "prior",
    credentials,
    languagePreferences,
  });
  await nl.transcribe({
    audio: AUDIO,
    provider: "weighted",
    credentials,
    languagePreferences,
  });
  await nl.transcribe({ audio: AUDIO, provider: "prior", credentials });
  await nl.transcribe({
    audio: AUDIO,
    provider: "weighted",
    credentials,
    language: "en",
    languagePreferences,
  });
  assertEqual(
    seen[0].language,
    "auto-kn",
    "the prior is the heaviest language",
  );
  assertEqual(seen[1].preferences, "kn:1,en:0.5", "the map is sent");
  assertEqual(seen[2].language, undefined, "no preferences: no prior");
  assertEqual(seen[3].preferences, undefined, "a pinned language: no map");
  await nl.transcribe({
    audio: AUDIO,
    provider: "weighted",
    credentials,
    languagePreferences: { hi: 0.004, en: 0.001 },
  });
  assertEqual(
    seen[4].preferences,
    "hi:0.004,en:0.001",
    "small weights are never sent as 0 and keep their ratio",
  );
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

await test("preferences off: the engine's verdict stands and nothing extra is sent", async () => {
  const nl = new NeuroLink();
  const result = await nl.transcribe({
    audio: AUDIO,
    provider: "pref-primary",
  });
  assertEqual(result.language, "hi");
  assertEqual(result.languageScores?.[0]?.language, "hi");
});

await test("preferences: a pinned language and scores that are not probabilities leave the verdict as it was", async () => {
  engine("pref-logits", {
    text: "namaste",
    language: "hi",
    metadata: {
      languageScores: [
        { language: "hi", score: -0.2 },
        { language: "en", score: -0.3 },
      ],
    },
  });
  const nl = new NeuroLink();
  const logits = await nl.transcribe({
    audio: AUDIO,
    provider: "pref-logits",
    languagePreferences: { en: 1, hi: 0.1 },
  });
  assertEqual(logits.language, "hi", "a non-probability scale is not weighed");
  const pinned = await nl.transcribe({
    audio: AUDIO,
    provider: "pref-primary",
    language: "hi",
    languagePreferences: { en: 1, hi: 0.1 },
  });
  assertEqual(pinned.language, "hi", "a pinned language wins");
});

await new Promise<void>((resolve) => chat.close(() => resolve()));
await runSuite();
