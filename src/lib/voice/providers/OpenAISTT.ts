/**
 * OpenAI Whisper Speech-to-Text Handler
 *
 * Implementation of STT using OpenAI's Whisper model.
 *
 * @module voice/providers/OpenAISTT
 */

import { engineGateFor } from "../engineGate.js";
import { logger } from "../../utils/logger.js";
import { composeAbortSignalsScoped } from "../../utils/timeout.js";
import { STTError } from "../errors.js";
import {
  languageCandidatesField,
  languagePreferencesField,
  topLanguagePreference,
} from "../languagePreferences.js";
import type {
  TTSAudioFormat,
  STTCallContext,
  STTCredentials,
  STTHandler,
  STTLanguage,
  STTOptions,
  STTResult,
  WhisperSTTOptions,
  WhisperVerboseResponse,
} from "../../types/index.js";
import { credentialEnv } from "../../utils/credentialPolicy.js";

const OPENAI_STT_DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * OpenAI Whisper Speech-to-Text Handler
 *
 * Supports transcription and translation using OpenAI's Whisper model, and
 * any server that speaks the same `/audio/transcriptions` wire format: vLLM
 * serving an ASR model, LiteLLM, or NeuroLink's diarization sidecar. Point it
 * elsewhere with the `baseUrl` constructor argument or `OPENAI_STT_BASE_URL`;
 * the key then comes from `OPENAI_STT_API_KEY` (falling back to
 * `OPENAI_API_KEY`), so a keyless local server can use a placeholder without
 * touching the real OpenAI credential. Set `OPENAI_STT_TIMEOUT_MS` for long
 * recordings — a local server transcribing a whole meeting needs minutes.
 *
 * @see https://platform.openai.com/docs/api-reference/audio
 */

/**
 * Trailing slashes off a caller-supplied URL, in one linear pass. A `/\/+$/`
 * regex retries from every slash of a long run and is quadratic on hostile
 * input (CodeQL js/polynomial-redos).
 */
function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) {
    end--;
  }
  return url.slice(0, end);
}

const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60 * 60 * 1_000;

/**
 * A finite timeout within [1 s, 1 h], else the handler's own default. Written
 * as explicit range checks: the value can come from a request body and ends
 * up in a timer, and a comparison against a constant bound is what static
 * analysis recognises as bounding it.
 */
function clampTimeoutMs(requested: unknown, fallback: number): number {
  if (
    typeof requested !== "number" ||
    !Number.isFinite(requested) ||
    requested <= 0
  ) {
    return fallback;
  }
  if (requested > MAX_TIMEOUT_MS) {
    return MAX_TIMEOUT_MS;
  }
  if (requested < MIN_TIMEOUT_MS) {
    return MIN_TIMEOUT_MS;
  }
  return Math.floor(requested);
}

/** A 16-bit PCM WAV whose samples are all zero. Anything else (other formats, any non-zero sample) is false. */
function isDigitalSilenceWav(buffer: Buffer): boolean {
  if (
    buffer.length < 44 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return false;
  }
  let at = 12;
  let bitsPerSample = 0;
  let format = 0;
  while (at + 8 <= buffer.length) {
    const id = buffer.toString("ascii", at, at + 4);
    const size = buffer.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "fmt " && body + 16 <= buffer.length) {
      format = buffer.readUInt16LE(body);
      bitsPerSample = buffer.readUInt16LE(body + 14);
    } else if (id === "data") {
      if (format !== 1 || bitsPerSample !== 16) {
        return false;
      }
      const end = Math.min(buffer.length, body + size);
      if (end <= body) {
        return false;
      }
      for (let i = body; i + 1 < end; i += 2) {
        if (buffer.readInt16LE(i) !== 0) {
          return false;
        }
      }
      return true;
    }
    at = body + size + (size % 2);
  }
  return false;
}

export class OpenAISTT implements STTHandler {
  private readonly apiKey: string | null;
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;
  /** The `model` sent when the request names none. */
  private readonly defaultModel: string;
  /** `language` template (`{lang}`) that carries a prior to this server; `null` sends none. */
  private readonly priorLanguageForm: string | null;
  /** Whether this server takes a `preferences` field (see `STTEndpointConfig.languagePreferences`). */
  private readonly languagePreferences: boolean;
  /** This endpoint's own concurrency limit for its server, when it sets one. */
  private readonly maxConcurrent: number | undefined;
  /** The timeout starts when the gate lets the request through. */
  private readonly timeoutExcludesQueue: boolean;
  /** All-zero audio is answered here, without a request. */
  private readonly skipDigitalSilence: boolean;
  /** Model name that answers with a language verdict only; `null` when the server has none. */
  private readonly lidModel: string | null;
  /** Whether dictionary terms are sent as a prompt; off for servers that do not bias on it. */
  private readonly vocabularyPrompt: boolean;

  /**
   * Maximum audio duration in seconds (25 minutes)
   */
  public readonly maxAudioDuration = 25 * 60;

  /**
   * Whisper does not support streaming
   */
  public readonly supportsStreaming = false;

  /**
   * @param apiKeyOrCredentials - The `credentials.stt.whisper` slice
   *   (`apiKey`, `baseURL`, `timeoutMs`), or — the original positional form —
   *   an API key. Anything left out falls back to the environment.
   * @param baseUrl - Base URL, positional form only.
   */
  constructor(
    apiKeyOrCredentials?: string | STTCredentials["whisper"],
    baseUrl?: string,
  ) {
    // `typeof x === "string"` narrows the same way with and without
    // strictNullChecks (the react-hooks build runs tsc without it); an
    // `=== undefined` test does not.
    const slice: NonNullable<STTCredentials["whisper"]> =
      typeof apiKeyOrCredentials === "string"
        ? { apiKey: apiKeyOrCredentials, baseURL: baseUrl }
        : { baseURL: baseUrl, ...(apiKeyOrCredentials ?? {}) };
    this.baseUrl = stripTrailingSlashes(
      (
        slice.baseURL ??
        credentialEnv("OPENAI_STT_BASE_URL") ??
        OPENAI_STT_DEFAULT_BASE_URL
      ).trim(),
    );
    // A dedicated STT key wins so a local endpoint never borrows the real
    // OpenAI credential; the plain key keeps working for api.openai.com.
    // `OPENAI_API_KEY` is OpenAI's credential and goes only to api.openai.com;
    // a custom base URL takes the dedicated STT key or the slice's own, so a
    // self-hosted or proxied endpoint never receives the real OpenAI key.
    const resolvedKey = (
      slice.apiKey ??
      credentialEnv("OPENAI_STT_API_KEY") ??
      (this.isOfficialEndpoint ? credentialEnv("OPENAI_API_KEY") : undefined) ??
      ""
    ).trim();
    this.apiKey = resolvedKey.length > 0 ? resolvedKey : null;
    const envTimeout = Number(process.env.OPENAI_STT_TIMEOUT_MS);
    const sliceTimeout =
      "timeoutMs" in slice ? Number(slice.timeoutMs) : Number.NaN;
    this.defaultTimeoutMs =
      Number.isFinite(sliceTimeout) && sliceTimeout > 0
        ? sliceTimeout
        : Number.isFinite(envTimeout) && envTimeout > 0
          ? envTimeout
          : DEFAULT_TIMEOUT_MS;
    this.defaultModel =
      slice.model ?? process.env.OPENAI_STT_MODEL ?? "whisper-1";
    const priorForm = (
      slice.priorLanguageForm ??
      process.env.OPENAI_STT_PRIOR_LANGUAGE_FORM ??
      ""
    ).trim();
    this.priorLanguageForm =
      priorForm.includes("{lang}") && !this.isOfficialEndpoint
        ? priorForm
        : null;
    const lid = (
      slice.lidModel ??
      process.env.OPENAI_STT_LID_MODEL ??
      ""
    ).trim();
    this.lidModel = lid && !this.isOfficialEndpoint ? lid : null;
    this.languagePreferences =
      slice.languagePreferences === true && !this.isOfficialEndpoint;
    this.maxConcurrent =
      typeof slice.maxConcurrent === "number" &&
      Number.isFinite(slice.maxConcurrent) &&
      slice.maxConcurrent >= 1
        ? Math.floor(slice.maxConcurrent)
        : undefined;
    this.timeoutExcludesQueue = slice.timeoutExcludesQueue === true;
    this.skipDigitalSilence = slice.skipDigitalSilence === true;
    // Set up now, so a handler for the same server built without a limit
    // finds it.
    engineGateFor(this.baseUrl, this.maxConcurrent);
    const vocabEnv =
      process.env.OPENAI_STT_VOCABULARY_PROMPT?.trim().toLowerCase();
    this.vocabularyPrompt =
      slice.vocabularyPrompt ??
      (vocabEnv === undefined || vocabEnv === ""
        ? true
        : !(
            vocabEnv === "0" ||
            vocabEnv === "false" ||
            vocabEnv === "off" ||
            vocabEnv === "no"
          ));
  }

  languageProbeModel(): string | undefined {
    return this.lidModel ?? undefined;
  }

  /** True when pointed at OpenAI itself rather than a compatible server. */
  private get isOfficialEndpoint(): boolean {
    return this.baseUrl === OPENAI_STT_DEFAULT_BASE_URL;
  }

  /**
   * OpenAI itself needs a key. A compatible server at another base URL may
   * not (a self-hosted engine on the local network), so a base URL alone
   * configures the handler and the request goes without an Authorization header.
   */
  isConfigured(): boolean {
    return this.apiKey !== null || !this.isOfficialEndpoint;
  }

  getSupportedFormats(): TTSAudioFormat[] {
    // OpenAI Whisper transcription API accepts: flac, m4a, mp3, mp4, mpeg,
    // mpga, oga, ogg, opus, wav, webm. Keep this in sync with TTSAudioFormat
    // — formats not listed in TTSAudioFormat are filtered out by the type.
    return [
      "mp3",
      "wav",
      "ogg",
      "opus",
      "m4a",
      "flac",
      "webm",
      "mp4",
      "mpeg",
      "mpga",
    ];
  }

  async getSupportedLanguages(): Promise<STTLanguage[]> {
    // Whisper supports 100+ languages
    // Return the most common ones
    return [
      {
        code: "en",
        name: "English",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "es",
        name: "Spanish",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "fr",
        name: "French",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "de",
        name: "German",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "it",
        name: "Italian",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "pt",
        name: "Portuguese",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "ru",
        name: "Russian",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "ja",
        name: "Japanese",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "ko",
        name: "Korean",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "zh",
        name: "Chinese",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "ar",
        name: "Arabic",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
      {
        code: "hi",
        name: "Hindi",
        supportsDiarization: false,
        supportsPunctuation: true,
      },
    ];
  }

  async transcribe(
    audio: Buffer | ArrayBuffer,
    options: STTOptions = {},
    context?: STTCallContext,
  ): Promise<STTResult> {
    if (!this.isConfigured()) {
      throw STTError.providerNotConfigured("whisper");
    }

    const audioBuffer = Buffer.isBuffer(audio) ? audio : Buffer.from(audio);

    if (audioBuffer.length === 0) {
      throw STTError.audioEmpty("whisper");
    }

    const whisperOptions = options as WhisperSTTOptions;
    const startTime = Date.now();

    if (this.skipDigitalSilence && isDigitalSilenceWav(audioBuffer)) {
      return {
        text: "",
        confidence: 0,
        metadata: {
          latency: Date.now() - startTime,
          provider: "whisper",
          model: whisperOptions.model ?? this.defaultModel,
          digitalSilence: true,
        },
      };
    }

    let request: ReturnType<typeof composeAbortSignalsScoped> | undefined;
    try {
      const { formData, preferencesSent, responseFormat } = this.buildForm(
        audioBuffer,
        whisperOptions,
      );

      // Choose endpoint based on translation option
      const endpoint = whisperOptions.translate
        ? `${this.baseUrl}/audio/translations`
        : `${this.baseUrl}/audio/transcriptions`;

      // A request-supplied timeout is bounded (1 s … 1 h): it reaches a timer,
      // and an unbounded value from a route body could pin a slot for ever
      // or abort at once (CodeQL js/resource-exhaustion).
      const timeoutMs = clampTimeoutMs(
        whisperOptions.timeoutMs,
        this.defaultTimeoutMs,
      );
      const controller = new AbortController();
      request = composeAbortSignalsScoped(context?.signal, controller.signal);
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const startTimeout = (): void => {
        timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      };
      if (!this.timeoutExcludesQueue) {
        startTimeout();
      }
      // The caller's own signal cancels the same way the timeout does.
      const outer = options.abortSignal;
      const onOuterAbort = (): void => controller.abort(outer?.reason);
      if (outer?.aborted) {
        onOuterAbort();
      } else {
        outer?.addEventListener("abort", onOuterAbort, { once: true });
      }
      let response: Response;
      try {
        // The body is read inside the gate's slot: a server that sends its
        // headers early is still working until the body has arrived.
        const signal = request.signal;
        const send = async (): Promise<Response> => {
          // Node's fetch can throw an uncatchable error, ending the process,
          // when a multipart body meets an already aborted signal.
          signal?.throwIfAborted();
          if (this.timeoutExcludesQueue) {
            startTimeout();
          }
          const sent = await fetch(endpoint, {
            method: "POST",
            headers: this.apiKey
              ? { Authorization: `Bearer ${this.apiKey}` }
              : undefined,
            body: formData,
            signal,
          });
          const body = await sent.arrayBuffer();
          return new Response(body, {
            status: sent.status,
            statusText: sent.statusText,
            headers: sent.headers,
          });
        };
        // Looked up per request: another endpoint on the same server may own
        // the limit. The signal covers the wait for a slot too, and so does
        // the timeout unless `timeoutExcludesQueue`.
        const gate = engineGateFor(this.baseUrl, this.maxConcurrent);
        response = gate
          ? await gate.run(whisperOptions.priority ?? "batch", send, signal)
          : await send();
      } catch (fetchErr: unknown) {
        if (outer?.aborted) {
          throw STTError.transcriptionFailed(
            "OpenAI STT request cancelled",
            "whisper",
            fetchErr instanceof Error ? fetchErr : undefined,
          );
        }
        if (
          controller.signal.aborted ||
          (fetchErr instanceof Error && fetchErr.name === "AbortError")
        ) {
          throw STTError.transcriptionFailed(
            `OpenAI STT request timed out after ${Math.round(timeoutMs / 1000)} seconds`,
            "whisper",
            fetchErr instanceof Error ? fetchErr : undefined,
          );
        }
        throw fetchErr;
      } finally {
        clearTimeout(timeoutId);
        outer?.removeEventListener("abort", onOuterAbort);
      }

      if (!response.ok) {
        const errorData = await response
          .json()
          .catch(() => Object.create(null) as Record<string, unknown>);
        const errorMessage =
          (errorData as { error?: { message?: string } }).error?.message ||
          `HTTP ${response.status}`;
        // Some OpenAI-compatible servers (vLLM behind a gateway, for one) serve
        // a model that cannot produce `verbose_json` and say so with a 400.
        // Ask once more for plain `json` — the text is what matters; segments
        // and word timings are simply absent — rather than failing the call.
        if (
          response.status === 400 &&
          responseFormat === "verbose_json" &&
          !whisperOptions.responseFormat &&
          /verbose_json|response_format/i.test(errorMessage)
        ) {
          if (logger.shouldLog("debug")) {
            logger.debug(
              "[OpenAISTT] server refused verbose_json; retrying with json",
              { endpoint, errorMessage },
            );
          }
          return this.transcribe(
            audio,
            {
              ...options,
              responseFormat: "json",
              wordTimestamps: false,
            } as WhisperSTTOptions,
            context,
          );
        }
        throw STTError.transcriptionFailed(errorMessage, "whisper");
      }

      const latency = Date.now() - startTime;

      // Parse response based on format
      if (responseFormat === "text") {
        const text = await response.text();
        return {
          text,
          confidence: 0.95, // Whisper doesn't return confidence
          metadata: {
            latency,
            provider: "whisper",
            model: whisperOptions.model ?? this.defaultModel,
          },
        };
      }

      const data = (await response.json()) as WhisperVerboseResponse;

      // Build result
      const result: STTResult = {
        text: data.text,
        confidence: 0.95, // Whisper doesn't return per-result confidence
        language: data.language,
        duration: data.duration,
        metadata: {
          latency,
          provider: "whisper",
          model: whisperOptions.model ?? this.defaultModel,
          task: data.task,
          ...OpenAISTT.readLanguageExtensions(data),
          ...(preferencesSent ? { languagePreferencesApplied: true } : {}),
        },
      };

      // Add word timings if available
      if (data.words && data.words.length > 0) {
        result.words = data.words.map((word) => ({
          word: word.word,
          startTime: word.start,
          endTime: word.end,
        }));
      }

      // Add segments. OpenAI-compatible servers may omit the decoder stats
      // and may label each segment with a speaker; both are passed through.
      if (data.segments && data.segments.length > 0) {
        result.segments = data.segments.map((segment, index) => ({
          index,
          text: segment.text,
          isFinal: true,
          ...(typeof segment.avg_logprob === "number"
            ? { confidence: Math.exp(segment.avg_logprob) } // log prob -> confidence
            : {}),
          startTime: segment.start,
          endTime: segment.end,
          ...(segment.speaker !== undefined
            ? { speaker: segment.speaker }
            : {}),
        }));
      }
      if (data.speakers && data.speakers.length > 0) {
        result.speakers = data.speakers;
      }

      logger.info(
        `[WhisperSTTHandler] Transcribed ${data.duration?.toFixed(1) ?? "?"}s audio in ${latency}ms`,
      );

      return result;
    } catch (err: unknown) {
      // A cancel is the caller's, not a failed or timed-out request.
      context?.signal?.throwIfAborted();
      if (err instanceof STTError) {
        throw err;
      }

      const errorMessage =
        err instanceof Error ? err.message : String(err || "Unknown error");
      logger.error(`[WhisperSTTHandler] Transcription failed: ${errorMessage}`);
      throw STTError.transcriptionFailed(
        errorMessage,
        "whisper",
        err instanceof Error ? err : undefined,
      );
    } finally {
      request?.dispose();
    }
  }

  /** The multipart body of one request, and what the reading of its answer depends on. */
  private buildForm(
    audioBuffer: Buffer,
    options: WhisperSTTOptions,
  ): {
    formData: FormData;
    preferencesSent: boolean;
    responseFormat: NonNullable<WhisperSTTOptions["responseFormat"]>;
  } {
    // Prepare form data
    const formData = new FormData();

    // Add audio file - convert Buffer to Uint8Array for compatibility
    const audioBlob = new Blob([new Uint8Array(audioBuffer)], {
      type: this.getMimeType(options.format ?? "wav"),
    });
    formData.append("file", audioBlob, `audio.${options.format ?? "wav"}`);

    // Add model
    formData.append("model", options.model ?? this.defaultModel);

    // Add optional parameters. No language (or "auto") leaves detection to
    // the server; sending a guess would pin every request to it.
    const language = options.language?.trim();
    const pinned = !!language && language.toLowerCase() !== "auto";
    const preferencesSent =
      !pinned &&
      this.languagePreferences &&
      OpenAISTT.appendPreferences(formData, options);
    // Nothing heard yet: the heaviest of the speaker's likely languages
    // stands in as the prior. A server that was sent the whole list weighs
    // it itself, and naming one language as already heard would only bias
    // it (a wrong guess costs it a second reading).
    const prior =
      options.languagePrior?.trim() ||
      (preferencesSent
        ? undefined
        : topLanguagePreference(options.languagePreferences));
    if (language && language.toLowerCase() !== "auto") {
      formData.append("language", language);
    } else if (prior && this.priorLanguageForm && /^[a-z]{2,3}$/i.test(prior)) {
      // Detection stays on; the server is told what it heard last time, in
      // the form it documented. Never sent to a server without that form.
      formData.append(
        "language",
        this.priorLanguageForm.replace("{lang}", prior.toLowerCase()),
      );
    }

    const prompt = OpenAISTT.buildPrompt(
      options.prompt,
      this.vocabularyPrompt ? options.vocabulary : undefined,
    );
    if (prompt) {
      formData.append("prompt", prompt);
    }

    if (options.temperature !== undefined) {
      formData.append("temperature", options.temperature.toString());
    }

    // Request verbose_json for detailed response
    const responseFormat = options.responseFormat ?? "verbose_json";
    formData.append("response_format", responseFormat);

    // Add timestamp granularities for word-level timestamps
    if (options.wordTimestamps && responseFormat === "verbose_json") {
      formData.append("timestamp_granularities[]", "word");
      formData.append("timestamp_granularities[]", "segment");
    }

    // OpenAI's own API rejects fields it does not know, so the diarization
    // switch is sent only to compatible servers that advertise speakers on
    // their segments (e.g. the NeuroLink diarization sidecar).
    if (options.speakerDiarization && !this.isOfficialEndpoint) {
      formData.append("diarize", "true");
      if (options.speakerCount !== undefined) {
        formData.append("max_speakers", String(options.speakerCount));
      }
    }
    return { formData, preferencesSent, responseFormat };
  }

  /**
   * The context prompt: the caller's own text, then the vocabulary as one
   * sentence. Whisper-style decoders treat the prompt as preceding text, so a
   * plain list of names biases spelling without being read as an instruction.
   */
  private static buildPrompt(
    prompt: string | undefined,
    vocabulary: string[] | undefined,
  ): string | undefined {
    const terms = (vocabulary ?? [])
      .map((term) => term.trim())
      .filter((term) => term.length > 0);
    const parts = [
      prompt?.trim(),
      terms.length > 0 ? `Names and terms used: ${terms.join(", ")}.` : "",
    ].filter((part): part is string => !!part);
    return parts.length > 0 ? parts.join(" ") : undefined;
  }

  /**
   * `languagePreferences` and what goes with it (`languageHistory`,
   * `languageCandidates`), for a server that weighs them itself. False, and
   * nothing is sent, when there is no preference to send.
   */
  private static appendPreferences(
    formData: FormData,
    options: STTOptions,
  ): boolean {
    const preferences = languagePreferencesField(options.languagePreferences);
    if (!preferences) {
      return false;
    }
    formData.append("preferences", preferences);
    const history = options.languageHistory?.trim().toLowerCase();
    if (history && /^[a-z]{2,3}$/.test(history)) {
      formData.append("history", history);
    }
    const candidates = languageCandidatesField(options.languageCandidates);
    if (candidates) {
      formData.append("candidates", candidates);
    }
    return true;
  }

  /**
   * Optional language-identification fields a self-hosted server may add to
   * `verbose_json`. Each is read only when it has the expected shape; a
   * server that sends none (OpenAI itself) contributes nothing. The top-level
   * fields win; when a gateway has stripped them (LiteLLM rewrites the top
   * level to OpenAI's schema but keeps extra keys inside segments), the same
   * fields on the first segment are read instead.
   */
  private static readLanguageExtensions(
    data: WhisperVerboseResponse,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const first = Array.isArray(data.segments) ? data.segments[0] : undefined;
    const detected =
      typeof data.language_detected === "boolean"
        ? data.language_detected
        : first && typeof first.language_detected === "boolean"
          ? first.language_detected
          : undefined;
    if (typeof detected === "boolean") {
      out.languageDetected = detected;
    }
    if (
      typeof data.language_source === "string" &&
      data.language_source.length <= 16
    ) {
      out.languageSource = data.language_source;
    }
    if (
      typeof data.language_confidence === "number" &&
      Number.isFinite(data.language_confidence)
    ) {
      out.languageConfidence = data.language_confidence;
    }
    const rawScores = Array.isArray(data.language_scores)
      ? data.language_scores
      : first && Array.isArray(first.language_scores)
        ? first.language_scores
        : undefined;
    if (Array.isArray(rawScores)) {
      const scores = rawScores.filter(
        (entry): entry is { language: string; score: number } =>
          typeof entry === "object" &&
          entry !== null &&
          typeof entry.language === "string" &&
          typeof entry.score === "number" &&
          Number.isFinite(entry.score),
      );
      if (scores.length > 0) {
        out.languageScores = scores.map(({ language, score }) => ({
          language,
          score,
        }));
      }
    }
    return out;
  }

  /**
   * Get MIME type for audio format. Whisper auto-detects from headers, but
   * sending a correct MIME helps providers / proxies that sniff Content-Type.
   * Must stay aligned with `getSupportedFormats()`.
   */
  private getMimeType(format: TTSAudioFormat): string {
    const mimeTypes: Partial<Record<TTSAudioFormat, string>> = {
      mp3: "audio/mpeg",
      wav: "audio/wav",
      ogg: "audio/ogg",
      opus: "audio/opus",
      m4a: "audio/mp4",
      flac: "audio/flac",
      webm: "audio/webm",
      mp4: "audio/mp4",
      mpeg: "audio/mpeg",
      mpga: "audio/mpeg",
    };
    return mimeTypes[format] ?? "audio/wav";
  }
}

// Export as named exports for compatibility
export { OpenAISTT as WhisperSTT };
export { OpenAISTT as WhisperSTTHandler };
export { OpenAISTT as OpenAISTTHandler };
