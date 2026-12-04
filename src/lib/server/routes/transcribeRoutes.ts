/**
 * Transcribe Routes
 *
 * - `POST <basePath>/agent/transcribe` — JSON in (`audio` base64, `audioUrl`
 *   or an allow-listed `audioPath`), `TranscribeResult` out, in the adapters'
 *   usual `{ data, metadata }` envelope.
 * - `POST /v1/audio/transcriptions` — OpenAI-compatible: `multipart/form-data`
 *   in, OpenAI's `json` / `verbose_json` / `text` out (no envelope), with
 *   NeuroLink's extras on `verbose_json`.
 *
 * Both call `neurolink.transcribe()`. Neither accepts credentials: engines use
 * the server's own configuration.
 */

import fs from "node:fs";
import path from "node:path";
import type {
  DashboardSttEventInput,
  DashboardSttEventsPage,
  DashboardSttEventOwner,
  DashboardSttEventRecord,
  RouteGroup,
  ServerClientFacingError,
  ServerContext,
  ServerOpenAITranscriptionResponse,
  ServerSTTEvalBatchRequest,
  ServerTranscribeCapabilities,
  ServerTranscribeRequest,
  ServerSTTEventStore,
  ServerSTTEventsParse,
  ServerTranscribeRouteOptions,
  ServerTranscribeStreamConfig,
  ServerUserRateLimitConfig,
  TranscribeOptions,
  TranscribeResult,
  TTSAudioFormat,
  ServerSTTLanguagePreferences,
  ServerSTTPreferenceRequest,
} from "../../types/index.js";
import { withSpan } from "../../telemetry/withSpan.js";
import { tracers } from "../../telemetry/tracers.js";
import { logger } from "../../utils/logger.js";
import { MAX_AUDIO_BYTES } from "../../utils/sizeGuard.js";
import {
  clientFacingError,
  logClientFacingError,
  PROVIDER_NOT_CONFIGURED_MESSAGE,
} from "../utils/clientError.js";
import { RawBodyTooLargeError } from "../utils/rawBody.js";
import { resolvePreferences } from "../utils/sttPreferences.js";
import {
  getSTTProviderDescriptor,
  listConfiguredSTTProviders,
  resolveDefaultSTTProvider,
  resolveSTTEndpoints,
} from "../../factories/sttDescriptors.js";
import { STTProcessor } from "../../utils/sttProcessor.js";
import { STTEvalEventStore } from "../../voice/eval/sttEvalEvents.js";
import { STTEvalStore } from "../../voice/eval/sttEvalStore.js";
import { decodeCursor, encodeCursor } from "../dashboard/pagination.js";
import {
  appEventsAsOtlpLogs,
  forwardOtlp,
  telemetryForwardConfigFromEnv,
} from "../utils/otlpIngest.js";
import {
  positiveIntFromEnv,
  rateLimitedResponse,
  rateLimitHeaders,
  rateLimitKeyOf,
  ServerUserRateLimiter,
} from "../utils/userRateLimit.js";
import {
  createErrorResponse,
  STTEvalBatchSchema,
  TranscribeConfigSchema,
  TranscribeRequestSchema,
  validateRequest,
} from "../utils/validation.js";

const FORMAT_BY_MIME: Record<string, TTSAudioFormat> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/wave": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "m4a",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/webm": "webm",
  "video/webm": "webm",
  "video/mp4": "mp4",
  "audio/l16": "pcm16",
};

/** OpenAI model names an OpenAI client sends by default; they mean "the server's default engine". */
const OPENAI_DEFAULT_MODELS = new Set([
  "",
  "auto",
  "default",
  "whisper-1",
  "gpt-4o-transcribe",
  "gpt-4o-mini-transcribe",
]);

/** STT error codes that describe the request, not the server. */
const CLIENT_ERROR_CODES = new Set([
  "STT_AUDIO_EMPTY",
  "STT_AUDIO_TOO_LONG",
  "STT_INVALID_AUDIO_FORMAT",
  "STT_LANGUAGE_NOT_SUPPORTED",
  "STT_PROVIDER_NOT_CONFIGURED",
  "STT_PROVIDER_NOT_SUPPORTED",
  "STT_STREAMING_NOT_SUPPORTED",
]);

/** A request that cannot be served, with the HTTP status that says why. */
class TranscribeRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "TranscribeRequestError";
  }
}

/** The container a file name, path or URL names by its extension. */
async function formatFromName(
  name: string | undefined,
): Promise<TTSAudioFormat | undefined> {
  if (!name) {
    return undefined;
  }
  // Loaded on use, as NeuroLink itself loads it, to keep the voice stack off
  // the server's static import graph.
  const { audioFormatFromName } = await import("../../voice/transcribe.js");
  try {
    return audioFormatFromName(new URL(name).pathname);
  } catch {
    return audioFormatFromName(name); // Not a URL — a file name or path.
  }
}

function formatFromMime(mime: string | undefined): TTSAudioFormat | undefined {
  if (!mime) {
    return undefined;
  }
  return FORMAT_BY_MIME[mime.split(";")[0].trim().toLowerCase()];
}

function tooLarge(limit: number): TranscribeRequestError {
  return new TranscribeRequestError(
    `Audio exceeds the ${limit}-byte limit`,
    413,
    "PAYLOAD_TOO_LARGE",
  );
}

/** Base64 or a `data:` URL → bytes, refusing more than `limit` before decoding. */
function decodeBase64Audio(
  value: string,
  limit: number,
): { audio: Buffer; format?: TTSAudioFormat } {
  let payload = value.trim();
  let format: TTSAudioFormat | undefined;
  const dataUrl = payload.match(/^data:([^;,]+)?(?:;[^,]*)?;base64,/i);
  if (dataUrl) {
    format = formatFromMime(dataUrl[1]);
    payload = payload.slice(dataUrl[0].length);
  }
  if (Math.floor((payload.length * 3) / 4) > limit + 3) {
    throw tooLarge(limit);
  }
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(payload.replace(/\s+/g, ""))) {
    throw new TranscribeRequestError(
      "audio is not valid base64",
      400,
      "VALIDATION_ERROR",
    );
  }
  const audio = Buffer.from(payload, "base64");
  if (audio.length === 0) {
    throw new TranscribeRequestError("audio is empty", 400, "VALIDATION_ERROR");
  }
  if (audio.length > limit) {
    throw tooLarge(limit);
  }
  return { audio, format };
}

/** A path inside one of the allowed roots, after resolving symlinks; refused otherwise. */
async function readAllowedPath(
  requested: string,
  roots: string[] | undefined,
  limit: number,
): Promise<Buffer> {
  if (!roots || roots.length === 0) {
    throw new TranscribeRequestError(
      "audioPath is disabled on this server; send audio (base64) or audioUrl instead",
      403,
      "FORBIDDEN",
    );
  }
  let real: string;
  try {
    real = await fs.promises.realpath(path.resolve(requested));
  } catch {
    throw new TranscribeRequestError(
      "audioPath does not exist",
      404,
      "NOT_FOUND",
    );
  }
  const allowed = await Promise.all(
    roots.map(async (root) => {
      try {
        const realRoot = await fs.promises.realpath(path.resolve(root));
        return real === realRoot || real.startsWith(realRoot + path.sep);
      } catch {
        return false;
      }
    }),
  );
  if (!allowed.some(Boolean)) {
    throw new TranscribeRequestError(
      "audioPath is outside the directories this server allows",
      403,
      "FORBIDDEN",
    );
  }
  const stat = await fs.promises.stat(real);
  if (!stat.isFile()) {
    throw new TranscribeRequestError(
      "audioPath is not a file",
      400,
      "VALIDATION_ERROR",
    );
  }
  if (stat.size > limit) {
    throw tooLarge(limit);
  }
  return fs.promises.readFile(real);
}

async function resolveAudio(
  request: ServerTranscribeRequest,
  options: ServerTranscribeRouteOptions,
  limit: number,
): Promise<{ audio: Buffer; format?: TTSAudioFormat }> {
  if (request.audio !== undefined) {
    const decoded = decodeBase64Audio(request.audio, limit);
    return { audio: decoded.audio, format: request.format ?? decoded.format };
  }
  if (request.audioUrl !== undefined) {
    if (!/^https?:\/\//i.test(request.audioUrl)) {
      throw new TranscribeRequestError(
        "audioUrl must be an http(s) URL",
        400,
        "VALIDATION_ERROR",
      );
    }
    const { safeDownload } = await import("../../utils/safeFetch.js");
    let audio: Buffer;
    try {
      audio = await safeDownload(request.audioUrl, {
        maxBytes: limit,
        label: "transcription audio",
      });
    } catch (error) {
      // The guard's reason can name the address a host resolved to, which
      // would let a caller map the server's network one URL at a time. The
      // caller gets a fixed message; the operator gets the reason in the log,
      // with the URL itself redacted (as agentInput.ts does).
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn("[transcribeRoutes] refused an audioUrl", {
        reason: reason.replaceAll(request.audioUrl, "<url>"),
      });
      throw new TranscribeRequestError(
        "audioUrl could not be fetched (it must be a public https URL, answer without a redirect and fit the size limit)",
        400,
        "VALIDATION_ERROR",
      );
    }
    return {
      audio,
      format: request.format ?? (await formatFromName(request.audioUrl)),
    };
  }
  if (request.audioPath !== undefined) {
    const audio = await readAllowedPath(
      request.audioPath,
      options.allowedAudioRoots,
      limit,
    );
    return {
      audio,
      format: request.format ?? (await formatFromName(request.audioPath)),
    };
  }
  throw new TranscribeRequestError(
    "Pass exactly one of audio, audioUrl or audioPath",
    400,
    "VALIDATION_ERROR",
  );
}

/** Validated config → SDK options (no credentials, ever). */
function toTranscribeOptions(
  config: ServerTranscribeStreamConfig,
  audio: Buffer,
  format: TTSAudioFormat | undefined,
  maxAudioBytes: number,
): TranscribeOptions {
  return {
    audio,
    // The route already accepted this many bytes; without passing it on the
    // SDK would re-check against its own 25 MB default and refuse the file.
    maxAudioBytes,
    ...(format ? { format } : {}),
    ...(config.provider ? { provider: config.provider } : {}),
    ...(config.model ? { model: config.model } : {}),
    ...(config.language ? { language: config.language } : {}),
    ...(config.prompt ? { prompt: config.prompt } : {}),
    ...(config.dictionary ? { dictionary: config.dictionary } : {}),
    ...(config.correction ? { correction: config.correction } : {}),
    ...(config.fallback ? { fallback: config.fallback } : {}),
    ...(config.routing ? { routing: config.routing } : {}),
    ...(config.chunking ? { chunking: config.chunking } : {}),
    ...(config.output ? { output: config.output } : {}),
    ...(config.diarization !== undefined
      ? { diarization: config.diarization }
      : {}),
    ...(config.wordTimestamps !== undefined
      ? { wordTimestamps: config.wordTimestamps }
      : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  };
}

/**
 * Status, code and the message the client may see for an error thrown by
 * `transcribe()` or by this file. The exception's own text is passed through
 * only when this file composed it or when it describes the request (an empty
 * or malformed recording); a missing engine is named by category, never by
 * the variable that would configure it, and anything else is reduced to a
 * fixed message. The detail is logged by the caller.
 */
function classifyError(error: unknown): ServerClientFacingError {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof TranscribeRequestError) {
    return { status: error.status, code: error.code, message };
  }
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : undefined;
  if (code === "STT_PROVIDER_NOT_CONFIGURED") {
    return {
      status: 503,
      code: "PROVIDER_NOT_CONFIGURED",
      message: PROVIDER_NOT_CONFIGURED_MESSAGE,
    };
  }
  if (code && CLIENT_ERROR_CODES.has(code)) {
    return { status: 400, code: "VALIDATION_ERROR", message };
  }
  const shaped = clientFacingError(error);
  return shaped.status === 500
    ? { ...shaped, code: "EXECUTION_FAILED" }
    : shaped;
}

/** `classifyError` plus the server-side log the client-facing message leaves out. */
function classifyAndLog(
  ctx: ServerContext,
  route: string,
  error: unknown,
): ServerClientFacingError {
  const classified = classifyError(error);
  logClientFacingError(
    `transcribeRoutes ${route}`,
    ctx.requestId,
    error,
    classified,
  );
  return classified;
}

/**
 * Whose voice a file transcription carries, for language learning: the
 * `channel` the client names, else (older clients) a dictation by its shape,
 * a formatting target or a context that says so.
 */
function preferenceRequestOf(
  ctx: ServerContext,
  config: {
    correction?: { context?: string; format?: unknown };
  },
  channel?: string,
  languages?: string[],
): ServerSTTPreferenceRequest {
  const dictation =
    channel === "dictation" ||
    (channel === undefined &&
      (config.correction?.format !== undefined ||
        /^\s*dictation\b/i.test(config.correction?.context ?? "")));
  const ownVoice = dictation || channel === "you";
  return {
    ...(typeof ctx.user?.id === "string" && ctx.user.shared !== true
      ? { userId: ctx.user.id }
      : {}),
    kind: "file",
    ownVoice,
    dictation,
    ...(languages?.length ? { languages } : {}),
  };
}

async function runTranscription(
  ctx: ServerContext,
  route: string,
  baseOptions: TranscribeOptions,
  onTranscribed?: ServerTranscribeRouteOptions["onTranscribed"],
  preference?: {
    hook: ServerSTTLanguagePreferences | undefined;
    request: ServerSTTPreferenceRequest;
  },
): Promise<TranscribeResult> {
  const hook = preference?.hook;
  const decision =
    hook && preference
      ? await resolvePreferences(hook, preference.request)
      : undefined;
  const options: TranscribeOptions = decision
    ? {
        ...baseOptions,
        languagePreferences: decision.preferences,
        ...(decision.shadow
          ? { languagePreferencesShadow: true }
          : {
              // Applied preferences on a recording cut into utterances: the
              // recording's own language settles unsure utterances, and (not
              // for a dictation) earlier ones are read again.
              streaming: {
                ...baseOptions.streaming,
                languageHistory: true,
                ...(preference?.request.dictation
                  ? {}
                  : { reviseLanguages: true }),
              },
            }),
      }
    : baseOptions;
  const result = await runTranscriptionSpan(ctx, route, options);
  if (hook?.observe && preference) {
    try {
      hook.observe(preference.request, {
        text: result.text,
        seconds: result.duration ?? 0,
        ...(result.language ? { language: result.language } : {}),
        ...(result.languageDetected !== undefined
          ? { languageDetected: result.languageDetected }
          : {}),
      });
    } catch {
      // Learning never affects the response.
    }
  }
  if (onTranscribed) {
    try {
      onTranscribed(ctx, {
        provider: result.engine.provider,
        ...(result.engine.model ? { model: result.engine.model } : {}),
        route,
      });
    } catch (error) {
      logger.debug("[transcribe] onTranscribed hook failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

function runTranscriptionSpan(
  ctx: ServerContext,
  route: string,
  options: TranscribeOptions,
): Promise<TranscribeResult> {
  return withSpan(
    {
      name: "http.transcribe",
      tracer: tracers.http,
      attributes: {
        "http.route": route,
        "stt.provider": options.provider ?? "default",
        "stt.model": options.model ?? "default",
        "stt.audio_bytes": Buffer.isBuffer(options.audio)
          ? options.audio.length
          : undefined,
      },
    },
    () =>
      ctx.neurolink.transcribe(
        typeof ctx.user?.id === "string"
          ? {
              ...options,
              telemetryAttributes: {
                ...options.telemetryAttributes,
                "enduser.id": ctx.user.id,
                ...(typeof ctx.user.email === "string"
                  ? { "enduser.email": ctx.user.email }
                  : {}),
              },
            }
          : options,
      ),
  );
}

// ---------------------------------------------------------------------------
// OpenAI-compatible route
// ---------------------------------------------------------------------------

function openAIError(
  status: number,
  message: string,
  param: string | null = null,
): Response {
  return new Response(
    JSON.stringify({
      error: {
        message,
        type: status >= 500 ? "server_error" : "invalid_request_error",
        param,
        code: null,
      },
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

/** `te-IN`, `TE`, `te_Latn` → `te`: the language part of a client's tag. */
function languageCodeOf(tag: string): string {
  return tag.trim().toLowerCase().split(/[-_]/)[0] ?? "";
}

/** Longest single name accepted from `names` / `user_name`. */
const MEETING_NAME_MAX = 60;
/** Most names a meeting request adds to the dictionary. */
const MEETING_NAMES_MAX = 30;

/**
 * Who and what a meeting recording is about, from the optional multipart
 * fields `user_name`, `names` (a JSON array or a comma-separated list),
 * `call_title` and `call_app`. Malformed values are dropped, never rejected,
 * so an app can send them to any server version.
 */
function meetingCallDetails(form: FormData): {
  userName?: string;
  names: string[];
  title?: string;
  app?: string;
} {
  const clean = (
    value: string | undefined,
    max: number,
  ): string | undefined => {
    const text = value?.replace(/\s+/g, " ").trim();
    return text ? text.slice(0, max).trim() : undefined;
  };
  const isName = (value: string): boolean =>
    value.length >= 2 &&
    value.length <= MEETING_NAME_MAX &&
    /^[\p{L}\p{M}][\p{L}\p{M}\p{N} .'’-]*$/u.test(value);
  // A name is never cut short: one that is too long is dropped.
  const userName = textField(form, "user_name")?.replace(/\s+/g, " ").trim();
  const raw = textField(form, "names") ?? "";
  let listed: unknown[];
  if (raw.trim().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      listed = Array.isArray(parsed) ? parsed : [];
    } catch {
      listed = [];
    }
  } else {
    listed = raw.split(",");
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const value of [userName, ...listed]) {
    const name =
      typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    if (!isName(name) || seen.has(name.toLowerCase())) {
      continue;
    }
    seen.add(name.toLowerCase());
    names.push(name);
    if (names.length >= MEETING_NAMES_MAX) {
      break;
    }
  }
  return {
    ...(userName && isName(userName) ? { userName } : {}),
    names,
    ...(clean(textField(form, "call_title"), 200)
      ? { title: clean(textField(form, "call_title"), 200) }
      : {}),
    ...(clean(textField(form, "call_app"), 60)
      ? { app: clean(textField(form, "call_app"), 60) }
      : {}),
  };
}

/** The caller's dictionary with each call participant added as a term (existing terms win). */
function withMeetingNames(
  dictionary: unknown,
  names: readonly string[],
): unknown {
  if (dictionary !== undefined && !Array.isArray(dictionary)) {
    return dictionary;
  }
  const entries: unknown[] = Array.isArray(dictionary) ? [...dictionary] : [];
  const known = new Set(
    entries
      .map((entry) =>
        entry && typeof entry === "object" && "term" in entry
          ? String((entry as { term: unknown }).term).toLowerCase()
          : "",
      )
      .filter(Boolean),
  );
  for (const name of names) {
    if (entries.length >= 500 || known.has(name.toLowerCase())) {
      continue;
    }
    entries.push({ term: name, meaning: "A person on this call (a name)." });
    known.add(name.toLowerCase());
  }
  return entries;
}

/** One sentence about the meeting, added to the caller's own context. */
function meetingContext(
  context: string | undefined,
  call: { userName?: string; names: string[]; title?: string; app?: string },
): string | undefined {
  const about = [
    `A meeting recording${call.app ? ` from ${call.app}` : ""}${call.title ? `, titled "${call.title}"` : ""}.`,
    call.userName ? `"You" in this transcript is ${call.userName}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const joined = context?.trim() ? `${context.trim()} ${about}` : about;
  return joined.slice(0, 1000);
}

function isTruthyField(value: FormDataEntryValue | null): boolean {
  return (
    typeof value === "string" &&
    ["true", "1", "yes", "on"].includes(value.trim().toLowerCase())
  );
}

function isFalseField(value: FormDataEntryValue | null): boolean {
  return (
    typeof value === "string" &&
    ["false", "0", "no", "off"].includes(value.trim().toLowerCase())
  );
}

function textField(form: FormData, name: string): string | undefined {
  const value = form.get(name);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The correction schema's `context` limit; a longer field is cut, not refused. */
const CORRECTION_CONTEXT_MAX = 1000;

/**
 * OpenAI's `model` field names the engine here: `"<provider>"` or
 * `"<provider>/<model>"`. OpenAI's own model names (and `auto`) mean the
 * server's default engine, so an unmodified OpenAI client works.
 */
function engineFromModel(model: string | undefined): {
  provider?: string;
  model?: string;
} {
  const value = (model ?? "").trim();
  if (OPENAI_DEFAULT_MODELS.has(value.toLowerCase())) {
    return {};
  }
  const slash = value.indexOf("/");
  if (slash > 0) {
    return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
  }
  return { provider: value };
}

function seconds(...values: Array<number | undefined>): number | undefined {
  return values.find((v) => typeof v === "number" && Number.isFinite(v));
}

function toVerboseJson(
  result: TranscribeResult,
): ServerOpenAITranscriptionResponse {
  const segments = (result.segments ?? []).map((segment, id) => ({
    id,
    start: seconds(segment.start, segment.startTime) ?? 0,
    end: seconds(segment.end, segment.endTime) ?? 0,
    text: segment.text,
    ...(segment.speaker ? { speaker: segment.speaker } : {}),
  }));
  const words = (result.words ?? []).flatMap((word) => {
    const start = seconds(word.start, word.startTime);
    if (start === undefined) {
      return [];
    }
    return [
      {
        word: word.word,
        start,
        end: seconds(word.end, word.endTime) ?? start,
        ...(word.speaker ? { speaker: word.speaker } : {}),
      },
    ];
  });
  return {
    task: "transcribe",
    text: result.text,
    ...(result.language ? { language: result.language } : {}),
    ...(result.duration !== undefined ? { duration: result.duration } : {}),
    ...(segments.length > 0 ? { segments } : {}),
    ...(words.length > 0 ? { words } : {}),
    raw: result.raw,
    ...(result.corrected !== undefined ? { corrected: result.corrected } : {}),
    ...(result.decisions ? { decisions: result.decisions } : {}),
    engine: result.engine,
    ...(result.languageDetected !== undefined
      ? { language_detected: result.languageDetected }
      : {}),
    steps: result.steps,
    timings: result.timings,
    ...(result.outputs ? { outputs: result.outputs } : {}),
    ...(result.formatted ? { formatted: result.formatted } : {}),
  };
}

async function handleOpenAITranscription(
  ctx: ServerContext,
  options: ServerTranscribeRouteOptions,
  limit: number,
  route: string,
): Promise<Response> {
  const contentType = ctx.headers["content-type"] ?? "";
  if (!/^\s*multipart\/form-data/i.test(contentType)) {
    return openAIError(
      400,
      "Send multipart/form-data with a `file` field, as OpenAI's /v1/audio/transcriptions takes",
    );
  }
  if (ctx.body instanceof RawBodyTooLargeError) {
    return openAIError(413, ctx.body.message, "file");
  }
  if (!Buffer.isBuffer(ctx.body)) {
    return openAIError(400, "Empty or unreadable multipart body");
  }

  let form: FormData;
  try {
    form = await new Response(new Uint8Array(ctx.body), {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    return openAIError(400, "Malformed multipart/form-data body");
  }

  const file = form.get("file");
  if (!file || typeof file === "string") {
    return openAIError(400, "Missing `file`", "file");
  }
  if (file.size === 0) {
    return openAIError(400, "`file` is empty", "file");
  }
  if (file.size > limit) {
    return openAIError(413, `Audio exceeds the ${limit}-byte limit`, "file");
  }

  const responseFormat = textField(form, "response_format") ?? "json";
  if (!["json", "verbose_json", "text"].includes(responseFormat)) {
    return openAIError(
      400,
      "response_format must be json, verbose_json or text",
      "response_format",
    );
  }

  let dictionary: unknown;
  const dictionaryField = textField(form, "dictionary");
  if (dictionaryField) {
    try {
      dictionary = JSON.parse(dictionaryField);
    } catch {
      return openAIError(400, "`dictionary` is not valid JSON", "dictionary");
    }
  }

  const engine = engineFromModel(textField(form, "model"));
  const granularities = form
    .getAll("timestamp_granularities[]")
    .concat(form.getAll("timestamp_granularities"));
  const secondOpinion = textField(form, "second_opinion");
  const correct = isTruthyField(form.get("correct"));
  // `rewrite=0`: correct with the dictionary only. No model rewrite and no
  // formatting, so the text keeps the speaker's words (meeting transcripts).
  // Without it, `correct=1` or a dictionary also turns the rewrite on.
  const rewriteOff = isFalseField(form.get("rewrite"));
  const fallback = textField(form, "fallback");
  const language = textField(form, "language");
  const prompt = textField(form, "prompt");
  const chunking = textField(form, "chunking");
  const outputLanguages = (textField(form, "output_languages") ?? "")
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  // Dictation formatting: `format_target` (terminal, code, chat, email,
  // notes, prose), the app in focus, `format_app`, and what the dictation
  // is, `format_content` (auto, message, command; default auto).
  const formatTarget = rewriteOff
    ? undefined
    : textField(form, "format_target");
  const formatApp = textField(form, "format_app");
  const formatContent = textField(form, "format_content");
  const cleanupField = textField(form, "cleanup")?.toLowerCase();
  const cleanup =
    cleanupField === "verbatim" ||
    cleanupField === "clean" ||
    cleanupField === "meeting"
      ? cleanupField
      : undefined;
  const meeting = cleanup === "meeting" && !formatTarget;
  const call = meeting ? meetingCallDetails(form) : undefined;
  if (call && call.names.length > 0) {
    dictionary = withMeetingNames(dictionary, call.names);
  }
  const context = (
    call
      ? meetingContext(textField(form, "context"), call)
      : textField(form, "context")
  )?.slice(0, CORRECTION_CONTEXT_MAX);

  const candidate = {
    provider: textField(form, "provider") ?? engine.provider,
    model: engine.model,
    language,
    prompt,
    dictionary,
    ...(correct || secondOpinion || formatTarget || rewriteOff || cleanup
      ? {
          correction: {
            enabled: rewriteOff
              ? correct ||
                meeting ||
                (Array.isArray(dictionary) && dictionary.length > 0) ||
                Boolean(secondOpinion)
              : true,
            ...(rewriteOff ? { rewrite: false as const } : {}),
            ...(cleanup && (cleanup !== "meeting" || meeting)
              ? { cleanup }
              : {}),
            ...(formatTarget
              ? {
                  format: {
                    target: formatTarget,
                    ...(formatApp ? { app: formatApp } : {}),
                    ...(formatContent ? { content: formatContent } : {}),
                  },
                }
              : {}),
            ...(context ? { context } : {}),
            ...(secondOpinion
              ? {
                  secondOpinion:
                    secondOpinion === "auto"
                      ? ("auto" as const)
                      : { provider: secondOpinion },
                }
              : {}),
          },
        }
      : {}),
    ...(fallback ? { fallback: { provider: fallback } } : {}),
    ...(chunking ? { chunking } : {}),
    ...(outputLanguages.length
      ? { output: { languages: outputLanguages } }
      : {}),
    ...(isTruthyField(form.get("diarize")) ? { diarization: true } : {}),
    ...(granularities.includes("word") ? { wordTimestamps: true } : {}),
  };
  const parsed = TranscribeConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return openAIError(
      400,
      `Invalid ${issue?.path.join(".") || "request"}: ${issue?.message ?? "invalid value"}`,
      issue?.path[0] !== undefined ? String(issue.path[0]) : null,
    );
  }

  const audio = Buffer.from(await file.arrayBuffer());
  const format = (await formatFromName(file.name)) ?? formatFromMime(file.type);

  let result: TranscribeResult;
  try {
    result = await runTranscription(
      ctx,
      route,
      toTranscribeOptions(parsed.data, audio, format, limit),
      options.onTranscribed,
      {
        hook: options.languagePreferences,
        request: preferenceRequestOf(
          ctx,
          parsed.data,
          textField(form, "channel")?.toLowerCase(),
          (textField(form, "languages") ?? "")
            .split(",")
            .map((code) => languageCodeOf(code))
            .filter((code) => /^[a-z]{2,3}$/.test(code))
            .slice(0, 7),
        ),
      },
    );
  } catch (error) {
    const classified = classifyAndLog(ctx, route, error);
    return openAIError(classified.status, classified.message);
  }

  if (responseFormat === "text") {
    return new Response(result.text, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  const body =
    responseFormat === "verbose_json"
      ? toVerboseJson(result)
      : { text: result.text };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// Route group
// ---------------------------------------------------------------------------

const TRANSCRIBE_REQUEST_JSON_SCHEMA = {
  type: "object",
  description:
    "Exactly one of audio (base64 or data: URL), audioUrl (http/https) or audioPath (server-allowed directories only).",
  properties: {
    audio: { type: "string", description: "Base64 audio or a data: URL" },
    audioUrl: { type: "string", format: "uri" },
    audioPath: { type: "string" },
    format: { type: "string" },
    provider: { type: "string" },
    model: { type: "string" },
    language: { type: "string", description: "Language code or auto" },
    prompt: { type: "string" },
    dictionary: {
      type: "array",
      items: {
        type: "object",
        properties: {
          term: { type: "string" },
          heardAs: { type: "array", items: { type: "string" } },
          meaning: { type: "string" },
        },
        required: ["term"],
      },
    },
    correction: {
      type: "object",
      description:
        "Dictionary guard and rewrite settings; format: { target: terminal | code | chat | email | notes | prose, app } returns dictation ready to type",
    },
    fallback: { type: "object" },
    routing: { type: "object" },
    chunking: { type: "string", enum: ["engine", "utterances"] },
    output: {
      type: "object",
      description:
        "Renderings in other languages: languages is a list of BCP-47 tags (es, fr-CA, hi-Latn) or source",
      properties: {
        languages: { type: "array", items: { type: "string" } },
        provider: { type: "string" },
        model: { type: "string" },
        timeoutMs: { type: "number" },
        contextUtterances: { type: "number" },
        glossary: { type: "boolean" },
      },
      required: ["languages"],
    },
    diarization: { type: "boolean" },
    wordTimestamps: { type: "boolean" },
    timeoutMs: { type: "number" },
  },
};

/**
 * Create the transcription routes.
 *
 * @param basePath - Prefix of the NeuroLink route (default `/api`).
 * @param options - `allowedAudioRoots` (default: `audioPath` refused),
 *   `maxAudioBytes` (default 50 MB) and `openaiBasePath` (default `""`, so the
 *   OpenAI-compatible route is `/v1/audio/transcriptions`).
 */
/** `GET /agent/transcribe/providers`: engines, default and correction models, from the process environment. */
function describeTranscription(
  ctx: ServerContext,
): ServerTranscribeCapabilities {
  const endpoints = resolveSTTEndpoints();
  const configured = new Set(listConfiguredSTTProviders());
  const names = [
    ...configured,
    ...STTProcessor.listProviders().filter((n) => !configured.has(n)),
  ];
  const providers: ServerTranscribeCapabilities["providers"] = names.map(
    (name) => {
      const endpoint = endpoints[name];
      if (endpoint) {
        return {
          name,
          kind: "endpoint",
          ...(endpoint.model ? { model: endpoint.model } : {}),
          ...(endpoint.lidModel ? { languageProbe: true } : {}),
          ...(endpoint.priorLanguageForm ? { languagePrior: true } : {}),
        };
      }
      return {
        name,
        kind: getSTTProviderDescriptor(name) ? "builtin" : "registered",
      };
    },
  );
  const decision = ctx.neurolink.decisionLimits();
  const rewriteProvider =
    process.env.NEUROLINK_STT_REWRITE_PROVIDER?.trim() || null;
  const rewriteModel = process.env.NEUROLINK_STT_REWRITE_MODEL?.trim() || null;
  return {
    default: resolveDefaultSTTProvider(),
    providers,
    correction: {
      decision: decision
        ? { provider: decision.provider, model: decision.model }
        : null,
      rewrite: { provider: rewriteProvider, model: rewriteModel },
    },
  };
}

/** Calls one `?details=true` listing returns by default, and at most. */
const DEFAULT_EVAL_DETAILS = 200;
const MAX_EVAL_DETAILS = 1000;

export function createTranscribeRoutes(
  basePath: string = "/api",
  options: ServerTranscribeRouteOptions = {},
): RouteGroup {
  const limit = options.maxAudioBytes ?? MAX_AUDIO_BYTES;
  const nativePath = `${basePath}/agent/transcribe`;
  const openaiPath = `${options.openaiBasePath ?? ""}/v1/audio/transcriptions`;
  const evalPath = `${options.openaiBasePath ?? ""}/v1/evals/stt`;
  // The collector keeps every transcript it is sent and reads them back to
  // whoever asks, so it is mounted only when the operator asks for it: an
  // options object, or NEUROLINK_STT_EVAL_ENABLED=1. It used to be on by
  // default.
  const evalStore =
    options.evals === false
      ? undefined
      : options.evals !== undefined
        ? new STTEvalStore(options.evals)
        : process.env.NEUROLINK_STT_EVAL_ENABLED?.trim() === "1"
          ? new STTEvalStore()
          : undefined;
  if (evalStore && options.evalReaderSlot) {
    options.evalReaderSlot.reader = evalStore;
  }

  return {
    // Empty prefix: the two routes live under different roots, and every
    // route path already starts with "", so the adapters add nothing.
    prefix: "",
    routes: [
      {
        method: "POST",
        path: nativePath,
        handler: async (ctx: ServerContext) => {
          const validation = validateRequest(
            TranscribeRequestSchema,
            ctx.body,
            ctx.requestId,
          );
          if (!validation.success) {
            return validation.error;
          }
          const request: ServerTranscribeRequest = validation.data;
          try {
            const { audio, format } = await resolveAudio(
              request,
              options,
              limit,
            );
            return await runTranscription(
              ctx,
              nativePath,
              toTranscribeOptions(request, audio, format, limit),
              options.onTranscribed,
              {
                hook: options.languagePreferences,
                request: preferenceRequestOf(ctx, request),
              },
            );
          } catch (error) {
            const classified = classifyAndLog(ctx, nativePath, error);
            return createErrorResponse(
              classified.code,
              classified.message,
              undefined,
              ctx.requestId,
              classified.status,
            );
          }
        },
        description:
          "Transcribe audio (base64, URL or allowed path) with the transcribe inference type",
        requestSchema: TRANSCRIBE_REQUEST_JSON_SCHEMA,
        tags: ["agent", "transcribe"],
      },
      {
        method: "GET",
        path: `${nativePath}/providers`,
        handler: async (ctx: ServerContext) => describeTranscription(ctx),
        description:
          "The STT providers this server is configured with, the default one, and the decision and rewrite models behind correction",
        tags: ["agent", "transcribe"],
      },
      {
        method: "POST",
        path: openaiPath,
        handler: (ctx: ServerContext) =>
          handleOpenAITranscription(ctx, options, limit, openaiPath),
        description:
          "OpenAI-compatible transcription (multipart/form-data: file, model, language, prompt, response_format; extensions: provider, diarize, dictionary, correct, rewrite (0: dictionary only, no rewrite or formatting), fallback, second_opinion, chunking, output_languages, format_target, format_app, format_content, context)",
        tags: ["transcribe", "openai-compatible"],
      },
      ...(evalStore
        ? createEvalRoutes(
            evalPath,
            evalStore,
            createEventRoutes(
              `${evalPath}/events`,
              evalStore,
              options.eventStore ??
                new STTEvalEventStore(
                  options.evals && options.evals.dir
                    ? { dir: options.evals.dir }
                    : {},
                ),
              options.eventsRateLimit ?? {
                maxRequests: positiveIntFromEnv(
                  "NEUROLINK_STT_EVENTS_RATE_LIMIT",
                  DEFAULT_EVENTS_MAX_REQUESTS,
                ),
                windowMs: EVENTS_WINDOW_MS,
              },
            ),
          )
        : []),
    ],
  };
}

/**
 * The STT evaluation collector: a sender posts what two STTs wrote for the
 * same call (`primary` shown, `shadow` run alongside), and reads back how far
 * apart they were per speaker.
 */
function createEvalRoutes(
  evalPath: string,
  store: STTEvalStore,
  eventRoutes: RouteGroup["routes"],
): RouteGroup["routes"] {
  // A person the server identified owns the calls they post and sees only
  // those; a shared key names no person, so its calls are visible to every
  // holder, as before. The handler sees ctx.user only when the server carries
  // middleware state (see ServerAdapterConfig.carryMiddlewareState).
  const ownerOf = (ctx: ServerContext): string | undefined =>
    ctx.user && ctx.user.shared !== true ? ctx.user.id : undefined;
  return [
    {
      method: "POST",
      path: evalPath,
      handler: async (ctx: ServerContext) => {
        const validation = validateRequest(
          STTEvalBatchSchema,
          ctx.body,
          ctx.requestId,
        );
        if (!validation.success) {
          return validation.error;
        }
        const batch: ServerSTTEvalBatchRequest = validation.data;
        const accepted = await store.accept(batch, ownerOf(ctx));
        return (
          accepted ??
          createErrorResponse(
            "FORBIDDEN",
            "This call belongs to another caller",
            undefined,
            ctx.requestId,
            403,
          )
        );
      },
      description:
        "Accept a batch of one call's segments from two STTs (primary shown, shadow for evaluation); a resent segment id replaces the earlier one",
      tags: ["transcribe", "evaluation"],
    },
    {
      method: "GET",
      path: evalPath,
      handler: async (ctx: ServerContext) => {
        // ?details=true: each call's full comparison (and, with
        // segments=true, both transcripts), for a comparison screen.
        if (ctx.query.details === "true") {
          const limit = Number.parseInt(String(ctx.query.limit ?? ""), 10);
          return {
            calls: await store.reports(
              ownerOf(ctx),
              Number.isFinite(limit) && limit > 0
                ? Math.min(limit, MAX_EVAL_DETAILS)
                : DEFAULT_EVAL_DETAILS,
              ctx.query.segments === "true",
            ),
          };
        }
        return { calls: await store.list(ownerOf(ctx)) };
      },
      description:
        "Calls collected for STT evaluation, most recent first (?details=true&segments=true&limit=N: full comparisons, at most 1000)",
      tags: ["transcribe", "evaluation"],
    },
    // Before `/:callId`, which would otherwise take `GET …/events`.
    ...eventRoutes,
    {
      method: "GET",
      path: `${evalPath}/:callId`,
      handler: async (ctx: ServerContext) => {
        // Adapters already decode path params; decoding again would turn a
        // literal "%" in an id into something else, or throw on "%E0%A4%A".
        const callId = ctx.params.callId ?? "";
        const report = await store.report(
          callId,
          ctx.query.segments === "true",
          ownerOf(ctx),
        );
        return (
          report ??
          createErrorResponse(
            "NOT_FOUND",
            `No STT evaluation for call ${callId}`,
            undefined,
            ctx.requestId,
            404,
          )
        );
      },
      description:
        "Per-speaker comparison of the two STTs for one call (?segments=true adds the segments)",
      tags: ["transcribe", "evaluation"],
    },
  ];
}

// ---------------------------------------------------------------------------
// App events: POST / GET <evalPath>/events
// ---------------------------------------------------------------------------

const EVENTS_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_EVENTS_MAX_REQUESTS = 60;
/** Events one request may carry. */
export const MAX_EVENTS_PER_REQUEST = 200;
const DEFAULT_EVENTS_LIST = 100;
const MAX_EVENTS_LIST = 1000;
const MAX_EVENT_DATA_BYTES = 8 * 1024;
const MAX_EVENT_ID_LENGTH = 200;
const EVENT_TYPE_PATTERN = /^[A-Za-z0-9_.:-]{1,100}$/;
/** Field names that would carry what was dictated; refused anywhere in `data`. */
const DICTATED_TEXT_FIELDS = new Set(["text", "transcript", "raw"]);
const EVENTS_STREAM = "vaani-events";

function eventsError(
  ctx: ServerContext,
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      error: { code, message },
      metadata: {
        requestId: ctx.requestId,
        timestamp: new Date().toISOString(),
      },
    }),
    {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...headers,
      },
    },
  );
}

function boundedString(value: unknown, max: number): string | undefined {
  return typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= max
    ? value
    : undefined;
}

/** The first field under `node` named like dictated text, as a dotted path, or `undefined`. */
function dictatedTextField(
  node: unknown,
  path: string,
  depth = 0,
): string | undefined {
  if (depth > 8 || typeof node !== "object" || node === null) {
    return undefined;
  }
  const entries = Array.isArray(node)
    ? node.map((value, index) => [String(index), value] as const)
    : Object.entries(node);
  for (const [key, value] of entries) {
    const here = path ? `${path}.${key}` : key;
    if (!Array.isArray(node) && DICTATED_TEXT_FIELDS.has(key.toLowerCase())) {
      return here;
    }
    const nested = dictatedTextField(value, here, depth + 1);
    if (nested) {
      return nested;
    }
  }
  return undefined;
}

function parseEventsBody(body: unknown): ServerSTTEventsParse {
  const invalid = (message: string): ServerSTTEventsParse => ({
    ok: false,
    status: 400,
    code: "VALIDATION_ERROR",
    message,
  });
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return invalid(
      "Send a JSON object: { client: { name, version, os, install_id }, events: [ … ] }.",
    );
  }
  const record = body as { client?: unknown; events?: unknown };
  const rawClient =
    typeof record.client === "object" && record.client !== null
      ? (record.client as Record<string, unknown>)
      : undefined;
  const client = rawClient
    ? {
        name: boundedString(rawClient.name, 100),
        version: boundedString(rawClient.version, 100),
        os: boundedString(rawClient.os, 200),
        install_id: boundedString(rawClient.install_id, 200),
      }
    : undefined;
  if (!client?.name || !client.version || !client.os || !client.install_id) {
    return invalid(
      "client.name, client.version, client.os and client.install_id are required strings.",
    );
  }
  if (!Array.isArray(record.events)) {
    return invalid("events must be an array.");
  }
  if (record.events.length > MAX_EVENTS_PER_REQUEST) {
    return {
      ok: false,
      status: 413,
      code: "TOO_MANY_EVENTS",
      message: `At most ${MAX_EVENTS_PER_REQUEST} events per request; send the rest in another.`,
    };
  }
  const events: DashboardSttEventInput[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of record.events.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return invalid(`events[${index}] must be an object.`);
    }
    const event = raw as Record<string, unknown>;
    const id = boundedString(event.id, MAX_EVENT_ID_LENGTH);
    if (!id) {
      return invalid(
        `events[${index}].id must be a string of 1 to ${MAX_EVENT_ID_LENGTH} characters.`,
      );
    }
    if (
      typeof event.ts !== "number" ||
      !Number.isFinite(event.ts) ||
      event.ts <= 0
    ) {
      return invalid(`events[${index}].ts must be Unix seconds.`);
    }
    if (
      typeof event.type !== "string" ||
      !EVENT_TYPE_PATTERN.test(event.type)
    ) {
      return invalid(
        `events[${index}].type must be 1 to 100 of [A-Za-z0-9_.:-].`,
      );
    }
    if (
      event.call_id !== undefined &&
      event.call_id !== null &&
      !boundedString(event.call_id, 200)
    ) {
      return invalid(
        `events[${index}].call_id must be a string of at most 200 characters.`,
      );
    }
    const data = event.data ?? {};
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return invalid(`events[${index}].data must be an object.`);
    }
    const textField = dictatedTextField(data, "");
    if (textField) {
      return {
        ok: false,
        status: 400,
        code: "DICTATED_TEXT_REFUSED",
        message: `events[${index}].data.${textField}: events never carry dictated text (fields named text, transcript or raw are refused).`,
      };
    }
    if (JSON.stringify(data).length > MAX_EVENT_DATA_BYTES) {
      return invalid(
        `events[${index}].data is larger than ${MAX_EVENT_DATA_BYTES} bytes.`,
      );
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    events.push({
      id,
      ts: event.ts,
      type: event.type,
      ...(typeof event.call_id === "string" ? { call_id: event.call_id } : {}),
      data: data as Record<string, unknown>,
    });
  }
  return {
    ok: true,
    client: {
      name: client.name,
      version: client.version,
      os: client.os,
      install_id: client.install_id,
    },
    events,
  };
}

/** Who the events belong to: the person, the shared key, or nobody (an open server). */
function eventOwnerOf(ctx: ServerContext): DashboardSttEventOwner {
  const user = ctx.user;
  const grant = ctx.metadata.dashboardAppGrant;
  const grantId =
    typeof grant === "object" &&
    grant !== null &&
    typeof (grant as { grantId?: unknown }).grantId === "string"
      ? (grant as { grantId: string }).grantId
      : undefined;
  if (user && user.shared !== true && typeof user.id === "string" && user.id) {
    return {
      userId: user.id,
      ...(user.email ? { email: user.email } : {}),
      ...(grantId ? { grantId } : {}),
    };
  }
  return { userId: user ? "api-key" : "anonymous" };
}

function createEventRoutes(
  path: string,
  evalStore: STTEvalStore,
  store: ServerSTTEventStore,
  rateLimit: ServerUserRateLimitConfig,
): RouteGroup["routes"] {
  const limiter = new ServerUserRateLimiter(rateLimit);
  const forward = telemetryForwardConfigFromEnv();
  return [
    {
      method: "POST",
      path,
      handler: async (ctx: ServerContext) => {
        const decision = limiter.take(rateLimitKeyOf(ctx));
        if (!decision.allowed) {
          return rateLimitedResponse(ctx, decision);
        }
        const headers = rateLimitHeaders(decision);
        const parsed = parseEventsBody(ctx.body);
        if (!parsed.ok) {
          return eventsError(
            ctx,
            parsed.status,
            parsed.code,
            parsed.message,
            headers,
          );
        }
        const owner = eventOwnerOf(ctx);
        const result = await store.accept(parsed.client, parsed.events, owner);
        const records: DashboardSttEventRecord[] = parsed.events.map(
          (event) => ({
            ...event,
            install_id: parsed.client.install_id,
            client: {
              name: parsed.client.name,
              version: parsed.client.version,
              os: parsed.client.os,
            },
            user_id: owner.userId,
            ...(owner.email ? { user_email: owner.email } : {}),
            ...(owner.grantId ? { grant_id: owner.grantId } : {}),
            received_at: Date.now() / 1000,
          }),
        );
        // Background: neither Langfuse nor the telemetry store delays or fails the app's request.
        void evalStore
          .exportAppEvents(parsed.client, owner, records)
          .catch(() => undefined);
        if (forward && records.length > 0) {
          void forwardOtlp(forward, "logs", {
            body: appEventsAsOtlpLogs(parsed.client, owner, records),
            contentType: "application/json",
            streamName: EVENTS_STREAM,
          });
        }
        return new Response(
          JSON.stringify({
            accepted: result.accepted,
            duplicates: result.duplicates,
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json; charset=utf-8",
              ...headers,
            },
          },
        );
      },
      description: `Accept up to ${MAX_EVENTS_PER_REQUEST} app events { client: { name, version, os, install_id }, events: [{ id, ts, type, call_id?, data }] }; idempotent by event id; no dictated text`,
      tags: ["transcribe", "evaluation"],
    },
    {
      method: "GET",
      path,
      handler: async (ctx: ServerContext) => {
        const decision = limiter.take(rateLimitKeyOf(ctx));
        if (!decision.allowed) {
          return rateLimitedResponse(ctx, decision);
        }
        const limit = Number.parseInt(String(ctx.query.limit ?? ""), 10);
        const since = Number(ctx.query.since);
        const owner = eventOwnerOf(ctx);
        const operator = ctx.user?.operator === true;
        const cursor = decodeCursor(ctx.query.cursor);
        if (
          cursor === null ||
          (cursor !== undefined &&
            (cursor.length !== 3 ||
              typeof cursor[0] !== "number" ||
              typeof cursor[1] !== "string" ||
              typeof cursor[2] !== "string"))
        ) {
          return createErrorResponse(
            "VALIDATION_ERROR",
            "cursor is not one this server issued; start again without it",
            undefined,
            ctx.requestId,
            400,
          );
        }
        const pageSize =
          Number.isFinite(limit) && limit > 0
            ? Math.min(limit, MAX_EVENTS_LIST)
            : DEFAULT_EVENTS_LIST;
        const fetched = await store.query({
          ...(operator ? {} : { userId: owner.userId }),
          ...(ctx.query.type ? { type: ctx.query.type } : {}),
          ...(ctx.query.since !== undefined && Number.isFinite(since)
            ? { since }
            : {}),
          ...(ctx.query.install_id ? { installId: ctx.query.install_id } : {}),
          ...(cursor
            ? {
                after: {
                  ts: Number(cursor[0]),
                  ownerId: String(cursor[1]),
                  eventId: String(cursor[2]),
                },
              }
            : {}),
          // One more than the page, to tell whether another page follows.
          limit: pageSize + 1,
        });
        const events = fetched.slice(0, pageSize);
        const last = events[events.length - 1];
        const page: DashboardSttEventsPage = {
          events,
          ...(fetched.length > pageSize && last
            ? { nextCursor: encodeCursor([last.ts, last.user_id, last.id]) }
            : {}),
        };
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            ...rateLimitHeaders(decision),
          },
        });
      },
      description:
        "The caller's own app events, newest first (?type=&since=<unix s>&install_id=&limit=, at most 1000, &cursor= from nextCursor); operators see everyone's",
      tags: ["transcribe", "evaluation"],
    },
  ];
}
