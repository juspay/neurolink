import type { AttachmentPolicy } from "./attachments.js";
/**
 * Multimodal Content Types for NeuroLink
 *
 * Central registry for all multimodal input/output types.
 * This file consolidates types from content.ts and conversation.ts
 * to provide a single source of truth for multimodal functionality.
 *
 * @module types/multimodal
 *
 * @example Basic Multimodal Input
 * ```typescript
 * import type { MultimodalInput } from './types/multimodal.js';
 *
 * const input: MultimodalInput = {
 *   text: "What's in this image?",
 *   images: [imageBuffer, "https://example.com/image.jpg"],
 *   pdfFiles: [pdfBuffer]
 * };
 * ```
 *
 * @example Audio/Video Input (Future)
 * ```typescript
 * const avInput: MultimodalInput = {
 *   text: "Transcribe this audio and analyze this video",
 *   audioFiles: [audioBuffer],
 *   videoFiles: ["path/to/video.mp4"]
 * };
 * ```
 *
 * @example Advanced Content Array
 * ```typescript
 * const advanced: MultimodalInput = {
 *   text: "irrelevant", // ignored when content[] is provided
 *   content: [
 *     { type: "text", text: "Analyze these items:" },
 *     { type: "image", data: imageBuffer, mediaType: "image/jpeg" },
 *     { type: "pdf", data: pdfBuffer, metadata: { filename: "report.pdf" } }
 *   ]
 * };
 * ```
 */

// ============================================
// CONTENT TYPES (Individual content pieces)
// ============================================

/**
 * Text content type for multimodal messages
 */
export type TextContent = {
  type: "text";
  text: string;
};

/**
 * Image content type for multimodal messages
 */
export type ImageContent = {
  type: "image";
  data: Buffer | string; // Buffer, base64, URL, or data URI
  /** Alternative text for accessibility (screen readers, SEO) */
  altText?: string;
  mediaType?:
    | "image/jpeg"
    | "image/png"
    | "image/gif"
    | "image/webp"
    | "image/bmp"
    | "image/tiff";
  metadata?: {
    description?: string;
    quality?: "low" | "high" | "auto";
    dimensions?: { width: number; height: number };
    filename?: string;
  };
};

/**
 * CSV content type for multimodal messages
 */
export type CSVContent = {
  type: "csv";
  data: Buffer | string;
  metadata?: {
    filename?: string;
    maxRows?: number;
    formatStyle?: "raw" | "markdown" | "json";
    description?: string;
  };
};

/**
 * PDF document content type for multimodal messages
 */
export type PDFContent = {
  type: "pdf";
  data: Buffer | string;
  metadata?: {
    filename?: string;
    pages?: number;
    version?: string;
    description?: string;
  };
};

/**
 * Audio content type for multimodal messages
 *
 * NOTE: This is for FILE-BASED audio input (not streaming).
 * For streaming audio (live transcription), use AudioInputSpec from streamTypes.ts
 *
 * @example
 * ```typescript
 * const audioContent: AudioContent = {
 *   type: "audio",
 *   data: audioBuffer,
 *   mediaType: "audio/mpeg",
 *   metadata: {
 *     filename: "recording.mp3",
 *     duration: 120.5,
 *     transcription: "Hello world"
 *   }
 * };
 * ```
 */
export type AudioContent = {
  type: "audio";
  data: Buffer | string; // Buffer, base64, URL, or file path
  mediaType?:
    | "audio/mpeg" // MP3
    | "audio/wav" // WAV
    | "audio/ogg" // OGG
    | "audio/webm" // WebM
    | "audio/aac" // AAC
    | "audio/flac" // FLAC
    | "audio/mp4"; // M4A
  metadata?: {
    filename?: string;
    duration?: number; // in seconds
    sampleRate?: number;
    channels?: number;
    transcription?: string; // Optional pre-computed transcription
    language?: string; // ISO 639-1 code (e.g., "en", "es")
  };
};

/**
 * Known video provider identifiers shipped with NeuroLink.
 *
 * `(string & {})` keeps the union open for custom provider names
 * registered via `VideoProcessor.registerHandler()`.
 */
export type VideoProviderName =
  | "vertex"
  | "kling"
  | "runway"
  | "replicate"
  | (string & {});

/**
 * Resolution of a generated video. Veo accepts 720p / 1080p (and 4k on
 * Veo 3.1); Gemini Omni generates 360p / 720p natively and upsamples to
 * 1080p / 4k.
 */
export type VideoResolution = "360p" | "720p" | "1080p" | "4k";

/**
 * Follow-up operation on an existing clip — Gemini Omni only. Give exactly
 * one source: `interactionId` (from an earlier result's
 * `video.metadata.interactionId`) or `video` / `videoUri` (a clip of 3-15 s).
 */
export type VideoEditRequest = {
  /**
   * - `"edit"`: change the clip as the prompt says; output length equals input.
   * - `"extend"`: append `length` seconds (3-10) to the end; 30 s total cap.
   * - `"upscale"`: raise `resolution` (360p to 720p/1080p, 720p to 1080p/4k).
   */
  task: "edit" | "extend" | "upscale";
  /** Interaction id of a stored Omni result to operate on (`previous_interaction_id`). */
  interactionId?: string;
  /** Source clip bytes, sent inline (mp4, mov, webm, ...). */
  video?: Buffer;
  /** Source clip as a Cloud Storage URI (`gs://bucket/clip.mp4`). */
  videoUri?: string;
};

/**
 * Video output configuration options for video generation
 *
 * Used with `output.video` in GenerateOptions when `output.mode` is "video".
 * Controls resolution, duration, aspect ratio, and audio settings for generated videos.
 *
 * @example
 * ```typescript
 * const videoOptions: VideoOutputOptions = {
 *   resolution: "1080p",
 *   length: 8,
 *   aspectRatio: "16:9",
 *   audio: true
 * };
 * ```
 */
export type VideoOutputOptions = {
  /**
   * Per-call cancellation signal forwarded to provider requests and polling
   * loops. When aborted, long-running video generation is interrupted and
   * the handler throws a non-retriable abort error.
   */
  abortSignal?: AbortSignal;
  /**
   * Override the video-gen provider. Defaults to `"vertex"` when omitted.
   *
   * Registered providers are managed via `VideoProcessor.registerHandler`
   * (see src/lib/utils/videoProcessor.ts). Examples: `"vertex"`, `"kling"`,
   * `"runway"`, `"replicate"`. An unknown provider throws
   * `VIDEO_ERROR_CODES.PROVIDER_NOT_SUPPORTED` — there is no implicit
   * fallback to the LLM provider name.
   */
  provider?: VideoProviderName;
  /**
   * Specific model to use within the provider. Provider-specific shape
   * (e.g. "veo-3.1-generate-001" for vertex; "atonamy/wan-alpha:..." for
   * replicate).
   */
  model?: string;
  /**
   * Output resolution - "720p" (1280x720) or "1080p" (1920x1080). Gemini Omni
   * also takes "360p" and "4k" (1080p and 4k are upsampled, and cost more).
   */
  resolution?: VideoResolution;
  /**
   * Video duration in seconds. Provider-specific support — Vertex Veo
   * accepts 4 / 6 / 8 s, Gemini Omni 1.2 any whole number 3-15 s (3-10 s for
   * first/last frame and the preview models; for `edit.task: "extend"` it is
   * the seconds added), Kling and Runway accept 5 / 10 s, Replicate is
   * model-specific. The type intentionally enumerates the common shipped
   * values; pass any other positive number for custom Replicate models.
   */
  length?: 4 | 5 | 6 | 8 | 10 | (number & {});
  /** Aspect ratio - "9:16" for portrait, "16:9" for landscape, "1:1" for square */
  aspectRatio?: "9:16" | "16:9" | "1:1";
  /** Enable audio generation (default: true) */
  audio?: boolean;
  /**
   * Frame the clip must end on (image-to-video interpolation between the input
   * image and this one). Vertex Veo 3.1 / 3.1 Fast and Gemini Omni support it.
   */
  lastFrame?: Buffer;
  /**
   * Reference images for subjects to keep consistent — Gemini Omni only.
   * Up to 6 for a new clip, up to 2 with `edit.task` "edit" or "extend".
   */
  referenceImages?: Buffer[];
  /** Seed for reproducible output — Gemini Omni only; the Veo route does not send it. */
  seed?: number;
  /** Edit, extend or upscale an existing clip — Gemini Omni only. */
  edit?: VideoEditRequest;
  /**
   * Gemini Omni: Cloud Storage prefix to write the result to
   * (`gs://bucket/path/`); omit for inline delivery. `result.video.data` is
   * filled either way.
   */
  outputGcsUri?: string;
  /**
   * Publicly accessible URL of the input image.
   * Required by providers that do not accept inline base64 data (e.g. PiAPI Kling).
   * When provided and the provider requires a URL, this takes precedence over the
   * `image` Buffer argument passed to `generate()`.
   */
  imageUrl?: string;
  /**
   * Replicate only: the input-schema key the model expects the image under.
   * Replicate image-to-video models disagree on this — e.g.
   * `minimax/hailuo-2.3-fast` requires `first_frame_image`,
   * `wan-video/wan-2.7-i2v` requires `first_frame` — and a model whose
   * required image key is missing fails the prediction on submit. Setting
   * this also switches the payload to the modern `duration`/`resolution`
   * field shape those models expect (instead of the legacy
   * `num_frames`/`fps`/`aspect_ratio` shape). Omit for models that accept
   * the default `image` key.
   */
  imageInputKey?: string;
  /**
   * Per-call provider credentials. Takes precedence over instance-level
   * credentials set at construction time, which in turn override env vars.
   */
  credentials?: import("./providers.js").NeurolinkCredentials;
};

// ============================================
// DIRECTOR MODE TYPES
// ============================================

/**
 * A single segment in Director Mode, representing one video clip.
 */
export type DirectorSegment = {
  /** Prompt describing the video content for this segment */
  prompt: string;
  /** Input image for this segment (Buffer, URL string, file path, or ImageWithAltText) */
  image: Buffer | string | ImageWithAltText;
};

/**
 * Director Mode configuration options.
 * Used when `input.segments` is provided to control transition generation.
 */
export type DirectorModeOptions = {
  /**
   * Prompts for generating transition clips (array of N-1 entries for N segments).
   * transitionPrompts[i] is used for the transition between segment i and segment i+1.
   * If omitted, defaults to "Smooth cinematic transition between scenes".
   */
  transitionPrompts?: string[];

  /**
   * Duration of each transition clip in seconds (array of N-1 entries for N segments).
   * Each value must be 4, 6, or 8 (4 recommended for seamless feel).
   * If omitted, all transitions default to 4 seconds.
   * @default [4, 4, ...]
   */
  transitionDurations?: Array<4 | 6 | 8>;
  /**
   * Attachment policy applied when a segment image is a URL or a file path.
   * Stamped by the SDK from the instance's `attachments` config; the
   * environment-derived default applies when absent.
   *
   * @internal Set by NeuroLink SDK — not typically used directly by consumers.
   */
  attachmentPolicy?: AttachmentPolicy;
};

/**
 * Result type for generated video content
 *
 * Returned in `GenerateResult.video` when video generation is successful.
 * Contains the raw video buffer and associated metadata.
 *
 * @example
 * ```typescript
 * const result = await neurolink.generate({
 *   input: { text: "Product showcase", images: [imageBuffer] },
 *   provider: "vertex",
 *   model: "veo-3.1",
 *   output: { mode: "video" }
 * });
 *
 * if (result.video) {
 *   writeFileSync("output.mp4", result.video.data);
 *   console.log(`Duration: ${result.video.metadata?.duration}s`);
 * }
 * ```
 */
export type VideoGenerationResult = {
  /** Raw video data as Buffer */
  data: Buffer;
  /** Video media type */
  mediaType: "video/mp4" | "video/webm";
  /** Video metadata */
  metadata?: {
    /** Original filename if applicable */
    filename?: string;
    /** Video duration in seconds */
    duration?: number;
    /** Video dimensions */
    dimensions?: {
      width: number;
      height: number;
    };
    /** Frame rate in fps */
    frameRate?: number;
    /** Video codec used */
    codec?: string;
    /** Model used for generation */
    model?: string;
    /** Provider used for generation */
    provider?: string;
    /** Aspect ratio of the video */
    aspectRatio?: string;
    /** Whether audio was enabled during generation */
    audioEnabled?: boolean;
    /** Processing time in milliseconds */
    processingTime?: number;
    /** Duration in seconds (same value as `duration`). */
    durationSeconds?: number;
    /** Resolution that was requested from the provider. */
    resolution?: string;
    /**
     * Gemini Omni: id of the stored interaction. Pass it back as
     * `output.video.edit.interactionId` to edit, extend or upscale this clip
     * (Google keeps it for up to 7 days).
     */
    interactionId?: string;
    /** Gemini Omni: the task that ran ("text_to_video", "upscale", ...). */
    task?: string;
    /** Seed sent with the request, if any. */
    seed?: number;
    /** Cloud Storage URI of the result, when `outputGcsUri` was set. */
    outputUri?: string;
    /** Token usage reported by the provider (Gemini Omni bills video as output tokens). */
    tokenUsage?: { input: number; output: number; total: number };
    /** Estimated cost in USD from the provider's published rates, when known. */
    estimatedCostUsd?: number;

    // Director Mode fields (present when Director Mode is used)
    /** Number of main segments in the video */
    segmentCount?: number;
    /** Number of transition clips generated */
    transitionCount?: number;
    /** Duration of each main clip in seconds */
    clipDuration?: number;
    /** Durations of each transition in seconds (one per transition) */
    transitionDurations?: number[];
    /** Per-segment metadata */
    segments?: Array<{
      index: number;
      duration: number;
      processingTime: number;
    }>;
    /** Per-transition metadata */
    transitions?: Array<{
      fromSegment: number;
      toSegment: number;
      duration: number;
      processingTime: number;
    }>;
  };
};

/**
 * Video content type for multimodal messages
 *
 * NOTE: This is for FILE-BASED video input.
 * For streaming video, this type may be extended in future.
 *
 * @example
 * ```typescript
 * const videoContent: VideoContent = {
 *   type: "video",
 *   data: videoBuffer,
 *   mediaType: "video/mp4",
 *   metadata: {
 *     filename: "demo.mp4",
 *     duration: 300,
 *     dimensions: { width: 1920, height: 1080 }
 *   }
 * };
 * ```
 */
export type VideoContent = {
  type: "video";
  data: Buffer | string; // Buffer, base64, URL, or file path
  mediaType?:
    | "video/mp4" // MP4
    | "video/webm" // WebM
    | "video/ogg" // OGG
    | "video/quicktime" // MOV
    | "video/x-msvideo" // AVI
    | "video/x-matroska"; // MKV
  metadata?: {
    filename?: string;
    duration?: number; // in seconds
    dimensions?: {
      width: number;
      height: number;
    };
    frameRate?: number;
    codec?: string;
    extractedFrames?: string[]; // Base64 or URLs of extracted frames
    transcription?: string; // Optional transcription of audio track
  };
};

/**
 * Union type for all content types
 * Covers text, images, documents, and multimedia
 */
export type Content =
  | TextContent
  | ImageContent
  | CSVContent
  | PDFContent
  | AudioContent
  | VideoContent;

// ============================================
// IMAGE WITH ALT TEXT (Accessibility Support)
// ============================================

/**
 * Image data with optional alt text for accessibility
 * Use this when you need to provide alt text for screen readers and SEO
 *
 * @example
 * ```typescript
 * const imageWithAlt: ImageWithAltText = {
 *   data: imageBuffer,
 *   altText: "A dashboard showing quarterly sales trends"
 * };
 * ```
 */
export type ImageWithAltText = {
  /** Image data as Buffer, base64 string, URL, or data URI */
  data: Buffer | string;
  /** Alternative text for accessibility (screen readers, SEO) */
  altText?: string;
};

// ============================================
// MULTIMODAL INPUT (User-facing API)
// ============================================

/**
 * Multimodal input type for options that may contain images or content arrays
 * This is the primary interface for users to provide multimodal content
 */
export type MultimodalInput = {
  text: string;
  /**
   * Images to include in the request.
   * Can be simple image data (Buffer, string) or objects with alt text for accessibility.
   *
   * @example Simple usage
   * ```typescript
   * images: [imageBuffer, "https://example.com/image.jpg"]
   * ```
   *
   * @example With alt text for accessibility
   * ```typescript
   * images: [
   *   { data: imageBuffer, altText: "Product screenshot showing main dashboard" },
   *   { data: "https://example.com/chart.png", altText: "Sales chart for Q3 2024" }
   * ]
   * ```
   */
  images?: Array<Buffer | string | ImageWithAltText>;
  content?: Content[];
  csvFiles?: Array<Buffer | string>;
  pdfFiles?: Array<Buffer | string>;
  files?: Array<Buffer | string>;

  /** Audio files for file-based audio processing (future) */
  audioFiles?: Array<Buffer | string>;

  /** Video files for file-based video processing (future) */
  videoFiles?: Array<Buffer | string>;

  /**
   * Director Mode segments for multi-clip video generation.
   * Each segment contains a prompt and image for generating one video clip.
   * Automatically enables Director Mode when provided.
   *
   * @example
   * ```typescript
   * segments: [
   *   { prompt: "Product reveal", image: imageBuffer1 },
   *   { prompt: "Feature showcase", image: "./image2.jpg" },
   *   { prompt: "Call to action", image: { data: imageBuffer3, altText: "CTA" } }
   * ]
   * ```
   */
  segments?: DirectorSegment[];
};

// ============================================
// MESSAGE CONTENT (Internal processing)
// ============================================

/**
 * Content format for multimodal messages (used internally).
 *
 * #325: the loose `[key: string]: unknown` index signature has been replaced
 * with the concrete fields the codebase actually reads/writes across the
 * text / image / file / tool-call / tool-result shapes. This keeps the broad
 * structural compatibility the internal pipeline relies on (a single object
 * type, not a strict discriminated union that would force narrowing at every
 * consumer) while removing the "any key is allowed" hole that let typos and
 * unrelated keys through unchecked.
 */
export type MessageContent = {
  type: string;
  /** Text content (`type: "text"`). */
  text?: string;
  /** Base64 / data-URI image (`type: "image"`). */
  image?: string;
  /** MIME type for image/file parts. */
  mimeType?: string;
  /** Raw file bytes or base64 (`type: "file"`/document parts). */
  data?: string | Buffer;
  /** File name for document/file parts. */
  name?: string;
  /** File name (alias used by some file parts). */
  filename?: string;
  /** Tool-call identifier (`type: "tool-call"`/`"tool-result"`). */
  toolCallId?: string;
  /** Tool name (`type: "tool-call"`/`"tool-result"`). */
  toolName?: string;
  /** Tool-call arguments (`type: "tool-call"`). */
  args?: Record<string, unknown>;
  /** Tool-result payload (`type: "tool-result"`). */
  result?: unknown;
  /** Whether a tool-result represents an error (`type: "tool-result"`). */
  isError?: boolean;
  /**
   * Provider-specific per-block options (e.g. Anthropic cache_control).
   * Read as `item.providerOptions` when converting `MessageContent[]` to
   * `ModelMessage[]` in `MessageBuilder.ts`.
   */
  providerOptions?: Record<string, unknown>;
};

/**
 * Extended chat message for multimodal support (internal use)
 * Used during message processing and transformation
 */
export type MultimodalChatMessage = {
  /** Role of the message sender */
  role: "user" | "assistant" | "system";

  /** Content of the message - can be text or multimodal content array */
  content: string | MessageContent[];

  /** Provider-specific options (e.g. Anthropic cache_control) */
  providerOptions?: Record<string, unknown>;
};

/**
 * Multimodal message structure for provider adapters
 */
export type MultimodalMessage = {
  role: "user" | "assistant" | "system";
  content: Content[];
};

// ============================================
// PROVIDER-SPECIFIC TYPES
// ============================================

/**
 * Vision capability information for providers
 */
export type VisionCapability = {
  provider: string;
  supportedModels: string[];
  maxImageSize?: number; // in bytes
  supportedFormats: string[];
  maxImagesPerRequest?: number;
};

/**
 * Provider-specific image format requirements
 */
export type ProviderImageFormat = {
  provider: string;
  format: "data_uri" | "base64" | "inline_data" | "source";
  requiresPrefix?: boolean;
  mimeTypeField?: string;
  dataField?: string;
};

/**
 * Image processing result
 */
export type ProcessedImage = {
  data: string;
  mediaType: string;
  size: number;
  format: "data_uri" | "base64" | "inline_data" | "source";
};

/**
 * Provider-specific multimodal payload
 */
export type ProviderMultimodalPayload = {
  provider: string;
  model: string;
  messages?: MultimodalMessage[];
  contents?: unknown[]; // Google AI format
  [key: string]: unknown; // Allow provider-specific fields
};

// ============================================
// TYPE GUARDS
// ============================================

/**
 * Type guard to check if content is TextContent
 */
export function isTextContent(content: Content): content is TextContent {
  return content.type === "text";
}

/**
 * Type guard to check if content is ImageContent
 */
export function isImageContent(content: Content): content is ImageContent {
  return content.type === "image";
}

/**
 * Type guard to check if content is CSVContent
 */
export function isCSVContent(content: Content): content is CSVContent {
  return content.type === "csv";
}

/**
 * Type guard to check if content is PDFContent
 */
export function isPDFContent(content: Content): content is PDFContent {
  return content.type === "pdf";
}

/**
 * Type guard to check if content is AudioContent
 */
export function isAudioContent(content: Content): content is AudioContent {
  return content.type === "audio";
}

/**
 * Type guard to check if content is VideoContent
 */
export function isVideoContent(content: Content): content is VideoContent {
  return content.type === "video";
}

/**
 * Type guard to check if input contains multimodal content
 * Now includes audio and video detection
 */
/**
 * Type guard to validate if an object matches the DirectorSegment shape.
 * Checks for required prompt (string) and image (Buffer, string, or ImageWithAltText).
 */
function isDirectorSegment(segment: unknown): segment is DirectorSegment {
  if (!segment || typeof segment !== "object") {
    return false;
  }

  const maybeSegment = segment as DirectorSegment;

  // Check for required prompt field
  if (typeof maybeSegment.prompt !== "string" || !maybeSegment.prompt) {
    return false;
  }

  // Check for required image field
  const { image } = maybeSegment;
  if (!image) {
    return false;
  }

  // Validate image type: Buffer, string (URL/path), or ImageWithAltText
  if (Buffer.isBuffer(image)) {
    return true;
  }

  if (typeof image === "string") {
    return true;
  }

  // Check for ImageWithAltText structure
  if (typeof image === "object" && "data" in image) {
    const imgData = (image as ImageWithAltText).data;
    return Buffer.isBuffer(imgData) || typeof imgData === "string";
  }

  return false;
}

export function isMultimodalInput(input: unknown): input is MultimodalInput {
  if (typeof input !== "object" || input === null) {
    return false;
  }
  const m = input as MultimodalInput;
  // Each field must be a NON-EMPTY ARRAY. Checking `.length` alone is unsafe:
  // a string value (e.g. `{ images: "oops" }`) has a truthy `.length`, so the
  // old guard would claim a malformed input is multimodal and then crash
  // downstream when the field is iterated as an array.
  const hasItems = (v: unknown): boolean => Array.isArray(v) && v.length > 0;
  return !!(
    hasItems(m.images) ||
    hasItems(m.csvFiles) ||
    hasItems(m.pdfFiles) ||
    hasItems(m.files) ||
    hasItems(m.content) ||
    hasItems(m.audioFiles) ||
    hasItems(m.videoFiles) ||
    (Array.isArray(m.segments) &&
      m.segments.length > 0 &&
      m.segments.every(isDirectorSegment))
  );
}

/**
 * Type guard to check if message content is multimodal (array)
 */
export function isMultimodalMessageContent(
  content: string | MessageContent[],
): content is MessageContent[] {
  return Array.isArray(content);
}

// =============================================================================
// DIRECTOR PIPELINE (from adapters/video/directorPipeline.ts)
// =============================================================================

/** Result of a single director-mode clip generation. */
export type ClipResult = { buffer: Buffer; processingTime: number };

/** Completion status for ordered circuit-breaker tracking. */
export type ClipCompletion =
  | { status: "pending" }
  | { status: "success"; result: ClipResult }
  | { status: "failure"; error: Error };

/** State shared across clip-generation tasks for circuit-breaker logic. */
export type ClipGenState = {
  consecutiveFailures: number;
  circuitOpen: boolean;
  results: Array<ClipResult | null>;
  completions: ClipCompletion[];
  nextExpectedIndex: number;
};

/** Result of a single director-mode transition generation. */
export type TransitionResult = {
  buffer: Buffer | null;
  fromSegment: number;
  toSegment: number;
  duration: number;
  processingTime: number;
};

// =============================================================================
// VERTEX VIDEO (from adapters/video/vertexVideoHandler.ts)
// =============================================================================

/** Polling result envelope returned by Vertex Veo long-running operations. */
export type VertexOperationResult = {
  done?: boolean;
  response?: {
    videos?: Array<{
      bytesBase64Encoded?: string;
      gcsUri?: string;
    }>;
  };
  error?: {
    message?: string;
  };
};

// =============================================================================
// IMAGE COMPRESSOR (from utils/imageCompressor.ts)
// =============================================================================

/** Output format accepted by the image compressor. */
export type SupportedFormat = "jpeg" | "png" | "webp";

/** Options consumed by compressImage(). */
export type CompressionOptions = {
  provider: import("./providers.js").ProviderName;
  quality?: number;
  maxDimension?: number;
  format?: SupportedFormat;
};

/** Result of compressImage() with metadata. */
export type CompressionResult = {
  buffer: Buffer;
  originalSize: number;
  compressedSize: number;
  compressionRatio: number;
  metadata: {
    width: number;
    height: number;
    format: string;
  };
};
