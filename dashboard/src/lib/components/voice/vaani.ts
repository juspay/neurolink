/**
 * Vaani's model, in the dashboard: the engines, script policy, format targets, settings and their
 * defaults, the dictionary entry and the history record, and `transcriptionConfig()` — THE request
 * builder shared by the live stream and every whole-recording request, so a recording transcribed
 * later (retry, Files) gets exactly what a live dictation gets.
 *
 * Field names and defaults match the Vaani desktop app; only what a browser cannot do is adapted
 * (no focused app → an app name typed in Settings, no per-app target detection → one target chosen
 * on the page).
 */
import type {
  DashboardTranscribeDecision,
  DashboardTranscribeDictionaryEntry,
  DashboardTranscribeStreamConfig,
} from "@nl-types";

export type EngineInfo = {
  id: string;
  label: string;
  detail: string;
  /** Indic engines fall back to the English engine and skip the routing probe. */
  isIndic: boolean;
  /** `browser` runs in this page (Whistle); everything else is a server provider. */
  source: "server" | "browser";
};

/** The in-page Whistle engine's id in settings; never sent to the server. */
export const WHISTLE_ENGINE = "whistle";

export const VAANI_ENGINES: readonly EngineInfo[] = [
  {
    id: "bodhan",
    label: "Indic engine (mixed script)",
    detail:
      "22 Indian languages and English, detected per sentence. Indian words in their own script, English in Latin.",
    isIndic: true,
    source: "server",
  },
  {
    id: "bodhan-latin",
    label: "Indic engine, Latin letters",
    detail: "The same speech, written entirely in Latin letters.",
    isIndic: true,
    source: "server",
  },
  {
    id: "bodhan-flex",
    label: "Indic engine, native script",
    detail: "Everything in the native script, English words too.",
    isIndic: true,
    source: "server",
  },
  {
    id: "spark",
    label: "English engine (fastest)",
    detail: "Lowest latency. English and Hinglish only; not for Tamil, Telugu or Kannada.",
    isIndic: false,
    source: "server",
  },
  {
    id: "spark-diarized",
    label: "English engine for meetings",
    detail: "The English engine with each speaker told apart, for recordings of several people.",
    isIndic: false,
    source: "server",
  },
];

export const WHISTLE_INFO: EngineInfo = {
  id: WHISTLE_ENGINE,
  label: "Whistle (on this device)",
  detail:
    "Runs in this browser; nothing leaves the machine and no server is needed. English and six European languages only, no dictionary correction.",
  isIndic: false,
  source: "browser",
};

/** A server provider Vaani has no label for (`indic`, `whisper`, …), shown by its own name. */
export function otherEngine(name: string): EngineInfo {
  return {
    id: name,
    label: name,
    detail: "Another engine this server is configured with.",
    isIndic: false,
    source: "server",
  };
}

export function engineInfo(id: string): EngineInfo {
  if (id === WHISTLE_ENGINE) return WHISTLE_INFO;
  return VAANI_ENGINES.find((e) => e.id === id) ?? otherEngine(id);
}

export function isIndicEngine(id: string): boolean {
  return engineInfo(id).isIndic;
}

/** How Indian-language words are written. */
export type ScriptPolicy = "latin" | "native" | "asSpoken";

export const SCRIPT_POLICIES: ReadonlyArray<{
  id: ScriptPolicy;
  title: string;
  detail: string;
  example: string | null;
  label: string;
}> = [
  {
    id: "latin",
    title: "Latin letters",
    detail: "Hinglish, Tanglish. Best for Slack and code.",
    example: "Kal meeting hai at 3",
    label: 'Latin letters (Hinglish: "kal meeting hai")',
  },
  {
    id: "native",
    title: "Native script",
    detail: "Indian words in their own script, English stays English.",
    example: "कल meeting है at 3",
    label: 'Native script ("कल meeting है")',
  },
  {
    id: "asSpoken",
    title: "As heard",
    detail: "Exactly what the engine writes, no conversion.",
    example: null,
    label: "As the engine writes it",
  },
];

/** Where dictated text goes, which decides how the server formats it (`correction.format.target`). */
export type FormatTarget = "terminal" | "code" | "chat" | "email" | "notes" | "prose";

export const FORMAT_TARGETS: ReadonlyArray<{ id: FormatTarget; label: string; detail: string }> = [
  {
    id: "terminal",
    label: "Terminal",
    detail: "Spoken symbols (dot slash, dash dash, pipe), lower-case start, never a new line.",
  },
  {
    id: "code",
    label: "Code",
    detail: "Spoken symbols, no capital on the first word, - for lists.",
  },
  { id: "chat", label: "Chat", detail: "No closing full stop; new lines never send the message." },
  { id: "email", label: "Email", detail: "Paragraphs and • lists." },
  { id: "notes", label: "Notes", detail: "Headings and - lists." },
  { id: "prose", label: "Writing", detail: "Sentences, paragraphs and • lists." },
];

export function targetLabel(id: string | undefined): string {
  return FORMAT_TARGETS.find((t) => t.id === id)?.label ?? "Writing";
}

/** Vaani's language menu. */
export const LANGUAGE_CHOICES: ReadonlyArray<{ code: string; name: string }> = [
  { code: "", name: "Detect automatically" },
  { code: "en", name: "English" },
  { code: "hi", name: "Hindi" },
  { code: "bn", name: "Bengali" },
  { code: "gu", name: "Gujarati" },
  { code: "kn", name: "Kannada" },
  { code: "ml", name: "Malayalam" },
  { code: "mr", name: "Marathi" },
  { code: "or", name: "Odia" },
  { code: "pa", name: "Punjabi" },
  { code: "ta", name: "Tamil" },
  { code: "te", name: "Telugu" },
  { code: "ur", name: "Urdu" },
];

/** The languages the in-browser Whistle model reads; any other pin is sent as auto-detect. */
export const WHISTLE_LANGUAGES: readonly string[] = ["en", "de", "fr", "es", "it", "nl", "pl"];

export function languageName(code: string | undefined | null): string {
  if (!code) return "";
  return LANGUAGE_CHOICES.find((l) => l.code === code)?.name ?? code.toUpperCase();
}

/** Dictionary limits, as the server enforces them (≤500 terms, ≤64 heard-as each). */
export const MAX_TERMS = 500;
export const MAX_HEARD_AS = 64;
/** History kept per user, as Vaani keeps it. */
export const MAX_HISTORY = 500;
/** Output languages per stream (server cap). */
export const MAX_OUTPUT_LANGUAGES = 8;

export type DictEntry = {
  id: string;
  term: string;
  heardAs: string[];
  meaning: string;
};

/** `DictEntry.wire`: heard-as without blanks, meaning only when there is one. */
export function dictWire(entry: DictEntry): DashboardTranscribeDictionaryEntry {
  const wire: DashboardTranscribeDictionaryEntry = {
    term: entry.term,
    heardAs: entry.heardAs.filter((h) => h.length > 0),
  };
  if (entry.meaning) wire.meaning = entry.meaning;
  return wire;
}

/** Vaani's first-run dictionary. */
export function seedDictionary(): DictEntry[] {
  return [
    {
      id: newId(),
      term: "Vaani",
      heardAs: ["vani", "vaany", "bani"],
      meaning: "this dictation app",
    },
  ];
}

export type DictationOutcome = "copied" | "shown" | "failed";

/** One dictation in History, plus what the browser can keep. */
export type Dictation = {
  id: string;
  /** Epoch ms. */
  date: number;
  /** What you said: the engine's text before correction. */
  raw: string;
  /** What Vaani wrote. */
  text: string;
  app?: string;
  language?: string;
  engine?: string;
  seconds: number;
  latencyMs?: number;
  outcome: DictationOutcome;
  note?: string;
  /** Key of the recording in IndexedDB; absent when it was not kept. */
  audioId?: string;
  target?: string;
  commandsApplied?: number;
  /** How the text arrived: `stream`, `http`, `stream (partial)`, `whistle`, `file`, `retry`. */
  via?: string;
  /** The dictionary guard's verdicts, so a term's use is visible. */
  decisions?: DashboardTranscribeDecision[];
  /** What the server's correction did, in its own words. */
  steps?: string[];
  /** Output-language renderings, by tag. */
  outputs?: Record<string, string>;
  /** Set for a recording uploaded on the Files tab. */
  fileName?: string;
};

export function dictationWords(d: Dictation): number {
  return d.text.split(/\s+/u).filter(Boolean).length;
}

/** Vaani's settings, minus what only a Mac has (trigger keys, Accessibility, clipboard restore, shadow mode). */
export type VaaniSettings = {
  engine: string;
  script: ScriptPolicy;
  cleanup: boolean;
  /** Empty = detect. */
  language: string;
  /** Tell the server which app the text is for. */
  appContext: boolean;
  /** The app the text will be pasted into (the browser cannot see the app in focus). */
  appName: string;
  /** Format for the target (spoken commands, per-app style). Off = plain text. */
  formatting: boolean;
  /** Let the server write by meaning (lists, steps, paragraphs, 25%, links, terms). Slower. */
  smartFormat: boolean;
  target: FormatTarget;
  outputLanguages: string[];
  sounds: boolean;
  /** Double-tap Space to keep listening hands-free. */
  doubleTapHandsFree: boolean;
  /** Copy each finished dictation to the clipboard. */
  autoCopy: boolean;
};

export const DEFAULT_SETTINGS: VaaniSettings = {
  engine: "bodhan",
  script: "latin",
  cleanup: true,
  language: "",
  appContext: true,
  appName: "",
  formatting: true,
  smartFormat: true,
  target: "prose",
  outputLanguages: [],
  sounds: true,
  doubleTapHandsFree: true,
  autoCopy: true,
};

const SCRIPT_IDS: readonly string[] = SCRIPT_POLICIES.map((s) => s.id);
const TARGET_IDS: readonly string[] = FORMAT_TARGETS.map((t) => t.id);

/** Every field optional on disk, so adding a setting never resets the others. */
export function readSettings(raw: unknown): VaaniSettings {
  const d = DEFAULT_SETTINGS;
  if (!raw || typeof raw !== "object") return { ...d, outputLanguages: [] };
  const o = raw as Record<string, unknown>;
  const bool = (key: keyof VaaniSettings, fallback: boolean): boolean =>
    typeof o[key] === "boolean" ? (o[key] as boolean) : fallback;
  const str = (key: keyof VaaniSettings, fallback: string): string =>
    typeof o[key] === "string" ? (o[key] as string) : fallback;
  const script = str("script", d.script);
  const target = str("target", d.target);
  return {
    engine: str("engine", d.engine) || d.engine,
    script: (SCRIPT_IDS.includes(script) ? script : d.script) as ScriptPolicy,
    cleanup: bool("cleanup", d.cleanup),
    language: str("language", d.language),
    appContext: bool("appContext", d.appContext),
    appName: str("appName", d.appName).slice(0, 100),
    formatting: bool("formatting", d.formatting),
    smartFormat: bool("smartFormat", d.smartFormat),
    target: (TARGET_IDS.includes(target) ? target : d.target) as FormatTarget,
    outputLanguages: Array.isArray(o.outputLanguages)
      ? o.outputLanguages
          .filter((x): x is string => typeof x === "string")
          .slice(0, MAX_OUTPUT_LANGUAGES)
      : [],
    sounds: bool("sounds", d.sounds),
    doubleTapHandsFree: bool("doubleTapHandsFree", d.doubleTapHandsFree),
    autoCopy: bool("autoCopy", d.autoCopy),
  };
}

export function readDictionary(raw: unknown): DictEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const out: DictEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const term = typeof o.term === "string" ? o.term.trim() : "";
    if (!term) continue;
    const heard = Array.isArray(o.heardAs)
      ? o.heardAs.filter((h): h is string => typeof h === "string").map((h) => h.trim())
      : [];
    out.push({
      id: typeof o.id === "string" && o.id ? o.id : newId(),
      term: term.slice(0, 200),
      heardAs: heard.filter(Boolean).slice(0, MAX_HEARD_AS),
      meaning: typeof o.meaning === "string" ? o.meaning.trim().slice(0, 2000) : "",
    });
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}

export function readHistory(raw: unknown): Dictation[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (d): d is Dictation =>
        !!d &&
        typeof d === "object" &&
        typeof (d as Dictation).id === "string" &&
        typeof (d as Dictation).text === "string" &&
        typeof (d as Dictation).date === "number",
    )
    .slice(0, MAX_HISTORY);
}

export function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Engine and correction settings shared by the live stream and `POST /api/agent/transcribe`,
 * exactly as the Vaani app builds them. `appName` is the app the text is for; `target` is set only
 * when formatting is on.
 */
export function transcriptionConfig(
  s: VaaniSettings,
  dictionary: readonly DictEntry[],
  appName: string | undefined,
  target: FormatTarget | undefined,
): DashboardTranscribeStreamConfig {
  const c: DashboardTranscribeStreamConfig = { provider: s.engine };
  if (isIndicEngine(s.engine)) {
    c.fallback = { provider: "spark", when: ["empty", "error"] };
    c.routing = { probe: false };
  }
  const corr: VaaniCorrection = { enabled: true, punctuate: true, rewrite: "auto" };
  if (s.cleanup) corr.cleanup = "clean";
  if (s.script === "latin") corr.transliterate = "latin";
  else if (s.script === "native") corr.transliterate = "native";
  if (s.appContext && appName) {
    corr.context = `Dictation typed into ${appName}. Keep the speaker's own words and language; never translate.`;
  }
  if (s.formatting && target) {
    const f: VaaniFormat = { target, smart: s.smartFormat };
    if (appName) f.app = appName.slice(0, 100);
    corr.format = f;
  }
  c.correction = corr;
  if (dictionary.length) c.dictionary = dictionary.map(dictWire);
  if (s.language) c.language = s.language;
  if (s.outputLanguages.length)
    c.output = { languages: s.outputLanguages.slice(0, MAX_OUTPUT_LANGUAGES) };
  return c;
}

type VaaniFormat = NonNullable<
  NonNullable<DashboardTranscribeStreamConfig["correction"]>["format"]
>;
type VaaniCorrection = NonNullable<DashboardTranscribeStreamConfig["correction"]>;

/** The stream's first frame: every field of the config except the audio, plus live tuning. */
export function streamConfig(
  config: DashboardTranscribeStreamConfig,
): DashboardTranscribeStreamConfig {
  return { ...config, mode: "live", streaming: { sampleRate: 16_000, endSilenceMs: 700 } };
}

/**
 * The multipart fields of `POST /v1/audio/transcriptions`, the whole-recording fallback, as the
 * Vaani app sends them. `available` is what the server reports, so a fallback or a Latin variant is
 * only named when the server has it.
 */
export function multipartFields(
  s: VaaniSettings,
  dictionary: readonly DictEntry[],
  target: FormatTarget | undefined,
  appName: string | undefined,
  available: ReadonlySet<string>,
): Array<[string, string]> {
  const latinVariant =
    s.script === "latin" && s.engine === "bodhan" && available.has("bodhan-latin");
  const fields: Array<[string, string]> = [
    ["model", latinVariant ? "bodhan-latin" : s.engine],
    ["response_format", "verbose_json"],
    ["correct", s.cleanup ? "1" : "0"],
  ];
  if (isIndicEngine(s.engine) && available.has("spark")) fields.push(["fallback", "spark"]);
  if (s.language) fields.push(["language", s.language]);
  if (s.formatting && target) {
    fields.push(["format_target", target]);
    if (appName) fields.push(["format_app", appName.slice(0, 100)]);
  }
  if (s.appContext && appName) fields.push(["context", `Dictation typed into ${appName}.`]);
  if (dictionary.length) fields.push(["dictionary", JSON.stringify(dictionary.map(dictWire))]);
  if (s.outputLanguages.length) fields.push(["output_languages", s.outputLanguages.join(",")]);
  return fields;
}
