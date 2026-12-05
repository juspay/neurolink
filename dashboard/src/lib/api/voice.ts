/**
 * Voice REST client — the calls the Vaani app makes, same-origin.
 * In production the NeuroLink server serves the dashboard and authenticates the session cookie; in
 * development Vite proxies `/api/agent/transcribe` and `/v1/audio` to a real server
 * (`NEUROLINK_VOICE_URL`), which may demand its API key — a dev-only `VITE_NEUROLINK_WS_TOKEN` is then
 * sent as a Bearer header here and as the `neurolink-api-key.<key>` subprotocol on the WebSocket (see
 * transcribeSocket.ts). Never committed, never in a production bundle.
 *
 * | Vaani                 | Route                                   | Here                |
 * | --------------------- | --------------------------------------- | ------------------- |
 * | `STTStream`           | `WS /v1/audio/transcriptions/stream`    | `TranscribeSocket`  |
 * | `STTHTTP.transcribe`  | `POST /v1/audio/transcriptions`         | `transcribeHTTP`    |
 * | `STTHTTP.transcribeJSON` | `POST /api/agent/transcribe`         | `transcribeJSON`    |
 * | `STTHTTP.check`       | `GET /api/agent/transcribe/providers`   | `capabilities`      |
 * | —                     | `GET /v1/audio/voices`, `POST /v1/audio/speech` | Speak tab   |
 */
import type {
  DashboardTranscribeDecision,
  DashboardTranscribeStreamConfig,
  DashboardTtsRequest,
  DashboardTtsVoice,
  DashboardVoiceCapabilities,
} from "@nl-types";
import { ApiError } from "./client";

const PROVIDERS_PATH = "/api/agent/transcribe/providers";
const TRANSCRIBE_PATH = "/api/agent/transcribe";
const OPENAI_TRANSCRIBE_PATH = "/v1/audio/transcriptions";
const TTS_VOICES_PATH = "/v1/audio/voices";
const TTS_SPEECH_PATH = "/v1/audio/speech";
export const TRANSCRIBE_STREAM_PATH = "/v1/audio/transcriptions/stream";

/** Vaani's request timeout, under the ~100 s many reverse proxies allow an HTTP request. */
const HTTP_TIMEOUT_MS = 95_000;

/** The dev-time server key, from the environment only; production has the session cookie. */
export function voiceDevToken(): string | undefined {
  if (!import.meta.env.DEV) return undefined;
  const raw: unknown = import.meta.env.VITE_NEUROLINK_WS_TOKEN;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function authHeaders(): Record<string, string> {
  const token = voiceDevToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * A voice request the server refused or could not be reached for. `kind` is what the page turns into
 * a next step: sign in again, wait for the shared limit, use Whistle, or read the engine's refusal.
 */
export type VoiceFailureKind = "unauthorized" | "rateLimited" | "unreachable" | "server" | "bad";

export class VoiceError extends ApiError {
  readonly kind: VoiceFailureKind;
  /** When a rate limit frees up (epoch ms), from `x-ratelimit-reset`. */
  readonly resetAt?: number;

  constructor(kind: VoiceFailureKind, status: number, message: string, resetAt?: number) {
    super(status, { code: kind, message });
    this.name = "VoiceError";
    this.kind = kind;
    this.resetAt = resetAt;
  }
}

function resetDate(response: Response): number | undefined {
  const v = response.headers.get("x-ratelimit-reset");
  const t = v ? Number(v) : NaN;
  return Number.isFinite(t) ? t * 1000 : undefined;
}

function untilText(at: number | undefined): string {
  if (!at) return " for a few minutes";
  return ` until ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

type Envelope<T> = { data?: T; error?: { code?: string; message?: string } | string };

function messageOf(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const error = (body as Envelope<unknown>).error;
  if (typeof error === "string") return error;
  return error?.message;
}

async function failure(response: Response): Promise<VoiceError> {
  const code = response.status;
  const text = await response.text().catch(() => "");
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (code === 401) {
    return new VoiceError(
      "unauthorized",
      code,
      "The server no longer accepts this session. Sign in again.",
    );
  }
  if (code === 429) {
    const at = resetDate(response);
    return new VoiceError(
      "rateLimited",
      code,
      `The server is busy (its shared request limit is used up)${untilText(at)}. Try again then.`,
      at,
    );
  }
  const message = messageOf(body) ?? (response.statusText || "Request failed");
  return new VoiceError("server", code, `Server error ${code}: ${message}`);
}

async function send(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const own = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, own]) : own;
  try {
    return await fetch(path, { credentials: "same-origin", ...init, signal });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    const timedOut = own.aborted;
    throw new VoiceError(
      "unreachable",
      0,
      timedOut
        ? "The server took too long to answer."
        : `Could not reach the server (${error instanceof Error ? error.message : "network error"}).`,
    );
  }
}

/** `GET /api/agent/transcribe/providers`: engines, the default one, and the correction models. */
export async function capabilities(signal?: AbortSignal): Promise<DashboardVoiceCapabilities> {
  const response = await send(
    PROVIDERS_PATH,
    { headers: { Accept: "application/json", ...authHeaders() }, signal },
    10_000,
  );
  if (!response.ok) throw await failure(response);
  type Wire = {
    default: string;
    providers: Array<{
      name: string;
      kind: "builtin" | "endpoint" | "registered";
      model?: string;
      languageProbe?: boolean;
      languagePrior?: boolean;
    }>;
    correction: DashboardVoiceCapabilities["correction"];
  };
  const parsed = (await response.json().catch(() => null)) as Envelope<Wire> | null;
  const wire = parsed?.data;
  if (!wire || !Array.isArray(wire.providers)) {
    throw new VoiceError(
      "bad",
      response.status,
      "The server sent an answer the dashboard could not read.",
    );
  }
  return {
    default: wire.default,
    correction: wire.correction,
    providers: wire.providers.map((p) => ({
      id: p.name,
      name: p.name,
      source: "server",
      kind: p.kind,
      model: p.model,
      isDefault: p.name === wire.default,
      languagePrior: p.languagePrior,
      languageProbe: p.languageProbe,
    })),
  };
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the audio"));
    reader.readAsDataURL(blob);
  });
}

/** What a whole-recording transcription came back with (Vaani's `STTHTTP.Full`, plus the trail). */
export type VoiceTranscript = {
  text: string;
  raw: string;
  language?: string;
  engine?: string;
  fallbackUsed?: boolean;
  serverMs?: number;
  decisions?: DashboardTranscribeDecision[];
  steps?: string[];
  outputs?: Record<string, string>;
  duration?: number;
};

type TranscribeWire = {
  text?: unknown;
  raw?: unknown;
  language?: unknown;
  duration?: unknown;
  engine?: { provider?: unknown; fallbackUsed?: unknown } | unknown;
  timings?: { totalMs?: unknown } | unknown;
  decisions?: unknown;
  steps?: unknown;
  outputs?: unknown;
};

function readTranscript(d: TranscribeWire): VoiceTranscript | null {
  if (typeof d.text !== "string") return null;
  const engine =
    d.engine && typeof d.engine === "object" ? (d.engine as Record<string, unknown>) : {};
  const timings =
    d.timings && typeof d.timings === "object" ? (d.timings as Record<string, unknown>) : {};
  const outputs: Record<string, string> = {};
  if (d.outputs && typeof d.outputs === "object") {
    for (const [tag, value] of Object.entries(d.outputs as Record<string, unknown>)) {
      const text =
        value && typeof value === "object" ? (value as { text?: unknown }).text : undefined;
      if (typeof text === "string" && text) outputs[tag] = text;
    }
  }
  return {
    text: d.text,
    raw: typeof d.raw === "string" ? d.raw : d.text,
    language: typeof d.language === "string" ? d.language : undefined,
    engine: typeof engine.provider === "string" ? engine.provider : undefined,
    fallbackUsed: engine.fallbackUsed === true,
    serverMs: typeof timings.totalMs === "number" ? Math.round(timings.totalMs) : undefined,
    decisions: Array.isArray(d.decisions)
      ? (d.decisions as DashboardTranscribeDecision[])
      : undefined,
    steps: Array.isArray(d.steps)
      ? d.steps.filter((s): s is string => typeof s === "string")
      : undefined,
    outputs: Object.keys(outputs).length ? outputs : undefined,
    duration: typeof d.duration === "number" ? d.duration : undefined,
  };
}

/**
 * One recording through `POST /api/agent/transcribe` with the full config (JSON, base64 audio) —
 * Vaani's `transcribeJSON`: the whole correction config (transliterate, cleanup, format) that the
 * multipart route cannot carry. Base64 is a third larger, so big files go through `transcribeHTTP`.
 */
export async function transcribeJSON(
  audio: Blob,
  config: DashboardTranscribeStreamConfig,
  signal?: AbortSignal,
): Promise<VoiceTranscript> {
  const { mode: _mode, streaming: _streaming, ...rest } = config;
  const body = { ...rest, audio: await toDataUrl(audio) };
  const response = await send(
    TRANSCRIBE_PATH,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...authHeaders() },
      body: JSON.stringify(body),
      signal,
    },
    HTTP_TIMEOUT_MS,
  );
  if (!response.ok) throw await failure(response);
  const parsed = (await response.json().catch(() => null)) as Envelope<TranscribeWire> | null;
  const result = parsed?.data ? readTranscript(parsed.data) : null;
  if (!result)
    throw new VoiceError(
      "bad",
      response.status,
      "The server sent an answer the dashboard could not read.",
    );
  return result;
}

/**
 * Files above this go through the multipart route. The JSON route carries the
 * audio as base64 (a third larger) and the server refuses JSON bodies over
 * 10 MB, so anything over about 7 MB must be multipart (which takes 50 MB).
 */
export const JSON_MAX_BYTES = 7 * 1024 * 1024;

/**
 * Whole-recording fallback over `POST /v1/audio/transcriptions` (multipart, `verbose_json`) —
 * Vaani's `STTHTTP.transcribe`, used when the stream drops so a dictation is never lost.
 * `fields` comes from `multipartFields()` in vaani.ts.
 */
export async function transcribeHTTP(
  audio: Blob,
  fileName: string,
  fields: ReadonlyArray<readonly [string, string]>,
  signal?: AbortSignal,
): Promise<VoiceTranscript> {
  const form = new FormData();
  for (const [key, value] of fields) form.append(key, value);
  form.append("file", audio, fileName);
  const response = await send(
    OPENAI_TRANSCRIBE_PATH,
    {
      method: "POST",
      headers: { Accept: "application/json", ...authHeaders() },
      body: form,
      signal,
    },
    HTTP_TIMEOUT_MS,
  );
  if (!response.ok) throw await failure(response);
  const wire = (await response.json().catch(() => null)) as TranscribeWire | null;
  const result = wire ? readTranscript(wire) : null;
  if (!result)
    throw new VoiceError(
      "bad",
      response.status,
      "The server sent an answer the dashboard could not read.",
    );
  return result;
}

/**
 * `GET /v1/audio/voices`. A 404 (no TTS route on this server) resolves to an empty list so the
 * Speak tab falls back to the browser's own voices, clearly labelled.
 */
export async function ttsVoices(signal?: AbortSignal): Promise<DashboardTtsVoice[]> {
  const response = await send(
    TTS_VOICES_PATH,
    { headers: { Accept: "application/json", ...authHeaders() }, signal },
    10_000,
  );
  if (response.status === 404 || response.status === 405) return [];
  if (!response.ok) throw await failure(response);
  type Wire = {
    voices?: Array<string | { id?: string; name?: string; voice_id?: string; provider?: string }>;
  };
  const parsed = (await response.json().catch(() => null)) as (Envelope<Wire> & Wire) | null;
  const wire: Wire = parsed?.data ?? parsed ?? {};
  return (wire.voices ?? []).flatMap((v): DashboardTtsVoice[] => {
    if (typeof v === "string") return [{ id: v, name: v, source: "server" }];
    const id = v.id ?? v.voice_id;
    return id ? [{ id, name: v.name ?? id, source: "server" }] : [];
  });
}

/** `POST /v1/audio/speech` → the synthesised audio as a Blob (WAV by default). */
export async function speak(request: DashboardTtsRequest, signal?: AbortSignal): Promise<Blob> {
  const response = await send(
    TTS_SPEECH_PATH,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({ response_format: "wav", ...request }),
      signal,
    },
    HTTP_TIMEOUT_MS,
  );
  if (!response.ok) throw await failure(response);
  const type = response.headers.get("content-type") ?? "audio/wav";
  return new Blob([await response.arrayBuffer()], { type });
}

export const voice = {
  capabilities,
  transcribeJSON,
  transcribeHTTP,
  ttsVoices,
  speak,
};
