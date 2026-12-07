/**
 * Video Generation Type Definitions
 *
 * Shared types for video generation across providers (Vertex Veo, Kling,
 * Runway, Replicate-hosted models, etc.).
 *
 * The shared base shapes (`VideoOutputOptions`, `VideoGenerationResult`)
 * are defined in `multimodal.ts` for backwards compatibility — they are
 * re-exported here so callers can import every video-related type from a
 * single module.
 *
 * @module types/video
 */

import type {
  VideoGenerationResult,
  VideoOutputOptions,
} from "./multimodal.js";

// Re-export from multimodal for caller convenience.
export type {
  VideoGenerationResult,
  VideoOutputOptions,
} from "./multimodal.js";

/**
 * What a `VideoHandler.generate()` call receives: the caller's `output.video`
 * options plus what the dispatcher adds for the handler alone.
 */
export type VideoHandlerOptions = VideoOutputOptions & {
  /**
   * Time budget in ms for a handler that polls. `generate()` derives it from
   * the request `timeout`, a little under it, so the handler's own timeout
   * error (which can name the provider-side job) reaches the caller first.
   */
  timeoutMs?: number;
};

/**
 * Bag-form input to `VideoProcessor.generate()` — the primary data (image,
 * prompt, region) alongside the video-specific output options, collapsed
 * into a single object matching Music/Avatar's existing `generate(provider,
 * options)` shape. `VideoHandler.generate()`'s own 4-positional-argument
 * signature is unchanged; `VideoProcessor.generate()` translates between the
 * two internally.
 */
export type VideoGenerateOptions = VideoHandlerOptions & {
  image: Buffer;
  prompt: string;
  region?: string;
};

/**
 * Director-mode transition options.
 *
 * Used by handlers that support first-and-last-frame interpolation
 * (e.g., Veo 3.1 Fast). Providers without transition support omit the
 * `generateTransition` method on `VideoHandler`.
 */
export type VideoTransitionOptions = {
  /**
   * Per-call cancellation signal forwarded to provider requests and polling
   * loops — same contract as `VideoOutputOptions.abortSignal`.
   */
  abortSignal?: AbortSignal;
  aspectRatio?: "9:16" | "16:9" | "1:1" | string;
  resolution?: "720p" | "1080p";
  audio?: boolean;
  /** Duration of the transition clip (Veo accepts 4, 6, or 8). Default 4. */
  durationSeconds?: 4 | 6 | 8;
};

/**
 * Handler contract for video generation providers.
 *
 * Every concrete handler (`VertexVideoHandler`, `KlingVideoHandler`,
 * `RunwayVideoHandler`, `ReplicateVideoHandler`, …) implements this
 * interface and registers itself with `VideoProcessor.registerHandler`.
 *
 * Implementations MUST enforce their own timeouts. The recommended
 * total-deadline for image-to-video predictLongRunning APIs is
 * 3-5 minutes; the per-request fetch timeout is 30 seconds.
 */
export type VideoHandler = {
  /**
   * Generate a single video clip from an input image and prompt.
   *
   * @param image - Input image buffer (JPEG, PNG, or WebP)
   * @param prompt - Text prompt describing desired video motion / content
   * @param options - Resolution, length, aspect ratio, audio settings
   * @param region - Provider-specific region override (e.g. Vertex location)
   * @returns Buffer + metadata
   */
  generate(
    image: Buffer,
    prompt: string,
    options: VideoHandlerOptions,
    region?: string,
  ): Promise<VideoGenerationResult>;

  /**
   * Optional — generate a transition clip between two frames (Director Mode).
   *
   * Providers without first-and-last-frame interpolation omit this method;
   * `VideoProcessor.generateTransition` will surface a typed error.
   *
   * `durationSeconds` is on `VideoTransitionOptions` (default 4).
   */
  generateTransition?(
    firstFrame: Buffer,
    lastFrame: Buffer,
    prompt: string,
    options?: VideoTransitionOptions,
    region?: string,
  ): Promise<Buffer>;

  /** Validate the provider is configured (auth, base URL, etc.). */
  isConfigured(): boolean;

  /** Maximum video duration in seconds supported by this provider. */
  readonly maxDurationSeconds?: number;

  /** Supported aspect ratios. */
  readonly supportedAspectRatios?: readonly (
    | "9:16"
    | "16:9"
    | "1:1"
    | "4:3"
    | "3:4"
  )[];

  /** Supported output resolutions. */
  readonly supportedResolutions?: readonly ("480p" | "720p" | "1080p" | "4k")[];
};

// =============================================================================
// PROVIDER-SPECIFIC RESPONSE SHAPES
// =============================================================================

/**
 * Kling (PiAPI) task status response.
 */
export type KlingTaskResponse = {
  status?: string;
  video_url?: string;
  output?: { video_url?: string };
  error?: string;
};

/**
 * Runway task status response.
 */
export type RunwayTaskResponse = {
  status?: string;
  output?: string[] | string;
  error?: string;
  failure?: string;
};

// ============================================================================
// GEMINI OMNI (Vertex Interactions API) WIRE SHAPES
// ============================================================================

/**
 * One content item of a Gemini Omni interaction (request `input`, or a step's
 * `content` in the response). Field names are the API's snake_case.
 * @see https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/models/interactions-api
 */
export type OmniInteractionContent = {
  type: "text" | "image" | "video" | (string & {});
  text?: string;
  /** Base64 bytes (inline). */
  data?: string;
  /** `gs://` (Vertex) or Files API URI. */
  uri?: string;
  mime_type?: string;
};

/** Gemini Omni `generation_config.video_config.task` values. */
export type OmniVideoTask =
  | "text_to_video"
  | "image_to_video"
  | "reference_to_video"
  | "edit"
  | "extend"
  | "upscale";

/** A user turn wrapping content items (stateful / multi-turn requests). */
export type OmniInteractionUserTurn = {
  type: "user_input";
  content: OmniInteractionContent[];
};

/** `response_format` entry asking for a video. */
export type OmniVideoResponseFormat = {
  type: "video";
  delivery?: "inline" | "uri";
  gcs_uri?: string;
  aspect_ratio?: "16:9" | "9:16";
  resolution?: "360p" | "720p" | "1080p" | "4k";
  /** Whole seconds with an "s" suffix, e.g. "10s". */
  duration?: string;
};

/** Body of `POST .../locations/global/interactions` for a Gemini Omni video. */
export type OmniInteractionRequest = {
  model: string;
  input: Array<OmniInteractionContent | OmniInteractionUserTurn>;
  response_format: OmniVideoResponseFormat[];
  generation_config?: {
    seed?: number;
    video_config?: {
      task: OmniVideoTask;
    };
  };
  store?: boolean;
  background?: boolean;
  previous_interaction_id?: string;
};

/** One step of a Gemini Omni interaction response (`thought`, `model_output`, ...). */
export type OmniInteractionStep = {
  type?: string;
  content?: OmniInteractionContent[] | OmniInteractionContent;
};

/**
 * Interaction resource returned by `POST` / `GET .../interactions[/ID]`.
 * Status values: in_progress, requires_action, completed, failed, cancelled,
 * incomplete.
 */
export type OmniInteraction = {
  id?: string;
  status?: string;
  model?: string;
  steps?: OmniInteractionStep[];
  /** Older Interactions API responses put the output items here. */
  outputs?: OmniInteractionContent[];
  usage?: {
    total_tokens?: number;
    total_input_tokens?: number;
    total_output_tokens?: number;
    total_thought_tokens?: number;
  };
  errors?: Array<{ code?: string; message?: string }>;
  error?: { code?: string | number; message?: string; status?: string };
};
