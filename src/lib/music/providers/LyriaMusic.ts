/**
 * Google Lyria Music Handler
 *
 * Synchronous generation against the Generative Language API (an AI Studio
 * key), or against Vertex AI when `LYRIA_VERTEX_MODEL` or
 * `LYRIA_VERTEX_LOCATION` is set and there is no key or the model is a
 * Vertex-only one. Returns audio inline as base64.
 *
 * @module music/providers/LyriaMusic
 * @see https://ai.google.dev/gemini-api/docs/music-generation
 */

import { ErrorCategory, ErrorSeverity } from "../../constants/enums.js";
import { MUSIC_ERROR_CODES, MusicError } from "../../utils/musicProcessor.js";
import { logger } from "../../utils/logger.js";
import type { MediaCredentialSlice } from "../../types/index.js";
import {
  credentialEnv,
  isStrictCredentials,
} from "../../utils/credentialPolicy.js";
import {
  resolveMediaApiKey,
  resolveMediaBaseURL,
  toMediaSlice,
} from "../../utils/mediaCredentials.js";
import { sanitizeForLog } from "../../utils/logSanitize.js";
import { inModelFamily } from "../../providers/rules/modelFamilies.js";
import type {
  LyriaResponse,
  MusicAudioFormat,
  MusicHandler,
  MusicOptions,
  MusicResult,
} from "../../types/index.js";

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_MODEL = "lyria-3-pro-preview";
const DEFAULT_VERTEX_MODEL = "lyria-002";
const DEFAULT_VERTEX_LOCATION = "us-central1";
const REQUEST_TIMEOUT_MS = 120_000;
/** A Vertex location goes into the request hostname, so only region-shaped values pass. */
const VERTEX_LOCATION_PATTERN = /^[a-z0-9-]+$/;

/** Vertex project from the usual env vars; undefined when none is set. */
function vertexProject(): string | undefined {
  return (
    credentialEnv("GOOGLE_VERTEX_PROJECT") ||
    credentialEnv("GOOGLE_CLOUD_PROJECT") ||
    credentialEnv("GOOGLE_CLOUD_PROJECT_ID") ||
    credentialEnv("VERTEX_PROJECT_ID") ||
    undefined
  );
}

/**
 * True when the Vertex route was asked for. A Google Cloud project alone
 * does not count: most machines that use any Google API have one set.
 *
 * Never under `strictCredentials`: the Vertex route authenticates with the
 * host's Google Cloud credentials and takes no per-call key, so a strict
 * call can only use the AI Studio key from `credentials.music.lyria`.
 */
function vertexOptedIn(): boolean {
  if (isStrictCredentials()) {
    return false;
  }
  return Boolean(
    process.env.LYRIA_VERTEX_MODEL?.trim() ||
    process.env.LYRIA_VERTEX_LOCATION?.trim(),
  );
}

/**
 * API origin for `location` and an access token, from the same Google Cloud
 * settings and credentials the Vertex video handler uses.
 */
async function vertexAccess(
  location: string,
): Promise<{ origin: string; token: string }> {
  const { getAccessToken, vertexApiOrigin } =
    await import("../../adapters/video/vertexVideoHandler.js");
  try {
    return {
      origin: vertexApiOrigin(location),
      token: await getAccessToken(),
    };
  } catch (err: unknown) {
    throw new MusicError({
      code: MUSIC_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
      message: `Lyria (Vertex) could not get Google Cloud credentials: ${err instanceof Error ? err.message : String(err)}`,
      category: ErrorCategory.CONFIGURATION,
      severity: ErrorSeverity.HIGH,
      retriable: false,
      originalError: err instanceof Error ? err : undefined,
    });
  }
}

/**
 * Google Lyria Music Handler.
 *
 * Auth: `Authorization: Bearer ${GOOGLE_API_KEY}` or query-string
 * `?key=${GOOGLE_API_KEY}` (the latter is more compatible with the
 * Generative Language endpoints today).
 */
export class LyriaMusic implements MusicHandler {
  public readonly maxDurationSeconds = 30;
  public readonly supportedFormats: readonly MusicAudioFormat[] = ["wav"];
  public readonly supportedGenres: readonly string[] = [
    "ambient",
    "classical",
    "electronic",
    "jazz",
    "rock",
    "pop",
    "lo-fi",
    "cinematic",
    "orchestral",
    "world",
  ];

  private readonly apiKey: string | null;
  private readonly baseUrl: string;
  private readonly model: string;

  /** @param credentials - An API key, or the `credentials.music.lyria` slice. */
  constructor(credentials?: string | MediaCredentialSlice) {
    const slice = toMediaSlice(credentials);
    this.apiKey = resolveMediaApiKey(slice.apiKey, [
      "GOOGLE_AI_LYRIA_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_AI_API_KEY",
      "GEMINI_API_KEY",
    ]);
    this.baseUrl = resolveMediaBaseURL(
      slice.baseURL,
      ["LYRIA_BASE_URL"],
      DEFAULT_BASE_URL,
    ).replace(/\/$/, "");
    this.model = process.env.LYRIA_MODEL ?? DEFAULT_MODEL;
  }

  isConfigured(): boolean {
    return (
      this.apiKey !== null || (vertexOptedIn() && vertexProject() !== undefined)
    );
  }

  async generate(options: MusicOptions): Promise<MusicResult> {
    // The Vertex route (opt-in, Google Cloud credentials) serves every call
    // made without an AI Studio key, and a Vertex-only model with one.
    const project = vertexProject();
    const vertexProjectId = vertexOptedIn() ? project : undefined;
    if (!this.apiKey && vertexProjectId) {
      return this.generateOnVertex(options, vertexProjectId);
    }
    const model = options.model ?? this.model;
    if (this.apiKey && inModelFamily("lyriaVertexOnly", model)) {
      if (vertexProjectId) {
        return this.generateOnVertex({ ...options, model }, vertexProjectId);
      }
      throw new MusicError({
        code: MUSIC_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
        message: `Lyria model "${sanitizeForLog(model)}" is served by Vertex AI only, and the Vertex route is not configured: set LYRIA_VERTEX_MODEL or LYRIA_VERTEX_LOCATION together with a Google Cloud project, or use a Lyria 3 model with the AI Studio key`,
        category: ErrorCategory.CONFIGURATION,
        severity: ErrorSeverity.HIGH,
        retriable: false,
        context: { model },
      });
    }
    if (!this.apiKey) {
      throw new MusicError({
        code: MUSIC_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
        message:
          "Lyria requires one of: GOOGLE_API_KEY, GOOGLE_AI_LYRIA_API_KEY, GOOGLE_AI_API_KEY, or GEMINI_API_KEY; or, for Lyria on Vertex AI, LYRIA_VERTEX_MODEL or LYRIA_VERTEX_LOCATION together with a Google Cloud project",
        category: ErrorCategory.CONFIGURATION,
        severity: ErrorSeverity.HIGH,
        retriable: false,
      });
    }

    const startTime = Date.now();
    const duration = Math.min(options.duration ?? 16, this.maxDurationSeconds);

    // Lyria API no longer accepts `audioGenerationOptions` — duration is
    // controlled implicitly by the prompt/model. Only `responseModalities`
    // is allowed under `generationConfig`. Embed duration in the prompt
    // so the model still gets the hint.
    const promptWithDuration = `${this.buildPrompt(options)}. Duration: ${duration} seconds`;
    const body = {
      contents: [
        {
          parts: [
            {
              text: promptWithDuration,
            },
          ],
        },
      ],
      generationConfig: {
        responseModalities: ["AUDIO"],
      },
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${this.apiKey}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
    } catch (err: unknown) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new MusicError({
          code: MUSIC_ERROR_CODES.GENERATION_FAILED,
          message: `Lyria request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`,
          category: ErrorCategory.NETWORK,
          severity: ErrorSeverity.HIGH,
          retriable: true,
          originalError: err,
        });
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }

    if (!response.ok) {
      const rawText = await response.text();
      const retriable =
        response.status === 408 ||
        response.status === 429 ||
        response.status >= 500;
      throw new MusicError({
        code: MUSIC_ERROR_CODES.GENERATION_FAILED,
        message: `Lyria generation failed: ${response.status} — ${sanitizeForLog(rawText)}`,
        category: retriable ? ErrorCategory.NETWORK : ErrorCategory.EXECUTION,
        severity: ErrorSeverity.HIGH,
        retriable,
        context: { status: response.status },
      });
    }

    const data = (await response.json()) as LyriaResponse;
    const audioPart = data.candidates?.[0]?.content?.parts?.find((p) =>
      p.inlineData?.mimeType?.startsWith("audio/"),
    );

    if (!audioPart?.inlineData?.data) {
      throw new MusicError({
        code: MUSIC_ERROR_CODES.GENERATION_FAILED,
        message: "Lyria response missing audio data",
        category: ErrorCategory.EXECUTION,
        severity: ErrorSeverity.HIGH,
        retriable: false,
        context: { response: data },
      });
    }

    const buffer = Buffer.from(audioPart.inlineData.data, "base64");
    const latency = Date.now() - startTime;
    logger.info(
      `[LyriaMusic] Generated ${buffer.length} bytes in ${latency}ms — model ${model}`,
    );

    return {
      buffer,
      format: "wav",
      size: buffer.length,
      duration,
      provider: "lyria",
      metadata: {
        latency,
        provider: "lyria",
        model,
        sampleRate: 48_000,
      },
    };
  }

  /**
   * Lyria on Vertex AI (`lyria-002` by default; override with
   * LYRIA_VERTEX_MODEL). Returns a ~30 s 48 kHz WAV instrumental.
   */
  private async generateOnVertex(
    options: MusicOptions,
    project: string,
  ): Promise<MusicResult> {
    const startTime = Date.now();
    const model =
      options.model ?? process.env.LYRIA_VERTEX_MODEL ?? DEFAULT_VERTEX_MODEL;
    if (inModelFamily("lyria3", model)) {
      return this.generateLyria3OnVertex(options, project, model, startTime);
    }
    const location =
      process.env.LYRIA_VERTEX_LOCATION?.trim() || DEFAULT_VERTEX_LOCATION;
    if (!VERTEX_LOCATION_PATTERN.test(location)) {
      throw new MusicError({
        code: MUSIC_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
        message:
          "LYRIA_VERTEX_LOCATION must be a Vertex AI location such as us-central1 (lower-case letters, digits and hyphens only)",
        category: ErrorCategory.CONFIGURATION,
        severity: ErrorSeverity.HIGH,
        retriable: false,
      });
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      const { origin, token } = await vertexAccess(location);
      response = await fetch(
        `${origin}/v1/projects/${encodeURIComponent(project)}/locations/${location}/publishers/google/models/${encodeURIComponent(model)}:predict`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            instances: [{ prompt: this.buildPrompt(options) }],
            parameters: { sample_count: 1 },
          }),
          signal: controller.signal,
        },
      );
    } catch (err: unknown) {
      if (err instanceof MusicError) {
        throw err;
      }
      throw new MusicError({
        code: MUSIC_ERROR_CODES.GENERATION_FAILED,
        message: `Lyria (Vertex) request failed: ${err instanceof Error ? err.message : String(err)}`,
        category: ErrorCategory.NETWORK,
        severity: ErrorSeverity.HIGH,
        retriable: true,
        originalError: err instanceof Error ? err : undefined,
      });
    } finally {
      clearTimeout(timeoutId);
    }
    if (!response.ok) {
      const rawText = await response.text();
      const retriable =
        response.status === 408 ||
        response.status === 429 ||
        response.status >= 500;
      throw new MusicError({
        code: MUSIC_ERROR_CODES.GENERATION_FAILED,
        message: `Lyria (Vertex) generation failed: ${response.status} — ${sanitizeForLog(rawText)}`,
        category: retriable ? ErrorCategory.NETWORK : ErrorCategory.EXECUTION,
        severity: ErrorSeverity.HIGH,
        retriable,
        context: { status: response.status },
      });
    }
    // Google's reference names the field `audioContent`; its samples read
    // `bytesBase64Encoded`. Either is accepted.
    const data = (await response.json()) as {
      predictions?: Array<{
        bytesBase64Encoded?: string;
        audioContent?: string;
      }>;
    };
    const prediction = data.predictions?.[0];
    const audio = prediction?.bytesBase64Encoded ?? prediction?.audioContent;
    if (!audio) {
      throw new MusicError({
        code: MUSIC_ERROR_CODES.GENERATION_FAILED,
        message: "Lyria (Vertex) response missing audio data",
        category: ErrorCategory.EXECUTION,
        severity: ErrorSeverity.HIGH,
        retriable: false,
      });
    }
    const buffer = Buffer.from(audio, "base64");
    const latency = Date.now() - startTime;
    logger.info(
      `[LyriaMusic] Generated ${buffer.length} bytes in ${latency}ms — Vertex model ${model}`,
    );
    return {
      buffer,
      format: "wav",
      size: buffer.length,
      duration: this.maxDurationSeconds,
      provider: "lyria",
      metadata: { latency, provider: "lyria", model, sampleRate: 48_000 },
    };
  }

  /**
   * Lyria 3 on Vertex AI: a Gemini-style `generateContent` call on the global
   * endpoint that must ask for both AUDIO and TEXT modalities (AUDIO alone is
   * rejected as an invalid argument). Returns an MP3 clip of about 30 s.
   */
  private async generateLyria3OnVertex(
    options: MusicOptions,
    project: string,
    model: string,
    startTime: number,
  ): Promise<MusicResult> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      const { origin, token } = await vertexAccess("global");
      response = await fetch(
        `${origin}/v1beta1/projects/${encodeURIComponent(project)}/locations/global/publishers/google/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contents: [
              { role: "user", parts: [{ text: this.buildPrompt(options) }] },
            ],
            generationConfig: { responseModalities: ["AUDIO", "TEXT"] },
          }),
          signal: controller.signal,
        },
      );
    } catch (err: unknown) {
      if (err instanceof MusicError) {
        throw err;
      }
      throw new MusicError({
        code: MUSIC_ERROR_CODES.GENERATION_FAILED,
        message: `Lyria 3 (Vertex) request failed: ${err instanceof Error ? err.message : String(err)}`,
        category: ErrorCategory.NETWORK,
        severity: ErrorSeverity.HIGH,
        retriable: true,
        originalError: err instanceof Error ? err : undefined,
      });
    } finally {
      clearTimeout(timeoutId);
    }
    if (!response.ok) {
      const rawText = await response.text();
      throw new MusicError({
        code: MUSIC_ERROR_CODES.GENERATION_FAILED,
        message: `Lyria 3 (Vertex) generation failed: ${response.status} — ${sanitizeForLog(rawText)}`,
        category:
          response.status === 429 || response.status >= 500
            ? ErrorCategory.NETWORK
            : ErrorCategory.EXECUTION,
        severity: ErrorSeverity.HIGH,
        retriable: response.status === 429 || response.status >= 500,
        context: { status: response.status },
      });
    }
    const data = (await response.json()) as LyriaResponse;
    const part = data.candidates?.[0]?.content?.parts?.find((p) =>
      p.inlineData?.mimeType?.startsWith("audio/"),
    );
    if (!part?.inlineData?.data) {
      throw new MusicError({
        code: MUSIC_ERROR_CODES.GENERATION_FAILED,
        message: "Lyria 3 (Vertex) response missing audio data",
        category: ErrorCategory.EXECUTION,
        severity: ErrorSeverity.HIGH,
        retriable: true,
      });
    }
    const buffer = Buffer.from(part.inlineData.data, "base64");
    const latency = Date.now() - startTime;
    const format: MusicAudioFormat = part.inlineData.mimeType?.includes("wav")
      ? "wav"
      : "mp3";
    logger.info(
      `[LyriaMusic] Generated ${buffer.length} bytes in ${latency}ms — Vertex model ${model}`,
    );
    return {
      buffer,
      format,
      size: buffer.length,
      duration: this.maxDurationSeconds,
      provider: "lyria",
      metadata: { latency, provider: "lyria", model },
    };
  }

  private buildPrompt(options: MusicOptions): string {
    const parts = [options.prompt];
    if (options.genre) {
      parts.push(`Genre: ${options.genre}`);
    }
    if (options.mood) {
      parts.push(`Mood: ${options.mood}`);
    }
    if (options.tempo !== undefined) {
      parts.push(`${options.tempo} BPM`);
    }
    return parts.join(". ");
  }
}
