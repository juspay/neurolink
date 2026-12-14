/**
 * Vertex AI Video Generation Handler
 *
 * Standalone module for Veo 3.1 video generation via Vertex AI.
 * Generates videos from an input image and text prompt.
 *
 * Based on Vertex AI Veo 3.1 video generation API
 *
 * @module adapters/video/vertexVideoHandler
 * @see https://cloud.google.com/vertex-ai/generative-ai/docs/video/generate-videos
 */

import {
  credentialEnv,
  isStrictCredentials,
  missingCredentialError,
} from "../../utils/credentialPolicy.js";
import { readFile } from "node:fs/promises";
import { ErrorCategory, ErrorSeverity } from "../../constants/enums.js";
import { TIMEOUTS } from "../../constants/timeouts.js";
import { VIDEO_ERROR_CODES } from "../../constants/videoErrors.js";
import type {
  VertexOperationResult,
  VideoGenerationResult,
  VideoHandlerOptions,
  VideoResolution,
} from "../../types/index.js";
import {
  isGeminiOmniVideoModel,
  isVeoVideoModel,
} from "../../constants/videoModels.js";
import {
  isAbortError,
  NeuroLinkError,
  withTimeout,
} from "../../utils/errorHandling.js";
import { logger } from "../../utils/logger.js";

// ============================================================================
// VIDEO ERROR CODES (Re-exported for backward compatibility)
// ============================================================================

/**
 * Video error codes - re-exported from constants module for backward compatibility.
 * @see {@link VIDEO_ERROR_CODES} in constants/videoErrors.ts for definitions
 */
export { VIDEO_ERROR_CODES };

/**
 * Video generation error class
 * Extends NeuroLinkError for consistent error handling across the SDK
 */
export class VideoError extends NeuroLinkError {
  constructor(options: {
    code: string;
    message: string;
    category?: ErrorCategory;
    severity?: ErrorSeverity;
    retriable?: boolean;
    context?: Record<string, unknown>;
    originalError?: Error;
  }) {
    super({
      code: options.code,
      message: options.message,
      category: options.category ?? ErrorCategory.EXECUTION,
      severity: options.severity ?? ErrorSeverity.HIGH,
      retriable: options.retriable ?? false,
      context: options.context,
      originalError: options.originalError,
    });
    this.name = "VideoError";
  }
}

// ============================================================================
// CONSTANTS
// ============================================================================

/** Timeout for video generation (3 minutes - video gen typically takes 1-2 min) */
const VIDEO_GENERATION_TIMEOUT_MS = 180000;

/** Polling interval for checking operation status (5 seconds) */
const POLL_INTERVAL_MS = 5000;

/** Full model name for Veo 3.1 (IMPORTANT: not just "veo-3.1") */
const VEO_MODEL = "veo-3.1-generate-001";

/** Full model name for Veo 3.1 Fast (used for transitions) */
const VEO_FAST_MODEL = "veo-3.1-fast-generate-001";

/** Default location for Vertex AI */
const DEFAULT_LOCATION = "us-central1";

// ============================================================================
// CONFIGURATION HELPERS
// ============================================================================

/**
 * Vertex AI API origin for a location: `GOOGLE_VERTEX_BASE_URL` when set, else
 * Google's host (no region prefix for `global`).
 */
export function vertexApiOrigin(location: string): string {
  const override = process.env.GOOGLE_VERTEX_BASE_URL?.trim();
  if (override) {
    return override.replace(/\/+$/, "");
  }
  return location === "global"
    ? "https://aiplatform.googleapis.com"
    : `https://${location}-aiplatform.googleapis.com`;
}

/**
 * Check if Vertex AI is configured for video generation
 *
 * @returns True if Google Cloud credentials are available
 *
 * @example
 * ```typescript
 * if (!isVertexVideoConfigured()) {
 *   console.error("Set GOOGLE_APPLICATION_CREDENTIALS to enable video generation");
 * }
 * ```
 */
export function isVertexVideoConfigured(): boolean {
  if (isStrictCredentials()) {
    return false;
  }
  // Same credential detection as googleVertex.ts hasGoogleCredentials().
  // GoogleAuth (used by getAccessToken) also supports ADC from
  // `gcloud auth application-default login` automatically, so we only
  // gate on the explicit env vars here — if none are set, we still
  // allow the call through and let GoogleAuth resolve ADC at runtime.
  // This avoids duplicating GoogleAuth's discovery logic.
  return !!(
    credentialEnv("GOOGLE_APPLICATION_CREDENTIALS") ||
    credentialEnv("GOOGLE_APPLICATION_CREDENTIALS_NEUROLINK") ||
    credentialEnv("GOOGLE_SERVICE_ACCOUNT_KEY") ||
    (process.env.GOOGLE_AUTH_CLIENT_EMAIL &&
      credentialEnv("GOOGLE_AUTH_PRIVATE_KEY"))
  );
}

/**
 * Get Vertex AI project configuration from environment variables or ADC credentials
 *
 * @returns Project ID and location for Vertex AI
 * @throws VideoError if project cannot be determined
 */
export async function getVertexConfig(): Promise<{
  project: string;
  location: string;
}> {
  // Veo 3.1 is only published in us-central1 (and the synthetic
  // `global` endpoint). When the operator's environment defaults to
  // a region where Veo 3.1 isn't available (e.g. us-east5 set for
  // Gemini chat traffic), the regional endpoint returns a 404
  // "Publisher Model … was not found". Allow `GOOGLE_VEO_LOCATION` as
  // a Veo-specific override and fall through to us-central1 instead
  // of inheriting the default Vertex region.
  const location =
    process.env.GOOGLE_VEO_LOCATION ||
    process.env.GOOGLE_VERTEX_VIDEO_LOCATION ||
    DEFAULT_LOCATION;

  // Try environment variables first
  let project =
    process.env.GOOGLE_VERTEX_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT_ID ||
    process.env.VERTEX_PROJECT_ID;

  // Fallback: read from ADC credentials file
  const adcPath = credentialEnv("GOOGLE_APPLICATION_CREDENTIALS");
  if (!project && adcPath) {
    try {
      const credData = JSON.parse(await readFile(adcPath, "utf-8"));
      project = credData.quota_project_id || credData.project_id;
    } catch (e) {
      // Ignore read errors, will throw below if project still not found
      logger.debug("Failed to read project from credentials file", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  if (!project) {
    throw new VideoError({
      code: VIDEO_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
      message:
        "Google Cloud project not found. Set GOOGLE_VERTEX_PROJECT or GOOGLE_CLOUD_PROJECT environment variable, or ensure ADC credentials contain project_id",
      category: ErrorCategory.CONFIGURATION,
      severity: ErrorSeverity.HIGH,
      retriable: false,
      context: {
        missingVar: "GOOGLE_VERTEX_PROJECT",
        feature: "video-generation",
        checkedEnvVars: [
          "GOOGLE_VERTEX_PROJECT",
          "GOOGLE_CLOUD_PROJECT",
          "GOOGLE_CLOUD_PROJECT_ID",
          "VERTEX_PROJECT_ID",
        ],
      },
    });
  }

  return { project, location };
}

/**
 * Get access token for Vertex AI authentication
 *
 * Uses google-auth-library (transitive dependency from @google-cloud/vertexai)
 * to obtain access token from configured credentials.
 *
 * @returns Access token string
 * @throws VideoError if authentication fails
 */
export async function getAccessToken(): Promise<string> {
  // Vertex video authenticates with the host's Google credentials (the key
  // file named in the environment, or application-default credentials) and
  // takes none per call, so under strict credentials it is unavailable.
  if (isStrictCredentials()) {
    throw missingCredentialError(
      "vertex",
      "per-call credentials for video generation, which Vertex video does not accept",
    );
  }
  try {
    // google-auth-library is a transitive dependency from @google-cloud/vertexai
    // Using dynamic import with type assertion for runtime resolution
    const googleAuthLib = (await import(
      // Widening the literal to `string` skips compile-time module resolution
      // (the package is an untyped transitive dependency).
      "google-auth-library" as string
    )) as {
      GoogleAuth: new (options: {
        keyFilename?: string;
        scopes?: string[];
      }) => {
        getAccessToken(): Promise<string | null | undefined>;
      };
    };

    const auth = new googleAuthLib.GoogleAuth({
      keyFilename: credentialEnv("GOOGLE_APPLICATION_CREDENTIALS"),
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    });

    const token = await withTimeout(
      auth.getAccessToken(),
      TIMEOUTS.PROVIDER.AUTH_MS,
    );

    if (!token) {
      throw new VideoError({
        code: VIDEO_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
        message: "Failed to obtain access token from Google Cloud credentials",
        category: ErrorCategory.CONFIGURATION,
        severity: ErrorSeverity.HIGH,
        retriable: false,
        context: { provider: "vertex", feature: "video-generation" },
      });
    }

    return token;
  } catch (error) {
    if (error instanceof VideoError) {
      throw error;
    }

    throw new VideoError({
      code: VIDEO_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
      message: `Google Cloud authentication failed: ${error instanceof Error ? error.message : String(error)}`,
      category: ErrorCategory.CONFIGURATION,
      severity: ErrorSeverity.HIGH,
      retriable: false,
      context: { provider: "vertex", feature: "video-generation" },
      originalError: error instanceof Error ? error : undefined,
    });
  }
}

// ============================================================================
// IMAGE UTILITIES
// ============================================================================

/**
 * Detect MIME type from image buffer magic bytes
 *
 * @param image - Image buffer to analyze
 * @returns MIME type string (defaults to "image/jpeg" if unknown)
 */
export function detectMimeType(image: Buffer): string {
  // Validate buffer has minimum length for format detection
  if (image.length < 4) {
    logger.warn("Image buffer too small for format detection", {
      size: image.length,
    });
    return "image/jpeg";
  }

  // JPEG: FF D8 FF
  if (image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47
  if (
    image[0] === 0x89 &&
    image[1] === 0x50 &&
    image[2] === 0x4e &&
    image[3] === 0x47
  ) {
    return "image/png";
  }

  // WebP: RIFF header (52 49 46 46) + WEBP at offset 8 (57 45 42 50)
  if (
    image.length >= 12 &&
    image[0] === 0x52 &&
    image[1] === 0x49 &&
    image[2] === 0x46 &&
    image[3] === 0x46 &&
    image[8] === 0x57 &&
    image[9] === 0x45 &&
    image[10] === 0x42 &&
    image[11] === 0x50
  ) {
    return "image/webp";
  }

  // Default fallback
  logger.warn("Unknown image format detected, defaulting to image/jpeg", {
    firstBytes: image.slice(0, 12).toString("hex"),
    size: image.length,
  });
  return "image/jpeg";
}

/**
 * Calculate video dimensions based on resolution and aspect ratio
 *
 * @param resolution - Video resolution ("720p" or "1080p")
 * @param aspectRatio - Aspect ratio ("16:9" or "9:16")
 * @returns Width and height dimensions
 */
export function calculateDimensions(
  resolution: VideoResolution,
  aspectRatio: "9:16" | "16:9" | "1:1" | string,
): { width: number; height: number } {
  const landscape: Record<VideoResolution, { width: number; height: number }> =
    {
      "360p": { width: 640, height: 360 },
      "720p": { width: 1280, height: 720 },
      "1080p": { width: 1920, height: 1080 },
      "4k": { width: 3840, height: 2160 },
    };
  const size = landscape[resolution] ?? landscape["720p"];
  return aspectRatio === "9:16"
    ? { width: size.height, height: size.width }
    : size;
}

// ============================================================================
// VIDEO GENERATION
// ============================================================================

/**
 * Generate video using Vertex AI Veo 3.1
 *
 * Creates a video from an input image and text prompt using Google's Veo 3.1 model.
 * The video is generated with optional audio and can be customized for resolution,
 * duration, and aspect ratio.
 *
 * @param image - Input image buffer (JPEG, PNG, or WebP)
 * @param prompt - Text prompt describing desired video motion/content (max 500 chars)
 * @param options - Video output options (resolution, length, aspect ratio, audio)
 * @returns VideoGenerationResult with video buffer and metadata
 *
 * @throws {VideoError} When credentials are not configured (PROVIDER_NOT_CONFIGURED)
 * @throws {VideoError} When API returns an error (GENERATION_FAILED)
 * @throws {VideoError} When polling times out (POLL_TIMEOUT)
 *
 * @example
 * ```typescript
 * import { generateVideoWithVertex } from "@juspay/neurolink/adapters/video/vertexVideoHandler";
 * import { readFileSync, writeFileSync } from "fs";
 *
 * const image = readFileSync("./input.png");
 * const result = await generateVideoWithVertex(
 *   image,
 *   "Smooth cinematic camera movement with dramatic lighting",
 *   { resolution: "720p", length: 6, aspectRatio: "16:9", audio: true }
 * );
 *
 * writeFileSync("output.mp4", result.data);
 * ```
 */
export async function generateVideoWithVertex(
  image: Buffer,
  prompt: string,
  options: VideoHandlerOptions = {},
  region?: string,
): Promise<VideoGenerationResult> {
  // Gemini Omni runs on the Interactions API, not Veo's :predictLongRunning.
  // Loaded lazily: that module imports helpers from this one.
  if (isGeminiOmniVideoModel(options.model)) {
    const { generateVideoWithOmni } =
      await import("./vertexOmniVideoHandler.js");
    return generateVideoWithOmni(image, prompt, options);
  }

  if (image.length === 0) {
    throw new VideoError({
      code: VIDEO_ERROR_CODES.INVALID_INPUT,
      message:
        'Veo video generation requires an input image (input.images). Text-only video needs a Gemini Omni model (output.video.model: "gemini-omni-1.2-flash").',
      category: ErrorCategory.VALIDATION,
      severity: ErrorSeverity.MEDIUM,
      retriable: false,
      context: { field: "input.images", model: options.model },
    });
  }

  // Options only the Gemini Omni route implements. Refused here rather than
  // dropped: a caller asking to edit a clip must not get a new, unrelated one.
  const omniOnly: string[] = [];
  if (options.edit) {
    omniOnly.push("edit");
  }
  if (options.referenceImages?.length) {
    omniOnly.push("referenceImages");
  }
  if (options.outputGcsUri) {
    omniOnly.push("outputGcsUri");
  }
  if (omniOnly.length > 0) {
    throw new VideoError({
      code: VIDEO_ERROR_CODES.INVALID_INPUT,
      message: `output.video.${omniOnly.join(", output.video.")} ${omniOnly.length === 1 ? "is" : "are"} supported by Gemini Omni models only (output.video.model: "gemini-omni-1.2-flash"); the Veo route cannot honour ${omniOnly.length === 1 ? "it" : "them"}.`,
      category: ErrorCategory.VALIDATION,
      severity: ErrorSeverity.MEDIUM,
      retriable: false,
      context: { fields: omniOnly, model: options.model },
    });
  }

  // Credential validation is deferred to getAccessToken() which uses
  // GoogleAuth — it handles env vars, service accounts, AND ADC from
  // `gcloud auth application-default login` automatically.
  // Same pattern as googleVertex.ts — no synchronous pre-check needed.

  const config = await getVertexConfig();
  const project = config.project;
  const location = region || config.location;

  const startTime = Date.now();

  // Set defaults (matching reference implementation)
  const resolution = options.resolution || "720p";
  const durationSeconds = options.length || 6; // 4, 6, or 8
  const aspectRatio = options.aspectRatio || "16:9";
  const generateAudio = options.audio ?? true;
  const abortSignal = options.abortSignal;
  // Honour video.model (e.g. veo-3.1-fast-generate-001, veo-3.1-lite-generate-001);
  // the full Veo 3.1 model stays the default.
  const veoModel =
    options.model && isVeoVideoModel(options.model) ? options.model : VEO_MODEL;

  logger.debug("Starting Vertex video generation", {
    project,
    location,
    model: veoModel,
    resolution,
    durationSeconds,
    aspectRatio,
    generateAudio,
    promptLength: prompt.length,
    imageSize: image.length,
  });

  try {
    // Encode image to base64 and detect MIME type
    const imageBase64 = image.toString("base64");
    const mimeType = detectMimeType(image);

    // Get auth token
    const accessToken = await getAccessToken();

    // Construct API request - predictLongRunning endpoint
    const endpoint = `${vertexApiOrigin(location)}/v1/projects/${project}/locations/${location}/publishers/google/models/${veoModel}:predictLongRunning`;

    // Request body structure (verified working from video.js reference)
    const requestBody = {
      instances: [
        {
          prompt: prompt,
          image: {
            bytesBase64Encoded: imageBase64,
            mimeType: mimeType,
          },
          ...(options.lastFrame
            ? {
                lastFrame: {
                  bytesBase64Encoded: options.lastFrame.toString("base64"),
                  mimeType: detectMimeType(options.lastFrame),
                },
              }
            : {}),
        },
      ],
      parameters: {
        sampleCount: 1,
        durationSeconds: durationSeconds,
        aspectRatio: aspectRatio,
        resolution: resolution,
        generateAudio: generateAudio,
        resizeMode: "pad", // "pad" preserves aspect ratio, "crop" fills frame
      },
    };

    logger.debug("Sending video generation request", { endpoint });

    // Create abort controller for request timeout, chained onto the
    // caller's cancellation signal so either source stops the request.
    const controller = new AbortController();
    const requestTimeout = setTimeout(() => controller.abort(), 30000); // 30s request timeout
    const requestSignal = abortSignal
      ? AbortSignal.any([abortSignal, controller.signal])
      : controller.signal;

    // Start long-running operation
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(requestBody),
        signal: requestSignal,
      });
    } catch (error) {
      clearTimeout(requestTimeout);
      if (isAbortError(error)) {
        if (abortSignal?.aborted) {
          throw new VideoError({
            code: VIDEO_ERROR_CODES.GENERATION_FAILED,
            message: "Vertex video generation aborted by caller",
            category: ErrorCategory.EXECUTION,
            severity: ErrorSeverity.MEDIUM,
            retriable: false,
            context: { provider: "vertex", endpoint },
          });
        }
        throw new VideoError({
          code: VIDEO_ERROR_CODES.GENERATION_FAILED,
          message: "Video generation request timed out after 30 seconds",
          category: ErrorCategory.EXECUTION,
          severity: ErrorSeverity.HIGH,
          retriable: true,
          context: { provider: "vertex", endpoint, timeout: 30000 },
        });
      }
      throw error;
    }
    clearTimeout(requestTimeout);

    if (!response.ok) {
      const errorText = await response.text();
      throw new VideoError({
        code: VIDEO_ERROR_CODES.GENERATION_FAILED,
        message: `Vertex API error: ${response.status} - ${errorText}`,
        category: ErrorCategory.EXECUTION,
        severity: ErrorSeverity.HIGH,
        retriable: response.status >= 500, // 5xx errors are retriable
        context: {
          status: response.status,
          error: errorText,
          provider: "vertex",
          endpoint,
        },
      });
    }

    const operation = await response.json();
    const operationName = operation.name;

    if (!operationName) {
      throw new VideoError({
        code: VIDEO_ERROR_CODES.GENERATION_FAILED,
        message: "Vertex API did not return an operation name",
        category: ErrorCategory.EXECUTION,
        severity: ErrorSeverity.HIGH,
        retriable: false,
        context: { response: operation, provider: "vertex" },
      });
    }

    logger.debug("Video generation operation started", { operationName });

    // Poll for completion using fetchPredictOperation endpoint
    const remainingTime =
      VIDEO_GENERATION_TIMEOUT_MS - (Date.now() - startTime);
    const videoBuffer = await pollVideoOperation(
      operationName,
      accessToken,
      project,
      location,
      Math.max(1000, remainingTime), // Ensure at least 1 second timeout
      { abortSignal, model: veoModel },
    );

    const processingTime = Date.now() - startTime;

    // Calculate dimensions based on resolution and aspect ratio
    const dimensions = calculateDimensions(resolution, aspectRatio);

    logger.info("Video generation complete", {
      processingTime,
      videoSizeKB: Math.round(videoBuffer.length / 1024),
      dimensions,
    });

    return {
      data: videoBuffer,
      mediaType: "video/mp4",
      metadata: {
        duration: durationSeconds,
        dimensions,
        model: veoModel,
        provider: "vertex",
        aspectRatio,
        audioEnabled: generateAudio,
        processingTime,
      },
    };
  } catch (error) {
    // Re-throw VideoError as-is
    if (error instanceof VideoError) {
      throw error;
    }

    // Wrap other errors
    throw new VideoError({
      code: VIDEO_ERROR_CODES.GENERATION_FAILED,
      message: `Video generation failed: ${error instanceof Error ? error.message : String(error)}`,
      category: ErrorCategory.EXECUTION,
      severity: ErrorSeverity.HIGH,
      retriable: true,
      context: { provider: "vertex" },
      originalError: error instanceof Error ? error : undefined,
    });
  }
}

// ============================================================================
// POLLING HELPERS
// ============================================================================

/**
 * Vertex AI operation result type for type safety
 */

/**
 * Extract video buffer from completed operation result
 *
 * @param result - Completed operation result from Vertex AI
 * @param operationName - Operation name for error context
 * @returns Video buffer
 * @throws VideoError if video data is missing or in unexpected format
 */
function extractVideoFromResult(
  result: VertexOperationResult,
  operationName: string,
): Buffer {
  // Check for error in completed operation
  if (result.error) {
    throw new VideoError({
      code: VIDEO_ERROR_CODES.GENERATION_FAILED,
      message: `Video generation failed: ${result.error.message || JSON.stringify(result.error)}`,
      category: ErrorCategory.EXECUTION,
      severity: ErrorSeverity.HIGH,
      retriable: false,
      context: { operationName, error: result.error, provider: "vertex" },
    });
  }

  // Extract video from response - structure is result.response.videos[0]
  const videoData = result.response?.videos?.[0];

  if (!videoData) {
    throw new VideoError({
      code: VIDEO_ERROR_CODES.GENERATION_FAILED,
      message: "No video data in response from Vertex AI",
      category: ErrorCategory.EXECUTION,
      severity: ErrorSeverity.HIGH,
      retriable: false,
      context: { operationName, response: result.response, provider: "vertex" },
    });
  }

  // Video can be returned as base64 or GCS URI
  if (videoData.gcsUri) {
    throw new VideoError({
      code: VIDEO_ERROR_CODES.GENERATION_FAILED,
      message: `Video stored at GCS: ${videoData.gcsUri}. GCS download not yet implemented.`,
      category: ErrorCategory.EXECUTION,
      severity: ErrorSeverity.HIGH,
      retriable: false,
      context: {
        operationName,
        gcsUri: videoData.gcsUri,
        provider: "vertex",
        suggestion:
          "Do not set storageUri parameter to receive video as base64 inline",
      },
    });
  }

  if (videoData.bytesBase64Encoded) {
    return Buffer.from(videoData.bytesBase64Encoded, "base64");
  }

  throw new VideoError({
    code: VIDEO_ERROR_CODES.GENERATION_FAILED,
    message: "No video bytes in response - unexpected response format",
    category: ErrorCategory.EXECUTION,
    severity: ErrorSeverity.HIGH,
    retriable: false,
    context: { operationName, videoData, provider: "vertex" },
  });
}

/**
 * Make a poll request to the Vertex AI fetchPredictOperation endpoint
 *
 * @param pollEndpoint - Full URL for the poll endpoint
 * @param operationName - Operation name to poll
 * @param accessToken - Google Cloud access token
 * @param timeoutMs - Request timeout in milliseconds (default: 30000)
 * @returns Response JSON from the poll request
 * @throws VideoError on request failure
 */
async function makePollRequest(
  pollEndpoint: string,
  operationName: string,
  accessToken: string,
  timeoutMs: number = 30000,
  abortSignal?: AbortSignal,
): Promise<VertexOperationResult> {
  const controller = new AbortController();
  const requestTimeout = setTimeout(() => controller.abort(), timeoutMs);
  const requestSignal = abortSignal
    ? AbortSignal.any([abortSignal, controller.signal])
    : controller.signal;

  let response: Response;
  try {
    response = await fetch(pollEndpoint, {
      method: "POST", // NOTE: POST, not GET!
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ operationName }), // Pass operation name in body
      signal: requestSignal,
    });
  } catch (error) {
    clearTimeout(requestTimeout);
    if (isAbortError(error)) {
      if (abortSignal?.aborted) {
        throw new VideoError({
          code: VIDEO_ERROR_CODES.GENERATION_FAILED,
          message: "Vertex poll for operation aborted by caller",
          category: ErrorCategory.EXECUTION,
          severity: ErrorSeverity.MEDIUM,
          retriable: false,
          context: { provider: "vertex", operationName },
        });
      }
      throw new VideoError({
        code: VIDEO_ERROR_CODES.GENERATION_FAILED,
        message: `Poll request timed out after ${timeoutMs}ms`,
        category: ErrorCategory.EXECUTION,
        severity: ErrorSeverity.HIGH,
        retriable: true,
        context: { provider: "vertex", operationName, timeout: timeoutMs },
      });
    }
    throw error;
  }
  clearTimeout(requestTimeout);

  if (!response.ok) {
    const errorText = await response.text();
    throw new VideoError({
      code: VIDEO_ERROR_CODES.GENERATION_FAILED,
      message: `Failed to poll video operation: ${response.status} - ${errorText}`,
      category: ErrorCategory.EXECUTION,
      severity: ErrorSeverity.HIGH,
      retriable: response.status >= 500,
      context: {
        operationName,
        status: response.status,
        error: errorText,
        provider: "vertex",
      },
    });
  }

  return response.json();
}

// ============================================================================
// POLLING
// ============================================================================

/**
 * Poll Vertex AI operation until complete
 *
 * IMPORTANT: Uses fetchPredictOperation endpoint (POST with operationName in body),
 * NOT the generic operations GET endpoint!
 *
 * @param operationName - Full operation name from predictLongRunning response
 * @param accessToken - Google Cloud access token
 * @param project - Google Cloud project ID
 * @param location - Vertex AI location
 * @param timeoutMs - Maximum time to wait for completion
 * @returns Video buffer when complete
 *
 * @throws {VideoError} On API error, timeout, or missing video data
 */
async function pollVideoOperation(
  operationName: string,
  accessToken: string,
  project: string,
  location: string,
  timeoutMs: number,
  opts: { abortSignal?: AbortSignal; model?: string } = {},
): Promise<Buffer> {
  const { abortSignal, model = VEO_MODEL } = opts;
  return pollOperation({
    modelOrEndpoint: model,
    operationName,
    accessToken,
    project,
    location,
    timeoutMs,
    abortSignal,
  });
}

// ============================================================================
// TRANSITION GENERATION (Director Mode)
// ============================================================================

/**
 * Generate a transition clip using Veo 3.1 Fast's first-and-last-frame interpolation.
 *
 * This calls the Veo API with both `image` (first frame) and `lastFrame` (last frame),
 * producing a video that smoothly interpolates between the two frames.
 *
 * @param firstFrame - JPEG buffer of the first frame (last frame of clip N)
 * @param lastFrame - JPEG buffer of the last frame (first frame of clip N+1)
 * @param prompt - Transition prompt describing desired visual flow
 * @param options - Video output options (resolution, aspect ratio, audio)
 * @param durationSeconds - Duration of the transition clip (4, 6, or 8)
 * @param region - Vertex AI region override
 * @returns Video buffer of the transition clip
 *
 * @throws {VideoError} When API returns an error or polling times out
 */
export async function generateTransitionWithVertex(
  firstFrame: Buffer,
  lastFrame: Buffer,
  prompt: string,
  options: {
    abortSignal?: AbortSignal;
    aspectRatio?: "9:16" | "16:9" | "1:1" | string;
    resolution?: "720p" | "1080p";
    audio?: boolean;
  } = {},
  durationSeconds: 4 | 6 | 8 = 4,
  region?: string,
): Promise<Buffer> {
  const config = await getVertexConfig();
  const project = config.project;
  const location = region || config.location;
  const startTime = Date.now();

  const aspectRatio = options.aspectRatio || "16:9";
  const resolution = options.resolution || "720p";
  const generateAudio = options.audio ?? true;
  const abortSignal = options.abortSignal;

  logger.debug("Starting transition clip generation", {
    model: VEO_FAST_MODEL,
    durationSeconds,
    firstFrameSize: firstFrame.length,
    lastFrameSize: lastFrame.length,
    promptLength: prompt.length,
  });

  try {
    const firstFrameBase64 = firstFrame.toString("base64");
    const lastFrameBase64 = lastFrame.toString("base64");
    const firstMime = detectMimeType(firstFrame);
    const lastMime = detectMimeType(lastFrame);
    const accessToken = await getAccessToken();

    // Use Veo 3.1 Fast for transitions (faster with minimal quality difference)
    const endpoint = `${vertexApiOrigin(location)}/v1/projects/${project}/locations/${location}/publishers/google/models/${VEO_FAST_MODEL}:predictLongRunning`;

    const requestBody = {
      instances: [
        {
          prompt: prompt,
          image: {
            bytesBase64Encoded: firstFrameBase64,
            mimeType: firstMime,
          },
          lastFrame: {
            bytesBase64Encoded: lastFrameBase64,
            mimeType: lastMime,
          },
        },
      ],
      parameters: {
        sampleCount: 1,
        durationSeconds: durationSeconds,
        aspectRatio: aspectRatio,
        resolution: resolution,
        generateAudio: generateAudio,
      },
    };

    const controller = new AbortController();
    const requestTimeout = setTimeout(() => controller.abort(), 30000);
    const requestSignal = abortSignal
      ? AbortSignal.any([abortSignal, controller.signal])
      : controller.signal;

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(requestBody),
        signal: requestSignal,
      });
    } catch (error) {
      clearTimeout(requestTimeout);
      if (isAbortError(error)) {
        if (abortSignal?.aborted) {
          throw new VideoError({
            code: VIDEO_ERROR_CODES.DIRECTOR_TRANSITION_FAILED,
            message: "Vertex transition generation aborted by caller",
            category: ErrorCategory.EXECUTION,
            severity: ErrorSeverity.MEDIUM,
            retriable: false,
          });
        }
        throw new VideoError({
          code: VIDEO_ERROR_CODES.DIRECTOR_TRANSITION_FAILED,
          message: "Transition generation request timed out after 30 seconds",
          category: ErrorCategory.EXECUTION,
          severity: ErrorSeverity.MEDIUM,
          retriable: true,
        });
      }
      throw error;
    }
    clearTimeout(requestTimeout);

    if (!response.ok) {
      const errorText = await response.text();
      throw new VideoError({
        code: VIDEO_ERROR_CODES.DIRECTOR_TRANSITION_FAILED,
        message: `Transition API error: ${response.status} - ${errorText}`,
        category: ErrorCategory.EXECUTION,
        severity: ErrorSeverity.MEDIUM,
        retriable: response.status >= 500,
        context: { status: response.status, error: errorText },
      });
    }

    const operation = await response.json();
    const operationName = operation.name;

    if (!operationName) {
      throw new VideoError({
        code: VIDEO_ERROR_CODES.DIRECTOR_TRANSITION_FAILED,
        message: "Transition API did not return an operation name",
        category: ErrorCategory.EXECUTION,
        severity: ErrorSeverity.MEDIUM,
        retriable: false,
      });
    }

    // Poll with Veo Fast model endpoint
    const remainingTime =
      VIDEO_GENERATION_TIMEOUT_MS - (Date.now() - startTime);
    const videoBuffer = await pollTransitionOperation(
      operationName,
      accessToken,
      project,
      location,
      Math.max(1000, remainingTime),
      abortSignal,
    );

    logger.debug("Transition clip generated", {
      processingTime: Date.now() - startTime,
      videoSize: videoBuffer.length,
    });

    return videoBuffer;
  } catch (error) {
    if (error instanceof VideoError) {
      throw error;
    }

    throw new VideoError({
      code: VIDEO_ERROR_CODES.DIRECTOR_TRANSITION_FAILED,
      message: `Transition generation failed: ${error instanceof Error ? error.message : String(error)}`,
      category: ErrorCategory.EXECUTION,
      severity: ErrorSeverity.MEDIUM,
      retriable: true,
      originalError: error instanceof Error ? error : undefined,
    });
  }
}

/**
 * Common polling helper that handles both video and transition operations.
 * Accepts a model name to construct the appropriate endpoint.
 */
async function pollOperation(args: {
  modelOrEndpoint: string;
  operationName: string;
  accessToken: string;
  project: string;
  location: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}): Promise<Buffer> {
  const {
    modelOrEndpoint,
    operationName,
    accessToken,
    project,
    location,
    timeoutMs,
    abortSignal,
  } = args;
  const startTime = Date.now();

  const makeAbortedError = (): VideoError =>
    new VideoError({
      code: VIDEO_ERROR_CODES.GENERATION_FAILED,
      message: "Vertex poll for operation aborted by caller",
      category: ErrorCategory.EXECUTION,
      severity: ErrorSeverity.MEDIUM,
      retriable: false,
      context: { provider: "vertex", operationName },
    });

  const pollEndpoint = `${vertexApiOrigin(location)}/v1/projects/${project}/locations/${location}/publishers/google/models/${modelOrEndpoint}:fetchPredictOperation`;

  while (Date.now() - startTime < timeoutMs) {
    if (abortSignal?.aborted) {
      throw makeAbortedError();
    }

    const result = await makePollRequest(
      pollEndpoint,
      operationName,
      accessToken,
      undefined,
      abortSignal,
    );

    if (result.done) {
      return extractVideoFromResult(result, operationName);
    }

    logger.debug("Polling operation...", {
      operationName,
      elapsed: Date.now() - startTime,
    });

    // Abortable sleep — a caller abort mid-interval must not wait out the
    // full poll interval before being observed.
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(makeAbortedError());
      };
      const timer = setTimeout(() => {
        abortSignal?.removeEventListener("abort", onAbort);
        resolve();
      }, POLL_INTERVAL_MS);
      abortSignal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  throw new VideoError({
    code: VIDEO_ERROR_CODES.POLL_TIMEOUT,
    message: `Operation timed out after ${Math.round(timeoutMs / 1000)}s`,
    category: ErrorCategory.TIMEOUT,
    severity: ErrorSeverity.MEDIUM,
    retriable: true,
    context: { operationName, timeoutMs },
  });
}

/**
 * Poll Vertex AI operation for transition clip completion.
 * Uses the Veo Fast model fetchPredictOperation endpoint.
 */
async function pollTransitionOperation(
  operationName: string,
  accessToken: string,
  project: string,
  location: string,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<Buffer> {
  return pollOperation({
    modelOrEndpoint: VEO_FAST_MODEL,
    operationName,
    accessToken,
    project,
    location,
    timeoutMs,
    abortSignal,
  });
}

// ============================================================================
// VIDEO HANDLER CLASS WRAPPER (registered with VideoProcessor)
// ============================================================================

import type {
  VideoHandler,
  VideoTransitionOptions,
} from "../../types/index.js";

/**
 * Class wrapper around the standalone Vertex Veo functions, conforming to
 * the `VideoHandler` contract so it can register with `VideoProcessor`.
 *
 * The free functions (`generateVideoWithVertex`, `generateTransitionWithVertex`,
 * `isVertexVideoConfigured`) are kept exported for backward compatibility —
 * external callers (Director's `directorPipeline.ts`, test scripts) reference
 * them directly.
 */
export class VertexVideoHandler implements VideoHandler {
  public readonly maxDurationSeconds = 8;
  public readonly supportedAspectRatios: readonly ("9:16" | "16:9")[] = [
    "9:16",
    "16:9",
  ];
  public readonly supportedResolutions: readonly ("720p" | "1080p")[] = [
    "720p",
    "1080p",
  ];

  isConfigured(): boolean {
    return isVertexVideoConfigured();
  }

  generate(
    image: Buffer,
    prompt: string,
    options: VideoHandlerOptions,
    region?: string,
  ): Promise<VideoGenerationResult> {
    return generateVideoWithVertex(image, prompt, options, region);
  }

  generateTransition(
    firstFrame: Buffer,
    lastFrame: Buffer,
    prompt: string,
    options?: VideoTransitionOptions,
    region?: string,
  ): Promise<Buffer> {
    return generateTransitionWithVertex(
      firstFrame,
      lastFrame,
      prompt,
      {
        abortSignal: options?.abortSignal,
        aspectRatio: options?.aspectRatio,
        resolution: options?.resolution,
        audio: options?.audio,
      },
      options?.durationSeconds ?? 4,
      region,
    );
  }
}
