/**
 * Vertex video model ids and the per-model limits validated before a request
 * is sent. Veo runs on `:predictLongRunning`, Gemini Omni on the Interactions
 * API; `isGeminiOmniVideoModel()` is the routing test.
 *
 * @see https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/video/generate-videos-from-text
 */

import { inModelFamily } from "../providers/rules/modelFamilies.js";

/** Veo models callable through `output.video.model` on the vertex provider. */
export const VERTEX_VEO_VIDEO_MODELS = [
  "veo-3.1-generate-001",
  "veo-3.1-fast-generate-001",
  "veo-3.1-lite-generate-001",
] as const;

/** Gemini Omni video models (Interactions API). 1.2 Flash is the GA model. */
export const GEMINI_OMNI_VIDEO_MODELS = [
  "gemini-omni-1.2-flash",
  "gemini-omni-1.1-flash-preview",
  "gemini-omni-flash-preview",
] as const;

/** Every video model id the vertex video handler knows. */
export const VERTEX_VIDEO_MODELS = [
  ...VERTEX_VEO_VIDEO_MODELS,
  ...GEMINI_OMNI_VIDEO_MODELS,
] as const;

/**
 * True when `model` is a Gemini Omni video model (routes to the Interactions
 * API). The pattern is `modelFamilies.geminiOmniVideo` in model-families.json.
 */
export function isGeminiOmniVideoModel(model: string | undefined): boolean {
  return typeof model === "string" && inModelFamily("geminiOmniVideo", model);
}

/** True when `model` is a Veo id the Vertex handler passes through (`modelFamilies.veoVideo`). */
export function isVeoVideoModel(model: string | undefined): boolean {
  return typeof model === "string" && inModelFamily("veoVideo", model);
}

/** Limits from Google's Omni docs. An unlisted model id gets the 1.2 limits. */
export const GEMINI_OMNI_LIMITS: Readonly<
  Record<
    string,
    {
      minSeconds: number;
      maxSeconds: number;
      resolutions: readonly string[];
    }
  >
> = {
  "gemini-omni-1.2-flash": {
    minSeconds: 3,
    maxSeconds: 15,
    resolutions: ["360p", "720p", "1080p", "4k"],
  },
  "gemini-omni-1.1-flash-preview": {
    minSeconds: 3,
    maxSeconds: 10,
    resolutions: ["360p", "720p", "1080p", "4k"],
  },
  "gemini-omni-flash-preview": {
    minSeconds: 3,
    maxSeconds: 10,
    resolutions: ["720p"],
  },
};

/** First/last-frame clips are capped at 10 s on every Omni model. */
export const GEMINI_OMNI_FIRST_LAST_FRAME_MAX_SECONDS = 10;
/** Extend adds 3-10 s per turn. */
export const GEMINI_OMNI_EXTEND_MIN_SECONDS = 3;
export const GEMINI_OMNI_EXTEND_MAX_SECONDS = 10;
/** Reference images: up to 6 for a new clip, up to 2 with edit / extend. */
export const GEMINI_OMNI_MAX_REFERENCE_IMAGES = 6;
export const GEMINI_OMNI_MAX_EDIT_REFERENCE_IMAGES = 2;
