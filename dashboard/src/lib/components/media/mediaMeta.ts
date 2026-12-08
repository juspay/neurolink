import type {
  DashboardMediaAvatarOptions,
  DashboardMediaImageOptions,
  DashboardMediaJob,
  DashboardMediaMode,
  DashboardMediaMusicOptions,
  DashboardMediaPptOptions,
  DashboardMediaRequest,
  DashboardMediaVideoOptions,
} from "@nl-types";

/**
 * The five generation modes and the option vocabularies the SDK types enumerate: `ImageGenOptions`,
 * `VideoOutputOptions`, `MusicOptions`, `AvatarOptions`, `PPTOutputOptions`. Nothing here is a control
 * the SDK does not have.
 */
export type ModeMeta = {
  id: DashboardMediaMode;
  label: string;
  lead: string;
  promptLabel: string;
  placeholder: string;
};

const MODE_META: Record<DashboardMediaMode, ModeMeta> = {
  image: {
    id: "image",
    label: "Image",
    lead: "Text to image through ImageGenService — Imagen on Vertex, DALL·E / gpt-image on OpenAI.",
    promptLabel: "Prompt",
    placeholder:
      "A product photo of noise-cancelling headphones on a marble desk, soft window light",
  },
  video: {
    id: "video",
    label: "Video",
    lead: "Image to video: one frame plus a prompt, animated by Veo on Vertex, Kling, Runway or a Replicate model.",
    promptLabel: "Motion prompt",
    placeholder: "Slow push-in on the headphones while the light drifts across the desk",
  },
  music: {
    id: "music",
    label: "Music",
    lead: "Text to music or sound with Beatoven, ElevenLabs Music, Lyria or MusicGen on Replicate.",
    promptLabel: "Prompt",
    placeholder: "Warm lo-fi beat with a soft piano hook, late-night study mood",
  },
  avatar: {
    id: "avatar",
    label: "Avatar",
    lead: "A portrait plus narration (text through TTS, or your own audio) → a lip-synced talking-head video with D-ID, HeyGen or MuseTalk.",
    promptLabel: "What the avatar says",
    placeholder:
      "Hi, I'm Riya from Acme support. Your refund of ₹2,499 is on its way and settles within 24 hours.",
  },
  ppt: {
    id: "ppt",
    label: "PPT",
    lead: "A presentation written by a text model and laid out as a .pptx — pages, theme, audience and tone are yours or the model's.",
    promptLabel: "Topic",
    placeholder:
      "Quarterly payments review: refund rates, dispute outcomes and the UPI settlement change",
  },
};

export const MODE_IDS: DashboardMediaMode[] = ["image", "video", "music", "avatar", "ppt"];
export const MODES: ModeMeta[] = MODE_IDS.map((id) => MODE_META[id]);

export function modeMeta(mode: DashboardMediaMode): ModeMeta {
  return MODE_META[mode];
}

export const IMAGE_ASPECTS: NonNullable<DashboardMediaImageOptions["aspectRatio"]>[] = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
];
export const IMAGE_STYLES: NonNullable<DashboardMediaImageOptions["style"]>[] = [
  "realistic",
  "photorealistic",
  "artistic",
  "cartoon",
  "anime",
  "watercolor",
  "oil-painting",
  "sketch",
  "digital-art",
  "3d-render",
];
export const VIDEO_RESOLUTIONS: NonNullable<DashboardMediaVideoOptions["resolution"]>[] = [
  "720p",
  "1080p",
];
export const VIDEO_ASPECTS: NonNullable<DashboardMediaVideoOptions["aspectRatio"]>[] = [
  "16:9",
  "9:16",
  "1:1",
];
/** Veo takes 4 / 6 / 8 s; Kling and Runway 5 / 10 s. */
export const VIDEO_LENGTHS = [4, 5, 6, 8, 10];
export const MUSIC_FORMATS: NonNullable<DashboardMediaMusicOptions["format"]>[] = [
  "mp3",
  "wav",
  "flac",
  "ogg",
];
export const AVATAR_QUALITIES: NonNullable<DashboardMediaAvatarOptions["quality"]>[] = [
  "standard",
  "hd",
];
export const AVATAR_FORMATS: NonNullable<DashboardMediaAvatarOptions["format"]>[] = [
  "mp4",
  "webm",
  "mov",
];
export const PPT_THEMES: NonNullable<DashboardMediaPptOptions["theme"]>[] = [
  "modern",
  "corporate",
  "creative",
  "minimal",
  "dark",
];
export const PPT_AUDIENCES: NonNullable<DashboardMediaPptOptions["audience"]>[] = [
  "business",
  "students",
  "technical",
  "general",
];
export const PPT_TONES: NonNullable<DashboardMediaPptOptions["tone"]>[] = [
  "professional",
  "casual",
  "educational",
  "persuasive",
];
export const PPT_ASPECTS: NonNullable<DashboardMediaPptOptions["aspectRatio"]>[] = ["16:9", "4:3"];

export type MediaDraft = {
  image: DashboardMediaImageOptions;
  video: DashboardMediaVideoOptions;
  music: DashboardMediaMusicOptions;
  avatar: DashboardMediaAvatarOptions;
  ppt: DashboardMediaPptOptions;
};

/** The SDK defaults, where it has one; otherwise unset so the provider's own default applies. */
export function newDraft(): MediaDraft {
  return {
    image: { aspectRatio: "1:1", numberOfImages: 1 },
    video: { aspectRatio: "16:9", audio: true },
    music: { duration: 30, format: "mp3" },
    avatar: { quality: "standard", format: "mp4" },
    ppt: { pages: 10, generateAIImages: true, aspectRatio: "16:9" },
  };
}

/** What still stops a request in this mode from being sent. */
export function requestProblems(
  mode: DashboardMediaMode,
  prompt: string,
  draft: MediaDraft,
): string[] {
  const problems: string[] = [];
  const text = prompt.trim();
  if (!text) problems.push(mode === "avatar" ? "Write what the avatar says." : "Write a prompt.");
  if (mode === "video" && !draft.video.image) problems.push("Video needs an input image.");
  if (mode === "avatar" && !draft.avatar.image) problems.push("Avatar needs a portrait image.");
  if (mode === "ppt" && (draft.ppt.pages < 5 || draft.ppt.pages > 50))
    problems.push("A presentation is 5 to 50 slides.");
  return problems;
}

export function buildRequest(
  mode: DashboardMediaMode,
  prompt: string,
  draft: MediaDraft,
): DashboardMediaRequest {
  const text = prompt.trim();
  switch (mode) {
    case "image":
      return { mode, prompt: text, options: draft.image };
    case "video":
      return { mode, prompt: text, options: draft.video };
    case "music":
      return { mode, prompt: text, options: draft.music };
    case "avatar":
      return { mode, prompt: text, options: draft.avatar };
    case "ppt":
      return { mode, prompt: text, options: draft.ppt };
  }
}

export function statusTone(status: DashboardMediaJob["status"]): "ok" | "warn" | "err" | "live" {
  switch (status) {
    case "done":
      return "ok";
    case "failed":
      return "err";
    case "running":
      return "live";
    default:
      return "warn";
  }
}

export function statusLabel(status: DashboardMediaJob["status"]): string {
  return status === "done"
    ? "Done"
    : status === "failed"
      ? "Failed"
      : status === "running"
        ? "Running"
        : "Queued";
}
