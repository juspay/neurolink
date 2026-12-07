/**
 * Gemini Omni video on Vertex AI (Interactions API): one background
 * interaction per clip, polled until it completes. The interaction is stored,
 * so its id can be passed back to edit, extend or upscale the clip.
 *
 * @module adapters/video/vertexOmniVideoHandler
 * @see https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/models/interactions-api
 */

import { ErrorCategory, ErrorSeverity } from "../../constants/enums.js";
import { VIDEO_ERROR_CODES } from "../../constants/videoErrors.js";
import {
  GEMINI_OMNI_EXTEND_MAX_SECONDS,
  GEMINI_OMNI_EXTEND_MIN_SECONDS,
  GEMINI_OMNI_FIRST_LAST_FRAME_MAX_SECONDS,
  GEMINI_OMNI_LIMITS,
  GEMINI_OMNI_MAX_EDIT_REFERENCE_IMAGES,
  GEMINI_OMNI_MAX_REFERENCE_IMAGES,
} from "../../constants/videoModels.js";
import type {
  OmniInteraction,
  OmniInteractionContent,
  OmniInteractionRequest,
  OmniVideoResponseFormat,
  OmniVideoTask,
  VideoGenerationResult,
  VideoHandlerOptions,
  VideoOutputOptions,
  VideoResolution,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { calculateCost } from "../../utils/pricing.js";
import { composeAbortSignalsScoped } from "../../utils/timeout.js";
import {
  calculateDimensions,
  detectMimeType,
  getAccessToken,
  getVertexConfig,
  vertexApiOrigin,
  VideoError,
} from "./vertexVideoHandler.js";

// ============================================================================
// CONSTANTS
// ============================================================================

/** Omni's only location; `GOOGLE_VERTEX_OMNI_LOCATION` overrides it. */
const OMNI_DEFAULT_LOCATION = "global";
/**
 * Overall deadline when the caller sets none. Under VideoProcessor's 600 s
 * bound, so the caller sees this handler's POLL_TIMEOUT with the interaction id.
 */
const OMNI_DEFAULT_TIMEOUT_MS = 570_000;
/** Cloud Storage JSON API origin for downloading a `gs://` result. */
const STORAGE_DEFAULT_ORIGIN = "https://storage.googleapis.com";
/** Per-HTTP-request timeout. Generous: bodies carry base64 video both ways. */
const OMNI_REQUEST_TIMEOUT_MS = 120_000;
/**
 * Poll backoff: 5 s, growing x1.5 up to 20 s. A budget under 100 s starts at
 * a twentieth of it (at least 100 ms), so a short timeout still gets polls.
 */
const OMNI_POLL_INITIAL_MS = 5_000;
const OMNI_POLL_MAX_MS = 20_000;
const OMNI_POLL_MIN_MS = 100;
const OMNI_POLL_BACKOFF = 1.5;
/** Omni's own default clip length, reported when the caller sets none. */
const OMNI_DEFAULT_SECONDS = 10;
/**
 * Omni has no audio switch: Google says to steer audio through the prompt.
 * Appended when `audio: false`.
 */
const OMNI_SILENT_DIRECTIVE =
  "Audio: silent. No dialogue, no voice-over, no music and no sound effects.";

// ============================================================================
// ERRORS
// ============================================================================

function invalidInput(
  message: string,
  context: Record<string, unknown> = {},
): VideoError {
  return new VideoError({
    code: VIDEO_ERROR_CODES.INVALID_INPUT,
    message,
    category: ErrorCategory.VALIDATION,
    severity: ErrorSeverity.MEDIUM,
    retriable: false,
    context: { provider: "vertex", ...context },
  });
}

/**
 * Wording Google uses for a safety refusal. Kept narrow: a bare "blocked" or
 * "filtered" also appears in organisation-policy and network errors.
 */
const SAFETY_PATTERN =
  /safety|responsible ai|\brai\b|content[ _-]?filter|usage guidelines|prohibited[ _]content/i;

function safetyError(
  detail: string,
  context: Record<string, unknown>,
): VideoError {
  return new VideoError({
    code: VIDEO_ERROR_CODES.SAFETY_BLOCKED,
    message: `Gemini Omni blocked the request on safety grounds: ${detail}`,
    category: ErrorCategory.EXECUTION,
    severity: ErrorSeverity.MEDIUM,
    retriable: false,
    context: { provider: "vertex", ...context },
  });
}

/** Map a non-2xx Interactions API response to a typed, readable error. */
function httpError(
  status: number,
  body: string,
  context: Record<string, unknown> & {
    model: string;
    project: string;
    location: string;
  },
): VideoError {
  const detail = body.slice(0, 2000);
  const ctx = { provider: "vertex", status, error: detail, ...context };
  if (status === 404) {
    // A 404 on a poll is about the interaction, not the model.
    if (typeof context.interactionId === "string") {
      return new VideoError({
        code: VIDEO_ERROR_CODES.GENERATION_FAILED,
        message: `Gemini Omni interaction "${context.interactionId}" was not found for project "${context.project}" in location "${context.location}" (HTTP 404): it may have expired or belong to another project or location. Google said: ${detail}`,
        category: ErrorCategory.EXECUTION,
        severity: ErrorSeverity.HIGH,
        retriable: false,
        context: ctx,
      });
    }
    return new VideoError({
      code: VIDEO_ERROR_CODES.MODEL_NOT_AVAILABLE,
      message: `Gemini Omni model "${context.model}" was not found for project "${context.project}" in location "${context.location}". Enable the model for the project (Vertex AI Model Garden) and call it from the "global" location. Google said: ${detail}`,
      category: ErrorCategory.CONFIGURATION,
      severity: ErrorSeverity.HIGH,
      retriable: false,
      context: ctx,
    });
  }
  // Before the quota test: a 401 / 403 body often names a "quota project",
  // and that is a credentials problem, not a rate limit to retry.
  if (status === 401 || status === 403) {
    const vpcsc =
      /VPC_SERVICE_CONTROLS|vpcServiceControls|VPC Service Controls/i.test(
        detail,
      );
    return new VideoError({
      code: VIDEO_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
      message: vpcsc
        ? `Gemini Omni request refused by VPC Service Controls (HTTP ${status}): call it from inside the perimeter. Google said: ${detail}`
        : `Gemini Omni request not authorized (HTTP ${status}): check the credentials' Vertex AI permissions on project "${context.project}". Google said: ${detail}`,
      category: ErrorCategory.CONFIGURATION,
      severity: ErrorSeverity.HIGH,
      retriable: false,
      context: ctx,
    });
  }
  if (status === 429 || /RESOURCE_EXHAUSTED/.test(detail)) {
    return new VideoError({
      code: VIDEO_ERROR_CODES.QUOTA_EXCEEDED,
      message: `Gemini Omni quota or rate limit exceeded (HTTP ${status}). Retry later or raise the project's quota. Google said: ${detail}`,
      category: ErrorCategory.EXECUTION,
      severity: ErrorSeverity.MEDIUM,
      retriable: true,
      context: ctx,
    });
  }
  if (status === 400 && SAFETY_PATTERN.test(detail)) {
    return safetyError(detail, ctx);
  }
  return new VideoError({
    code: VIDEO_ERROR_CODES.GENERATION_FAILED,
    message: `Gemini Omni API error: ${status} - ${detail}`,
    category: ErrorCategory.EXECUTION,
    severity: ErrorSeverity.HIGH,
    retriable: status >= 500,
    context: ctx,
  });
}

/** " (interaction <id>)" when the context names one, so the message carries it. */
function interactionNote(context: Record<string, unknown>): string {
  return typeof context.interactionId === "string"
    ? ` (interaction ${context.interactionId})`
    : "";
}

/** A failed connection or unreadable body: retriable, the job may still be running. */
function networkError(
  error: unknown,
  context: Record<string, unknown>,
): VideoError {
  const cause = error instanceof Error ? error.cause : undefined;
  const detail = [
    error instanceof Error ? error.message : String(error),
    cause instanceof Error ? cause.message : "",
  ]
    .filter(Boolean)
    .join(": ");
  return new VideoError({
    code: VIDEO_ERROR_CODES.GENERATION_FAILED,
    message: `Gemini Omni request failed${interactionNote(context)}: ${detail}`,
    category: ErrorCategory.NETWORK,
    severity: ErrorSeverity.HIGH,
    retriable: true,
    context: { provider: "vertex", ...context },
    originalError: error instanceof Error ? error : undefined,
  });
}

function abortedError(context: Record<string, unknown>): VideoError {
  return new VideoError({
    code: VIDEO_ERROR_CODES.GENERATION_FAILED,
    message: "Gemini Omni video generation aborted by caller",
    category: ErrorCategory.EXECUTION,
    severity: ErrorSeverity.MEDIUM,
    retriable: false,
    context: { provider: "vertex", ...context },
  });
}

// ============================================================================
// HTTP
// ============================================================================

/** Cloud Storage origin: `STORAGE_EMULATOR_HOST` when set, else Google's. */
function storageOrigin(): string {
  const override = process.env.STORAGE_EMULATOR_HOST?.trim();
  if (!override) {
    return STORAGE_DEFAULT_ORIGIN;
  }
  const withScheme = /^https?:\/\//i.test(override)
    ? override
    : `http://${override}`;
  return withScheme.replace(/\/+$/, "");
}

/** True for an https URL on a Google-owned host, the only kind that may get the token. */
function isGoogleHost(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return (
      protocol === "https:" &&
      (hostname === "googleapis.com" ||
        hostname.endsWith(".googleapis.com") ||
        hostname === "storage.cloud.google.com")
    );
  } catch {
    return false;
  }
}

/**
 * fetch plus `read` under one per-request timeout chained onto the caller's
 * abort signal, so a stalled body is cut off like a stalled connection.
 */
async function timedRequest<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  abortSignal: AbortSignal | undefined,
  context: Record<string, unknown>,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // Scoped, not AbortSignal.any: one generation makes dozens of requests on
  // the same caller signal, and `any` leaves a dependent on it per request.
  const { signal, dispose } = composeAbortSignalsScoped(
    abortSignal,
    controller.signal,
  );
  try {
    return await read(await fetch(url, { ...init, signal }));
  } catch (error) {
    if (abortSignal?.aborted) {
      throw abortedError(context);
    }
    if (controller.signal.aborted) {
      throw new VideoError({
        code: VIDEO_ERROR_CODES.GENERATION_FAILED,
        message: `Gemini Omni request timed out after ${Math.round(timeoutMs / 1000)}s${interactionNote(context)}`,
        category: ErrorCategory.TIMEOUT,
        severity: ErrorSeverity.HIGH,
        retriable: true,
        context: { provider: "vertex", timeoutMs, ...context },
      });
    }
    if (error instanceof VideoError) {
      throw error;
    }
    throw networkError(error, context);
  } finally {
    clearTimeout(timer);
    dispose();
  }
}

/** Time left for one request: the per-request cap or what the deadline allows. */
function requestTimeout(deadline: number): number {
  return Math.min(
    OMNI_REQUEST_TIMEOUT_MS,
    Math.max(1_000, deadline - Date.now()),
  );
}

function abortableSleep(
  ms: number,
  abortSignal: AbortSignal | undefined,
  context: Record<string, unknown>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(abortedError(context));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortedError(context));
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ============================================================================
// REQUEST BUILDING
// ============================================================================

function imageItem(image: Buffer): OmniInteractionContent {
  return {
    type: "image",
    data: image.toString("base64"),
    mime_type: detectMimeType(image),
  };
}

/** Best-effort container sniff for an inline source clip. */
function detectVideoMimeType(video: Buffer): string {
  if (video.length >= 12 && video.toString("ascii", 4, 8) === "ftyp") {
    return video.toString("ascii", 8, 10) === "qt"
      ? "video/quicktime"
      : "video/mp4";
  }
  if (
    video.length >= 4 &&
    video[0] === 0x1a &&
    video[1] === 0x45 &&
    video[2] === 0xdf &&
    video[3] === 0xa3
  ) {
    return "video/webm";
  }
  return "video/mp4";
}

function videoMimeFromUri(uri: string): string {
  const ext = uri.split("?")[0].split(".").pop()?.toLowerCase();
  switch (ext) {
    case "mov":
      return "video/quicktime";
    case "webm":
      return "video/webm";
    case "mpeg":
    case "mpg":
      return "video/mpeg";
    case "3gp":
      return "video/3gpp";
    default:
      return "video/mp4";
  }
}

function validateCommon(
  model: string,
  options: VideoOutputOptions,
  hasLastFrame: boolean,
): void {
  const limits =
    GEMINI_OMNI_LIMITS[model] ?? GEMINI_OMNI_LIMITS["gemini-omni-1.2-flash"];
  const task = options.edit?.task;
  if (options.aspectRatio === "1:1") {
    throw invalidInput(
      'Gemini Omni supports aspectRatio "16:9" or "9:16" only.',
      { field: "output.video.aspectRatio" },
    );
  }
  if (options.resolution && !limits.resolutions.includes(options.resolution)) {
    throw invalidInput(
      `Gemini Omni model "${model}" supports resolution ${limits.resolutions.join(", ")}; got "${options.resolution}".`,
      { field: "output.video.resolution" },
    );
  }
  if (options.length !== undefined) {
    const len = options.length;
    if (!Number.isInteger(len)) {
      throw invalidInput(
        `Gemini Omni length must be whole seconds; got ${len}.`,
        { field: "output.video.length" },
      );
    }
    if (task === "extend") {
      if (
        len < GEMINI_OMNI_EXTEND_MIN_SECONDS ||
        len > GEMINI_OMNI_EXTEND_MAX_SECONDS
      ) {
        throw invalidInput(
          `Gemini Omni extend adds ${GEMINI_OMNI_EXTEND_MIN_SECONDS}-${GEMINI_OMNI_EXTEND_MAX_SECONDS} s per call; got ${len}.`,
          { field: "output.video.length" },
        );
      }
    } else if (len < limits.minSeconds || len > limits.maxSeconds) {
      throw invalidInput(
        `Gemini Omni model "${model}" makes ${limits.minSeconds}-${limits.maxSeconds} s clips; got ${len}.`,
        { field: "output.video.length" },
      );
    } else if (hasLastFrame && len > GEMINI_OMNI_FIRST_LAST_FRAME_MAX_SECONDS) {
      throw invalidInput(
        `Gemini Omni first/last-frame clips are at most ${GEMINI_OMNI_FIRST_LAST_FRAME_MAX_SECONDS} s; got ${len}.`,
        { field: "output.video.length" },
      );
    }
  }
  if (
    options.outputGcsUri !== undefined &&
    !/^gs:\/\/[^/]+/.test(options.outputGcsUri)
  ) {
    throw invalidInput(
      "Gemini Omni outputGcsUri must be a Cloud Storage URI (gs://bucket/path/).",
      { field: "output.video.outputGcsUri" },
    );
  }
  const refCount = options.referenceImages?.length ?? 0;
  const maxRefs =
    task === "edit" || task === "extend"
      ? GEMINI_OMNI_MAX_EDIT_REFERENCE_IMAGES
      : GEMINI_OMNI_MAX_REFERENCE_IMAGES;
  if (task === "upscale" && refCount > 0) {
    throw invalidInput("Gemini Omni upscale takes no reference images.", {
      field: "output.video.referenceImages",
    });
  }
  if (refCount > maxRefs) {
    throw invalidInput(
      `Gemini Omni takes at most ${maxRefs} reference images${task ? ` for "${task}"` : ""}; got ${refCount}.`,
      { field: "output.video.referenceImages" },
    );
  }
}

/** Sentence naming which images are subject references, e.g. "Images 2-4 are …". */
function referenceRole(first: number, count: number): string {
  const which =
    count === 1
      ? `Image ${first} is a reference image`
      : `Images ${first}-${first + count - 1} are reference images`;
  return `${which} for subjects to keep consistent.`;
}

/**
 * Build the Interactions API body for a new clip or an edit / extend /
 * upscale. Pure: no I/O. Image roles and `audio: false` are stated in the
 * prompt text, since Omni has no image tags and no audio switch.
 */
export function buildOmniInteractionRequest(
  model: string,
  image: Buffer | undefined,
  prompt: string,
  options: VideoOutputOptions,
): { body: OmniInteractionRequest; task: OmniVideoTask | undefined } {
  const firstFrame = image && image.length > 0 ? image : undefined;
  const lastFrame =
    options.lastFrame && options.lastFrame.length > 0
      ? options.lastFrame
      : undefined;
  const refs = (options.referenceImages ?? []).filter((r) => r.length > 0);
  const edit = options.edit;

  validateCommon(model, options, !!lastFrame);

  const format: OmniVideoResponseFormat = options.outputGcsUri
    ? { type: "video", delivery: "uri", gcs_uri: options.outputGcsUri }
    : { type: "video", delivery: "inline" };

  const audioNote = options.audio === false ? OMNI_SILENT_DIRECTIVE : "";
  const join = (...parts: string[]): string =>
    parts
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
      .join("\n\n");

  const body: OmniInteractionRequest = {
    model,
    input: [],
    response_format: [format],
    store: true,
    background: true,
  };
  let task: OmniVideoTask | undefined;

  if (edit) {
    task = edit.task;
    const sources = [edit.interactionId, edit.video, edit.videoUri].filter(
      (s) => s !== undefined && s !== "",
    );
    if (sources.length !== 1) {
      throw invalidInput(
        `Gemini Omni ${edit.task} needs exactly one source: edit.interactionId, edit.video or edit.videoUri (got ${sources.length}).`,
        { field: "output.video.edit" },
      );
    }
    if (firstFrame || lastFrame) {
      throw invalidInput(
        `Gemini Omni ${edit.task} works on a clip; drop input.images / lastFrame (use referenceImages for subject references).`,
        { field: "input.images" },
      );
    }
    // Upscale takes no text (the API rejects it), so any prompt is ignored.
    const text = edit.task === "upscale" ? "" : join(prompt, audioNote);
    if (!text && edit.task !== "upscale") {
      throw invalidInput(
        `Gemini Omni ${edit.task} needs a prompt describing the change.`,
        { field: "input.text" },
      );
    }

    if (edit.task === "upscale") {
      // Google: "Omitting the target resolution returns an error."
      format.resolution = options.resolution ?? "1080p";
    } else {
      if (options.resolution) {
        format.resolution = options.resolution;
      }
      // Edit output length always equals the input; extend's `duration` is
      // the seconds added.
      if (edit.task === "extend" && options.length !== undefined) {
        format.duration = `${options.length}s`;
      }
    }

    const content: OmniInteractionContent[] = text
      ? [{ type: "text", text }]
      : [];
    if (edit.video) {
      content.push({
        type: "video",
        data: edit.video.toString("base64"),
        mime_type: detectVideoMimeType(edit.video),
      });
    } else if (edit.videoUri) {
      content.push({
        type: "video",
        uri: edit.videoUri,
        mime_type: videoMimeFromUri(edit.videoUri),
      });
    }
    content.push(...refs.map(imageItem));

    if (edit.interactionId) {
      // Multi-turn: Google's samples wrap the new turn in a user_input step.
      body.previous_interaction_id = edit.interactionId;
      // An upscale by id has nothing to send: the stored clip is the input.
      body.input = content.length ? [{ type: "user_input", content }] : [];
    } else {
      body.input = content;
    }
  } else {
    if (lastFrame && !firstFrame) {
      throw invalidInput(
        "Gemini Omni lastFrame needs a first frame in input.images[0].",
        { field: "output.video.lastFrame" },
      );
    }
    if (!prompt.trim()) {
      throw invalidInput("Gemini Omni video generation needs a prompt.", {
        field: "input.text",
      });
    }
    // Google: Omni takes no image tags; say each image's role in words.
    let roles = "";
    if (firstFrame && lastFrame && refs.length > 0) {
      roles = `Image 1 is the first frame of the video and image 2 is the last frame. ${referenceRole(3, refs.length)}`;
    } else if (firstFrame && lastFrame) {
      roles =
        "The first image is the first frame of the video and the second image is the last frame.";
      task = "image_to_video";
    } else if (firstFrame && refs.length > 0) {
      roles = `Image 1 is the first frame of the video. ${referenceRole(2, refs.length)}`;
    } else if (firstFrame) {
      task = "image_to_video";
    } else if (refs.length > 0) {
      roles = "Use the image(s) as references to generate the video.";
      task = "reference_to_video";
    } else {
      task = "text_to_video";
    }
    // First frame plus references has no documented task: `task` stays unset
    // and the model infers it from the input.

    if (options.aspectRatio === "16:9" || options.aspectRatio === "9:16") {
      format.aspect_ratio = options.aspectRatio;
    }
    if (options.resolution) {
      format.resolution = options.resolution;
    }
    if (options.length !== undefined) {
      format.duration = `${options.length}s`;
    }

    body.input = [
      { type: "text", text: join(prompt, roles, audioNote) },
      ...(firstFrame ? [imageItem(firstFrame)] : []),
      ...(lastFrame ? [imageItem(lastFrame)] : []),
      ...refs.map(imageItem),
    ];
  }

  const generationConfig: NonNullable<
    OmniInteractionRequest["generation_config"]
  > = {};
  // A follow-up turn on a stored clip is an edit by default; the API rejects
  // an explicit task alongside previous_interaction_id, except upscale.
  const followUpEdit = !!body.previous_interaction_id && task === "edit";
  if (task && !followUpEdit) {
    generationConfig.video_config = { task };
  }
  if (options.seed !== undefined) {
    generationConfig.seed = options.seed;
  }
  if (Object.keys(generationConfig).length > 0) {
    body.generation_config = generationConfig;
  }

  return { body, task };
}

// ============================================================================
// RESPONSE HANDLING
// ============================================================================

function asContentList(
  content: OmniInteractionContent[] | OmniInteractionContent | undefined,
): OmniInteractionContent[] {
  if (!content) {
    return [];
  }
  return Array.isArray(content) ? content : [content];
}

/** The first video item of the interaction's output, wherever it sits. */
function findOutputVideo(
  interaction: OmniInteraction,
): OmniInteractionContent | undefined {
  const isVideo = (c: OmniInteractionContent): boolean =>
    (c.type === "video" || (c.mime_type ?? "").startsWith("video/")) &&
    !!(c.data || c.uri);
  for (const step of interaction.steps ?? []) {
    if (step.type && step.type !== "model_output") {
      continue;
    }
    const hit = asContentList(step.content).find(isVideo);
    if (hit) {
      return hit;
    }
  }
  return (interaction.outputs ?? []).find(isVideo);
}

/** Text the model returned instead of a video. Free-form: for the message only. */
function outputText(interaction: OmniInteraction): string {
  const texts: string[] = [];
  for (const step of interaction.steps ?? []) {
    if (step.type === "model_output") {
      for (const c of asContentList(step.content)) {
        if (c.type === "text" && c.text) {
          texts.push(c.text);
        }
      }
    }
  }
  for (const c of interaction.outputs ?? []) {
    if (c.type === "text" && c.text) {
      texts.push(c.text);
    }
  }
  return texts.join(" ").slice(0, 1000);
}

function interactionErrorText(interaction: OmniInteraction): string {
  const parts = (interaction.errors ?? []).map((e) =>
    [e.code, e.message].filter(Boolean).join(": "),
  );
  if (interaction.error) {
    parts.push(
      [
        interaction.error.status ?? interaction.error.code,
        interaction.error.message,
      ]
        .filter((p) => p !== undefined && p !== "")
        .join(": "),
    );
  }
  return parts.filter(Boolean).join("; ");
}

/**
 * Download a result the API returned as a URI. A `gs://` object is read
 * through the Cloud Storage JSON API with the token; an https URI gets the
 * token only on a Google host, so a signed or third-party URL never does.
 */
async function downloadOutput(
  uri: string,
  accessToken: string,
  deadline: number,
  abortSignal: AbortSignal | undefined,
  context: Record<string, unknown>,
): Promise<Buffer> {
  let url = uri;
  let sendToken = isGoogleHost(uri);
  const gs = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (gs) {
    url = `${storageOrigin()}/storage/v1/b/${encodeURIComponent(gs[1])}/o/${encodeURIComponent(gs[2])}?alt=media`;
    sendToken = true;
  }
  return timedRequest(
    url,
    {
      method: "GET",
      ...(sendToken
        ? { headers: { Authorization: `Bearer ${accessToken}` } }
        : {}),
    },
    requestTimeout(deadline),
    abortSignal,
    context,
    async (response) => {
      if (!response.ok) {
        const text = await response.text();
        throw new VideoError({
          code: VIDEO_ERROR_CODES.GENERATION_FAILED,
          message: `Gemini Omni video was written to ${uri} but downloading it failed${interactionNote(context)}: ${response.status} - ${text.slice(0, 500)}`,
          category: ErrorCategory.EXECUTION,
          severity: ErrorSeverity.HIGH,
          retriable: response.status >= 500,
          context: {
            provider: "vertex",
            uri,
            status: response.status,
            ...context,
          },
        });
      }
      return Buffer.from(await response.arrayBuffer());
    },
  );
}

// ============================================================================
// GENERATION
// ============================================================================

/**
 * Generate, edit, extend or upscale a clip with a Gemini Omni model.
 *
 * @param image - First frame, or an empty buffer for text-to-video
 * @param prompt - What the clip shows, or the change to make
 * @param options - `output.video` options; `options.model` is the Omni id
 */
export async function generateVideoWithOmni(
  image: Buffer | undefined,
  prompt: string,
  options: VideoHandlerOptions,
): Promise<VideoGenerationResult> {
  const model = options.model ?? "gemini-omni-1.2-flash";
  const startTime = Date.now();
  const deadline =
    startTime +
    (options.timeoutMs && options.timeoutMs > 0
      ? options.timeoutMs
      : OMNI_DEFAULT_TIMEOUT_MS);
  const abortSignal = options.abortSignal;

  const { body, task } = buildOmniInteractionRequest(
    model,
    image,
    prompt,
    options,
  );

  const { project } = await getVertexConfig();
  const location =
    process.env.GOOGLE_VERTEX_OMNI_LOCATION || OMNI_DEFAULT_LOCATION;
  const base = `${vertexApiOrigin(location)}/v1beta1/projects/${project}/locations/${location}/interactions`;
  const ctx = { model, project, location, task };

  logger.debug("Starting Gemini Omni video interaction", {
    ...ctx,
    resolution: options.resolution,
    length: options.length,
    aspectRatio: options.aspectRatio,
    referenceImages: options.referenceImages?.length ?? 0,
    hasFirstFrame: !!image && image.length > 0,
    hasLastFrame: !!options.lastFrame,
    previousInteraction: options.edit?.interactionId,
    delivery: options.outputGcsUri ? "uri" : "inline",
  });

  const accessToken = await getAccessToken();
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json; charset=utf-8",
  };

  let interaction = await timedRequest(
    base,
    { method: "POST", headers, body: JSON.stringify(body) },
    requestTimeout(deadline),
    abortSignal,
    ctx,
    async (response) => {
      if (!response.ok) {
        throw httpError(response.status, await response.text(), ctx);
      }
      return (await response.json()) as OmniInteraction;
    },
  );
  const interactionId = interaction.id;
  if (!interactionId && interaction.status !== "completed") {
    throw new VideoError({
      code: VIDEO_ERROR_CODES.GENERATION_FAILED,
      message: "Gemini Omni did not return an interaction id",
      category: ErrorCategory.EXECUTION,
      severity: ErrorSeverity.HIGH,
      retriable: false,
      context: { provider: "vertex", ...ctx, status: interaction.status },
    });
  }
  // The create response is the only place a `uri` delivery is guaranteed to
  // show up (Google: a later GET may return inline bytes instead).
  let video = findOutputVideo(interaction);

  const pollCtx = { ...ctx, interactionId };
  const pollUrl = `${base}/${encodeURIComponent(interactionId ?? "")}`;
  let delay = Math.min(
    OMNI_POLL_INITIAL_MS,
    Math.max(OMNI_POLL_MIN_MS, Math.round((deadline - startTime) / 20)),
  );
  const maxDelay = Math.min(OMNI_POLL_MAX_MS, delay * 4);
  // The last transient poll failure (429 / 5xx / network), cleared by a good poll.
  let lastFailure: VideoError | undefined;
  while (
    !video &&
    (interaction.status === "in_progress" || interaction.status === undefined)
  ) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const lastPoll = lastFailure
        ? ` The last poll failed: ${lastFailure.message.slice(0, 300)}.`
        : "";
      throw new VideoError({
        code: VIDEO_ERROR_CODES.POLL_TIMEOUT,
        message: `Gemini Omni interaction ${interactionId} still running after ${Math.round((Date.now() - startTime) / 1000)}s.${lastPoll} It keeps running on Google's side; raise the timeout.`,
        category: ErrorCategory.TIMEOUT,
        severity: ErrorSeverity.MEDIUM,
        retriable: true,
        context: { provider: "vertex", ...pollCtx },
        originalError: lastFailure,
      });
    }
    await abortableSleep(Math.min(delay, remaining), abortSignal, pollCtx);
    delay = Math.min(maxDelay, Math.round(delay * OMNI_POLL_BACKOFF));

    try {
      interaction = await timedRequest(
        pollUrl,
        { method: "GET", headers },
        requestTimeout(deadline),
        abortSignal,
        pollCtx,
        async (response) => {
          if (!response.ok) {
            throw httpError(response.status, await response.text(), pollCtx);
          }
          return (await response.json()) as OmniInteraction;
        },
      );
    } catch (error) {
      // Transient failures are retried until the deadline; the job is still running.
      if (error instanceof VideoError && error.retriable) {
        lastFailure = error;
        logger.debug("Gemini Omni poll failed, retrying", {
          interactionId,
          error: error.message,
        });
        continue;
      }
      throw error;
    }
    lastFailure = undefined;
    video = findOutputVideo(interaction);
    logger.debug("Gemini Omni interaction status", {
      interactionId,
      status: interaction.status,
      elapsedMs: Date.now() - startTime,
    });
  }

  if (!video) {
    const errText = interactionErrorText(interaction);
    const text = outputText(interaction);
    const detail =
      errText || text || `status "${interaction.status ?? "unknown"}"`;
    const errCtx = {
      ...ctx,
      interactionId,
      status: interaction.status,
      errors: interaction.errors,
    };
    // Only the API's own error fields decide this, never the model's text.
    if (SAFETY_PATTERN.test(errText)) {
      throw safetyError(detail, errCtx);
    }
    throw new VideoError({
      code: VIDEO_ERROR_CODES.GENERATION_FAILED,
      message:
        interaction.status === "completed"
          ? `Gemini Omni finished without a video: ${detail}. If the clip is large, set output.video.outputGcsUri so it is delivered through Cloud Storage.`
          : `Gemini Omni interaction ${interaction.status ?? "ended"}: ${detail}`,
      category: ErrorCategory.EXECUTION,
      severity: ErrorSeverity.HIGH,
      retriable: interaction.status === "incomplete",
      context: { provider: "vertex", ...errCtx },
    });
  }

  const data = video.data
    ? Buffer.from(video.data, "base64")
    : await downloadOutput(
        video.uri ?? "",
        accessToken,
        deadline,
        abortSignal,
        pollCtx,
      );

  const resolution: VideoResolution =
    (body.response_format[0]?.resolution as VideoResolution | undefined) ??
    "720p";
  const durationSeconds =
    task === "extend" || task === "edit" || task === "upscale"
      ? undefined
      : (options.length ?? OMNI_DEFAULT_SECONDS);
  const aspectRatio = options.aspectRatio ?? "16:9";
  const usage = interaction.usage;
  const tokenUsage = usage
    ? {
        input: usage.total_input_tokens ?? 0,
        output: usage.total_output_tokens ?? 0,
        total:
          usage.total_tokens ??
          (usage.total_input_tokens ?? 0) + (usage.total_output_tokens ?? 0),
      }
    : undefined;
  // One price source: the provider pricing table (0 when the model has no entry).
  const cost = tokenUsage ? calculateCost("vertex", model, tokenUsage) : 0;
  const estimatedCostUsd = cost > 0 ? cost : undefined;
  const processingTime = Date.now() - startTime;

  logger.info("Gemini Omni video complete", {
    model,
    interactionId,
    task,
    processingTime,
    videoSizeKB: Math.round(data.length / 1024),
  });

  return {
    data,
    mediaType: "video/mp4",
    metadata: {
      duration: durationSeconds,
      durationSeconds,
      dimensions: calculateDimensions(resolution, aspectRatio),
      model,
      provider: "vertex",
      aspectRatio,
      resolution,
      audioEnabled: options.audio !== false,
      processingTime,
      ...(interactionId ? { interactionId } : {}),
      ...(task ? { task } : {}),
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      ...(video.uri && !video.data ? { outputUri: video.uri } : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    },
  };
}
