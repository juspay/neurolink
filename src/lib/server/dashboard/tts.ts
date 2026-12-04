/**
 * `GET /v1/audio/voices` and `POST /v1/audio/speech`: the dashboard's view of
 * the SDK's text-to-speech handlers (`TTSProcessor`, `voice/index.ts`).
 *
 * The seven shipped handlers are registered at start-up only when their
 * credentials are in the environment (`registerDefaultTTSHandlers()`), so
 * "configured" here means "registered and `isConfigured()`", or "the user
 * stored their own key for it". An own key never touches the process-wide
 * registry: a handler built from it lives for one request.
 *
 * Nothing here knows about sessions, budgets or HTTP; the route in
 * `routes/dashboardRoutes.ts` owns those. There is no TTS row in the SDK's
 * pricing table, so the route records a speech request at a cost of zero.
 */

import type {
  DashboardTtsFailure,
  DashboardTtsProviderInfo,
  DashboardTtsProviderSpec,
  DashboardTtsServerVoice,
  DashboardTtsSpeechFormat,
  DashboardTtsSpeechOutput,
  TTSAudioFormat,
  TTSHandler,
  TTSResult,
  TTSVoice,
} from "../../types/index.js";
import { MEDIA_HANDLER_CATALOG } from "../../factories/mediaHandlerCatalog.js";
import { logger } from "../../utils/logger.js";
import { TTS_ERROR_CODES, TTSProcessor } from "../../utils/ttsProcessor.js";
import { createWavFile } from "../../voice/audio-utils.js";

/** Longest message the route repeats to the browser; a provider body can be pages long. */
const MAX_MESSAGE_LENGTH = 600;

/** The sample rate assumed for raw PCM a handler returns without naming one. */
const DEFAULT_PCM_SAMPLE_RATE = 44_100;

/**
 * What each handler reads for its credentials, keyed by its catalog id. The
 * catalog (`MEDIA_HANDLER_CATALOG`) owns the ids and aliases; this table adds
 * the label and the variables, which the catalog does not carry.
 */
const TTS_PROVIDER_DETAILS: Readonly<
  Record<
    string,
    Pick<
      DashboardTtsProviderSpec,
      "label" | "envVars" | "ownKeyCapable" | "ownKeyExtraField"
    >
  >
> = {
  "google-ai": {
    label: "Google Cloud Text-to-Speech",
    envVars: ["GOOGLE_APPLICATION_CREDENTIALS"],
    ownKeyCapable: false,
  },
  "openai-tts": {
    label: "OpenAI TTS",
    envVars: ["OPENAI_API_KEY"],
    ownKeyCapable: true,
  },
  elevenlabs: {
    label: "ElevenLabs",
    envVars: ["ELEVENLABS_API_KEY"],
    ownKeyCapable: true,
  },
  "azure-tts": {
    label: "Azure Speech",
    envVars: ["AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION"],
    ownKeyCapable: true,
    ownKeyExtraField: "region",
  },
  "fish-audio": {
    label: "Fish Audio",
    envVars: ["FISH_AUDIO_API_KEY"],
    ownKeyCapable: true,
  },
  sixtydb: {
    label: "60db",
    envVars: ["SIXTYDB_API_KEY"],
    ownKeyCapable: true,
  },
  cartesia: {
    label: "Cartesia",
    envVars: ["CARTESIA_API_KEY"],
    ownKeyCapable: true,
  },
};

/** The shipped TTS providers in catalog order; the first configured one is the default. */
export const DASHBOARD_TTS_PROVIDERS: readonly DashboardTtsProviderSpec[] =
  MEDIA_HANDLER_CATALOG.filter((entry) => entry.kind === "tts").map(
    (entry): DashboardTtsProviderSpec => {
      const details = TTS_PROVIDER_DETAILS[entry.name] ?? {
        label: entry.name,
        envVars: [],
        ownKeyCapable: false,
      };
      return {
        id: entry.name,
        aliases: entry.aliases ?? [],
        ...details,
      };
    },
  );

const TTS_PROVIDER_BY_NAME: ReadonlyMap<string, DashboardTtsProviderSpec> =
  new Map(
    DASHBOARD_TTS_PROVIDERS.flatMap((spec) => [
      [spec.id, spec] as const,
      ...spec.aliases.map((alias) => [alias, spec] as const),
    ]),
  );

/** The TTS provider named by id or alias (case-insensitive), or undefined. */
export function resolveTtsProvider(
  name: string,
): DashboardTtsProviderSpec | undefined {
  const trimmed = name.trim().toLowerCase();
  return trimmed.length > 0 ? TTS_PROVIDER_BY_NAME.get(trimmed) : undefined;
}

/** "ELEVENLABS_API_KEY" or "AZURE_SPEECH_KEY and AZURE_SPEECH_REGION". */
export function describeTtsProviderConfiguration(
  spec: DashboardTtsProviderSpec,
): string {
  return spec.envVars.length > 0
    ? spec.envVars.join(" and ")
    : "its credentials";
}

/** Every provider's variables, for the "nothing configured" refusal: "ELEVENLABS_API_KEY (elevenlabs), …". */
export function describeTtsConfiguration(): string {
  return DASHBOARD_TTS_PROVIDERS.map(
    (spec) => `${describeTtsProviderConfiguration(spec)} (${spec.id})`,
  ).join(", ");
}

/**
 * Register the shipped handlers whose keys are in the environment. The
 * registry does this on `registerAllProviders()`; calling it again is a no-op,
 * and a server whose first TTS request arrives before any generation ran must
 * not list an empty roster.
 */
export async function ensureTtsHandlersRegistered(): Promise<void> {
  try {
    const { registerDefaultTTSHandlers } = await import("../../voice/index.js");
    registerDefaultTTSHandlers();
  } catch (error) {
    logger.warn("[Dashboard] TTS handler registration failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The process-wide handler for a provider when its environment credentials configure it. */
export function houseTtsHandler(
  spec: DashboardTtsProviderSpec,
): TTSHandler | undefined {
  const handler = TTSProcessor.getHandler(spec.id);
  return handler !== undefined && handler.isConfigured() ? handler : undefined;
}

/**
 * A handler built from the user's own stored key, for this request only.
 * Returns undefined for a provider no key can drive (Google's handler wants a
 * service-account file).
 */
export async function ownKeyTtsHandler(
  spec: DashboardTtsProviderSpec,
  slice: Record<string, string>,
): Promise<TTSHandler | undefined> {
  const apiKey = slice.apiKey;
  if (!spec.ownKeyCapable || typeof apiKey !== "string" || apiKey === "") {
    return undefined;
  }
  const voice = await import("../../voice/index.js");
  switch (spec.id) {
    case "openai-tts":
      return new voice.OpenAITTS(apiKey);
    case "elevenlabs":
      return new voice.ElevenLabsTTS(apiKey);
    case "azure-tts":
      return new voice.AzureTTS(apiKey, slice.region);
    case "fish-audio":
      return new voice.FishAudioTTS(apiKey);
    case "sixtydb":
      return new voice.SixtyDBTTS(apiKey);
    case "cartesia":
      return new voice.CartesiaTTS(apiKey);
    default:
      return undefined;
  }
}

/**
 * The roster `GET /v1/audio/voices` answers with. `ownKeyProviders` are the
 * ids the user stored a key for; a provider is configured when the
 * environment or such a key configures it, and the first configured one is
 * the default a request without `provider` runs on.
 */
export function listTtsProviders(
  ownKeyProviders: ReadonlySet<string>,
): DashboardTtsProviderInfo[] {
  let defaultChosen = false;
  return DASHBOARD_TTS_PROVIDERS.map((spec) => {
    const ownKey = spec.ownKeyCapable && ownKeyProviders.has(spec.id);
    const configured = ownKey || houseTtsHandler(spec) !== undefined;
    const isDefault = configured && !defaultChosen;
    if (isDefault) {
      defaultChosen = true;
    }
    return {
      id: spec.id,
      label: spec.label,
      configured,
      default: isDefault,
      ownKey,
      envVars: [...spec.envVars],
    };
  });
}

/** `TTSVoice` → the wire shape, with the provider named on every entry. */
export function toDashboardTtsVoices(
  voices: readonly TTSVoice[],
  provider: string,
): DashboardTtsServerVoice[] {
  return voices.map((voice) => ({
    id: voice.id,
    name: voice.name,
    provider,
    ...(voice.languageCode ? { language: voice.languageCode } : {}),
    ...(voice.gender ? { gender: voice.gender } : {}),
  }));
}

/** The voices a handler offers, or undefined when it cannot list them (not every handler can). */
export async function listHandlerVoices(
  handler: TTSHandler,
  languageCode?: string,
): Promise<TTSVoice[] | undefined> {
  const listVoices = handler.getVoices;
  if (typeof listVoices !== "function") {
    return undefined;
  }
  return listVoices.call(handler, languageCode);
}

const CONTENT_TYPE_OF: Record<DashboardTtsSpeechFormat, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  opus: 'audio/ogg; codecs="opus"',
};

/** The `TTSOptions.format` a requested container maps to. */
export function toTtsAudioFormat(
  format: DashboardTtsSpeechFormat,
): TTSAudioFormat {
  return format;
}

/**
 * The bytes to serve for `requested`. A handler asked for `wav` may answer
 * with headerless PCM (ElevenLabs labels it `pcm16`); the browser cannot play
 * that, so it is wrapped in a RIFF header here. Any other mismatch is served
 * as what the handler produced, labelled by its real format.
 */
export function finalizeSpeechAudio(
  result: TTSResult,
  requested: DashboardTtsSpeechFormat,
): DashboardTtsSpeechOutput {
  if (requested === "wav" && result.format === "pcm16") {
    return {
      bytes: createWavFile(
        result.buffer,
        result.sampleRate ?? DEFAULT_PCM_SAMPLE_RATE,
        1,
        16,
      ),
      contentType: CONTENT_TYPE_OF.wav,
      format: "wav",
      providerFormat: result.format,
    };
  }
  const served = servedFormatOf(result.format, requested);
  return {
    bytes: result.buffer,
    contentType: CONTENT_TYPE_OF[served],
    format: served,
    providerFormat: result.format,
  };
}

/** The container label for what a handler returned, falling back to the request when it names none the wire knows. */
function servedFormatOf(
  produced: TTSAudioFormat,
  requested: DashboardTtsSpeechFormat,
): DashboardTtsSpeechFormat {
  switch (produced) {
    case "mp3":
    case "mpeg":
    case "mpga":
      return "mp3";
    case "wav":
      return "wav";
    case "ogg":
    case "opus":
      return "opus";
    default:
      return requested;
  }
}

/** The first line of a message, bounded: never a stack, never a page of provider body. */
function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length > MAX_MESSAGE_LENGTH
    ? `${line.slice(0, MAX_MESSAGE_LENGTH - 1)}…`
    : line;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isRetriable(error: unknown): boolean | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const retriable = (error as { retriable?: unknown }).retriable;
  return typeof retriable === "boolean" ? retriable : undefined;
}

/** `TTSError` codes that describe the request, not the provider's availability. */
const REQUEST_FAULT_CODES: ReadonlySet<string> = new Set<string>([
  TTS_ERROR_CODES.EMPTY_TEXT,
  TTS_ERROR_CODES.TEXT_TOO_LONG,
  TTS_ERROR_CODES.INVALID_INPUT,
  TTS_ERROR_CODES.PROVIDER_NOT_SUPPORTED,
  TTS_ERROR_CODES.PROVIDER_NOT_CONFIGURED,
]);

/**
 * Classify what a handler threw. Every shipped handler throws a `TTSError`
 * with a code; a request fault (empty or over-long text, a provider that is
 * not configured) is the caller's to fix, everything else is the provider
 * being unavailable to this server right now.
 */
export function classifyTtsFailure(
  error: unknown,
  provider: string,
): DashboardTtsFailure {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const message =
    firstLine(raw) || `The ${provider} text-to-speech provider did not answer.`;
  const code = errorCodeOf(error);
  const retriable = isRetriable(error);
  const details: Record<string, unknown> = {
    provider,
    ...(code !== undefined ? { ttsCode: code } : {}),
    ...(retriable !== undefined ? { retryable: retriable } : {}),
  };
  return {
    code:
      code !== undefined && REQUEST_FAULT_CODES.has(code)
        ? "DASHBOARD_VALIDATION"
        : "DASHBOARD_PROVIDER_UNAVAILABLE",
    message,
    details,
  };
}

/**
 * The checks `TTSProcessor.synthesize()` runs before a handler, for the
 * own-key path that calls a handler directly: the text must not be blank and
 * must fit the handler's cap. Returns the trimmed text, or the refusal.
 */
export function preflightSpeechText(
  text: string,
  handler: TTSHandler,
  provider: string,
): string | DashboardTtsFailure {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return {
      code: "DASHBOARD_VALIDATION",
      message: "input must not be blank.",
      details: { provider },
    };
  }
  const max = TTSProcessor.maxTextLengthFor(provider);
  const limit = handler.maxTextLength ?? max;
  if (trimmed.length > limit) {
    return {
      code: "DASHBOARD_VALIDATION",
      message: `input is ${trimmed.length} characters; ${provider} takes at most ${limit}.`,
      details: { provider, textLength: trimmed.length, maxLength: limit },
    };
  }
  return trimmed;
}
