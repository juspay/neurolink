import { constants as fsConstants, existsSync, statSync } from "fs";
import { open as openAsync, stat as statAsync } from "fs/promises";
import type { FileHandle } from "fs/promises";
import pLimit from "p-limit";
import { endsWithToolResult } from "./parameterValidation.js";
import {
  downloadAttachment,
  getAttachmentPolicy,
  readAttachmentFile,
  resolveAttachmentPath,
  resolveAttachmentPolicy,
} from "./attachmentPolicy.js";
import {
  MultimodalLogger,
  ProviderImageAdapter,
} from "../adapters/providerImageAdapter.js";
import {
  CONVERSATION_INSTRUCTIONS,
  STRUCTURED_OUTPUT_INSTRUCTIONS,
} from "../config/conversationMemory.js";
import { getAvailableInputTokens } from "../constants/contextWindows.js";
import { PDF_LIMITS } from "../core/constants.js";
import {
  enforceAggregateFileBudget,
  FILE_READ_BUDGET_PERCENT,
} from "../context/fileTokenBudget.js";
import { currentFileOwner, runWithFileOwner } from "../files/fileOwner.js";
import type { FileReferenceRegistry } from "../files/fileReferenceRegistry.js";
import {
  isCSVContent,
  isTextContent,
  SIZE_TIER_THRESHOLDS,
} from "../types/index.js";
import type {
  AttachmentPolicy,
  FileOwner,
  ChatMessage,
  Content,
  CSVContent,
  ExifOrientationProbe,
  FileInput,
  FileWithMetadata,
  GenerateOptions,
  ImageWithAltText,
  MessageContent,
  MultimodalChatMessage,
  StreamOptions,
  TextContent,
  TextGenerationOptions,
  VisionImageOutputFormat,
} from "../types/index.js";
import { tracers, ATTR, withSpan } from "../telemetry/index.js";
import {
  EXIF_PROBE_PREFIX_BYTES,
  mayCarryExifOrientation,
  needsVisionTranscode,
  normalizeImageOrientation,
  probeExifOrientation,
  toVisionCompatibleImage,
} from "../adapters/imageFormatSupport.js";
import {
  extensionsForModality,
  FILE_TYPE_REGISTRY,
  lookupByExtension,
} from "../processors/config/fileTypeRegistry.js";
import { ErrorFactory, NeuroLinkError, withTimeout } from "./errorHandling.js";
import { FileDetector } from "./fileDetector.js";
import { detectIsoBmffImageMimeType } from "./isoBmff.js";
import {
  needsAudioTranscode,
  supportsNativeAudio,
  toProviderCompatibleAudio,
} from "../adapters/audioFormatSupport.js";
import { supportsNativeVideo } from "../adapters/videoFormatSupport.js";
import { getImageCache } from "./imageCache.js";
import { ImageProcessor, imageUtils } from "./imageProcessor.js";
import { SIZE_LIMITS_BYTES } from "../processors/config/sizeLimits.js";
import { logger } from "./logger.js";
import { looksLikeSvgMarkup } from "./markupSniff.js";
import { redactUrlForError } from "./logSanitize.js";
import { PDFImageConverter, PDFProcessor } from "./pdfProcessor.js";
import { urlDownloadRateLimiter } from "./rateLimiter.js";
import { estimateTokens } from "./tokenEstimation.js";
import { extractIsErrorTextFromContent } from "./toolResultStatus.js";
import { isRepairPlaceholder } from "../context/toolPairRepair.js";
import type {
  AssistantModelMessage,
  ModelMessage,
  SystemModelMessage,
  ToolModelMessage,
  UserModelMessage,
  FilePart,
  ImagePart,
  TextPart,
  ToolCallPart,
  ToolHistoryRow,
  ToolReplayMode,
  ToolReplayOutcome,
  ToolReplayStep,
  ToolResultPart,
  MultimodalAudioEntry,
  MultimodalPdfEntry,
} from "../types/index.js";

// ---------------------------------------------------------------------------
// SDK-7: Lightweight file-type inference helpers for budget estimation
// These avoid calling the full FileDetector pipeline — they only need to
// classify files into broad categories (video, audio, image, etc.) so
// estimatePostProcessingTokens() can use type-aware estimates.
// ---------------------------------------------------------------------------

/**
 * Extension → file type for budget estimation.
 *
 * Derived from the canonical registry rather than hand-listed: this was a
 * fourth copy of the same knowledge, and it disagreed with the detector it is
 * supposed to predict — it had no entry for .mpg/.mpeg/.3gp/.aiff and so on, so
 * estimatePostProcessingTokens() silently fell back to a generic estimate for
 * exactly the large media files whose estimate matters most.
 */
const EXTENSION_TYPE_MAP: Record<string, string> = Object.fromEntries(
  FILE_TYPE_REGISTRY.flatMap((entry) =>
    entry.extensions.map((ext) => [ext.slice(1), entry.fileType] as const),
  ),
);

/**
 * MIME type → routing type, derived from the same registry as
 * {@link EXTENSION_TYPE_MAP} so the two can never disagree about a format.
 */
const MIMETYPE_TYPE_MAP: Record<string, string> = Object.fromEntries(
  FILE_TYPE_REGISTRY.flatMap((entry) =>
    entry.mimeTypes.map(
      (mime) => [mime.toLowerCase(), entry.fileType] as const,
    ),
  ),
);

/**
 * Infer file type from extension in a file path or URL.
 * Returns undefined if no extension or unrecognized.
 */
function inferFileTypeFromExtension(filePath: string): string | undefined {
  // Strip query string / fragment for URLs
  const cleaned = filePath.split("?")[0].split("#")[0];
  const lastDot = cleaned.lastIndexOf(".");
  if (lastDot === -1) {
    return undefined;
  }
  const ext = cleaned.slice(lastDot + 1).toLowerCase();
  return EXTENSION_TYPE_MAP[ext];
}

/**
 * Infer file type from the first few magic bytes of a Buffer.
 * Only checks the most common binary types — text types default to undefined.
 */
function inferFileTypeFromBuffer(buf: Buffer): string | undefined {
  if (buf.length < 4) {
    return undefined;
  }

  // SVG is markup and has no magic number, so every signature check below
  // misses it and a raw SVG Buffer classified as `undefined` — which meant the
  // lazy path, which previews markup away. Checked first because the sniff is
  // a cheap look at the head and cannot collide with a binary signature.
  //
  // Deliberately a substring scan over the head rather than a prolog-stripping
  // regex: the obvious pattern for skipping comments and a DOCTYPE is two
  // nested quantifiers, which is a ReDoS waiting to happen inside what is
  // supposed to be a cheap type check. Over-matching is harmless here — the
  // only consequence of a false positive is that a file is processed eagerly.
  if (buf.subarray(0, 1024).toString("latin1").includes("<svg")) {
    return "svg";
  }

  // PNG
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "image";
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image";
  }
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return "image";
  }
  // WebP (RIFF + WEBP)
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image";
  }
  // PDF
  if (
    buf[0] === 0x25 &&
    buf[1] === 0x50 &&
    buf[2] === 0x44 &&
    buf[3] === 0x46
  ) {
    return "pdf";
  }
  // MP4/MOV (ftyp at offset 4)
  if (
    buf.length >= 8 &&
    buf[4] === 0x66 &&
    buf[5] === 0x74 &&
    buf[6] === 0x79 &&
    buf[7] === 0x70
  ) {
    return "video";
  }
  // MKV/WebM (EBML)
  if (
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return "video";
  }
  // AVI (RIFF + AVI)
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x41 &&
    buf[9] === 0x56 &&
    buf[10] === 0x49 &&
    buf[11] === 0x20
  ) {
    return "video";
  }
  // WAV (RIFF + WAVE)
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x41 &&
    buf[10] === 0x56 &&
    buf[11] === 0x45
  ) {
    return "audio";
  }
  // MP3 (ID3 tag)
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    return "audio";
  }
  // FLAC
  if (
    buf[0] === 0x66 &&
    buf[1] === 0x4c &&
    buf[2] === 0x61 &&
    buf[3] === 0x43
  ) {
    return "audio";
  }
  // OGG
  if (
    buf[0] === 0x4f &&
    buf[1] === 0x67 &&
    buf[2] === 0x67 &&
    buf[3] === 0x53
  ) {
    return "audio";
  }
  // ZIP (also .xlsx, .docx, .pptx — but without extension we default to archive)
  if (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04
  ) {
    return "archive";
  }
  // GZIP
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    return "archive";
  }
  // RAR
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x61 &&
    buf[2] === 0x72 &&
    buf[3] === 0x21
  ) {
    return "archive";
  }

  return undefined;
}

/**
 * Type guard to check if an image input has alt text
 */
function isImageWithAltText(
  image: Buffer | string | ImageWithAltText,
): image is ImageWithAltText {
  return (
    typeof image === "object" && !Buffer.isBuffer(image) && "data" in image
  );
}

/**
 * Extract image data from an image input (handles both simple and alt text formats)
 */
function extractImageData(
  image: Buffer | string | ImageWithAltText,
): Buffer | string {
  if (isImageWithAltText(image)) {
    return image.data;
  }
  return image;
}

/**
 * Extract alt text from an image input if available
 */
function extractAltText(
  image: Buffer | string | ImageWithAltText,
): string | undefined {
  if (isImageWithAltText(image)) {
    return image.altText;
  }
  return undefined;
}

/**
 * Type guard for validating message roles
 */
function isValidRole(role: unknown): role is "user" | "assistant" | "system" {
  return (
    typeof role === "string" &&
    (role === "user" || role === "assistant" || role === "system")
  );
}

/**
 * Type guard for validating content items
 */
function isValidContentItem(
  item: unknown,
): item is
  | { type: "text"; text: string }
  | { type: "image"; image: string; mediaType?: string }
  | { type: "file"; data: Buffer; mediaType: string } {
  if (!item || typeof item !== "object") {
    return false;
  }

  const contentItem = item as Record<string, unknown>;

  if (contentItem.type === "text") {
    return typeof contentItem.text === "string";
  }

  if (contentItem.type === "image") {
    return (
      typeof contentItem.image === "string" &&
      (contentItem.mimeType === undefined ||
        typeof contentItem.mimeType === "string")
    );
  }

  if (contentItem.type === "file") {
    return (
      Buffer.isBuffer(contentItem.data) &&
      typeof contentItem.mimeType === "string"
    );
  }

  return false;
}

/**
 * Safely convert content item to AI SDK content format
 */
function convertContentItem(
  item: unknown,
):
  | TextPart
  | ImagePart
  | { type: "file"; data: Buffer; mediaType: string }
  | null {
  if (!isValidContentItem(item)) {
    return null;
  }

  const contentItem = item as {
    type: string;
    text?: string;
    image?: string;
    data?: Buffer;
    mimeType?: string;
  };

  if (contentItem.type === "text" && typeof contentItem.text === "string") {
    return { type: "text", text: contentItem.text } satisfies TextPart;
  }

  if (contentItem.type === "image" && typeof contentItem.image === "string") {
    return {
      type: "image",
      image: contentItem.image,
      ...(contentItem.mimeType && { mediaType: contentItem.mimeType }),
    } satisfies ImagePart;
  }

  if (
    contentItem.type === "file" &&
    Buffer.isBuffer(contentItem.data) &&
    contentItem.mimeType
  ) {
    return {
      type: "file",
      data: contentItem.data,
      mediaType: contentItem.mimeType,
    };
  }

  return null;
}

/**
 * Type-safe conversion from MultimodalChatMessage[] to ModelMessage[]
 * Filters out invalid content and ensures strict ModelMessage contract compliance
 */
export function convertToModelMessages(
  messages: MultimodalChatMessage[],
): ModelMessage[] {
  return messages
    .map((msg): ModelMessage | null => {
      // Validate role
      if (!isValidRole(msg.role)) {
        logger.warn("Invalid message role found, skipping", { role: msg.role });
        return null;
      }

      // Handle string content
      if (typeof msg.content === "string") {
        // Create properly typed discriminated union messages
        if (msg.role === "system") {
          return {
            role: "system",
            content: msg.content,
          } satisfies SystemModelMessage;
        } else if (msg.role === "user") {
          return {
            role: "user",
            content: msg.content,
          } satisfies UserModelMessage;
        } else if (msg.role === "assistant") {
          return {
            role: "assistant",
            content: msg.content,
          } satisfies AssistantModelMessage;
        }
      }

      // Handle array content (multimodal) - only user messages support full multimodal content
      if (Array.isArray(msg.content)) {
        const validContent = msg.content
          .map(convertContentItem)
          .filter((item): item is NonNullable<typeof item> => item !== null);

        // If no valid content items, skip the message
        if (validContent.length === 0) {
          logger.warn(
            "No valid content items found in multimodal message, skipping",
          );
          return null;
        }

        if (msg.role === "user") {
          // User messages support both text and image content
          return {
            role: "user",
            content: validContent,
          } satisfies UserModelMessage;
        } else if (msg.role === "assistant") {
          // Assistant messages only support text content, filter out images
          const textOnlyContent = validContent.filter(
            (item) => item.type === "text",
          );
          if (textOnlyContent.length === 0) {
            // No text content (e.g., only images/files) — skip message
            // to avoid sending empty content to providers like Claude
            return null;
          } else if (textOnlyContent.length === 1) {
            // Single text item, use string content
            return {
              role: "assistant",
              content: textOnlyContent[0].text,
            } satisfies AssistantModelMessage;
          } else {
            // Multiple text items, concatenate them
            const combinedText = textOnlyContent
              .map((item) => item.text)
              .join(" ");
            return {
              role: "assistant",
              content: combinedText,
            } satisfies AssistantModelMessage;
          }
        } else {
          // System messages cannot have multimodal content, convert to text
          const textContent =
            validContent.find((item) => item.type === "text")?.text || "";
          return {
            role: "system",
            content: textContent,
          } satisfies SystemModelMessage;
        }
      }

      // Invalid content type
      logger.warn("Invalid message content type found, skipping", {
        contentType: typeof msg.content,
      });
      return null;
    })
    .filter((msg): msg is ModelMessage => msg !== null);
}

/**
 * Convert ChatMessage to ModelMessage for AI SDK compatibility
 */
function toModelMessage(message: ChatMessage): ModelMessage | null {
  // Only include messages with roles supported by AI SDK
  if (
    message.role === "user" ||
    message.role === "assistant" ||
    message.role === "system"
  ) {
    if (message.content.trim() === "") {
      return null;
    }
    return {
      role: message.role,
      content: message.content,
    };
  }
  return null; // tool_call / tool_result rows are replayed by createToolStepReplay
}

const isToolRow = (row: ToolHistoryRow): boolean =>
  row.role === "tool_call" || row.role === "tool_result";

const DEFAULT_TOOL_REPLAY_MODE: ToolReplayMode = "marker";

/**
 * Resolve the replay mode for a request: the per-request option, else the
 * default. The instance-level `conversationMemory.replayToolSteps` is folded
 * into the option by BaseProvider before the builder runs.
 */
export const resolveToolReplayMode = (
  options: { replayToolSteps?: ToolReplayMode } | undefined,
): ToolReplayMode => options?.replayToolSteps ?? DEFAULT_TOOL_REPLAY_MODE;

/**
 * Put a tool batch after the user turn it belongs to.
 *
 * The in-memory memory backend appends `tool_call` / `tool_result` rows the
 * moment a step finishes, but the turn's own user and assistant rows only
 * when the turn ends — so a streamed or generated tool turn is stored as
 * `tool_call, tool_result, user, assistant`. The Redis backend buffers the
 * rows and writes `user, tool_call, tool_result, assistant`. Replayed as
 * stored, the in-memory order would put the assistant's tool call BEFORE
 * the question that prompted it (and, at the start of a session, before any
 * user turn at all — which Anthropic rejects).
 *
 * The tell is unambiguous: a batch that was written before its user row is
 * immediately followed by a `user` row and is NOT immediately preceded by
 * one. A batch in the Redis order always follows its user row (or the
 * previous step of the same turn). An interrupted Redis turn —
 * `user, tool_call, tool_result, user` — is preceded by a user row and is
 * left where it is.
 */
/**
 * A row that is the user's own turn — not a summary the memory layer emits
 * under the user role, nor a pinned skill activation. Only a genuine user turn
 * can be the question a tool batch answered.
 */
const isGenuineUserTurn = (row: ToolHistoryRow | undefined): boolean =>
  row?.role === "user" &&
  row.metadata?.isSummary !== true &&
  row.metadata?.isSkill !== true;

const normalizeToolRowOrder = <TRow extends ToolHistoryRow>(
  rows: ReadonlyArray<TRow>,
): TRow[] => {
  const out: TRow[] = [];
  let i = 0;
  while (i < rows.length) {
    if (!isToolRow(rows[i])) {
      out.push(rows[i]);
      i++;
      continue;
    }
    let j = i;
    while (j < rows.length && isToolRow(rows[j])) {
      j++;
    }
    const batch = rows.slice(i, j);
    const previous = out[out.length - 1];
    const next = rows[j];
    if (
      isGenuineUserTurn(next) &&
      !isGenuineUserTurn(previous) &&
      !batch.some((row) => row.metadata?.fromWire)
    ) {
      out.push(next, ...batch);
      i = j + 1;
      continue;
    }
    out.push(...batch);
    i = j;
  }
  return out;
};

/**
 * The id alphabet every provider accepts for a replayed tool-call id.
 * Anthropic enforces `^[a-zA-Z0-9_-]+$`; an OpenAI-compatible backend may
 * emit ids like `functions.x:0` that a later provider in the same session
 * would reject, so those are re-keyed to synthetic ids.
 */
const REPLAY_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

/**
 * Hands out tool-call ids for one replay of one history. Synthetic ids are
 * unique across the WHOLE history (a per-turn counter restarted at `hist_0_0`
 * on every turn, so two id-less turns replayed the same id twice and
 * Anthropic rejected the request), a recorded id is kept the first time it
 * is seen and re-keyed after that, and an id outside the accepted alphabet is
 * re-keyed too. Call and result always share the id they are given.
 */
const createReplayIdAllocator = (): ((
  recorded: string | undefined,
) => string) => {
  const seen = new Set<string>();
  let counter = 0;
  const fresh = (): string => {
    let id = `hist_${counter++}`;
    while (seen.has(id)) {
      id = `hist_${counter++}`;
    }
    seen.add(id);
    return id;
  };
  return (recorded) => {
    if (recorded && REPLAY_ID_PATTERN.test(recorded) && !seen.has(recorded)) {
      seen.add(recorded);
      return recorded;
    }
    return fresh();
  };
};

/**
 * Classify a stored result. `result.success === false` / `result.error` is
 * what the stores write for a thrown or rejected call; an `isError: true`
 * payload in the content covers rows written before the stores learned to
 * flag those, and MCP failures a tool returned rather than threw.
 */
const resolveReplayOutcome = (
  result: ToolHistoryRow,
): { outcome: ToolReplayOutcome; error?: string } => {
  if (isRepairPlaceholder(result)) {
    return { outcome: "unknown" };
  }
  if (result.result?.success === false || result.result?.error) {
    return { outcome: "error", error: result.result?.error };
  }
  const isErrorText = extractIsErrorTextFromContent(result.content);
  if (isErrorText !== undefined) {
    return { outcome: "error", error: isErrorText };
  }
  return { outcome: "ok" };
};

/**
 * Group a run of tool rows into steps and pair every call with its result.
 *
 * A batch is a maximal run of `tool_call` rows followed by the `tool_result`
 * rows that answer them — a step with parallel calls is persisted as every
 * call, then every result, so adjacency is not pairing. Pairing is by
 * `toolCallId`; rows written before that field existed pair by position
 * within the batch. A batch whose rows carry `metadata.stepIndex` (the loops
 * record it; generate() persisted a whole turn as one batch) is then split
 * into one step per index, so sequential calls are not replayed as a
 * parallel one. Whatever is left unpaired — a call whose result never
 * arrived, or the reverse — is dropped: both Anthropic and OpenAI reject an
 * orphaned tool_use / tool_result with a 400. A call `repairToolPairs`
 * invented for an orphaned result is dropped too: the model never made it.
 */
const pairToolSteps = (
  rows: ReadonlyArray<ToolHistoryRow>,
  allocateId: (recorded: string | undefined) => string,
): ToolReplayStep[][] => {
  const steps: ToolReplayStep[][] = [];
  let calls: ToolHistoryRow[] = [];
  let results: ToolHistoryRow[] = [];
  const flush = (): void => {
    if (calls.length === 0 && results.length === 0) {
      return;
    }
    const paired: Array<{ step: ToolReplayStep; stepIndex?: number }> = [];
    // Each result pairs at most once: a duplicated toolCallId, or a batch
    // that mixes rows with and without ids, must never replay the same
    // result twice — Anthropic rejects duplicate tool_result blocks.
    const used = new Set<ToolHistoryRow>();
    const unmatchedResults = results.filter((r) => !r.toolCallId);
    for (const call of calls) {
      const result = call.toolCallId
        ? results.find((r) => !used.has(r) && r.toolCallId === call.toolCallId)
        : unmatchedResults.shift();
      if (!result) {
        continue;
      }
      used.add(result);
      if (isRepairPlaceholder(call)) {
        continue;
      }
      // An empty result off the wire is what the caller sent; an empty stored
      // one means the output was not kept.
      const output =
        typeof result.content === "string" &&
        (result.content.length > 0 || result.metadata?.fromWire)
          ? result.content
          : "(no output)";
      const { outcome, error } = resolveReplayOutcome(result);
      // A failed step's output is often `null` — the error lives only in
      // `result.error` — so the model saw "null" and could not tell why the
      // call failed, or that it had. Carry the error text into the output.
      // What a caller sent stays as it is.
      const replayedOutput =
        !result.metadata?.fromWire &&
        outcome === "error" &&
        error &&
        !output.includes(error)
          ? output === "null" || output === "(no output)"
            ? JSON.stringify({ error })
            : `${output}\n[error: ${error}]`
          : output;
      paired.push({
        step: {
          callId: allocateId(call.toolCallId),
          toolName: call.tool ?? result.tool ?? "unknown",
          args: call.args ?? {},
          ...(call.metadata?.rawArguments !== undefined
            ? { rawArguments: call.metadata.rawArguments }
            : {}),
          output: replayedOutput,
          outcome,
        },
        stepIndex: call.metadata?.stepIndex,
      });
    }
    if (paired.length > 0) {
      // Split by recorded step; pairs without one form a single step.
      const byStep = new Map<number | undefined, ToolReplayStep[]>();
      for (const entry of paired) {
        const key =
          typeof entry.stepIndex === "number" ? entry.stepIndex : undefined;
        const bucket = byStep.get(key);
        if (bucket) {
          bucket.push(entry.step);
        } else {
          byStep.set(key, [entry.step]);
        }
      }
      const ordered = [...byStep.entries()].sort(([a], [b]) => {
        if (a === undefined) {
          return b === undefined ? 0 : -1;
        }
        return b === undefined ? 1 : a - b;
      });
      for (const [, group] of ordered) {
        steps.push(group);
      }
    }
    calls = [];
    results = [];
  };
  for (const row of rows) {
    if (row.role === "tool_call") {
      // A call after results closes the previous step.
      if (results.length > 0) {
        flush();
      }
      calls.push(row);
    } else if (row.role === "tool_result") {
      results.push(row);
    }
  }
  flush();
  return steps;
};

/**
 * The compact text form of one replayed tool call. `→ unknown` is what a
 * call whose result was lost to compaction gets: never `ok`, since nothing
 * says it succeeded.
 */
const toolStepMarker = (step: ToolReplayStep): string =>
  `[called ${step.toolName} → ${step.outcome}]`;

/**
 * Text of an assistant turn whose tool steps are replayed as markers: the
 * marker lines, then the turn's own text.
 */
const prependMarkers = (markers: string, text: string): string =>
  text.length > 0 ? `${markers}\n${text}` : markers;

/**
 * A message the legacy `MultimodalChatMessage[]` shape can carry: not a tool
 * turn, and not an assistant turn made of tool-call parts. Both come only from
 * `"full"` replay, which that shape cannot express.
 */
const isMultimodalChatMessage = (
  message: MultimodalChatMessage | ModelMessage,
): message is MultimodalChatMessage =>
  message.role !== "tool" &&
  !(
    Array.isArray(message.content) &&
    message.content.some(
      (part) => (part as { type?: string }).type === "tool-call",
    )
  );

/**
 * Full replay of one step: an assistant turn of tool-call parts followed by a
 * tool turn of tool-result parts, in the shape every native converter already
 * round-trips mid-turn.
 */
const toolStepMessages = (step: ToolReplayStep[]): ModelMessage[] => {
  const callParts: ToolCallPart[] = step.map((s) => ({
    type: "tool-call",
    toolCallId: s.callId,
    toolName: s.toolName,
    input: s.args,
    ...(s.rawArguments !== undefined ? { rawArguments: s.rawArguments } : {}),
  }));
  const resultParts: ToolResultPart[] = step.map((s) => ({
    type: "tool-result",
    toolCallId: s.callId,
    toolName: s.toolName,
    output: s.output,
  }));
  const assistant: AssistantModelMessage = {
    role: "assistant",
    content: callParts,
  };
  const tool: ToolModelMessage = { role: "tool", content: resultParts };
  return [assistant, tool];
};

/**
 * Replay a session's tool rows into the prompt while the caller converts the
 * regular rows its own way.
 *
 * Usage: normalise the history with `rows()`, then for each row call
 * `consume(row)`; a `true` return means the row was a tool row and is now
 * held. Before converting a non-tool row (and once after the last row) call
 * `flush(messages, nextRole)`, which appends whatever the held tool rows
 * amount to under `mode`:
 *
 * - `"full"`: paired tool-call / tool-result turns, one pair per step.
 * - `"marker"`: markers are folded into the assistant text — returned for
 *   the caller to prepend when the next row is the assistant that answered
 *   after those tools; otherwise appended to the assistant turn just
 *   emitted, or emitted as a marker-only assistant turn when there is none.
 * - `"off"`: dropped.
 *
 * The caller owns the conversion of regular rows so that the text and the
 * multimodal builders keep their own (different) handling of them.
 */
export const createToolStepReplay = (
  mode: ToolReplayMode,
): {
  rows: <TRow extends ToolHistoryRow>(rows: ReadonlyArray<TRow>) => TRow[];
  consume: (row: ToolHistoryRow) => boolean;
  /**
   * Append the held steps to `messages`. Returns marker text the caller must
   * prepend to the assistant row it is about to convert, or undefined.
   */
  flush: (
    messages: Array<ModelMessage | MultimodalChatMessage>,
    nextRole: string | undefined,
  ) => string | undefined;
} => {
  let held: ToolHistoryRow[] = [];
  // One allocator per replay: ids must be unique across the whole history,
  // not merely within one flush.
  const allocateId = createReplayIdAllocator();
  return {
    rows: (rows) => (mode === "off" ? [...rows] : normalizeToolRowOrder(rows)),
    consume: (row) => {
      if (!isToolRow(row)) {
        return false;
      }
      if (mode !== "off") {
        held.push(row);
      }
      return true;
    },
    flush: (messages, nextRole) => {
      if (held.length === 0) {
        return undefined;
      }
      const steps = pairToolSteps(held, allocateId);
      held = [];
      if (steps.length === 0) {
        return undefined;
      }
      if (mode === "full") {
        for (const step of steps) {
          messages.push(...toolStepMessages(step));
        }
        return undefined;
      }
      const markers = steps.flat().map(toolStepMarker);
      if (nextRole === "assistant") {
        return markers.join("\n");
      }
      const last = messages[messages.length - 1];
      if (
        last &&
        last.role === "assistant" &&
        typeof last.content === "string"
      ) {
        last.content = `${last.content}\n${markers.join("\n")}`;
        return undefined;
      }
      messages.push({ role: "assistant", content: markers.join("\n") });
      return undefined;
    },
  };
};

/**
 * Format CSV metadata for LLM consumption
 */
function formatCSVMetadata(metadata: {
  rowCount?: number;
  columnCount?: number;
  columnNames?: string[];
  hasEmptyColumns?: boolean;
}): string {
  const parts: string[] = [];

  if (metadata.rowCount !== undefined) {
    parts.push(`${metadata.rowCount} data rows`);
  }

  if (metadata.columnCount !== undefined) {
    parts.push(`${metadata.columnCount} columns`);
  }

  if (metadata.columnNames && metadata.columnNames.length > 0) {
    const columns = metadata.columnNames.join(", ");
    parts.push(`Columns: [${columns}]`);
  }

  if (metadata.hasEmptyColumns) {
    parts.push(`⚠️ Contains empty column names`);
  }

  return parts.length > 0 ? `**Metadata**: ${parts.join(" | ")}` : "";
}

/**
 * Check if structured output mode should be enabled
 * Structured output is used when a schema is provided with json/structured format
 */
function shouldUseStructuredOutput(options: {
  schema?: unknown;
  output?: { format?: string };
}): boolean {
  return (
    !!options.schema &&
    (options.output?.format === "json" ||
      options.output?.format === "structured")
  );
}

/**
 * Log structural metadata about a composed message array without logging content.
 * Only logs a compact summary (role counts, total chars, estimated tokens).
 * Per-message breakdown is intentionally omitted to avoid log noise
 * (~600 lines per retry cascade with many messages).
 */
function logMessageComposition(
  messages: Array<{ role: string; content: unknown }>,
  requestId?: string,
): void {
  if (!logger.shouldLog("debug")) {
    return;
  }

  const roles: Record<string, number> = {};
  let totalChars = 0;

  for (const msg of messages) {
    const chars = typeof msg.content === "string" ? msg.content.length : 0;
    roles[msg.role] = (roles[msg.role] || 0) + 1;
    totalChars += chars;
  }

  logger.debug("[MessageBuilder] Composed", {
    requestId,
    totalMessages: messages.length,
    roles,
    totalChars,
    estimatedTokens: Math.ceil(totalChars / 4),
  });
}

/**
 * Build a properly formatted message array for AI providers
 * Combines system prompt, conversation history, and current user prompt
 * Supports both TextGenerationOptions and StreamOptions
 * Enhanced with CSV file processing support
 */
export async function buildMessagesArray(
  options: TextGenerationOptions | StreamOptions,
): Promise<ModelMessage[]> {
  const messages: ModelMessage[] = [];

  // Check if conversation history exists
  const hasConversationHistory =
    options.conversationMessages && options.conversationMessages.length > 0;

  // Build enhanced system prompt
  let systemPrompt = options.systemPrompt?.trim() || "";

  // Add conversation-aware instructions when history exists
  if (hasConversationHistory) {
    systemPrompt = `${systemPrompt.trim()}${CONVERSATION_INSTRUCTIONS}`;
  }

  // Add structured output instructions when schema is provided with json/structured format
  if (shouldUseStructuredOutput(options)) {
    systemPrompt = `${systemPrompt.trim()}${STRUCTURED_OUTPUT_INSTRUCTIONS}`;
  }

  // Add system message if we have one
  if (systemPrompt.trim()) {
    messages.push({
      role: "system",
      content: systemPrompt.trim(),
      providerOptions: {
        anthropic: { cacheControl: { type: "ephemeral" } },
      },
    });
  }

  // Add conversation history if available. Regular rows convert one-to-one;
  // tool_call / tool_result rows are replayed per `replayToolSteps`.
  if (hasConversationHistory && options.conversationMessages) {
    const replay = createToolStepReplay(resolveToolReplayMode(options));
    for (const chatMessage of replay.rows(options.conversationMessages)) {
      if (replay.consume(chatMessage)) {
        continue;
      }
      const markers = replay.flush(messages, chatMessage.role);
      const coreMessage = toModelMessage(chatMessage);
      if (coreMessage) {
        if (markers && coreMessage.role === "assistant") {
          coreMessage.content = prependMarkers(
            markers,
            coreMessage.content as string,
          );
        }
        messages.push(coreMessage);
      } else if (markers) {
        messages.push({ role: "assistant", content: markers });
      }
    }
    replay.flush(messages, undefined);
  }

  // Add current user prompt (required)
  // Handle both TextGenerationOptions (prompt field) and StreamOptions (input.text field)
  let currentPrompt: string | undefined;

  if ("prompt" in options && options.prompt) {
    currentPrompt = options.prompt;
  } else if ("input" in options && options.input?.text) {
    currentPrompt = options.input.text;
  }

  if (currentPrompt?.trim()) {
    messages.push({
      role: "user",
      content: currentPrompt.trim(),
    });
  }

  const reqId = (options.context as Record<string, unknown> | undefined)
    ?.requestId as string | undefined;
  logMessageComposition(messages, reqId);
  return messages;
}

/**
 * Enforce aggregate file budget, excluding files that would exceed the context window.
 * Mutates options.input.files and options.input.text as needed.
 */
function enforceFileBudget(
  options: GenerateOptions,
  provider: string,
  model: string,
): void {
  options.input ??= {};
  if (!options.input.files || options.input.files.length === 0) {
    return;
  }

  const availableTokens = getAvailableInputTokens(provider, model);
  const budgetFiles = options.input.files.map((file, idx) => {
    let sizeBytes: number;
    let fileType: string | undefined;

    if (Buffer.isBuffer(file)) {
      sizeBytes = file.length;
      fileType = inferFileTypeFromBuffer(file);
    } else if (typeof file === "string") {
      if (existsSync(file)) {
        try {
          sizeBytes = statSync(file).size;
        } catch {
          sizeBytes = 0;
        }
      } else {
        sizeBytes = file.length;
      }
      fileType = inferFileTypeFromExtension(file);
    } else {
      sizeBytes = 0;
    }

    return {
      name: typeof file === "string" ? file : `file-${idx}`,
      sizeBytes,
      fileType,
      originalIndex: idx,
    };
  });

  const budgetResult = enforceAggregateFileBudget(
    budgetFiles.map((f) => ({
      name: f.name,
      sizeBytes: f.sizeBytes,
      fileType: f.fileType,
    })),
    availableTokens,
  );

  if (budgetResult.excluded.length > 0) {
    const includedIndices = new Set(
      budgetResult.included.map((f) => {
        return budgetFiles.findIndex((bf) => bf.name === f.name);
      }),
    );
    options.input.files = options.input.files.filter((_file, idx) => {
      return includedIndices.has(idx);
    });
    options.input.text =
      (options.input.text || "") + "\n\n" + budgetResult.notices.join("\n");
    logger.warn(
      `[FileDetector] Aggregate file budget enforcement: excluded ${budgetResult.excluded.length} file(s)`,
    );
  }
}

/**
 * Per input, the file entries already folded into text and media.
 *
 * A WeakMap so a long-lived process cannot accumulate references to request
 * payloads: the record vanishes with the input object it is keyed on.
 */
const PREPROCESSED_FILES = new WeakMap<object, Set<unknown>>();

/**
 * Ceiling on reading one already-detected local file back off disk.
 *
 * Sized for the 100 MB this path admits from cold storage, not for the warm
 * page cache the read usually hits — detection has just read the same bytes.
 */
const FILE_READ_TIMEOUT_MS = 30_000;

/**
 * Ceiling for a local attachment read by path on the unified `files` path and
 * the lazy registry. Matches FileDetector's own 200 MB default, so a file the
 * detector would have accepted is not refused here; `attachments.maxBytes`
 * lowers it.
 */
const ATTACHED_FILE_READ_CAP_BYTES = 200 * 1024 * 1024;

/**
 * How many files may be detected and processed at once.
 *
 * A cap rather than unbounded `Promise.all`, and the cap is the point: this
 * path admits files up to 100 MB, so N files in flight means N decoded buffers
 * resident at once plus whatever each processor allocates on top. Turning a
 * sequential loop into an unbounded fan-out trades a latency problem for a
 * memory one, and on a large batch that is the worse of the two.
 *
 * Four is chosen to keep the worst case bounded rather than to saturate a
 * disk: the win here is overlapping I/O wait, which most of it is, and the
 * marginal gain past a handful of concurrent reads is small next to the
 * marginal cost in resident bytes.
 */
const FILE_PROCESSING_CONCURRENCY = 4;

/**
 * Read a file input's bytes, or null when they cannot be had.
 *
 * Asynchronous because this path admits files up to 100 MB: a synchronous read
 * of one blocks the event loop for every other in-flight request on the
 * process, which for a server handling concurrent generations is not a
 * micro-optimisation to trade away.
 *
 * A URL or data URI yields null rather than a fetch: those arrive already
 * materialised by the time detection runs, and re-fetching a remote URL here
 * would issue a second network request behind the caller's back.
 */
async function readFileInputBytes(
  file: FileInput,
  policy: AttachmentPolicy,
): Promise<Buffer | null> {
  try {
    if (isFileWithMetadata(file)) {
      return file.buffer;
    }
    if (Buffer.isBuffer(file)) {
      return file;
    }
    if (typeof file === "string") {
      // `readAttachmentFile` applies the instance's roots, opens the real path
      // O_NOFOLLOW|O_NONBLOCK (so a FIFO cannot park a worker inside the read
      // syscall — the hang a timeout alone can never reach), refuses anything
      // that is not a regular file, and drains under the size cap through the
      // same descriptor it stat'd. The timeout still bounds a slow or hung
      // mount, where control does return between chunks.
      const read = await withTimeout(
        readAttachmentFile(file, {
          policy,
          maxBytes: ATTACHED_FILE_READ_CAP_BYTES,
          label: "attached file",
        }),
        FILE_READ_TIMEOUT_MS,
      );
      return read.buffer;
    }
  } catch {
    // An unreadable file is not an error here: the metadata summary was
    // already appended, so the caller degrades to previous behaviour. This
    // covers the missing-file case that an `existsSync` pre-check used to
    // (without the TOCTOU gap between check and read) and the timeout above.
  }
  return null;
}

/**
 * Append a detected file result to options.input based on its type.
 * Handles CSV, SVG, image, PDF, video, audio, archive, xlsx, docx, pptx, text, and unknown types.
 */
async function appendDetectedFileResult(
  result: {
    type: string;
    content: string | Buffer;
    mimeType: string;
    metadata?: Record<string, unknown>;
    images?: Array<Buffer | string | ImageWithAltText>;
  },
  file: FileInput,
  options: GenerateOptions,
): Promise<void> {
  options.input ??= {};
  const filename = extractFilename(file);

  if (result.type === "csv") {
    const filePath = typeof file === "string" ? file : filename;
    let csvSection = `\n\n## CSV Data from "${filename}":\n`;
    if (result.metadata) {
      const metadataText = formatCSVMetadata(result.metadata);
      if (metadataText) {
        csvSection += metadataText + `\n\n`;
      }
    }
    // Put the actual CSV content BEFORE the tool instructions —
    // buildCSVToolInstructions references "the CSV data shown above" and
    // the trailing position keeps that reference accurate.
    csvSection += result.content;
    csvSection += buildCSVToolInstructions(filePath);
    options.input.text += csvSection;
    logger.info(`[FileDetector] ✅ CSV: ${filename}`);
  } else if (result.type === "svg") {
    const svgSection = `\n\n## SVG Content from "${filename}":\n\`\`\`xml\n${result.content}\n\`\`\`\n`;
    options.input.text += svgSection;
    logger.info(`[FileDetector] ✅ SVG (as text): ${filename}`);
  } else if (result.type === "image") {
    options.input.images = [...(options.input.images || []), result.content];
    logger.info(`[FileDetector] ✅ Image: ${result.mimeType}`);
  } else if (result.type === "pdf") {
    options.input.pdfFiles = [
      ...(options.input.pdfFiles || []),
      result.content,
    ];
    logger.info(`[FileDetector] ✅ PDF: ${filename}`);
  } else if (result.type === "video") {
    if (result.content) {
      options.input.text += `\n\n## Video File: "${filename}"\n${result.content}\n`;
    }
    if (result.images && result.images.length > 0) {
      options.input.images = [
        ...(options.input.images || []),
        ...result.images,
      ];
      logger.info(
        `[FileDetector] Added ${result.images.length} video keyframes as images`,
      );
    }
    // Carry the bytes forward alongside the summary and the frames, the same
    // way audio does. Whether the clip is sent is decided later, per provider:
    // one that can watch receives it, one that cannot still gets the keyframes
    // and is no worse off than before. This matters most where the frames are
    // absent — ffmpeg is optional, and without it the summary was everything
    // the model saw.
    const videoBytes = await readFileInputBytes(
      file,
      getAttachmentPolicy(options),
    );
    if (videoBytes) {
      options.input.nativeVideoFiles = [
        ...(options.input.nativeVideoFiles || []),
        {
          buffer: videoBytes,
          filename,
          mimeType: result.mimeType,
          ...(typeof result.metadata?.durationSec === "number"
            ? { durationSec: result.metadata.durationSec }
            : {}),
        },
      ];
    }
    logger.info(`[FileDetector] ✅ Video: ${filename}`);
  } else if (result.type === "audio") {
    if (result.content) {
      options.input.text += `\n\n## Audio File: "${filename}"\n${result.content}\n`;
    }
    // Carry the bytes forward as well as the summary. Whether they are used is
    // decided later, per provider: one that can listen receives the audio, one
    // that cannot still gets the summary above and is no worse off than before.
    const audioBytes = await readFileInputBytes(
      file,
      getAttachmentPolicy(options),
    );
    if (audioBytes) {
      options.input.nativeAudioFiles = [
        ...(options.input.nativeAudioFiles || []),
        { buffer: audioBytes, filename, mimeType: result.mimeType },
      ];
    }
    if (result.images && result.images.length > 0) {
      options.input.images = [
        ...(options.input.images || []),
        ...result.images,
      ];
      logger.info(`[FileDetector] Added audio cover art as image`);
    }
    logger.info(`[FileDetector] ✅ Audio: ${filename}`);
  } else if (result.type === "archive") {
    if (result.content) {
      options.input.text += `\n\n## Archive File: "${filename}"\n${result.content}\n`;
    }
    logger.info(`[FileDetector] ✅ Archive: ${filename}`);
  } else if (result.type === "xlsx") {
    if (result.content) {
      options.input.text += `\n\n## Spreadsheet: "${filename}"\n${result.content}\n`;
    }
    logger.info(`[FileDetector] ✅ Spreadsheet: ${filename}`);
  } else if (result.type === "docx") {
    if (result.content) {
      options.input.text += `\n\n## Document: "${filename}"\n${result.content}\n`;
    }
    logger.info(`[FileDetector] ✅ Document: ${filename}`);
  } else if (result.type === "pptx") {
    if (result.content) {
      options.input.text += `\n\n## Presentation: "${filename}"\n${result.content}\n`;
    }
    logger.info(`[FileDetector] ✅ Presentation: ${filename}`);
  } else if (result.type === "text") {
    if (result.content) {
      const langHint = getLanguageHint(result.mimeType, filename);
      const MAX_TEXT_FILE_CHARS = 200_000;
      let fileContent = result.content as string;
      let truncated = false;

      if (fileContent.length > MAX_TEXT_FILE_CHARS) {
        const headChars = Math.floor(MAX_TEXT_FILE_CHARS * 0.75);
        const tailChars = Math.floor(MAX_TEXT_FILE_CHARS * 0.25);
        const omittedChars = fileContent.length - headChars - tailChars;
        fileContent =
          fileContent.slice(0, headChars) +
          `\n\n... [${omittedChars.toLocaleString()} characters omitted — file truncated to fit context window] ...\n\n` +
          fileContent.slice(-tailChars);
        truncated = true;
      }

      const textSection = langHint
        ? `\n\n## File: "${filename}"\n\`\`\`${langHint}\n${fileContent}\n\`\`\`\n`
        : `\n\n## File: "${filename}"\n${fileContent}\n`;
      options.input.text += textSection;

      if (truncated) {
        logger.warn(
          `[FileDetector] Large text file "${filename}" truncated from ${(result.content as string).length.toLocaleString()} to ${MAX_TEXT_FILE_CHARS.toLocaleString()} chars`,
        );
      }
    }
    logger.info(`[FileDetector] ✅ Text: ${filename}`);
  } else if (result.type === "unknown") {
    if (result.content) {
      options.input.text += `\n\n## Attached File: "${filename}"\n${result.content}\n`;
    }
    logger.info(
      `[FileDetector] ⚠️ Unknown format (metadata extracted): ${filename}`,
    );
  }
}

/**
 * Fold the `audioFiles` / `videoFiles` aliases into the unified `files` array.
 *
 * #284 gave audio and video their own input fields, but neither has a
 * dedicated processor — both are meant to travel through the same
 * auto-detecting `files` pipeline that already understands "audio"/"video"
 * FileDetector results (see `appendDetectedFileResult`). The fold used to live
 * inline in `buildMultimodalMessagesArray`, which meant any path that bypassed
 * that builder never performed it and dropped the files silently: the model
 * received the prompt alone and answered as though nothing were attached
 * (#1259). GoogleVertex's native SDK path and `buildMultimodalOptions`
 * (Bedrock) are both such paths, so the fold has to be callable from them.
 *
 * The aliases are cleared once merged, which makes the call idempotent: a
 * provider override and the shared builder can both call this on the same
 * options object without attaching every file twice.
 *
 * Mutates in place, matching `processUnifiedFilesArray` below — downstream
 * stages all read `options.input.files`.
 */
export function mergeMediaFileAliases<TFile>(input: {
  // Generic in the `files` element type: callers' arrays also admit
  // FileWithMetadata, and narrowing to Buffer | string here would force an
  // assertion at every call site rather than fixing the type.
  files?: Array<TFile | Buffer | string>;
  audioFiles?: Array<Buffer | string>;
  videoFiles?: Array<Buffer | string>;
}): void {
  if (!input.audioFiles?.length && !input.videoFiles?.length) {
    return;
  }
  input.files = [
    ...(input.files ?? []),
    ...(input.audioFiles ?? []),
    ...(input.videoFiles ?? []),
  ];
  input.audioFiles = undefined;
  input.videoFiles = undefined;
}

/**
 * Process the unified files array with auto-detection.
 * Handles lazy file registration, full processing, and preview injection.
 *
 * Exported so providers that bypass BaseProvider.generate() (e.g.
 * GoogleVertex's native @google/genai path) can still preprocess
 * `input.files` — without this, mimetype-hint and text-file inputs
 * would silently never reach the model on those paths.
 */
/**
 * Record that one file entry has been folded into an input.
 *
 * Marked per entry as each completes, not per run: the loop throws on the
 * first file it cannot process (#273, fail loud), and the SDK's own retry path
 * re-invokes this function with the same input. Marking the whole run on entry
 * would make that retry a silent no-op — permanently skipping the failed file
 * and shipping a half-populated request with nothing surfaced. Marking the
 * whole run on exit would instead re-process the files that had already
 * succeeded, duplicating them. Per entry is the only version that is right in
 * both directions.
 */
function markFileProcessed(input: object, entry: unknown): void {
  const processed = PREPROCESSED_FILES.get(input) ?? new Set<unknown>();
  processed.add(entry);
  PREPROCESSED_FILES.set(input, processed);
}

/**
 * Detect and process one entry of the unified `files` array.
 *
 * Extracted so the same call can be made from the concurrent pass and from the
 * sequential fall-through, rather than duplicated between them.
 */
async function detectFileForUnifiedArray(
  file: FileInput | FileWithMetadata,
  options: GenerateOptions,
  provider: string,
  genericFileMaxSize: number,
) {
  const rawFileInput = isFileWithMetadata(file) ? file.buffer : file;
  // Forward the caller's mimetype hint (Slack/Curator-style
  // extension-less buffers) so the eager path classifies correctly
  // for tiny files — the lazy registry path has its own hint wiring.
  const fileMimetypeHint = isFileWithMetadata(file) ? file.mimetype : undefined;
  // The name has to travel the same way, and for the same reason: the
  // line above unwraps the object to its buffer, so by the time
  // detection resolves an extension there is no name left to read one
  // from. Without this a `.tar` supplied as bytes-plus-name is
  // unidentifiable — its "ustar" marker sits at byte 257, not at
  // offset 0 — and reports "Could not extract content" for an archive
  // that extracts perfectly when handed its filename.
  const fileFilenameHint = isFileWithMetadata(file) ? file.filename : undefined;
  return FileDetector.detectAndProcess(rawFileInput, {
    maxSize: genericFileMaxSize,
    allowedTypes: [
      "csv",
      "image",
      "pdf",
      "svg",
      "video",
      "audio",
      "archive",
      "xlsx",
      "docx",
      "pptx",
      "text",
      "unknown",
    ],
    csvOptions: options.csvOptions,
    // Office options travel the same unified `files` path, so this is where a
    // caller's sheet selection / format choice reaches the XLSX processor.
    officeOptions: options.officeOptions,
    // #478: videos arrive through this unified `files` path, so this is
    // where the CLI's frame/quality/format request has to be handed on.
    videoOptions: options.videoOptions
      ? {
          frames: options.videoOptions.frames,
          quality: options.videoOptions.quality,
          format: options.videoOptions.format,
          // #433: `--transcribe-audio` stopped here until now — the flag was
          // accepted, warned about, and never handed to the processor that
          // would have to act on it.
          transcribeAudio: options.videoOptions.transcribeAudio,
        }
      : undefined,
    // #413/#440: same story for audio — the transcription backend, language
    // and prompt a caller chose have to reach AudioProcessor, which is
    // several hops down from here.
    audioOptions: options.audioOptions
      ? {
          provider: options.audioOptions.provider,
          transcriptionModel: options.audioOptions.transcriptionModel,
          language: options.audioOptions.language,
          prompt: options.audioOptions.prompt,
          transcribe: options.audioOptions.transcribe,
        }
      : undefined,
    provider: provider,
    mimetypeHint: fileMimetypeHint,
    filenameHint: fileFilenameHint,
    // The instance's roots / URL rules / size cap, so a path or URL named in
    // `files` is read under the same policy as every other attachment.
    attachmentPolicy: getAttachmentPolicy(options),
  });
}

/**
 * Guidance appended to the system prompt when an audio file is attached (#471).
 *
 * An audio attachment does not reach the model as audio on most providers: the
 * processor transcribes it and inlines the transcript as text. Without saying
 * so, models reliably answer "I cannot listen to audio" while the transcript
 * of that very recording sits in the prompt above — the audio equivalent of
 * the "no files attached" failure the CSV/PDF guidance exists to prevent.
 *
 * It also states the negative case, because a file whose transcription was
 * skipped (no backend configured, unsupported format) still arrives, carrying
 * metadata and a stated reason. A model told only "audio is transcribed" will
 * otherwise invent speech content for a file that has none.
 */
const AUDIO_PROMPT_EXTENSIONS: readonly string[] =
  extensionsForModality("audio");

const AUDIO_TRANSCRIPTION_INSTRUCTIONS = `
- Any audio file has ALREADY BEEN PROCESSED for you: its metadata, and its transcript when one could be produced, are inlined above under "## Audio File: ..." — you do not need to, and cannot, listen to the recording yourself.
- Treat the text under "--- Transcript ---" as the verbatim spoken content of that recording, and answer from it directly. Do NOT reply that you are unable to process audio.
- If an audio file shows no transcript, transcription was skipped and the stated reason is inlined with it. Say so rather than inventing what the audio might contain.`;

/**
 * The same guidance for a provider that is handed the recording itself.
 *
 * `AUDIO_TRANSCRIPTION_INSTRUCTIONS` tells the model it "cannot listen", which
 * is true only where the transcript is all it gets. Gemini is given the bytes
 * as well, and told that, it obeyed the text: with the transcript step skipped
 * or failed it returned the inlined reason ("Transcription Skipped — format is
 * not one Whisper accepts", "Transcription failed: API Key not found") as the
 * content of a recording it had in hand. The reason describes the separate
 * transcript, never the recording, and has to be read that way here.
 */
const AUDIO_NATIVE_INSTRUCTIONS = `
- The recording of an attached audio file is delivered to you with this message whenever its format allows, and you CAN listen to it. Its metadata, and a separate transcript when one was produced, are inlined above under "## Audio File: ...".
- When a transcript is inlined under "--- Transcript ---", use it together with the recording. Do NOT reply that you are unable to process audio.
- A "--- Transcription Skipped ---" note, or a transcription error inlined with a file, is about that separate transcript only. It does not mean the recording is missing: listen to the recording and answer from it. Never give the note itself as what the recording says.
- Only when you have neither a recording you can hear nor a transcript, say so rather than inventing what the audio might contain.`;

/**
 * Audio guidance for the system prompt, chosen by whether `provider`/`model`
 * receives the recording itself or only its transcript.
 */
export function audioInstructionsFor(provider: string, model?: string): string {
  return supportsNativeAudio(provider, model)
    ? AUDIO_NATIVE_INSTRUCTIONS
    : AUDIO_TRANSCRIPTION_INSTRUCTIONS;
}

export async function processUnifiedFilesArray(
  options: GenerateOptions,
  maxSize: number,
  provider: string,
): Promise<void> {
  options.input ??= {};
  if (!options.input.files || options.input.files.length === 0) {
    return;
  }

  // Every result this function produces is *appended* — the summary onto
  // `text`, the bytes onto `nativeAudioFiles`/`images`/`pdfFiles` — and
  // `files` is only ever read, never consumed. Running it twice over the same
  // entry therefore doubles the injected text and attaches the same recording
  // twice, which a provider sees as two distinct files.
  //
  // That is reachable: providers whose native paths preprocess in both
  // `generate()` and `executeStream()` share one `options.input` reference
  // with `BaseProvider`'s real-stream → fake-stream fallback, so a retried
  // stream runs this a second time over the same object.
  //
  // Tracked per *entry* rather than per input, because a caller that appends a
  // file to an input it has already used must still get the new one processed
  // — treating the whole input as done would silently drop it. Entries are
  // compared by identity (or by value for a path string), which is what a
  // repeat of the same attachment actually looks like.
  const alreadyProcessed =
    PREPROCESSED_FILES.get(options.input) ?? new Set<unknown>();
  const pending = options.input.files.filter(
    (entry) => !alreadyProcessed.has(entry),
  );
  if (pending.length === 0) {
    logger.debug(
      "[NEUROLINK] Every attached file has already been processed for this input — skipping to avoid duplicate attachments",
    );
    return;
  }

  const totalFiles = pending.length;
  const files = pending;

  return withSpan(
    {
      name: "file.process_all",
      tracer: tracers.file,
      attributes: {
        [ATTR.FILE_TOTAL_COUNT]: totalFiles,
        [ATTR.NL_PROVIDER]: provider,
      },
    },
    async (span) => {
      logger.info(
        `[NEUROLINK] Processing ${totalFiles} file(s) with auto-detection`,
      );

      // `options.input` was guaranteed non-null by the `??= {}` guard at the
      // top of processUnifiedFilesArray; re-assert here so TypeScript is happy
      // inside this withSpan closure (it doesn't track mutations across closures).
      options.input ??= {};
      const inp2 = options.input;
      inp2.text = inp2.text || "";
      let includedCount = 0;

      const owner = currentFileOwner() ?? {};
      const fileRegistry = options.fileRegistry as
        | FileReferenceRegistry
        | undefined;

      // #471: the system-prompt augmentation below has to know whether any
      // audio actually made it in. Counted from the detection result rather
      // than from `inp2.nativeAudioFiles`, which is only populated when the
      // raw bytes could also be re-read — an audio file whose transcript was
      // inlined but whose bytes were not would otherwise go unmentioned.
      let audioIncludedCount = 0;

      // Only detection runs concurrently, and only for files that will not
      // take the lazy-registration branch.
      //
      // Everything else in this loop is order-dependent in a way that is not
      // obvious from its shape. `appendDetectedFileResult` appends to
      // `inp2.text`, `inp2.images` and `inp2.pdfFiles`, so running it out of
      // order would reorder the prompt and the attachments against the files
      // the caller supplied. `tryRegisterFileReference` mutates the shared
      // registry and assigns reference ids from it. Both therefore stay in the
      // sequential pass below; what moves off the critical path is
      // `FileDetector.detectAndProcess`, which is where the read and the parse
      // actually happen and which touches nothing shared.
      //
      // Lazy candidates are decided here — the predicate is synchronous — but
      // are not detected up front, because registration usually means the
      // bytes are never processed at all. Pre-detecting them would do exactly
      // the work the lazy path exists to avoid. The rare fall-through, where
      // registration is attempted and declines, detects inline below.
      const isLazyCandidate = files.map(
        (file) =>
          Boolean(fileRegistry) &&
          getFileSize(file) > SIZE_TIER_THRESHOLDS.TINY_MAX &&
          !isEagerMultimodalFile(file),
      );

      const genericFileMaxSize = Math.max(maxSize, 100 * 1024 * 1024);
      const detectLimit = pLimit(FILE_PROCESSING_CONCURRENCY);
      // allSettled, not all: with `all` the rejection that surfaces is the one
      // that happened FIRST IN TIME, so which file is blamed for a batch
      // failure would depend on disk scheduling. The sequential loop reported
      // the first failure BY INDEX, and the ordered walk below preserves that.
      // It also means a second failure cannot become an unhandled rejection
      // after the first has already thrown.
      const detected = await Promise.allSettled(
        files.map((file, fileIdx) =>
          isLazyCandidate[fileIdx]
            ? Promise.resolve(undefined)
            : detectLimit(() =>
                detectFileForUnifiedArray(
                  file,
                  options,
                  provider,
                  genericFileMaxSize,
                ),
              ),
        ),
      );

      for (let fileIdx = 0; fileIdx < files.length; fileIdx++) {
        const file = files[fileIdx];
        const filename = extractFilename(file, fileIdx);
        try {
          // ─── Lazy file registration path ──────────────────────────────
          const fileSize = fileRegistry ? getFileSize(file) : 0;
          if (fileRegistry && isLazyCandidate[fileIdx]) {
            const registered = await tryRegisterFileReference(
              file,
              fileSize,
              fileRegistry,
              fileIdx,
              getAttachmentPolicy(options),
              owner,
            );
            if (registered) {
              logger.info(
                `[NEUROLINK] File lazily registered: ${filename} (${fileSize} bytes) — deferred processing`,
              );
              includedCount++;
              markFileProcessed(inp2, file);
              continue;
            }
          }

          // ─── Full processing path (current behavior) ──────────────────
          // Normally already resolved by the concurrent pass above. The inline
          // call is the fall-through: this file was a lazy candidate, so it was
          // deliberately not detected up front, and registration then declined
          // it. Detection has to happen somewhere, and here it is sequential.
          const outcome = detected[fileIdx];
          if (outcome.status === "rejected") {
            throw outcome.reason;
          }
          const result =
            outcome.value ??
            (await detectFileForUnifiedArray(
              file,
              options,
              provider,
              genericFileMaxSize,
            ));

          await appendDetectedFileResult(result, file, options);
          includedCount++;
          if (result.type === "audio") {
            audioIncludedCount++;
          }

          // Log what content type was added to the message
          const contentType = result.type === "image" ? "image" : "text";
          logger.info(
            `[NEUROLINK] File added to message: ${filename} as ${contentType} (type: ${result.type})`,
          );
          markFileProcessed(inp2, file);
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          // #273: don't silently drop a failed file — log, then throw so the
          // caller learns the file couldn't be processed (matches the explicit
          // pdf/csv paths' fail-loud behavior).
          logger.error(
            `[NEUROLINK] File processing failed: ${filename} — reason: ${errMsg}`,
          );
          throw ErrorFactory.fileProcessingFailed(
            filename,
            error instanceof Error ? error : new Error(errMsg),
          );
        }
      }

      span.setAttribute(ATTR.FILE_INCLUDED_COUNT, includedCount);

      // After processing all files, inject previews for the lazily-registered
      // files of this turn and of the earlier turns of its session
      const registeredFiles = fileRegistry
        ? runWithFileOwner(owner, () => fileRegistry.list())
        : [];
      if (fileRegistry && registeredFiles.length > 0) {
        const previewText = await runWithFileOwner(owner, () =>
          fileRegistry.generatePromptPreview(),
        );
        if (previewText) {
          inp2.text = (inp2.text || "") + previewText;
          logger.info(
            `[FileDetector] Injected previews for ${registeredFiles.length} lazily-registered file(s)`,
          );
        }
        for (const ref of registeredFiles) {
          if (ref.extractedImages && ref.extractedImages.length > 0) {
            inp2.images = [...(inp2.images || []), ...ref.extractedImages];
            logger.info(
              `[FileDetector] Injected ${ref.extractedImages.length} extracted images from "${ref.filename}"`,
            );
          }
        }
      }

      logger.info(
        `[NEUROLINK] File processing complete: ${includedCount}/${totalFiles} files included in message`,
      );

      // Augment options.systemPrompt with file-handling guidance so providers
      // that bypass the message-builder's system message and read
      // `options.systemPrompt` directly (e.g. GoogleVertex's native @google/genai
      // path uses `config.systemInstruction = options.systemPrompt`) still see
      // the "treat inlined CSV/PDF as the actual file" guidance. Without this,
      // Vertex Gemini 2.5 reliably responds with "no files attached" even
      // though the CSV content is fully embedded in the user prompt.
      if (includedCount > 0) {
        const filePromptAugmentation = `\n\nIMPORTANT FILE HANDLING INSTRUCTIONS:
- The full content of the user's local file(s) is INLINED in this message under "## CSV Data from ..." / "## PDF Data from ..." / "## File: ..." headings — it is the actual file the user is asking about.
- TREAT THE INLINED CONTENT AS IF IT WERE AN ATTACHMENT. Do NOT respond with "no files attached" or ask the user to re-upload — the data is already here.
- DO NOT use GitHub tools (get_file_contents, search_code, etc.) for local files - they only work for remote repository files.
- Analyze the inlined file content directly without attempting to fetch or read files using tools.${
          audioIncludedCount > 0
            ? audioInstructionsFor(provider, options.model)
            : ""
        }`;
        const existingSystem = (options.systemPrompt || "").trim();
        options.systemPrompt = existingSystem
          ? `${existingSystem}${filePromptAugmentation}`
          : filePromptAugmentation.trim();

        // Keep options.prompt in sync with the enriched input.text.
        // neurolink.ts snapshots `prompt: options.input?.text` at baseOptions
        // creation — BEFORE this function appends file content — and some
        // native paths (executeNativeAnthropicGenerate historically) read
        // `options.prompt` first. Leaving the stale snapshot in place means
        // every appended file is silently dropped on those paths and the model
        // answers "no file attached". Same dual-write processCSVFilesForNativeSDK
        // already documents for exactly this trap.
        const promptCarrier = options as { prompt?: string };
        if (typeof promptCarrier.prompt === "string") {
          promptCarrier.prompt = inp2.text;
        }
      }
    },
  );
}

/**
 * Process explicit CSV files array and append to options.input.text.
 */
async function processExplicitCsvFiles(
  options: GenerateOptions,
): Promise<void> {
  options.input ??= {};
  if (!options.input.csvFiles || options.input.csvFiles.length === 0) {
    return;
  }

  logger.info(
    `[CSV] Processing ${options.input.csvFiles.length} explicit CSV file(s)`,
  );

  options.input.text = options.input.text || "";

  const csvFiles = options.input.csvFiles;

  // Detection is the expensive half — a read plus a parse per file, and
  // previously each one waited for the last. It is also the only half that is
  // independent per file, so it is the only half that runs concurrently: the
  // sections below are appended to a single `text` string, so they stay in a
  // sequential index-ordered pass and the prompt reads identically.
  const limit = pLimit(FILE_PROCESSING_CONCURRENCY);
  const settled = await Promise.allSettled(
    csvFiles.map((csvFile) =>
      limit(() =>
        FileDetector.detectAndProcess(csvFile, {
          allowedTypes: ["csv"],
          csvOptions: options.csvOptions,
          attachmentPolicy: getAttachmentPolicy(options),
        }),
      ),
    ),
  );

  for (let i = 0; i < csvFiles.length; i++) {
    const csvFile = csvFiles[i];
    const outcome = settled[i];

    if (outcome.status === "rejected") {
      const error: unknown = outcome.reason;
      const filename = extractFilename(csvFile, i);
      const errMsg = error instanceof Error ? error.message : String(error);
      // #273: fail loud instead of embedding the error into the prompt text
      // (which the model would then "analyze"). Log, then throw.
      logger.error(`[CSV] ❌ Failed to process ${filename}: ${errMsg}`);
      throw ErrorFactory.csvProcessingFailed(
        filename,
        error instanceof Error ? error : new Error(errMsg),
      );
    }

    const result = outcome.value;
    const filename = extractFilename(csvFile, i);
    const filePath = typeof csvFile === "string" ? csvFile : filename;
    let csvSection = `\n\n## CSV Data from "${filename}":\n`;

    if (result.metadata) {
      const metadataText = formatCSVMetadata(result.metadata);
      if (metadataText) {
        csvSection += metadataText + `\n\n`;
      }
    }

    // Put the actual CSV content BEFORE the tool instructions —
    // buildCSVToolInstructions references "the CSV data shown above"
    // and the trailing position keeps that reference accurate.
    csvSection += result.content;
    csvSection += buildCSVToolInstructions(filePath);
    options.input.text += csvSection;
    logger.info(`[CSV] ✅ Processed: ${filename}`);
  }
}

/**
 * Enforce post-processing budget on accumulated text content and log token usage.
 */
function enforcePostProcessingBudget(
  options: GenerateOptions,
  provider: string,
  model: string,
): void {
  options.input ??= {};
  if (!options.input.text) {
    return;
  }

  const availableTokens = getAvailableInputTokens(provider, model);
  const textTokenBudget = Math.floor(
    availableTokens * FILE_READ_BUDGET_PERCENT,
  );
  const actualTextTokens = estimateTokens(options.input.text, provider);

  if (actualTextTokens > textTokenBudget && textTokenBudget > 0) {
    const maxChars = textTokenBudget * 4;
    if (options.input.text.length > maxChars) {
      const headChars = Math.floor(maxChars * 0.75);
      const tailChars = Math.floor(maxChars * 0.25);
      const head = options.input.text.slice(0, headChars);
      const tail = options.input.text.slice(-tailChars);
      const truncatedTokens = actualTextTokens - textTokenBudget;
      options.input.text =
        head +
        `\n\n[... ${truncatedTokens.toLocaleString()} tokens of file content truncated to fit context window ...]\n\n` +
        tail;
      logger.warn(
        `[FileDetector] Post-processing budget enforcement: truncated ~${truncatedTokens.toLocaleString()} tokens of file content to fit ${textTokenBudget.toLocaleString()} token budget`,
      );
    }
  }

  // Token usage breakdown logging
  const textTokens = estimateTokens(options.input.text, provider);
  const imageCount =
    (options.input.images?.length ?? 0) +
    (options.input.content?.filter((c) => c.type === "image").length ?? 0);
  const imageTokens = imageCount * 1500;
  const totalContentTokens = textTokens + imageTokens;
  const contextWindow = getAvailableInputTokens(provider, model);

  logger.info(
    `[TokenUsage] Content breakdown: text=${textTokens.toLocaleString()} tokens, ` +
      `images=${imageCount} (~${imageTokens.toLocaleString()} tokens), ` +
      `total=${totalContentTokens.toLocaleString()} tokens, ` +
      `budget=${contextWindow.toLocaleString()} tokens, ` +
      `utilization=${contextWindow > 0 ? ((totalContentTokens / contextWindow) * 100).toFixed(1) : "N/A"}%`,
  );
}

/**
 * #309: enforce the provider's page/size ceilings across ALL PDFs in a request,
 * not just per-file. N files each just under the single-file limit can still
 * blow past it in aggregate (e.g. three 40-page PDFs → 120 pages for a
 * 100-page API).
 *
 * Shared by both PDF submission surfaces: `input.pdfFiles` (via
 * `processExplicitPdfFiles`) and `input.content` with `type: "pdf"` (via
 * `convertContentToProviderFormat`). The latter previously built its own
 * `pdfFiles` array and reached the provider without ever calling this guard,
 * so the limit was bypassable by moving the same payload to `input.content`.
 */
/**
 * Basename that strips BOTH separators regardless of host platform.
 *
 * `path.basename` only understands the host's separator, so on a POSIX server
 * a Windows-style filename (`C:\Users\alice\q3-merger.pdf`) comes back
 * completely unchanged — defeating the point of trimming it before it reaches
 * a log line, since caller-controlled paths can carry usernames and internal
 * directory structure.
 */
function safeBasename(filename: string): string {
  const lastSeparator = Math.max(
    filename.lastIndexOf("/"),
    filename.lastIndexOf("\\"),
  );
  const trimmed =
    lastSeparator === -1 ? filename : filename.slice(lastSeparator + 1);
  return trimmed || "<unnamed file>";
}

async function enforceAggregatePdfLimits(
  pdfFiles: MultimodalPdfEntry[],
  provider: string,
  { trustSuppliedPageCounts }: { trustSuppliedPageCounts: boolean },
): Promise<void> {
  const aggregateConfig = PDFProcessor.getProviderConfig(provider);
  // Only an empty set is exempt. A single PDF must still be checked: on the
  // `input.content` path nothing else validates it (that path never goes
  // through FileDetector.detectAndProcess / PDFProcessor.process), so bailing
  // at length <= 1 let one 200-page document through untouched.
  if (!aggregateConfig || pdfFiles.length === 0) {
    return;
  }

  // Byte total is free to compute — enforce it BEFORE parsing anything, so an
  // oversized request is rejected without first spending parser CPU/memory on
  // every document in it.
  const totalMB =
    pdfFiles.reduce((sum, f) => sum + f.buffer.length, 0) / (1024 * 1024);
  if (totalMB > aggregateConfig.maxSizeMB) {
    throw ErrorFactory.pdfAggregateSizeLimitExceeded(
      pdfFiles.length,
      totalMB,
      aggregateConfig.maxSizeMB,
      provider,
    );
  }

  // `trustSuppliedPageCounts` is the difference between the two surfaces.
  // On `input.pdfFiles` the count comes from FileDetector's own detection, so
  // it is authoritative. On `input.content` it is `metadata.pages` — plain
  // caller input — and trusting it lets a request declare `pages: 1` for each
  // of three 40-page PDFs and sail past the ceiling. There, the count is
  // always re-derived from the bytes and the supplied value is ignored.
  const pageCounts = await Promise.all(
    pdfFiles.map(async (f) =>
      trustSuppliedPageCounts && typeof f.pageCount === "number"
        ? f.pageCount
        : await PDFProcessor.resolvePageCount(f.buffer),
    ),
  );

  // Filenames are caller-controlled and may be full paths carrying
  // PII/internal directory segments — surface only the basename, stripping
  // both separators so a Windows path is trimmed on a POSIX host too.
  const unknownFileNames = pdfFiles
    .filter((_, i) => typeof pageCounts[i] !== "number")
    .map((f) => (f.filename ? safeBasename(f.filename) : "<unnamed file>"));
  const totalPages = pageCounts.reduce<number>(
    (sum, p) => sum + (typeof p === "number" ? p : 0),
    0,
  );

  if (unknownFileNames.length > 0) {
    if (!trustSuppliedPageCounts) {
      // Untrusted surface: an unreadable count is indistinguishable from an
      // evasion attempt, and counting it as zero is precisely the hole. Fail
      // closed rather than admit an unverifiable document.
      throw ErrorFactory.pdfPageCountUnverifiable(unknownFileNames, provider);
    }
    // Trusted surface: detection already vetted these, so one unreadable
    // count must not fail an otherwise valid request — but it must not be
    // silent either, since the known sum may undercount the true total.
    logger.warn(
      `[PDF] Aggregate page-limit check across ${pdfFiles.length} PDFs could only be ` +
        `partially verified: ${unknownFileNames.length} file(s) have an unknown ` +
        `page count (${unknownFileNames.join(", ")}), so the known total (${totalPages}) may ` +
        `undercount the true combined page count.`,
    );
  }

  if (totalPages > aggregateConfig.maxPages) {
    throw ErrorFactory.pdfAggregatePageLimitExceeded(
      pdfFiles.length,
      totalPages,
      aggregateConfig.maxPages,
      provider,
    );
  }
}

/**
 * Process explicit PDF files and return structured PDF entries for multimodal processing.
 */
async function processExplicitPdfFiles(
  options: GenerateOptions,
  maxSize: number,
  provider: string,
): Promise<MultimodalPdfEntry[]> {
  options.input ??= {};
  const pdfFiles: MultimodalPdfEntry[] = [];

  if (!options.input.pdfFiles || options.input.pdfFiles.length === 0) {
    return pdfFiles;
  }

  logger.info(
    `[PDF] Processing ${options.input.pdfFiles.length} explicit PDF file(s) for ${provider}`,
  );

  for (let i = 0; i < options.input.pdfFiles.length; i++) {
    const pdfFile = options.input.pdfFiles[i];
    const filename = extractFilename(pdfFile, i);

    try {
      const result = await FileDetector.detectAndProcess(pdfFile, {
        maxSize,
        allowedTypes: ["pdf"],
        provider: provider,
        attachmentPolicy: getAttachmentPolicy(options),
      });

      if (Buffer.isBuffer(result.content)) {
        pdfFiles.push({
          buffer: result.content,
          filename,
          pageCount: result.metadata?.estimatedPages ?? null,
          // #258: carry the password so the image-fallback conversion can
          // decrypt an encrypted PDF for providers without native PDF support.
          password: options.pdfOptions?.password,
          // #260: carry the per-page canvas-pixel ceiling so the caller can
          // raise (or lower) the memory guard for the image-fallback render.
          maxCanvasPixels: options.pdfOptions?.maxCanvasPixels,
          // #297: render scale / page ceiling, so the lowered default is
          // actually reachable and callers can trade sharpness for memory.
          scale: options.pdfOptions?.scale,
          maxPages: options.pdfOptions?.maxPages,
        });
        logger.info(
          `[PDF] ✅ Queued for multimodal: ${filename} (${result.metadata?.estimatedPages ?? "unknown"} pages)`,
        );
      }
    } catch (error) {
      logger.error(`[PDF] ❌ Failed to process ${filename}:`, error);
      throw error;
    }
  }

  // Counts here come from FileDetector's detection, so they are authoritative.
  await enforceAggregatePdfLimits(pdfFiles, provider, {
    trustSuppliedPageCounts: true,
  });

  return pdfFiles;
}

/**
 * Build the enhanced system prompt for multimodal messages, including
 * conversation instructions, structured output instructions, and file handling guidance.
 */
function buildMultimodalSystemPrompt(
  options: GenerateOptions,
  hasPDFFiles: boolean,
  audioInstructions: string,
): string {
  options.input ??= {};
  let systemPrompt = options.systemPrompt?.trim() || "";

  const hasConversationHistory =
    options.conversationHistory && options.conversationHistory.length > 0;
  if (hasConversationHistory) {
    systemPrompt = `${systemPrompt.trim()}${CONVERSATION_INSTRUCTIONS}`;
  }

  if (shouldUseStructuredOutput(options)) {
    systemPrompt = `${systemPrompt.trim()}${STRUCTURED_OUTPUT_INSTRUCTIONS}`;
  }

  const inp = options.input;
  const hasCSVFiles =
    (inp.csvFiles && inp.csvFiles.length > 0) ||
    (inp.files &&
      inp.files.some((f) =>
        typeof f === "string" ? f.toLowerCase().endsWith(".csv") : false,
      ));

  // #471: audio attachments. `processUnifiedFilesArray` has already run by the
  // time this is called, so `nativeAudioFiles` is the authoritative signal —
  // it is populated from the detector's verdict, which reads magic bytes and
  // therefore recognises an audio file whose name says nothing. The remaining
  // checks cover the paths that never reach the detector: an explicit
  // `audioFiles` alias (folded away by `foldMediaAliasesIntoFiles`, but only
  // once that has run) and a plain path attached by name.
  const hasAudioFiles =
    (inp.nativeAudioFiles && inp.nativeAudioFiles.length > 0) ||
    (inp.audioFiles && inp.audioFiles.length > 0) ||
    (inp.files &&
      inp.files.some((f) =>
        typeof f === "string"
          ? AUDIO_PROMPT_EXTENSIONS.some((ext) => f.toLowerCase().endsWith(ext))
          : false,
      ));

  if (hasCSVFiles || hasPDFFiles || hasAudioFiles) {
    const fileTypes = [];
    if (hasPDFFiles) {
      fileTypes.push("PDFs");
    }
    if (hasCSVFiles) {
      fileTypes.push("CSVs");
    }
    if (hasAudioFiles) {
      // Not "(transcribed)": `hasAudioFiles` only means an audio file was
      // attached, not that transcription actually produced anything — a file
      // with no backend configured, an unavailable pinned backend, or a
      // format/size the backend rejects still arrives here with metadata
      // only. The audio instructions cover the per-file case; this
      // list must not assert the opposite of what it says.
      fileTypes.push("audio files (transcript may be unavailable)");
    }

    systemPrompt += `\n\nIMPORTANT FILE HANDLING INSTRUCTIONS:
- The full content of the user's local ${fileTypes.join(", ")} (and any images) is INLINED in this message under the "## CSV Data from ..." / "## PDF Data from ..." / "## Audio File: ..." headings — it is the actual file the user is asking about.
- TREAT THE INLINED CONTENT AS IF IT WERE AN ATTACHMENT. Do NOT respond with "no files attached" or ask the user to re-upload — the data is already here.
- DO NOT use GitHub tools (get_file_contents, search_code, etc.) for local files - they only work for remote repository files
- Analyze the provided file content directly without attempting to fetch or read files using tools
- GitHub MCP tools are ONLY for remote repository operations, not local filesystem access
- Use the file content shown in this message for your analysis${
      hasAudioFiles ? audioInstructions : ""
    }`;
  }

  return systemPrompt;
}

/**
 * Build multimodal message array with image support
 * Detects when images are present and routes through provider adapter
 */
export async function buildMultimodalMessagesArray(
  options: GenerateOptions,
  provider: string,
  model: string,
): Promise<MultimodalChatMessage[]> {
  // The legacy shape has no tool role, so a `"full"` replay degrades to
  // markers here; callers that can carry tool turns (the core MessageBuilder)
  // use buildMultimodalModelMessages directly.
  const mode = resolveToolReplayMode(options);
  const messages = await buildMultimodalModelMessages(
    options,
    provider,
    model,
    mode === "full" ? "marker" : mode,
  );
  return messages.filter(isMultimodalChatMessage);
}

/**
 * The multimodal builder proper. Returns model messages so a session's tool
 * steps can be replayed as real tool turns (`replayToolSteps: "full"`) on a
 * turn that also carries files or images; `buildMultimodalMessagesArray`
 * wraps this for callers on the older `MultimodalChatMessage[]` shape.
 */
export async function buildMultimodalModelMessages(
  options: GenerateOptions,
  provider: string,
  model: string,
  replayMode: ToolReplayMode = resolveToolReplayMode(options),
): Promise<Array<MultimodalChatMessage | ModelMessage>> {
  // Media-only callers (avatar / music / video) may omit `input` entirely.
  // Normalise to an empty object so all sub-functions can access input.*
  // without defensive null checks on every field access.
  if (!options.input) {
    options.input = {};
  }
  // After normalisation `input` is guaranteed non-undefined. Capture it in a
  // local const so TypeScript sees the definite (non-optional) type in the
  // rest of this function, avoiding 60+ "possibly undefined" errors.
  const inp = options.input;

  mergeMediaFileAliases(inp);

  // Compute provider-specific max PDF size once for consistent validation
  const pdfConfig = PDFProcessor.getProviderConfig(provider);
  const maxSize = pdfConfig
    ? pdfConfig.maxSizeMB * 1024 * 1024
    : 10 * 1024 * 1024;

  // Aggregate file budget enforcement
  enforceFileBudget(options, provider, model);

  // Process unified files array (auto-detect)
  await processUnifiedFilesArray(options, maxSize, provider);

  // Detection can append images (PDF page renders, video keyframes, a HEIC
  // photo), so compatibility conversion has to run after it, not before.
  await normalizeVisionImageFormats(
    inp,
    options.imageOptions?.outputFormat,
    getAttachmentPolicy(options),
  );

  // Process explicit CSV files array
  await processExplicitCsvFiles(options);

  // Post-processing budget enforcement and token usage logging
  enforcePostProcessingBudget(options, provider, model);

  // Process explicit PDF files
  const pdfFiles = await processExplicitPdfFiles(options, maxSize, provider);

  // Check if this is a multimodal request
  const hasImages =
    (inp.images && inp.images.length > 0) ||
    (inp.content && inp.content.some((c) => c.type === "image"));

  // A PDF supplied only via input.content (type: "pdf", no explicit
  // input.pdfFiles and no image alongside it) must still route through the
  // multimodal path below — otherwise it silently falls through to the
  // text-only branch and the PDF (and any pdfOptions) never reaches
  // convertContentToProviderFormat at all.
  const hasPDFs =
    pdfFiles.length > 0 ||
    !!(inp.content && inp.content.some((c) => c.type === "pdf"));

  // Audio that is to be delivered natively is multimodal for the same reason a
  // PDF is: it becomes a non-text part. Without this an audio-only turn — the
  // ordinary "transcribe this recording" request — took the text-only branch
  // below, where the collected bytes have nowhere to go and only the metadata
  // summary survives.
  const hasNativeAudio =
    (inp.nativeAudioFiles?.length ?? 0) > 0 &&
    supportsNativeAudio(provider, model);

  // Video that is to be delivered natively is multimodal for exactly the
  // reason audio is: it becomes a non-text part. Gated on the provider
  // accepting video so one that only ever sees keyframes keeps the cheaper
  // shape it already had.
  const hasNativeVideo =
    (inp.nativeVideoFiles?.length ?? 0) > 0 &&
    supportsNativeVideo(provider, model);

  // If no images, PDFs, audio or video, use standard message building and convert to MultimodalChatMessage[]
  if (!hasImages && !hasPDFs && !hasNativeAudio && !hasNativeVideo) {
    // A `content: [{type: "text", ...}]` item never reaches
    // convertContentToProviderFormat on this branch (that only runs for the
    // multimodal path below), and buildMessagesArray only ever reads
    // inp.text/options.prompt — so without this fold, every TextContent item
    // in `content[]` was silently dropped whenever the request carried no
    // image, PDF, native audio or native video. Fold them into inp.text first
    // (same append-and-preserve-order shape as the CSV fold immediately
    // below), so ordinary text-only requests behave the same as the
    // multimodal path, which already reads its (first) text item out of
    // `content[]`.
    const textContentItems = inp.content?.filter(isTextContent) ?? [];
    if (textContentItems.length > 0) {
      inp.text = appendTextContentToText(textContentItems, inp.text ?? "");
    }

    // #289: CSV content[] items don't need vision, so they never reach the
    // multimodal converter below — process them into the prompt text here
    // (otherwise a `content: [{type:"csv"}]`-only request silently drops it).
    const csvContentItems = inp.content?.filter(isCSVContent) ?? [];
    if (csvContentItems.length > 0) {
      inp.text = await appendCsvContentToText(csvContentItems, inp.text ?? "");
    }
    if (inp.csvFiles) {
      inp.csvFiles = [];
    }
    if (inp.pdfFiles) {
      inp.pdfFiles = [];
    }
    if (inp.files) {
      inp.files = [];
    }

    // Already model messages, providerOptions included; the replay mode
    // decided here has to travel with them.
    const textOptions = options as TextGenerationOptions;
    return buildMessagesArray({
      ...textOptions,
      // This builder's callers name the history `conversationHistory`.
      conversationMessages:
        textOptions.conversationMessages ??
        (options.conversationHistory as ChatMessage[] | undefined),
      replayToolSteps: replayMode,
    });
  }

  // Validate provider supports vision
  if (!ProviderImageAdapter.supportsVision(provider, model)) {
    throw new Error(
      `Provider ${provider} with model ${model} does not support vision processing. ` +
        `Supported providers: ${ProviderImageAdapter.getVisionProviders().join(", ")}`,
    );
  }

  const messages: Array<MultimodalChatMessage | ModelMessage> = [];

  // Build enhanced system prompt. Gate on the same `hasPDFs` predicate used
  // for routing above — a PDF supplied only via input.content (no explicit
  // input.pdfFiles) must still get the "treat inlined content as an
  // attachment" instruction, or the model can claim no files were attached.
  const systemPrompt = buildMultimodalSystemPrompt(
    options,
    hasPDFs,
    audioInstructionsFor(provider, model),
  );

  if (systemPrompt.trim()) {
    messages.push({
      role: "system",
      content: systemPrompt.trim(),
      providerOptions: {
        anthropic: { cacheControl: { type: "ephemeral" } },
      },
    } as MultimodalChatMessage);
  }

  // Add conversation history if available. tool_call / tool_result rows are
  // replayed per `replayMode`; the rest convert as before.
  const hasConversationHistory =
    options.conversationHistory && options.conversationHistory.length > 0;
  if (hasConversationHistory && options.conversationHistory) {
    const replay = createToolStepReplay(replayMode);
    for (const msg of replay.rows(options.conversationHistory)) {
      if (replay.consume(msg)) {
        continue;
      }
      const markers = replay.flush(messages, msg.role);
      if (
        msg.role === "user" ||
        msg.role === "assistant" ||
        msg.role === "system"
      ) {
        const providerOptions = (
          msg as { providerOptions?: Record<string, unknown> }
        ).providerOptions;

        // Sanitize assistant array content: strip tool_use/tool_result blocks
        // that providers cannot handle. If an assistant message ends up empty
        // after stripping, skip it to avoid sending content: "" to Claude.
        // Only assistant messages need this — user messages may contain valid
        // image/file blocks that must pass through unchanged.
        let sanitizedContent: unknown = msg.content;
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          const textParts = (msg.content as unknown[]).filter(
            (item: unknown) =>
              !!item &&
              typeof item === "object" &&
              (item as Record<string, unknown>).type === "text" &&
              typeof (item as Record<string, unknown>).text === "string",
          );
          if (textParts.length === 0) {
            // All content was tool_use/tool_result/non-text — skip message
            if (markers) {
              messages.push({ role: "assistant", content: markers });
            }
            continue;
          }
          // Check if any retained text part carries providerOptions
          // (e.g. Anthropic cache_control). If so, preserve them as
          // array content to avoid losing per-block metadata.
          const hasItemProviderOptions = textParts.some(
            (item: unknown) =>
              !!(item as Record<string, unknown>).providerOptions,
          );
          if (hasItemProviderOptions) {
            sanitizedContent = textParts;
          } else {
            sanitizedContent =
              textParts.length === 1
                ? (textParts[0] as { text: string }).text
                : textParts
                    .map((p: unknown) => (p as { text: string }).text)
                    .join(" ");
          }
        }

        // Skip empty string content to avoid Claude API rejection
        if (sanitizedContent === "") {
          if (markers) {
            messages.push({ role: "assistant", content: markers });
          }
          continue;
        }

        if (markers && msg.role === "assistant") {
          sanitizedContent =
            typeof sanitizedContent === "string"
              ? prependMarkers(markers, sanitizedContent)
              : [
                  { type: "text", text: markers },
                  ...(sanitizedContent as MessageContent[]),
                ];
        }

        messages.push({
          role: msg.role,
          content: sanitizedContent as typeof msg.content,
          ...(providerOptions && { providerOptions }),
        });
      } else if (markers) {
        messages.push({ role: "assistant", content: markers });
      }
    }
    replay.flush(messages, undefined);
  }

  // Handle multimodal content
  try {
    let userContent: string | unknown;

    if (inp.content && inp.content.length > 0) {
      // Audio detected from `input.files` has to reach this branch too. A
      // caller that supplies structured `content` AND attaches an audio file
      // is not asking for the audio to be discarded — but this branch bypasses
      // the multimodal converter below, so the bytes were dropped and only the
      // metadata summary folded into `text` survived. Exactly the failure this
      // change exists to remove, reintroduced through the other door.
      userContent = await convertContentToProviderFormat(
        inp.content,
        provider,
        model,
        options.pdfOptions,
        {
          audioFiles: inp.nativeAudioFiles ?? [],
          outputFormat: options.imageOptions?.outputFormat,
          attachmentPolicy: getAttachmentPolicy(options),
        },
      );
    } else if (
      (inp.images && inp.images.length > 0) ||
      pdfFiles.length > 0 ||
      // Audio alone must still take the multimodal path. Without this clause an
      // audio-only turn fell through to the plain-text branch below, so the
      // recording was dropped and only its metadata summary — already folded
      // into `text` — ever reached the model.
      (inp.nativeAudioFiles?.length ?? 0) > 0 ||
      // Same for a video-only turn. On a machine without ffmpeg there are no
      // keyframes to put in `images`, so this clause is the only thing keeping
      // the clip out of the plain-text branch.
      (inp.nativeVideoFiles?.length ?? 0) > 0
    ) {
      userContent = await convertMultimodalToProviderFormat(
        inp.text ?? "",
        inp.images || [],
        pdfFiles,
        provider,
        model,
        {
          audioFiles: inp.nativeAudioFiles ?? [],
          outputFormat: options.imageOptions?.outputFormat,
          attachmentPolicy: getAttachmentPolicy(options),
        },
      );
    } else {
      userContent = inp.text;
    }

    if (typeof userContent === "string") {
      messages.push({
        role: "user",
        content: userContent,
      });
    } else {
      messages.push({
        role: "user",
        content: userContent as MessageContent[],
      });
    }

    if (
      !inp.text?.trim() &&
      endsWithToolResult({
        conversationMessages: options.conversationHistory,
        replayToolSteps: replayMode,
      })
    ) {
      rejoinImagesWithTheirTurn(messages);
    }

    const reqId = (options.context as Record<string, unknown> | undefined)
      ?.requestId as string | undefined;
    logMessageComposition(messages, reqId);
    return messages;
  } catch (error) {
    MultimodalLogger.logError("MULTIMODAL_BUILD", error as Error, {
      provider,
      model,
      hasImages,
      imageCount: inp.images?.length || 0,
    });
    throw error;
  }
}

/**
 * A request that ends with a tool result has no new user turn, so the images
 * it carries belong to the last user turn of its history. Move them back there
 * instead of sending an extra, empty user turn after the result.
 */
function rejoinImagesWithTheirTurn(
  messages: Array<MultimodalChatMessage | ModelMessage>,
): void {
  const current = messages.at(-1);
  if (current?.role !== "user" || !Array.isArray(current.content)) {
    return;
  }
  for (let i = messages.length - 2; i >= 0; i--) {
    const turn = messages[i];
    if (turn.role !== "user" || typeof turn.content !== "string") {
      continue;
    }
    const text =
      turn.content === "[image]"
        ? []
        : [{ type: "text" as const, text: turn.content }];
    const media = (current.content as MessageContent[]).filter(
      (part) => part.type !== "text" || !!part.text?.trim(),
    );
    messages[i] = {
      role: "user",
      content: [...text, ...media] as MessageContent[],
    };
    messages.pop();
    return;
  }
}

/**
 * Fold TextContent `content[]` items into the prompt text, in the order they
 * appear, on the text-only path (no image/PDF/native-audio, so
 * convertContentToProviderFormat's own text handling never runs). Mirrors
 * appendCsvContentToText's append-after-base-text shape; unlike CSV this
 * needs no async decoding, just string concatenation.
 */
export function appendTextContentToText(
  textItems: TextContent[],
  baseText: string,
): string {
  let text = baseText;
  for (const item of textItems) {
    if (!item.text) {
      continue;
    }
    text += `${text ? "\n\n" : ""}${item.text}`;
  }
  return text;
}

/**
 * Timeout for detecting/parsing an in-memory CSV `content[]` buffer (#325
 * review, round 2). Bounds a stalled detector rather than blocking the
 * request indefinitely.
 */
const CSV_CONTENT_DETECTION_TIMEOUT_MS = 30_000;

/**
 * #289: process CSV `content[]` items into appended prompt text. CSV is
 * delivered to the model as text (like the explicit `csvFiles` path), so this
 * is shared by both the no-vision gate and the multimodal converter.
 */
async function appendCsvContentToText(
  csvItems: CSVContent[],
  baseText: string,
): Promise<string> {
  let text = baseText;
  for (const csv of csvItems) {
    const raw = csv.data;
    if (raw === undefined) {
      continue;
    }
    // #325: raw CSV text (e.g. "a,b\n1,2") is not base64 — decoding it as
    // base64 silently corrupts the content. Only treat the string as base64
    // when it actually validates as such; otherwise treat it as literal
    // UTF-8 CSV text, matching how Buffer inputs are already handled as-is.
    const buffer =
      typeof raw === "string"
        ? imageUtils.isValidBase64(raw)
          ? Buffer.from(raw, "base64")
          : Buffer.from(raw, "utf-8")
        : raw;
    const name = csv.metadata?.filename || "data.csv";
    // #325 review (round 2): a stalled/hung detector must not block the
    // request indefinitely — wrap with the project's standard withTimeout.
    const result = await withTimeout(
      FileDetector.detectAndProcess(buffer, {
        allowedTypes: ["csv"],
        csvOptions: {
          maxRows: csv.metadata?.maxRows,
          formatStyle: csv.metadata?.formatStyle,
        },
      }),
      CSV_CONTENT_DETECTION_TIMEOUT_MS,
      new Error(
        `Timed out processing CSV content "${name}" after ${CSV_CONTENT_DETECTION_TIMEOUT_MS}ms`,
      ),
    );
    text += `${text ? "\n\n" : ""}## CSV Data from ${name}\n${result.content}`;
  }
  return text;
}

/**
 * Convert advanced content format to provider-specific format
 */
async function convertContentToProviderFormat(
  content: Content[],
  provider: string,
  model: string,
  pdfOptions?: GenerateOptions["pdfOptions"],
  mediaOptions: {
    audioFiles?: MultimodalAudioEntry[];
    outputFormat?: VisionImageOutputFormat;
    attachmentPolicy?: AttachmentPolicy;
  } = {},
): Promise<unknown> {
  const { audioFiles = [], outputFormat, attachmentPolicy } = mediaOptions;
  const textContent = content.find((c) => c.type === "text");
  const imageContent = content.filter((c) => c.type === "image");
  const pdfContent = content.filter((c) => c.type === "pdf");
  const csvContent = content.filter(isCSVContent);

  // Allow empty text when multimodal content is present (enables image-only or PDF-only queries)
  let text = textContent?.text || "";

  // #289: CSV content[] items were silently dropped — fold each into the text.
  if (csvContent.length > 0) {
    text = await appendCsvContentToText(csvContent, text);
  }

  // Audio the provider can actually read counts as multimodal content, on both
  // of the checks below. Computed before the validation rather than after it:
  // a request whose structured `content` carries no text but does carry an
  // attached recording is a complete request, and leaving audio out of
  // `hasMultimodal` rejected it as empty before delivery could be considered.
  //
  // The same flag then keeps it off the text-only early return, which would
  // otherwise hand back a plain string and lose the bytes — the exact drop this
  // change exists to stop, reached through a different branch. Gated on the
  // provider accepting audio so one that cannot keeps the cheaper plain-text
  // shape rather than an array carrying a part it will ignore.
  //
  // Video does not get the same treatment here: native delivery for the two
  // Gemini provider classes never reaches this function with any consequence
  // (both fully own their own request assembly — see the module comment on
  // `appendNativeVideoParts` in googleNativeGemini3/utils.ts, the actual and
  // only place a video clip is attached), so a `deliversVideo` flag here would
  // gate nothing but a value nobody reads.
  const deliversAudio =
    audioFiles.length > 0 && supportsNativeAudio(provider, model);
  const hasMultimodal =
    imageContent.length > 0 || pdfContent.length > 0 || deliversAudio;

  // Validate that we have at least some content
  if (!hasMultimodal && !text) {
    throw new Error("Content must include either text or multimodal content");
  }

  // Text-only case (CSV has already been folded into `text`).
  if (!hasMultimodal) {
    return text;
  }

  // Extract images as Buffer | string array
  const images = imageContent.map((img) => img.data);

  // Extract PDFs in the expected format
  const pdfFiles: MultimodalPdfEntry[] = pdfContent.map((pdf) => ({
    buffer:
      typeof pdf.data === "string" ? Buffer.from(pdf.data, "base64") : pdf.data,
    filename: pdf.metadata?.filename || "document.pdf",
    pageCount: pdf.metadata?.pages ?? null,
    // #258/#260: carry password + canvas-pixel ceiling so a PDF supplied via
    // the advanced `input.content` array gets the same decryption/memory
    // guard as the `input.pdfFiles` path (see `processExplicitPdfFiles`).
    password: pdfOptions?.password,
    maxCanvasPixels: pdfOptions?.maxCanvasPixels,
    scale: pdfOptions?.scale,
    maxPages: pdfOptions?.maxPages,
  }));

  // #309: same aggregate ceiling as `input.pdfFiles`. Without this, moving an
  // over-limit payload from `input.pdfFiles` to `input.content` skipped the
  // check entirely and the request went straight to the provider.
  await enforceAggregatePdfLimits(pdfFiles, provider, {
    trustSuppliedPageCounts: false,
  });

  return await convertMultimodalToProviderFormat(
    text,
    images,
    pdfFiles,
    provider,
    model,
    {
      audioFiles,
      outputFormat,
      attachmentPolicy,
    },
  );
}

/**
 * Check if a string is an internet URL
 */
function isInternetUrl(input: string): boolean {
  // Scheme is case-insensitive (RFC 3986) — "HTTPS://..." must still be a URL,
  // not fall through to the file-path branch and produce a confusing error.
  const lower = input.toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://");
}

/**
 * Download image from URL and convert to base64 data URI
 * Rate-limited to 10 downloads per second to prevent DoS
 * Uses LRU cache to avoid redundant downloads of the same URL
 *
 * The fetch goes through `downloadAttachment`: HTTPS to a public host unless
 * the instance's policy says otherwise, the connection pinned to the vetted
 * addresses, redirects re-validated per hop, body bounded while streaming.
 */
async function downloadImageFromUrl(
  url: string,
  policy: AttachmentPolicy,
): Promise<string> {
  // Check cache first (before rate limiting)
  const cache = getImageCache();
  const cached = cache.get(url);
  if (cached) {
    logger.debug("Using cached image for URL", { url: url.substring(0, 50) });
    return cached.dataUri;
  }

  // Apply rate limiting only if cache missed
  await urlDownloadRateLimiter.acquire();

  try {
    const downloaded = await downloadAttachment(url, {
      policy,
      maxBytes: IMAGE_URL_MAX_BYTES,
      label: "image URL",
      timeoutMs: IMAGE_URL_TIMEOUT_MS,
    });

    // Get content type from headers
    const contentType = downloaded.contentType || "image/jpeg";

    // Validate it's an image
    if (!contentType.startsWith("image/")) {
      throw new Error(
        `URL does not point to an image. Content-Type: ${contentType}`,
      );
    }

    const buffer = downloaded.buffer;

    // Convert to base64 data URI
    const base64 = buffer.toString("base64");
    const dataUri = `data:${contentType};base64,${base64}`;

    // Store in cache for future use
    cache.set(url, dataUri, contentType, buffer);

    return dataUri;
  } catch (error) {
    MultimodalLogger.logError("URL_DOWNLOAD_FAILED", error as Error, { url });
    throw new Error(
      `Failed to download image from ${redactUrlForError(url)}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** 10 MB — the cap `downloadImageFromUrl` has always applied. */
const IMAGE_URL_MAX_BYTES = 10 * 1024 * 1024;

/** Headers plus body for an image URL; the previous 10 s + 30 s budgets, combined. */
const IMAGE_URL_TIMEOUT_MS = 40_000;

/**
 * Get MIME type from an image file extension.
 *
 * Delegates to the canonical registry instead of the six-case switch this used
 * to be. That switch covered png/gif/webp/bmp/tiff and defaulted *everything
 * else* to image/jpeg, so a .heic, .avif, .ico or .jp2 path was labelled JPEG
 * — which meant `needsVisionTranscode()` never fired for it and the raw bytes
 * went to the provider under a MIME type that was simply untrue. Exactly the
 * kind of hand-maintained table this registry exists to delete.
 *
 * The image/jpeg fallback is kept only for genuinely unknown extensions, since
 * callers here have already established they are handling an image.
 */
function getMimeTypeFromExtension(filePath: string): string {
  const entry = lookupByExtension(filePath);
  if (entry?.modality === "image") {
    return entry.mimeTypes[0];
  }
  return "image/jpeg";
}

/**
 * Detect MIME type from buffer magic bytes
 * Returns undefined if format cannot be detected
 */
function detectMimeTypeFromBuffer(buffer: Buffer): string | undefined {
  // JPEG: FF D8 FF
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }

  // GIF: 47 49 46 38 (37|39) 61
  if (
    buffer.length >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP: 52 49 46 46 ?? ?? ?? ?? 57 45 42 50
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return "image/webp";
  }

  // BMP: 42 4D
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return "image/bmp";
  }

  // TIFF: (49 49 2A 00) or (4D 4D 00 2A)
  if (
    buffer.length >= 4 &&
    ((buffer[0] === 0x49 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x2a &&
      buffer[3] === 0x00) ||
      (buffer[0] === 0x4d &&
        buffer[1] === 0x4d &&
        buffer[2] === 0x00 &&
        buffer[3] === 0x2a))
  ) {
    return "image/tiff";
  }

  // The formats above are the ones a provider accepts (or that sharp handles
  // trivially). Everything below is a format NO vision provider accepts, and
  // recognising it here is what lets `needsVisionTranscode()` fire — a Buffer
  // whose format was unrecognised fell through to the image/jpeg default and
  // was shipped to the provider unconverted under a MIME type that was false.
  // Raw Buffers are the most direct way a backend attaches an image, so this
  // was the single biggest hole in the vision-compatibility path.

  // HEIC / HEIF / AVIF: ISO-BMFF `ftyp` box, distinguished by major brand.
  // Shared with the FileDetector so the two cannot drift on brand tables.
  const isoBmffImage = detectIsoBmffImageMimeType(buffer);
  if (isoBmffImage) {
    return isoBmffImage;
  }

  // ICO: 00 00 01 00. Checked after the ftyp probe because an ISO-BMFF file
  // also starts with a zero byte.
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x00 &&
    buffer[1] === 0x00 &&
    buffer[2] === 0x01 &&
    buffer[3] === 0x00
  ) {
    return "image/x-icon";
  }

  // SVG is markup, so it has no byte signature — and without this probe a raw
  // SVG buffer matched nothing, kept processImageToBase64's "image/jpeg"
  // default, and was shipped to the provider as XML labelled as a JPEG.
  // Shared forward scan rather than a local regex: the regex form of this
  // check is a CodeQL js/redos finding (see markupSniff).
  if (looksLikeSvgMarkup(buffer)) {
    return "image/svg+xml";
  }

  // JPEG 2000: the full 12-byte signature box, trailing 0D 0A 87 0A included.
  // Those four bytes are a line-ending probe that a transfer mangling newlines
  // or stripping the eighth bit corrupts, so checking only length and brand
  // accepts exactly the damaged files the signature exists to reject.
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x00 &&
    buffer[1] === 0x00 &&
    buffer[2] === 0x00 &&
    buffer[3] === 0x0c &&
    buffer.toString("latin1", 4, 8) === "jP  " &&
    buffer[8] === 0x0d &&
    buffer[9] === 0x0a &&
    buffer[10] === 0x87 &&
    buffer[11] === 0x0a
  ) {
    return "image/jp2";
  }

  return undefined;
}

/**
 * Convert file path to raw base64 string.
 * Returns raw base64 (not a data: URI) to avoid SSRF validation in AI SDK v6.
 * Uses async fs so a large/slow-filesystem image never blocks the event loop
 * while the size guard (below) or the read itself is in flight.
 */
async function convertFilePathToBase64(
  filePath: string,
  policy: AttachmentPolicy,
): Promise<string> {
  const context = `image file "${filePath}"`;
  let buffer: Buffer;
  try {
    // Roots containment, O_NOFOLLOW open of the real path, regular files
    // only, and a read bounded at the image cap through the same descriptor
    // that was stat'd — so neither a symlink swap nor a file growing under
    // the read gets past the size guard (#257).
    ({ buffer } = await readAttachmentFile(filePath, {
      policy,
      maxBytes: SIZE_LIMITS_BYTES.IMAGE_MAX,
      label: "image file",
    }));
  } catch (error) {
    if (error instanceof NeuroLinkError) {
      throw error;
    }
    const code =
      error instanceof Error ? (error as { code?: unknown }).code : undefined;
    // Only ENOENT means "not found" — EACCES/ELOOP/etc. are real access or
    // filesystem problems that must not be misreported as a missing file.
    if (code === "ENOENT") {
      throw new Error(`Image file not found: ${filePath}`, { cause: error });
    }
    if (code === "ATTACHMENT_NOT_A_FILE") {
      throw new Error(`Image path is not a file: ${filePath}`, {
        cause: error,
      });
    }
    if (code === "ATTACHMENT_TOO_LARGE") {
      // Preserve the typed IMAGE_TOO_LARGE error callers already match on.
      ImageProcessor.validateSize(Number.MAX_SAFE_INTEGER, context);
    }
    throw new Error(
      `Cannot access image file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return ImageProcessor.safeBase64Convert(buffer, context);
}

/**
 * Process a single image input and convert to raw base64 format.
 * IMPORTANT: Returns raw base64 (not a data: URI) to avoid SSRF validation
 * in Vercel AI SDK v6. The SDK calls `new URL(image)` on string values;
 * a data: URI is a valid URL, causing the SDK to "download" it and hit
 * validateDownloadUrl which throws "URL scheme must be http or https, got data:".
 * Passing raw base64 avoids this because `new URL(base64string)` throws and
 * the SDK treats the string as inline base64 data instead.
 */
async function processImageToBase64(
  image: Buffer | string,
  index: number,
  outputFormat?: VisionImageOutputFormat,
  policy: AttachmentPolicy = resolveAttachmentPolicy(),
): Promise<{ imageData: string; mimeType: string }> {
  let imageData: string;
  let mimeType = "image/jpeg"; // Default mime type

  if (typeof image === "string") {
    if (image.startsWith("data:")) {
      // Data URI (including downloaded URLs) - extract mime type and raw base64
      const match = image.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        const declaredMime = match[1];
        // #348: validate against the actual supported-image allowlist, not
        // just the "image/*" prefix — "image/invalid-format" started with
        // "image/" and passed here, only to fail later at the provider.
        // Reuses ImageProcessor's allowlist (itself sourced from
        // imageFormatSupport's SUPPORTED_INPUT_IMAGE_MIME_TYPES) so intake
        // validation can never drift from the set NeuroLink actually accepts.
        if (!ImageProcessor.validateImageFormat(declaredMime)) {
          throw new Error(
            `Unsupported data URI MIME type for image input at index ${index}: "${declaredMime}" (not a supported image format)`,
          );
        }
        mimeType = declaredMime;
        imageData = match[2]; // Raw base64 only — NOT the full data: URI
      } else {
        // #270: a malformed data: URI must fail loudly, not silently pass the
        // raw string through as if it were valid base64 (which corrupts the
        // request and surfaces as an opaque provider error later).
        throw new Error(
          `Malformed image data URI at index ${index} (expected "data:<image/...>;base64,<data>")`,
        );
      }
    } else if (isInternetUrl(image)) {
      // This should not happen as URLs are processed separately
      throw new Error(`Unprocessed URL found in actualImages: ${image}`);
    } else {
      // File path string - convert to raw base64
      try {
        imageData = await convertFilePathToBase64(image, policy);
        mimeType = getMimeTypeFromExtension(image);
      } catch (error) {
        MultimodalLogger.logError("FILE_PATH_CONVERSION", error as Error, {
          index,
          filePath: image,
        });
        // Preserve typed errors (e.g. IMAGE_TOO_LARGE) as-is — don't flatten
        // them into a generic Error and lose the error `code` for callers.
        if (error instanceof NeuroLinkError) {
          throw error;
        }
        throw new Error(
          `Failed to convert file path to base64: ${image}. ${error}`,
          { cause: error },
        );
      }
    }
  } else {
    // Buffer - convert to raw base64 with proper MIME type detection
    const detectedMimeType = detectMimeTypeFromBuffer(image);
    if (detectedMimeType) {
      mimeType = detectedMimeType;
    }
    // #257: guard the buffer size before the unbounded base64 conversion.
    // Delegates to ImageProcessor's shared guard (no local reimplementation).
    ImageProcessor.validateBufferSize(image, `image input at index ${index}`);
    imageData = image.toString("base64");
  }

  // Last line of defence for vision-format compatibility AND orientation.
  // `normalizeVisionImageFormats` handles `input.images` eagerly so the
  // providers that read that array directly (Google AI Studio, Bedrock) see
  // converted/oriented bytes, but images that arrive as URLs are downloaded
  // further downstream and only become bytes here. A no-op for PNG/GIF (which
  // cannot carry an orientation tag) already sent as-is, so the common
  // no-EXIF case is unaffected.
  const needsOrientationCheck = mayCarryExifOrientation(mimeType);
  const needsTranscode = needsVisionTranscode(mimeType);
  const context = `image input at index ${index}`;

  if (needsTranscode) {
    // Guard the decoded bytes, not just the Buffer input. The buffer branch
    // above is already checked, but a data: URI reaches here having only been
    // regex-matched — so an oversized one was handed straight to sharp/ffmpeg,
    // which decode it in full.
    //
    // Sized before the decode rather than after: checking the Buffer would mean
    // allocating the very thing the limit exists to refuse.
    ImageProcessor.validateSize(base64DecodedByteLength(imageData), context);
    const rawImage: Buffer = Buffer.from(imageData, "base64");

    // Both passes need the same decode, so a format in both sets (HEIC,
    // HEIF, TIFF, AVIF) gets one pipeline rather than two — see
    // `toVisionCompatibleImage`'s `autoOrient`.
    const compatible = await toVisionCompatibleImage(rawImage, mimeType, {
      autoOrient: needsOrientationCheck,
      outputFormat,
    });
    if (compatible.converted) {
      imageData = compatible.buffer.toString("base64");
      mimeType = compatible.mimeType;
    }
  } else if (needsOrientationCheck) {
    // Ask a bounded header prefix whether this image needs touching at all
    // before paying for the size guard or a full decode. PNG/JPEG/WebP were
    // previously gated on `needsTranscode` alone — false for all three — so
    // this MIME type reached the provider with no local size check
    // whatsoever. A large image with no orientation tag is never going to be
    // modified by this pass, and must keep reaching the provider exactly as
    // it did before rather than being rejected locally for a limit that
    // exists to bound a decode nothing here needs.
    if (probeBase64ExifOrientation(imageData, mimeType) !== "absent") {
      ImageProcessor.validateSize(base64DecodedByteLength(imageData), context);
      const rawImage: Buffer = Buffer.from(imageData, "base64");
      const oriented = await normalizeImageOrientation(rawImage, mimeType);
      // Re-encoding changes byte length. An oversized result falls back to
      // the already-validated original, matching normalizeVisionImageFormats.
      if (
        oriented.normalized &&
        withinConversionLimit(oriented.buffer, `oriented ${context}`)
      ) {
        imageData = oriented.buffer.toString("base64");
      }
    }
  }

  return { imageData, mimeType };
}

/**
 * Transcode any image in `input.images` that no vision provider accepts,
 * rewriting the entry in place as a PNG data URI.
 *
 * Mutates in place and is idempotent, matching `processUnifiedFilesArray` and
 * `foldMediaAliasesIntoFiles`: the shared multimodal builder and the providers
 * that bypass it (Google AI Studio's and Vertex's native SDK paths, Bedrock's
 * Converse path) can all call it on the same options object without converting
 * anything twice.
 *
 * Entries that are `http(s)` URLs are left alone — they have no bytes yet, and
 * `processImageToBase64` converts them once they are downloaded.
 */
export async function normalizeVisionImageFormats(
  input: GenerateOptions["input"],
  outputFormat?: VisionImageOutputFormat,
  attachmentPolicy: AttachmentPolicy = resolveAttachmentPolicy(),
): Promise<void> {
  const images = input?.images;
  if (!images || images.length === 0) {
    return;
  }

  for (let index = 0; index < images.length; index++) {
    const entry = images[index];
    // ImageWithAltText wraps the payload in `.data`; convert that and keep the
    // alt text attached rather than dropping the wrapper.
    const isWrapped =
      typeof entry === "object" && entry !== null && !Buffer.isBuffer(entry);
    const payload = isWrapped
      ? (entry as ImageWithAltText).data
      : (entry as Buffer | string);

    const source = await readImageSourceForConversion(
      payload,
      attachmentPolicy,
    );
    if (
      !source ||
      (!needsVisionTranscode(source.mimeType) &&
        !mayCarryExifOrientation(source.mimeType))
    ) {
      continue;
    }

    let buffer = source.buffer;
    let mimeType = source.mimeType;
    let changed = false;
    const orientable = mayCarryExifOrientation(mimeType);

    if (needsVisionTranscode(mimeType)) {
      // A format in both sets (HEIC, HEIF, TIFF, AVIF) is oriented inside the
      // transcode's own decode instead of ahead of it. Two sequential passes
      // cost two decodes and two encodes, and the intermediate re-encode is
      // lossy for some of these formats — so the model would read an image a
      // generation worse than the one it could have been sent.
      const compatible = await toVisionCompatibleImage(buffer, mimeType, {
        autoOrient: orientable,
        outputFormat,
      });
      if (compatible.converted) {
        buffer = compatible.buffer;
        mimeType = compatible.mimeType;
        changed = true;
      }
    } else if (orientable) {
      const oriented = await normalizeImageOrientation(buffer, mimeType);
      // Re-encoding changes byte length, so the size guard that gated the
      // read above must run again on the result — a re-encode that grew past
      // the limit must not silently replace an under-limit original.
      if (
        oriented.normalized &&
        withinConversionLimit(
          oriented.buffer,
          `oriented image at index ${index}`,
        )
      ) {
        buffer = oriented.buffer;
        changed = true;
      }
    }

    if (!changed) {
      continue;
    }

    const dataUri = `data:${mimeType};base64,${buffer.toString("base64")}`;
    images[index] = isWrapped
      ? { ...(entry as ImageWithAltText), data: dataUri }
      : dataUri;
  }
}

/**
 * Resolve one `input.images` entry to bytes plus a MIME type, or undefined when
 * it cannot be resolved without a network call.
 *
 * File paths are only read when their extension says the format would need
 * conversion. Reading every attached .png off disk just to confirm it is
 * already compatible would double the I/O of the common case for no benefit.
 */
/**
 * Byte length `Buffer.from(b64, "base64")` will allocate, computed without
 * allocating it.
 *
 * Base64 encodes 3 bytes per 4 characters, so the encoded length settles the
 * decoded length up front. The point is ordering: a size guard applied to the
 * decoded Buffer has already paid for the allocation it exists to prevent, so
 * every base64 site here checks this first and decodes second — the same shape
 * as the file-path branch, which stats before it reads.
 *
 * This bounds the decode, not the whole request: the encoded string is already
 * resident by the time we see it, so an oversized payload still costs its own
 * length in memory. What it removes is the second, larger allocation on top.
 *
 * Whitespace is skipped because the decoder ignores it, which keeps the count
 * exact rather than a conservative over-estimate that would reject legitimate
 * payloads sitting just under the limit.
 */
function base64DecodedByteLength(base64: string): number {
  let significant = 0;
  let padding = 0;
  for (let i = 0; i < base64.length; i++) {
    const code = base64.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      continue;
    }
    significant++;
    if (code === 61) {
      padding++;
    }
  }
  return Math.max(0, Math.floor(significant / 4) * 3 - padding);
}

/**
 * Base64 characters sufficient to decode at least
 * {@link EXIF_PROBE_PREFIX_BYTES} bytes, rounded up to a 4-character group so
 * the slice below always starts at the beginning of the encoded stream.
 */
const EXIF_PROBE_BASE64_CHARS = Math.ceil(EXIF_PROBE_PREFIX_BYTES / 3) * 4;

/**
 * `probeExifOrientation`, but for a still-encoded data-URI payload: decodes
 * only its leading {@link EXIF_PROBE_BASE64_CHARS} characters rather than the
 * whole string, the same bounded-prefix trade `probeFileExifOrientation`
 * makes for a local file. This is what lets `processImageToBase64` ask "does
 * this image need touching at all?" before it pays for the size guard or a
 * full decode — see the call site for why that ordering is the point.
 *
 * Reports `"inconclusive"` on any decode failure rather than propagating it:
 * the caller's full-size path handles that verdict correctly already.
 */
function probeBase64ExifOrientation(
  base64: string,
  mimeType: string,
): ExifOrientationProbe {
  try {
    const window =
      base64.length <= EXIF_PROBE_BASE64_CHARS
        ? base64
        : base64.slice(0, EXIF_PROBE_BASE64_CHARS);
    return probeExifOrientation(Buffer.from(window, "base64"), mimeType);
  } catch {
    return "inconclusive";
  }
}

/**
 * Whether a payload is small enough to hand to an image decoder, reported
 * rather than thrown. See {@link readImageSourceForConversion} for why this
 * pass degrades instead of failing.
 */
function withinConversionByteLimit(bytes: number, context: string): boolean {
  try {
    ImageProcessor.validateSize(bytes, context);
    return true;
  } catch (error) {
    logger.warn(
      `[messageBuilder] Skipping vision-format conversion for ${context}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

function withinConversionLimit(buffer: Buffer, context: string): boolean {
  return withinConversionByteLimit(buffer.length, context);
}

/**
 * Ask a file's own header bytes whether it carries an EXIF orientation,
 * reading at most {@link EXIF_PROBE_PREFIX_BYTES} to find out.
 *
 * This is what keeps the orientation pass off the JPEG hot path. Without it,
 * widening the conversion gate to cover orientation means every local `.jpg`
 * and `.webp` is stat'd, read into memory in full and handed to a decoder,
 * purely to discover that the overwhelming majority carry no tag — new I/O
 * on the single most common image input there is.
 *
 * Reports `"inconclusive"` on any read failure rather than propagating it:
 * the full read that follows will hit the same problem a few lines later,
 * where the existing handler already turns it into a warning and a skipped
 * conversion. Failing here instead would only duplicate that.
 */
async function probeFileExifOrientation(
  path: string,
  mimeType: string,
  size: number,
): Promise<ExifOrientationProbe> {
  // The caller has already stat'd, so a small file costs a small buffer
  // rather than the window's full width.
  const window = Math.min(Math.max(size, 0), EXIF_PROBE_PREFIX_BYTES);
  if (window === 0) {
    return "inconclusive";
  }
  let handle: FileHandle | undefined;
  try {
    // `path` is the symlink-resolved real path from `resolveAttachmentPath`;
    // O_NOFOLLOW refuses a link swapped in since.
    handle = await openAsync(
      path,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const prefix = Buffer.alloc(window);
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    return probeExifOrientation(prefix.subarray(0, bytesRead), mimeType);
  } catch {
    return "inconclusive";
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readImageSourceForConversion(
  payload: Buffer | string,
  policy: AttachmentPolicy,
): Promise<{ buffer: Buffer; mimeType: string } | undefined> {
  // Both in-memory shapes are size-checked before they can reach a decoder,
  // the same way the file-path branch below is. `withinConversionLimit`
  // reports rather than throws, because this whole pass is best-effort: an
  // image too large to convert is left in its original format for the
  // downstream guard to reject, which is what an unconvertible image already
  // does. Throwing here would turn a normalisation step into a hard failure.
  if (Buffer.isBuffer(payload)) {
    const mimeType = detectMimeTypeFromBuffer(payload);
    if (!mimeType || !withinConversionLimit(payload, "image buffer")) {
      return undefined;
    }
    return { buffer: payload, mimeType };
  }
  if (typeof payload !== "string") {
    return undefined;
  }
  if (payload.startsWith("data:")) {
    const match = payload.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
      return undefined;
    }
    if (
      !withinConversionByteLimit(
        base64DecodedByteLength(match[2]),
        "image data URI",
      )
    ) {
      return undefined;
    }
    return { buffer: Buffer.from(match[2], "base64"), mimeType: match[1] };
  }
  if (isInternetUrl(payload)) {
    return undefined;
  }
  const mimeType = getMimeTypeFromExtension(payload);
  const transcodable = needsVisionTranscode(mimeType);
  if (!transcodable && !mayCarryExifOrientation(mimeType)) {
    return undefined;
  }
  try {
    // Preflight the size before reading. Conversion replaces the entry with a
    // data URI, which bypasses processImageToBase64's buffer-size guard — so
    // without this a large local HEIC/TIFF/BMP was read fully into memory and
    // then re-encoded, with no limit applied at either step. The same applies
    // to a local JPEG read only for its EXIF tag: still bounded before the read.
    // Containment first: a path outside the instance's roots is refused
    // before anything about it is read, and everything below opens the real
    // path this returned.
    const real = await resolveAttachmentPath(payload, policy, "image file");
    const { size } = await statAsync(real);
    ImageProcessor.validateSize(size, `image at ${safeBasename(payload)}`);
    // A file whose only reason to be here is the orientation question gets
    // that question answered from its header, and is not read at all when the
    // answer is no. A transcodable format is exempt: its bytes are needed
    // whatever the orientation turns out to be, so a probe would be pure
    // overhead.
    if (
      !transcodable &&
      (await probeFileExifOrientation(real, mimeType, size)) === "absent"
    ) {
      return undefined;
    }
    const { buffer } = await readAttachmentFile(real, {
      policy,
      maxBytes: SIZE_LIMITS_BYTES.IMAGE_MAX,
      label: "image file",
    });
    ImageProcessor.validateBufferSize(
      buffer,
      `image at ${safeBasename(payload)}`,
    );
    return { buffer, mimeType };
  } catch (error) {
    // The path may be a signed URL or carry credentials in query params, so it
    // is redacted rather than interpolated verbatim (see logSanitize).
    logger.warn(
      `[messageBuilder] Could not read ${redactUrlForError(payload)} for image ` +
        `format conversion: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/**
 * Convert simple images format to Vercel AI SDK format with smart auto-detection
 * - URLs: Downloaded and converted to base64 for Vercel AI SDK compatibility
 * - Local files: Converted to base64 for Vercel AI SDK compatibility
 * - Buffers/Data URIs: Processed normally
 * - Supports alt text for accessibility (included as context in text parts)
 */
async function convertSimpleImagesToProviderFormat(
  text: string,
  images: Array<Buffer | string | ImageWithAltText>,
  provider: string,
  _model: string,
  outputFormat?: VisionImageOutputFormat,
  attachmentPolicy: AttachmentPolicy = resolveAttachmentPolicy(),
): Promise<Array<TextPart | ImagePart>> {
  // Validate image count against provider-specific limits before processing
  ProviderImageAdapter.validateImageCount(images.length, provider, _model);

  // For Vercel AI SDK, we need to return the content in the standard format
  // The Vercel AI SDK will handle provider-specific formatting internally

  // IMPORTANT: Generate alt text descriptions BEFORE URL downloading to maintain correct image numbering
  // This ensures image numbers match the original order provided by users, even if some URLs fail to download
  const altTextDescriptions = images
    .map((image, idx) => {
      const altText = extractAltText(image);
      return altText ? `[Image ${idx + 1}: ${altText}]` : null;
    })
    .filter(Boolean);

  // Build enhanced text with alt text context for accessibility
  // NOTE: Alt text is appended to the user's prompt as contextual information because most AI providers
  // don't have native alt text fields in their APIs. This approach ensures accessibility metadata
  // is preserved and helps AI models better understand image content.
  const enhancedText =
    altTextDescriptions.length > 0
      ? `${text}\n\nImage descriptions for context: ${altTextDescriptions.join(" ")}`
      : text;

  // Smart auto-detection: separate URLs from actual image data
  // Also track alt text for each image
  const urlImages: Array<{ url: string; altText?: string }> = [];
  const actualImages: Array<{ data: Buffer | string; altText?: string }> = [];

  images.forEach((image, _index) => {
    const imageData = extractImageData(image);
    const altText = extractAltText(image);

    if (typeof imageData === "string" && isInternetUrl(imageData)) {
      // Internet URL - will be downloaded and converted to base64
      urlImages.push({ url: imageData, altText });
    } else {
      // Actual image data (file path, Buffer, data URI) - process for Vercel AI SDK
      actualImages.push({ data: imageData, altText });
    }
  });

  // Download URL images and add to actual images
  for (const { url, altText } of urlImages) {
    try {
      const downloadedDataUri = await downloadImageFromUrl(
        url,
        attachmentPolicy,
      );
      actualImages.push({ data: downloadedDataUri, altText });
    } catch (error) {
      MultimodalLogger.logError(
        "URL_DOWNLOAD_FAILED_SKIPPING",
        error as Error,
        { url },
      );
      // Continue processing other images even if one URL fails
      logger.warn(
        `Failed to download image from ${url}, skipping: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const content: Array<TextPart | ImagePart> = [
    { type: "text", text: enhancedText },
  ];

  // Process all images (including downloaded URLs) for Vercel AI SDK.
  // Sequential for...of (not Promise.all) to preserve image ordering and
  // keep the original forEach's one-at-a-time error semantics.
  for (const [index, { data: image }] of actualImages.entries()) {
    try {
      // Use helper function to process image and reduce nesting depth
      const { imageData, mimeType } = await processImageToBase64(
        image,
        index,
        outputFormat,
        attachmentPolicy,
      );

      content.push({
        type: "image" as const,
        image: imageData,
        mimeType: mimeType,
      } as ImagePart);
    } catch (error) {
      MultimodalLogger.logError("ADD_IMAGE_TO_CONTENT", error as Error, {
        index,
        provider,
      });
      throw error;
    }
  }

  return content;
}

/**
 * Convert multimodal content (images + PDFs) to provider format
 */
async function convertMultimodalToProviderFormat(
  text: string,
  images: Array<Buffer | string | ImageWithAltText>,
  // The canonical entry shape (#309) rather than a fourth copy of it inline —
  // which is what let the render knobs stop short of this function.
  pdfFiles: MultimodalPdfEntry[],
  provider: string,
  model: string,
  // Bundled rather than two more positional params: a 7th would trip the
  // repo's `max-params` ceiling of 6.
  mediaOptions: {
    audioFiles?: MultimodalAudioEntry[];
    outputFormat?: VisionImageOutputFormat;
    attachmentPolicy?: AttachmentPolicy;
  } = {},
): Promise<Array<TextPart | ImagePart | FilePart>> {
  const { audioFiles = [], outputFormat } = mediaOptions;
  const attachmentPolicy =
    mediaOptions.attachmentPolicy ?? resolveAttachmentPolicy();
  const content: Array<TextPart | ImagePart | FilePart> = [
    { type: "text", text },
  ];

  // Add images if present
  if (images.length > 0) {
    const imageContent = await convertSimpleImagesToProviderFormat(
      "",
      images,
      provider,
      model,
      outputFormat,
      attachmentPolicy,
    );
    if (Array.isArray(imageContent)) {
      imageContent.forEach((item) => {
        if (item.type !== "text") {
          content.push(item);
        }
      });
    }
  }

  // Attach audio to providers that can listen. The metadata summary was
  // already appended to `text` during detection, so this adds the recording
  // itself rather than replacing the description — a model asked "how long is
  // this?" keeps the exact answer, and one asked "what is said?" can now
  // answer at all.
  if (audioFiles.length > 0 && supportsNativeAudio(provider, model)) {
    for (const audio of audioFiles) {
      // Derived from the trimmed basename so a directory containing a dot
      // (`/srv/v1.2/recording`) cannot be mistaken for the file's extension.
      const base = safeBasename(audio.filename);
      const dot = base.lastIndexOf(".");
      const extension = dot > 0 ? base.slice(dot) : ".bin";
      const compatible = await toProviderCompatibleAudio(
        audio.buffer,
        audio.mimeType,
        extension,
      );
      // A conversion that could not run leaves a container the provider does
      // not accept. Sending it anyway turns a metadata answer into an opaque
      // HTTP 400, so it is skipped and the summary stands.
      if (needsAudioTranscode(compatible.mimeType)) {
        logger.warn(
          `[Audio] Skipping native delivery of ${base}: ` +
            `${compatible.mimeType} is not accepted by ${provider} and could ` +
            `not be converted. The metadata summary was still included.`,
        );
        continue;
      }
      content.push({
        type: "file" as const,
        data: compatible.buffer,
        mediaType: compatible.mimeType,
      });
      logger.info(
        `[Audio] ✅ Added to content (native audio): ${base}` +
          `${compatible.converted ? ` (converted to ${compatible.mimeType})` : ""}`,
      );
    }
  }

  // Video is deliberately not attached here. This function's output — an AI
  // SDK `content` array — only ever reaches a real request for providers that
  // call `BaseProvider`'s shared message building unmodified, and neither
  // Gemini provider class does: `GoogleAIStudioProvider.generate()` and
  // `GoogleVertexProvider.generate()` are full overrides that never call
  // `super.generate()`, and `BaseProvider.stream()`'s early multimodal check
  // builds a `messages` value only to test `hasVideoFrames()` on it before
  // discarding it — so a video part built here never travels anywhere. The
  // one delivery mechanism both Gemini front ends actually use is the
  // hand-built `inlineData` request in `appendNativeVideoParts`
  // (googleNativeGemini3/utils.ts), which carries its own aggregate-ceiling
  // enforcement. An earlier version of this function duplicated that
  // ceiling check here too, permanently inert and with no test able to
  // reach it — that duplicate has been removed rather than left as a second
  // place the same bug could be introduced without either delivery or a
  // failing test ever showing it.

  // Check if provider supports native PDF processing
  const supportsNativePDF = PDFProcessor.supportsNativePDF(provider);

  if (supportsNativePDF) {
    // Add PDFs using Vercel AI SDK standard format (works for providers with native PDF support)
    content.push(
      ...pdfFiles.map((pdf): FilePart => {
        logger.info(
          `[PDF] ✅ Added to content (native PDF format): ${pdf.filename}`,
        );
        return {
          type: "file" as const,
          data: pdf.buffer,
          mediaType: "application/pdf",
        };
      }),
    );
  } else {
    // No native PDF support: inline the PDF's text layer, clearly labeled per
    // file. Image-only conversion sent content a text-only backend can never
    // read — observed live as the model flatly claiming no file was attached
    // — and for proxy providers (litellm/openrouter) supportsVision() is a
    // pass-through, so vision cannot be trusted to carry the content either.
    // Text is therefore always included (primary for text-only backends,
    // extra grounding otherwise); page images are appended below only when
    // the provider may actually see them. A PDF with no text layer (pure
    // scan) gets an explicit note rather than silence, so the model
    // acknowledges an unreadable attachment instead of denying it exists.
    const providerCanSeeImages = ProviderImageAdapter.supportsVision(
      provider,
      model,
    );
    for (const pdf of pdfFiles) {
      const name = safeBasename(pdf.filename);
      try {
        const { PDFParse } = await import("pdf-parse");
        const parser = new PDFParse({
          data: new Uint8Array(pdf.buffer),
          ...(pdf.password ? { password: pdf.password } : {}), // #258
        });
        try {
          const extracted = await parser.getText();
          // pdf-parse appends a "-- n of N --" marker after every page, so
          // extracted.text is never empty; a scan is detected from the
          // per-page text instead.
          const pageTexts = extracted?.pages?.map((page) => page.text) ?? [
            extracted?.text ?? "",
          ];
          const hasTextLayer = pageTexts.some((text) => text.trim().length > 0);
          const pdfText = hasTextLayer ? (extracted?.text ?? "").trim() : "";
          if (pdfText.length > 0) {
            content.push({
              type: "text" as const,
              text: `\n[Attached PDF: ${name}]\n${pdfText}\n[End of PDF: ${name}]`,
            });
            logger.info(
              `[PDF→Text] ✅ Extracted text for non-vision provider ${provider}: ${name} (${pdfText.length} chars)`,
            );
          } else if (providerCanSeeImages) {
            content.push({
              type: "text" as const,
              text: `\n[Attached PDF: ${name} — no extractable text layer (likely a scanned document); page images are attached below.]`,
            });
            logger.warn(
              `[PDF→Text] ${name} has no text layer; page images follow`,
            );
          } else {
            content.push({
              type: "text" as const,
              text: `\n[Attached PDF: ${name} — no extractable text layer (likely a scanned document); its contents are unavailable to this text-only model.]`,
            });
            logger.warn(
              `[PDF→Text] ${name} has no text layer; provider ${provider} cannot see images — content unavailable`,
            );
          }
        } finally {
          await parser.destroy?.();
        }
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        logger.error(`[PDF→Text] ❌ Failed to parse ${name}: ${errorMessage}`);
        // #258: password errors are actionable and must surface. pdf-parse
        // raises pdf.js's PasswordException (not our typed PDF_PASSWORD_*
        // codes), so detect by name/message shape. When the provider can see
        // images, defer the throw to the image-conversion path below — it
        // raises the canonical typed error with the "supply the password"
        // guidance callers and tests rely on.
        const isPasswordError =
          (error as { name?: string })?.name === "PasswordException" ||
          /password/i.test(errorMessage);
        if (isPasswordError) {
          if (!providerCanSeeImages) {
            throw error;
          }
          // Image branch will produce the canonical typed password error.
          continue;
        }
        content.push({
          type: "text" as const,
          text: `\n[Attached PDF: ${name} — could not be parsed (${errorMessage}); its contents are unavailable.]`,
        });
      }
    }
    // Page images in addition to the text, for providers that may actually
    // see them (vision models, and proxies whose upstream might).
    if (providerCanSeeImages) {
      logger.info(
        `[PDF→Image] Provider ${provider} doesn't support native PDF. Converting ${pdfFiles.length} PDF(s) to images...`,
      );

      for (const pdf of pdfFiles) {
        try {
          const effectiveMaxPages =
            pdf.maxPages ?? PDF_LIMITS.DEFAULT_MAX_PAGES;

          // #302: stream pages one at a time instead of materialising every
          // rendered page before any of them reaches `content` — this is the
          // path generate()/stream() callers actually exercise, so it must
          // carry the memory characteristic convertToImagesStream was built
          // for. Per-page ordering, error isolation (#294) and the resulting
          // message content are kept identical to the batch path below;
          // only how the pages are produced changes.
          const pageErrors: Array<{ page: number; error: string }> = [];
          let convertedCount = 0;

          for await (const page of PDFImageConverter.convertToImagesStream(
            pdf.buffer,
            {
              // #297: this is the only PDF→image call the product actually makes,
              // and it used to hardcode scale 2.0 — silently overriding the
              // lowered PDF_LIMITS.DEFAULT_SCALE and keeping the memory cost the
              // issue reports (a 100-page render at 2.0 is ~776MB; 1.5 is ~44%
              // fewer pixels per page). Callers can raise it back per request.
              scale: pdf.scale ?? PDF_LIMITS.DEFAULT_SCALE,
              // Page ceiling guards token overflow; also now caller-adjustable
              // rather than a constant nothing could reach.
              maxPages: effectiveMaxPages,
              ...(pdf.password ? { password: pdf.password } : {}), // #258
              ...(pdf.maxCanvasPixels
                ? { maxCanvasPixels: pdf.maxCanvasPixels }
                : {}), // #260
            },
          )) {
            if (page.error) {
              // #294: per-page isolation — a failed page is recorded and
              // skipped, not thrown, so the rest of the document still
              // reaches the model.
              pageErrors.push({ page: page.pageIndex, error: page.error });
              continue;
            }
            convertedCount++;
            // Add each page as an ImagePart (raw base64, not data: URI — see SSRF note above)
            content.push({
              type: "image" as const,
              image: page.image,
              mimeType: "image/png",
            } as ImagePart);

            logger.debug(
              `[PDF→Image] Added page ${page.pageIndex} of ${pdf.filename}`,
            );
          }

          // Batch's convertToImages throws when nothing converted (either a
          // zero-page PDF or every page failed) instead of returning an empty
          // result; convertToImagesStream has no such guard (it simply yields
          // nothing / all-error pages), so replicate that contract explicitly
          // to keep the two paths' failure behavior identical.
          if (convertedCount === 0) {
            if (pageErrors.length > 0) {
              throw new Error(
                `All ${pageErrors.length} page(s) failed to render. First error: ${pageErrors[0].error}`,
              );
            }
            throw new Error(
              "PDF has 0 pages. Cannot convert empty PDF to images.",
            );
          }

          // The renderer stops at maxPages, so a longer document is silently
          // truncated — say so rather than letting the model answer from a
          // partial document as though it had the whole thing.
          //
          // Keyed on the cap being reached, not on pdf.pageCount: that field is
          // null whenever `input.content` omits `metadata.pages`, which is the
          // common case, so a page-count comparison would simply never fire
          // there. Reaching the cap is also unambiguous — a short count caused by
          // per-page render failures (#294 isolates those into `errors`) would
          // otherwise be misreported as a maxPages truncation.
          if (convertedCount >= effectiveMaxPages) {
            logger.warn(
              `[PDF→Image] ${safeBasename(pdf.filename)} hit the ${effectiveMaxPages}-page ` +
                `conversion limit. Any pages beyond that were not sent — the model may be ` +
                `answering from a partial document. Raise pdfOptions.maxPages or split the file.`,
            );
          }
          if (pageErrors.length > 0) {
            logger.warn(
              `[PDF→Image] ${safeBasename(pdf.filename)}: ${pageErrors.length} page(s) ` +
                `failed to render and were omitted (page ${pageErrors.map((e) => e.page).join(", ")}).`,
            );
          }

          logger.info(
            `[PDF→Image] ✅ Converted ${pdf.filename}: ${convertedCount} page(s) → images`,
          );
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          logger.error(
            `[PDF→Image] ❌ Failed to convert ${pdf.filename}: ${errorMessage}`,
          );

          // #258: password errors are already actionable typed errors — re-throw
          // them unwrapped so the "supply a password" guidance isn't buried.
          const code = (error as { code?: string })?.code;
          if (
            code === "PDF_PASSWORD_REQUIRED" ||
            code === "PDF_INCORRECT_PASSWORD"
          ) {
            throw error;
          }

          // Re-throw so the user knows PDF processing failed. The inlined
          // text layer above does NOT soften this: conversion failures
          // include caller mistakes (e.g. an invalid maxCanvasPixels, #260)
          // that must surface rather than be silently downgraded.
          throw new Error(
            `PDF to image conversion failed for ${pdf.filename}: ${errorMessage}. ` +
              `Provider ${provider} doesn't support native PDFs and image conversion failed.`,
            { cause: error },
          );
        }
      }
    }
  }

  return content;
}

/**
 * Type guard for FileWithMetadata objects.
 */
function isFileWithMetadata(file: FileInput): file is FileWithMetadata {
  return (
    typeof file === "object" &&
    !Buffer.isBuffer(file) &&
    "buffer" in file &&
    "filename" in file
  );
}

/**
 * Extract filename from file input.
 * Supports Buffers (generic name), strings (path/URL), and FileWithMetadata objects.
 */
function extractFilename(file: FileInput, index: number = 0): string {
  if (isFileWithMetadata(file)) {
    return file.filename;
  }
  if (typeof file === "string") {
    if (file.startsWith("http")) {
      try {
        const url = new URL(file);
        return url.pathname.split("/").pop() || `file-${index + 1}`;
      } catch {
        return `file-${index + 1}`;
      }
    }
    return (
      file.split("/").pop() || file.split("\\").pop() || `file-${index + 1}`
    );
  }
  return `file-${index + 1}`;
}

/**
 * Get the byte size of a file input.
 * For FileWithMetadata: returns buffer.length.
 * For Buffers: returns buffer.length.
 * For strings that are file paths: returns the stat size.
 * For URLs/data URIs: returns a rough estimate from string length.
 */
function getFileSize(file: FileInput): number {
  if (isFileWithMetadata(file)) {
    return file.buffer.length;
  }
  if (Buffer.isBuffer(file)) {
    return file.length;
  }
  if (typeof file === "string" && existsSync(file)) {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  }
  // For URLs and data URIs, use string length as rough estimate
  return typeof file === "string" ? file.length : 0;
}

/**
 * Get a Buffer from a file input.
 * For FileWithMetadata: returns the buffer property.
 * For Buffers: returns as-is.
 * For file paths: reads the file.
 * For URLs/data URIs: returns null (not supported for lazy registration).
 */
async function getFileBuffer(
  file: FileInput,
  policy: AttachmentPolicy,
): Promise<Buffer | null> {
  if (isFileWithMetadata(file)) {
    return file.buffer;
  }
  if (Buffer.isBuffer(file)) {
    return file;
  }
  if (typeof file === "string" && getFileSource(file) === "path") {
    try {
      const read = await readAttachmentFile(file, {
        policy,
        maxBytes: ATTACHED_FILE_READ_CAP_BYTES,
        label: "attached file",
      });
      return read.buffer;
    } catch {
      return null;
    }
  }
  // URLs and data URIs can't be lazily registered (need download first)
  return null;
}

/**
 * Determine the source type of a file input.
 */
function getFileSource(file: FileInput): "buffer" | "path" | "url" | "datauri" {
  if (isFileWithMetadata(file)) {
    return "buffer";
  }
  if (Buffer.isBuffer(file)) {
    return "buffer";
  }
  if (typeof file === "string") {
    if (file.startsWith("data:")) {
      return "datauri";
    }
    if (file.startsWith("http://") || file.startsWith("https://")) {
      return "url";
    }
    if (existsSync(file)) {
      return "path";
    }
  }
  return "buffer";
}

/**
 * Whether a file must be processed eagerly rather than lazily referenced.
 *
 * The lazy path registers a file and injects a short textual *preview* in place
 * of the file itself. Whether that is an acceptable trade depends entirely on
 * whether a description of the file can answer questions about it:
 *
 *   pdf    lazy -> preview carries the extracted text   ✔ content survives
 *   image  lazy -> preview carries ~98 chars of prose   ✘ the pixels are gone
 *
 * An image is the case where the bytes ARE the content: no prose summary
 * substitutes for them, so the model receives a description of a file instead
 * of the file. Measured end-to-end on `release`, asking "what number is
 * written in this image?":
 *
 *   tiny.png  1.6 KB -> "7391"              (under TINY_MAX, eager, correct)
 *   big.png    11 KB -> NOTHING_RECEIVED    (lazy, image never arrived)
 *   big.jpg    19 KB -> NOTHING_RECEIVED
 *
 * 10 KB is far below any real photo, so this affected essentially every image
 * attached by path — an ordinary JPEG, not just unusual formats.
 *
 * Images were only the most visible case. The same reasoning generalises to
 * every type whose content is not text, which is why the rule below is stated
 * as an exclusion — preview lazily what a text slice can faithfully represent,
 * process everything else — rather than as a list of media types. See
 * {@link isEagerType} for what that costs and buys per modality.
 *
 * Audio deserves a note because it is the case most likely to look fine while
 * being broken: its message carries a metadata block — duration, codec, sample
 * rate — that answers exactly the questions ("how long is it?", "what sample
 * rate?") a test is most tempted to ask, and answers them correctly with no
 * audio whatsoever attached. A test asking those questions passes against a
 * model that received nothing.
 *
 * Note this costs no extra memory: `tryRegisterFileReference` already calls
 * `getFileBuffer()` and reads the whole file to register it. The lazy path was
 * never lazy about reading — only about processing — so the difference here is
 * simply whether the bytes survive.
 */
function isEagerMultimodalFile(file: FileInput): boolean {
  if (typeof file === "string") {
    return isEagerType(inferFileTypeFromExtension(file));
  }
  if (Buffer.isBuffer(file)) {
    return isEagerType(inferFileTypeFromBuffer(file));
  }

  // A `FileWithMetadata` carries two independent declarations, and either is
  // enough on its own: the shape exists for Slack/Curator-style uploads that
  // arrive as bytes plus a mimetype, so its `filename` may be extensionless or
  // simply wrong. Reading them as a `??` chain let the first *recognised* name
  // win outright — `recording.txt` with `mimetype: "audio/mpeg"` classified as
  // text, stayed lazy, and never reached the native-audio path this change
  // exists to feed. A file is kept lazy only when nothing about it disagrees.
  const declared = [
    inferFileTypeFromExtension(file.filename),
    inferFileTypeFromMimetype(file.mimetype),
  ];
  if (declared.some(isEagerType)) {
    return true;
  }

  // The buffer sniff is a last resort rather than a third vote, because it is
  // partly a substring scan: an HTML page with an inline `<svg>` icon in its
  // head would otherwise be pulled onto the eager path and sent in full, which
  // is the opposite of what the size tiers are for. It speaks only when neither
  // declaration did.
  return declared.every((type) => type === undefined)
    ? isEagerType(inferFileTypeFromBuffer(file.buffer))
    : false;
}

/**
 * Whether a routing type must be processed rather than previewed.
 *
 * "svg" is a separate routing type rather than a sub-case of "image" (it goes
 * to the sanitizer, not to a vision encoder), but it is still an image as far
 * as this decision is concerned: its markup IS its content, and previewing it
 * away leaves the model with nothing. Accepting both keeps this correct
 * whichever of the two type vocabularies the caller's map uses.
 *
 * Audio and video join them, for one shared reason: the lazy path never runs
 * the detection branch that produces their model-visible content — the decoded
 * audio buffer, the extracted video keyframes — so a lazily registered file is
 * summarised away no matter what the dispatch side is willing to send.
 *
 * Video is the clearest demonstration that this is a delivery problem and not a
 * format one. Keyframe extraction is identical across containers (three frames,
 * ~38 KB each, for every one of mp4/wmv/flv/mpg/m2ts), and a frame pulled from
 * any of them shows the test token perfectly legibly. Yet only mp4 answered
 * correctly, because Gemini accepts an mp4 natively and never needed the
 * frames; every container it cannot decode returned NOTHING_RECEIVED, since the
 * frames that would have carried the answer were never extracted. Making video
 * eager fixed all four at once.
 *
 * Documents and archives are here for the same reason once removed. The lazy
 * preview is a truncated slice of the raw bytes, so it is only ever faithful
 * for a file that IS text. A .rtf sliced raw is RTF control words, and a
 * .bz2/.xz/.zst is compressed bytes — the model was told "binary file of
 * unknown type" about files whose processors extract them cleanly.
 *
 * Which leaves plain text and CSV on the lazy path, and they are exactly the
 * cases it was built for: a truncated sample of a large CSV is a faithful
 * sample, and the file tools can read the rest on demand.
 */
function isEagerType(type: string | undefined): boolean {
  return type !== undefined && type !== "text" && type !== "csv";
}

/**
 * Infer a routing type from a caller-declared mimetype.
 *
 * Only images matter here — this exists so the eager/lazy decision can read a
 * mimetype hint — and "application/octet-stream" is deliberately ignored,
 * because it is the opaque sentinel a caller sends when it knows nothing, not
 * a claim about content.
 */
function inferFileTypeFromMimetype(mimetype?: string): string | undefined {
  if (!mimetype) {
    return undefined;
  }
  const normalized = mimetype.split(";")[0].trim().toLowerCase();
  // "application/octet-stream" is deliberately absent from the registry side of
  // this lookup: it is the opaque sentinel a caller sends when it knows
  // nothing, not a claim about content, and treating it as one would let a
  // shrugging uploader force a routing decision.
  if (normalized === "application/octet-stream") {
    return undefined;
  }
  const exact = MIMETYPE_TYPE_MAP[normalized];
  if (exact) {
    return exact;
  }
  // A family fallback for types the registry does not enumerate — `audio/webm`,
  // `image/x-something`. The leading segment is enough to decide eager vs lazy
  // even when the exact codec is unknown to us.
  const family = normalized.split("/")[0];
  return family === "image" || family === "audio" || family === "video"
    ? family
    : undefined;
}

/**
 * Try to register a file with the FileReferenceRegistry for lazy processing.
 * Returns true if registration succeeded, false if it failed (caller should
 * fall through to full processing).
 */
async function tryRegisterFileReference(
  file: FileInput,
  fileSize: number,
  registry: FileReferenceRegistry,
  index: number = 0,
  policy: AttachmentPolicy = resolveAttachmentPolicy(),
  owner: FileOwner = {},
): Promise<boolean> {
  try {
    const buffer = await getFileBuffer(file, policy);
    if (!buffer) {
      return false;
    }
    const filename = extractFilename(file, index);
    const mimetype =
      typeof file === "object" && !Buffer.isBuffer(file)
        ? file.mimetype
        : undefined;
    await registry.register(buffer, getFileSource(file), {
      filename,
      mimetype,
      owner,
    });
    logger.info(
      `[FileDetector] Registered "${filename}" (${(fileSize / 1024).toFixed(0)} KB) ` +
        `as lazy reference — skipping upfront processing`,
    );
    return true;
  } catch (regError) {
    logger.warn(
      `[FileDetector] Failed to register file as reference, falling back to full processing: ${
        regError instanceof Error ? regError.message : String(regError)
      }`,
    );
    return false;
  }
}

/**
 * Get a language hint for code fencing based on MIME type or filename extension.
 * Returns the language identifier for markdown code blocks, or null for generic text.
 */
function getLanguageHint(mimeType: string, filename: string): string | null {
  // Try MIME type first
  const mimeMap: Record<string, string> = {
    "text/javascript": "javascript",
    "text/typescript": "typescript",
    "text/x-python": "python",
    "text/x-java-source": "java",
    "text/x-go": "go",
    "text/x-rustsrc": "rust",
    "text/x-ruby": "ruby",
    "text/x-php": "php",
    "text/x-c": "c",
    "text/x-c++": "cpp",
    "text/x-csharp": "csharp",
    "text/x-swift": "swift",
    "text/x-kotlin": "kotlin",
    "text/x-scala": "scala",
    "text/x-shellscript": "bash",
    "text/x-powershell": "powershell",
    "text/x-sql": "sql",
    "text/x-r": "r",
    "text/x-lua": "lua",
    "text/x-perl": "perl",
    "text/x-dart": "dart",
    "text/x-elixir": "elixir",
    "text/x-erlang": "erlang",
    "text/x-haskell": "haskell",
    "text/x-clojure": "clojure",
    "text/x-lisp": "lisp",
    "text/html": "html",
    "text/css": "css",
    "text/markdown": "markdown",
    "application/json": "json",
    "application/xml": "xml",
    "text/xml": "xml",
    "application/yaml": "yaml",
    "application/x-yaml": "yaml",
  };
  const lower = mimeType.toLowerCase().split(";")[0].trim();
  if (mimeMap[lower]) {
    return mimeMap[lower];
  }

  // Fallback: try extension from filename
  const ext = filename.split(".").pop()?.toLowerCase();
  if (!ext) {
    return null;
  }
  const extMap: Record<string, string> = {
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    jsx: "javascript",
    ts: "typescript",
    tsx: "typescript",
    py: "python",
    java: "java",
    go: "go",
    rs: "rust",
    rb: "ruby",
    php: "php",
    c: "c",
    cpp: "cpp",
    cc: "cpp",
    h: "c",
    hpp: "cpp",
    cs: "csharp",
    swift: "swift",
    kt: "kotlin",
    kts: "kotlin",
    scala: "scala",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    ps1: "powershell",
    sql: "sql",
    r: "r",
    lua: "lua",
    pl: "perl",
    perl: "perl",
    dart: "dart",
    ex: "elixir",
    exs: "elixir",
    erl: "erlang",
    hs: "haskell",
    clj: "clojure",
    lisp: "lisp",
    vim: "vim",
    html: "html",
    htm: "html",
    css: "css",
    md: "markdown",
    markdown: "markdown",
    json: "json",
    xml: "xml",
    yaml: "yaml",
    yml: "yaml",
    toml: "toml",
    ini: "ini",
    cfg: "ini",
  };
  return extMap[ext] || null;
}

function buildCSVToolInstructions(filePath: string): string {
  return `\n**NOTE**: You can perform calculations directly on the CSV data shown above. For advanced operations on the full file (counting by column, grouping, etc.), you may optionally use the analyzeCSV tool with filePath="${filePath}".\n\nExample: analyzeCSV(filePath="${filePath}", operation="count_by_column", column="merchant_id")\n\n`;
}
