#!/usr/bin/env tsx
/**
 * Continuous Test Suite: per-person language preferences for transcription,
 * end to end against the BUILT CLI's dashboard server. A loopback stand-in
 * plays two OpenAI-compatible STT engines, one declaring
 * `languagePreferences: true` and one not, and records every field it is sent.
 *
 * What is covered: with `NEUROLINK_STT_PREFERENCES` unset nothing new reaches
 * any engine; `shadow` (set live from the dashboard's settings) sends the
 * standard order with `preferences_shadow=1`; `on` sends it without; an engine
 * without the capability and a request with a pinned language never get the
 * field; a dictation (named by `channel`, or recognised by an older client's
 * config shape) is counted toward the person's languages and a call is not;
 * once a language holds enough time it leads that person's preferences and
 * `GET /api/dashboard/languages` reports it; a live stream with an older
 * dictation config is sent the preferences and counted; a client's own
 * `languages` win; with preferences on, a stream tells the engine the
 * language its speaker has been confidently heard in, and a call (never a
 * dictation) reads an earlier unsure utterance again in that language and
 * sends it as a `corrected` event with `revision`; and turning the setting
 * off stops all of it.
 *
 * Offline: assertion messages never quote a payload.
 *
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-stt-preferences.ts
 */

import "./helpers/credentialFreeEnv.js";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import WebSocket from "ws";

import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  assert,
  assertNotNull,
  defineSuite,
  tempDir,
} from "./helpers/harness.js";
import {
  appSignIn,
  browserSignIn,
  call,
  freePort,
  startDashboardServer,
  startOidcStandIn,
  SUITE_PROFILES,
  writeSpaStandIn,
  type DashboardServer,
} from "./helpers/dashboardSuiteShared.js";

assertDistFresh({ entrypoints: ["dist/index.js", "dist/cli/index.js"] });
process.env.NEUROLINK_SKIP_MCP = "true";

const { test, runSuite } = defineSuite("STT language preferences", {
  offline: true,
  perTestTimeoutMs: 90_000,
});

const STANDARD = "en:1,hi:1,kn:0.8,ta:0.8,te:0.8,ml:0.8";
const SETTING =
  "/api/dashboard/admin/server/settings/NEUROLINK_STT_PREFERENCES";

type Seen = {
  engine: string;
  fields: Record<string, string>;
  bytes: number;
};

/** An engine answer for one request; `undefined` falls back to `answer`. */
type Script = (seen: Seen) => Record<string, unknown> | undefined;

type EngineStandIn = {
  origin: string;
  seen: Seen[];
  /** What the engines answer with next. */
  answer: { language: string; text: string; duration: number };
  /** Per-request answers, when a test needs them to differ. */
  script: { fn?: Script };
  close: () => Promise<void>;
};

/** Multipart text fields of one request (the file part is skipped). */
function formFields(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const text = body.toString("latin1");
  const re = /name="([^"]+)"(?:; filename="[^"]*")?\r\n(?:[^\r\n]+\r\n)*\r\n/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index + match[0].length;
    const end = text.indexOf("\r\n--", start);
    if (!match[0].includes("filename=")) {
      out[match[1]] = text.slice(start, end);
    }
  }
  return out;
}

async function startEngines(): Promise<EngineStandIn> {
  const port = await freePort();
  const seen: Seen[] = [];
  const script: { fn?: Script } = {};
  const answer = {
    language: "en",
    text: "one two three four five",
    duration: 3,
  };
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = req.url ?? "/";
      if (path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"data":[]}');
        return;
      }
      const body = Buffer.concat(chunks);
      const entry: Seen = {
        engine: path.startsWith("/smart/") ? "smart" : "plain",
        fields: formFields(body),
        bytes: body.length,
      };
      seen.push(entry);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          script.fn?.(entry) ?? {
            text: answer.text,
            language: answer.language,
            language_detected: true,
            language_confidence: 0.97,
            duration: answer.duration,
          },
        ),
      );
    });
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    answer,
    script,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/** Faint hiss: not digital silence, so the request reaches the engine. */
function hissWav(seconds = 1): Buffer {
  const n = Math.round(seconds * 16000);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    data.writeInt16LE(i % 2 === 0 ? 3 : -3, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** One utterance per entry (seconds of loud shaped noise), each followed by 2 s of near-silence. */
function burstsPcm(bursts: number[]): Buffer {
  return Buffer.concat(bursts.map((seconds) => burstPcm(seconds)));
}

/** Near-silence, a burst of loud shaped noise, near-silence: one utterance for the energy gate. */
function burstPcm(burstSeconds: number): Buffer {
  let state = 11;
  const rand = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000 - 0.5;
  };
  const samples: number[] = [];
  const quiet = (seconds: number): void => {
    for (let i = 0; i < seconds * 16000; i++) {
      samples.push(rand() * 0.002);
    }
  };
  quiet(0.5);
  const n = burstSeconds * 16000;
  const ramp = 0.05 * 16000;
  for (let i = 0; i < n; i++) {
    samples.push(rand() * 0.6 * Math.min(1, i / ramp, (n - i) / ramp));
  }
  quiet(2);
  const out = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) =>
    out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), i * 2),
  );
  return out;
}

async function transcribe(
  server: DashboardServer,
  bearer: string,
  fields: Record<string, string>,
): Promise<number> {
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(hissWav())], { type: "audio/wav" }),
    "a.wav",
  );
  form.append("response_format", "verbose_json");
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }
  const response = await fetch(`${server.origin}/v1/audio/transcriptions`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}` },
    body: form,
  });
  await response.text();
  return response.status;
}

/** Streams `pcm` with `config`, returning every event the server sent. */
async function streamEvents(
  server: DashboardServer,
  bearer: string,
  config: Record<string, unknown>,
  pcm: Buffer,
): Promise<Array<Record<string, unknown>>> {
  const socket = new WebSocket(
    `${server.origin.replace(/^http/, "ws")}/v1/audio/transcriptions/stream`,
    [],
    { headers: { authorization: `Bearer ${bearer}` } },
  );
  const events: Array<Record<string, unknown>> = [];
  await new Promise<void>((done, fail) => {
    socket.once("open", () => done());
    socket.once("error", fail);
  });
  const closed = new Promise<void>((done) =>
    socket.once("close", () => done()),
  );
  socket.on("message", (data) => {
    try {
      events.push(JSON.parse(String(data)) as Record<string, unknown>);
    } catch {
      // Not JSON: not an event.
    }
  });
  socket.send(JSON.stringify(config));
  for (let i = 0; i < pcm.length; i += 6400) {
    socket.send(pcm.subarray(i, i + 6400));
  }
  socket.send(JSON.stringify({ type: "end" }));
  await Promise.race([closed, new Promise((r) => setTimeout(r, 45_000))]);
  return events;
}

/**
 * A short utterance the engine is unsure about (English, Telugu heard too),
 * then longer ones it hears confidently as Telugu; a pinned request is the
 * re-read, answered in the pinned language.
 */
const SHORT_THEN_TELUGU: Script = (seen) => {
  if (seen.fields.language && !seen.fields.language.startsWith("auto")) {
    return {
      text: "ivattu meeting ide",
      language: seen.fields.language,
      language_detected: true,
      language_confidence: 1,
      duration: 1.5,
    };
  }
  const short = seen.bytes < 120_000;
  return short
    ? {
        text: "okay the meeting",
        language: "en",
        language_detected: false,
        language_confidence: 0.4,
        language_source: "fallback",
        language_scores: [
          { language: "en", score: 0.4 },
          { language: "te", score: 0.3 },
        ],
        duration: 1.5,
      }
    : {
        text: "naanu ivattu office ki velthunna",
        language: "te",
        language_detected: true,
        language_confidence: 0.9,
        language_source: "preferred",
        language_scores: [{ language: "te", score: 0.9 }],
        duration: 3,
      };
};

let server: DashboardServer;
let engines: EngineStandIn;

await runSuite(async () => {
  const oidc = await startOidcStandIn();
  engines = await startEngines();
  const spaDir = tempDir("neurolink-prefs-spa-");
  writeSpaStandIn(spaDir);
  server = await startDashboardServer({
    issuer: oidc.issuer,
    spaDir,
    dbDir: join(tempDir("neurolink-prefs-db-"), "pglite"),
    env: {
      NEUROLINK_DASHBOARD_OPERATORS: SUITE_PROFILES.alice.email,
      NEUROLINK_STT_REWRITE_PROVIDER: "none",
      NEUROLINK_STT_PREFERENCES: "",
      NEUROLINK_STT_ENDPOINTS: JSON.stringify({
        smart: {
          baseURL: `${engines.origin}/smart/v1`,
          model: "indic",
          languagePreferences: true,
        },
        plain: { baseURL: `${engines.origin}/plain/v1`, model: "plain" },
      }),
    },
  });

  try {
    const alice = await browserSignIn(server, "alice");
    assert(Boolean(alice.cookie), "the operator could not sign in");
    const operator = alice.cookie ?? "";
    const bob = await appSignIn(server, "bob");
    const token = bob.tokens.access_token;

    const setMode = async (value: string | undefined): Promise<void> => {
      const reply =
        value === undefined
          ? await call(server, "DELETE", SETTING, {
              cookie: operator,
              origin: server.origin,
            })
          : await call(server, "PUT", SETTING, {
              cookie: operator,
              origin: server.origin,
              body: { value },
            });
      assert(
        reply.status === 200,
        `changing the preferences setting answered ${reply.status}`,
      );
    };
    const last = (engine: string): Seen | undefined =>
      [...engines.seen].reverse().find((s) => s.engine === engine);
    const myLanguages = async (): Promise<{
      learned?: string[];
      preferences?: Record<string, number>;
      stats?: Array<{ language: string; utterances: number }>;
    }> => {
      const reply = await call(server, "GET", "/api/dashboard/languages", {
        cookie: bob.cookie,
      });
      assert(reply.status === 200, `GET languages answered ${reply.status}`);
      const body = reply.json as { data?: unknown } | undefined;
      return (body?.data ?? {}) as {
        learned?: string[];
        preferences?: Record<string, number>;
        stats?: Array<{ language: string; utterances: number }>;
      };
    };

    await test("unset: no engine is sent preferences", async () => {
      const status = await transcribe(server, token, {
        provider: "smart",
        channel: "dictation",
      });
      assert(status === 200, `the transcription answered ${status}`);
      const seen = last("smart");
      assertNotNull(seen, "the engine was never called");
      assert(
        seen.fields.preferences === undefined &&
          seen.fields.preferences_shadow === undefined,
        "preferences reached the engine while the setting is off",
      );
    });

    await test("shadow: the standard order is sent for the engine to log only", async () => {
      await setMode("shadow");
      await transcribe(server, token, { provider: "smart" });
      const seen = last("smart");
      assertNotNull(seen, "the engine did not get the standard order");
      assert(
        seen.fields.preferences === STANDARD,
        "the engine did not get the standard order",
      );
      assert(
        seen.fields.preferences_shadow === "1",
        "shadow mode did not mark the request as shadow",
      );
    });

    await test("on: preferences are applied, and only where they can be", async () => {
      await setMode("on");
      await transcribe(server, token, { provider: "smart" });
      const smart = last("smart");
      assert(
        smart?.fields.preferences === STANDARD &&
          smart.fields.preferences_shadow === undefined,
        "on did not send the standard order without the shadow mark",
      );
      await transcribe(server, token, { provider: "plain" });
      assert(
        last("plain")?.fields.preferences === undefined,
        "an engine without the capability was sent preferences",
      );
      await transcribe(server, token, { provider: "smart", language: "hi" });
      assert(
        last("smart")?.fields.preferences === undefined,
        "a pinned language still carried preferences",
      );
      await transcribe(server, token, {
        provider: "smart",
        languages: "ta,en",
      });
      assert(
        last("smart")?.fields.preferences ===
          "ta:1,en:1,hi:0.8,kn:0.8,te:0.8,ml:0.8",
        "a client's own languages did not lead the preferences",
      );
    });

    await test("calls never teach; dictations do, and a learned language leads", async () => {
      engines.answer.language = "te";
      engines.answer.text = "naanu ivattu office ki velthunna";
      engines.answer.duration = 100;
      // A call's final pass, as the app sends it: not the person's own voice.
      await transcribe(server, token, {
        provider: "smart",
        correct: "1",
        rewrite: "0",
        context: "Transcript of a meeting. Keep every speaker's own words.",
      });
      await new Promise((r) => setTimeout(r, 300));
      const before = await myLanguages();
      assert(
        !(before.stats ?? []).some((s) => s.language === "te"),
        "a call's final pass was counted as the person's language",
      );
      // A new client names the channel; an older one is recognised by its context.
      await transcribe(server, token, {
        provider: "smart",
        channel: "dictation",
      });
      await transcribe(server, token, {
        provider: "smart",
        correct: "1",
        context: "Dictation typed into Slack.",
      });
      await new Promise((r) => setTimeout(r, 300));
      const after = await myLanguages();
      assert(
        (after.learned ?? [])[0] === "te",
        "two long dictations in Telugu did not put Telugu on the person's list",
      );
      assert(
        after.preferences?.te === 1 && after.preferences.en === 0.8,
        "the reported preferences do not lead with the learned language",
      );
      await transcribe(server, token, { provider: "smart" });
      assert(
        last("smart")?.fields.preferences?.startsWith("te:1,") === true,
        "the next transcription was not weighted by the learned language",
      );
    });

    await test("a live dictation stream from an older client gets preferences and is counted", async () => {
      engines.answer.language = "kn";
      engines.answer.text = "ivattu namma meeting ide sir";
      engines.answer.duration = 3;
      const sentBefore = engines.seen.length;
      const before =
        (await myLanguages()).stats?.find((s) => s.language === "kn")
          ?.utterances ?? 0;
      const socket = new WebSocket(
        `${server.origin.replace(/^http/, "ws")}/v1/audio/transcriptions/stream`,
        [],
        { headers: { authorization: `Bearer ${token}` } },
      );
      const finals: string[] = [];
      await new Promise<void>((done, fail) => {
        socket.once("open", () => done());
        socket.once("error", fail);
      });
      const closed = new Promise<void>((done) =>
        socket.once("close", () => done()),
      );
      socket.on("message", (data) => {
        try {
          const event = JSON.parse(String(data)) as { type?: string };
          if (event.type === "final") {
            finals.push("final");
          }
        } catch {
          // ignore
        }
      });
      socket.send(
        JSON.stringify({
          provider: "smart",
          streaming: { vad: { engine: "energy" } },
          correction: { enabled: true, rewrite: "auto" },
        }),
      );
      const pcm = burstPcm(3);
      for (let i = 0; i < pcm.length; i += 6400) {
        socket.send(pcm.subarray(i, i + 6400));
      }
      socket.send(JSON.stringify({ type: "end" }));
      await Promise.race([closed, new Promise((r) => setTimeout(r, 30_000))]);
      assert(finals.length > 0, "the stream produced no final");
      const streamed = engines.seen
        .slice(sentBefore)
        .filter((s) => s.engine === "smart");
      assert(
        streamed.length > 0 &&
          streamed.every(
            (s) => s.fields.preferences?.startsWith("te:1,") === true,
          ),
        "a stream pass went out without the person's preferences",
      );
      await new Promise((r) => setTimeout(r, 300));
      const after =
        (await myLanguages()).stats?.find((s) => s.language === "kn")
          ?.utterances ?? 0;
      assert(after === before + 1, "the stream's final was not counted");
    });

    await test("the app's own token reads the person's languages", async () => {
      const reply = await call(server, "GET", "/api/dashboard/languages", {
        bearer: token,
      });
      assert(
        reply.status === 200,
        `the app token was answered ${reply.status}`,
      );
      const data = (reply.json as { data?: { learned?: string[] } }).data;
      assert(
        Array.isArray(data?.learned) && data.learned[0] === "te",
        "the app token did not read the same learned list",
      );
    });

    await test("a call stream sends the settled language, and re-reads an earlier unsure utterance", async () => {
      engines.script.fn = SHORT_THEN_TELUGU;
      const sentBefore = engines.seen.length;
      const events = await streamEvents(
        server,
        token,
        {
          provider: "smart",
          mode: "live",
          channel: "others",
          languages: ["en", "hi"],
          streaming: { vad: { engine: "energy" }, intervalMs: 60_000 },
          correction: { enabled: true, rewrite: false },
        },
        burstsPcm([1.5, 3, 3, 3]),
      );
      engines.script.fn = undefined;
      const sent = engines.seen.slice(sentBefore);
      const finals = events.filter((e) => e.type === "final");
      assert(
        finals.length === 4,
        `the stream produced ${finals.length} finals, expected 4`,
      );
      assert(
        sent.some((s) => s.fields.history === "te"),
        "no pass told the engine the stream's settled language",
      );
      assert(
        sent.some((s) => s.fields.language === "te"),
        "the earlier unsure utterance was never read again in the settled language",
      );
      const first = finals[0].utterance;
      const revision = events.find(
        (e) => e.type === "corrected" && e.revision === true,
      );
      assertNotNull(revision, "no revision reached the client");
      assert(
        revision.utterance === first && revision.language === "te",
        "the revision is not the first utterance in the settled language",
      );
      const firstIndex = events.indexOf(revision);
      const lastOfFirst = events.findLastIndex(
        (e) => e.type === "corrected" && e.utterance === first,
      );
      assert(
        lastOfFirst === firstIndex,
        "an older correction of the utterance landed after its revision",
      );
    });

    await test("a dictation stream is never revised, and shadow sends no history", async () => {
      engines.script.fn = SHORT_THEN_TELUGU;
      let sentBefore = engines.seen.length;
      const dictation = await streamEvents(
        server,
        token,
        {
          provider: "smart",
          streaming: { vad: { engine: "energy" }, intervalMs: 60_000 },
          correction: { enabled: true, rewrite: "auto" },
        },
        burstsPcm([1.5, 3, 3, 3]),
      );
      assert(
        !dictation.some((e) => e.type === "corrected" && e.revision === true),
        "a dictation got a revision",
      );
      assert(
        !engines.seen.slice(sentBefore).some((s) => s.fields.language === "te"),
        "a dictation utterance was read again",
      );
      await setMode("shadow");
      sentBefore = engines.seen.length;
      await streamEvents(
        server,
        token,
        {
          provider: "smart",
          mode: "live",
          channel: "others",
          streaming: { vad: { engine: "energy" }, intervalMs: 60_000 },
        },
        burstsPcm([1.5, 3, 3, 3]),
      );
      engines.script.fn = undefined;
      const shadowSent = engines.seen.slice(sentBefore);
      assert(
        shadowSent.length > 0 &&
          shadowSent.every(
            (s) =>
              s.fields.history === undefined &&
              s.fields.preferences_shadow === "1",
          ),
        "shadow mode sent a history or applied preferences",
      );
      await setMode("on");
    });

    await test("a stream with an unknown channel or odd language tags is still served", async () => {
      const sentBefore = engines.seen.length;
      const events = await streamEvents(
        server,
        token,
        {
          provider: "smart",
          channel: "meeting",
          languages: ["te-IN", 5, "not a code", "HI"],
          call: { app: "Slack", title: "Huddle" },
          streaming: { vad: { engine: "energy" }, intervalMs: 60_000 },
          correction: { enabled: true, rewrite: "auto" },
        },
        burstsPcm([1.5]),
      );
      assert(
        !events.some((e) => e.type === "error"),
        "the stream was refused over a tag",
      );
      assert(
        events.some((e) => e.type === "final"),
        "the stream returned no final",
      );
      const sent = engines.seen.slice(sentBefore);
      assert(
        sent.some((s) =>
          String(s.fields.preferences ?? "").startsWith("te:1,hi:1"),
        ),
        "the cleaned language tags did not lead the preferences",
      );
    });

    await test("off again: nothing is sent and nothing is counted", async () => {
      await setMode("off");
      const statsBefore = JSON.stringify(
        ((await myLanguages()).stats ?? []).map((x) => [
          x.language,
          x.utterances,
        ]),
      );
      await transcribe(server, token, {
        provider: "smart",
        channel: "dictation",
      });
      assert(
        last("smart")?.fields.preferences === undefined,
        "preferences were sent after the setting was turned off",
      );
      await new Promise((r) => setTimeout(r, 300));
      assert(
        JSON.stringify(
          ((await myLanguages()).stats ?? []).map((x) => [
            x.language,
            x.utterances,
          ]),
        ) === statsBefore,
        "a dictation was counted while the setting is off",
      );
    });
  } finally {
    await server.stop();
    await engines.close();
    await oidc.close();
  }
});
