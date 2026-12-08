/**
 * One dictation, start to finish, the way the Vaani app runs it, in the browser: key down →
 * microphone → stream → text.
 *
 * Activation (the browser has no global hotkey, so Space on the page and the button stand in):
 * - hold Space (or the button) and talk, let go to finish (push to talk);
 * - tap Space twice quickly to lock hands-free, tap once more to finish; or the hands-free button;
 * - Esc cancels (a recording longer than 20 s asks for a second Esc).
 *
 * The never-lose rule is Vaani's: the whole recording is kept while the stream runs; a stream that
 * drops mid-dictation keeps recording and the whole thing goes over HTTP at the end; if that fails
 * too, whatever the stream already wrote is kept, and if there is nothing, the recording is saved in
 * History to retry. Settings, dictionary and history persist per signed-in user (localStorage),
 * recordings in IndexedDB (50 MB cap, oldest first).
 */
import type { DashboardTranscribeDecision, DashboardVoiceCapabilities } from "@nl-types";
import { describeError } from "$lib/api";
import {
  JSON_MAX_BYTES,
  voice as voiceApi,
  VoiceError,
  type VoiceTranscript,
} from "$lib/api/voice";
import { TranscribeSocket, type VoiceStreamEvent } from "$lib/api/transcribeSocket";
import {
  concatFloat,
  decodeAudioFile,
  floatToPcm16,
  floatToWav,
  openMicrophone,
  resampleTo16k,
  SAMPLE_RATE,
  type MicCapture,
} from "$lib/components/voice/audio";
import { whistle, type WhistleStatus } from "$lib/components/voice/whistle";
import {
  dictationWords,
  engineInfo,
  MAX_HEARD_AS,
  MAX_HISTORY,
  MAX_TERMS,
  multipartFields,
  newId,
  readDictionary,
  readHistory,
  readSettings,
  seedDictionary,
  streamConfig,
  transcriptionConfig,
  VAANI_ENGINES,
  WHISTLE_ENGINE,
  WHISTLE_INFO,
  WHISTLE_LANGUAGES,
  otherEngine,
  type DictEntry,
  type Dictation,
  type EngineInfo,
  type FormatTarget,
  type VaaniSettings,
} from "$lib/components/voice/vaani";
import {
  deleteRecordings,
  keptRecordings,
  loadRecording,
  saveRecording,
} from "$lib/components/voice/recordings";
import { session } from "./session.svelte";

export type Phase = "idle" | "listening" | "writing" | "done" | "failed";

/** What went wrong, as the page turns it into a next step. */
export type VoiceProblemKind =
  | "unreachable"
  | "mic"
  | "rateLimited"
  | "unauthorized"
  | "engine"
  | "streamDropped"
  | "lost"
  | "empty"
  | "whistle"
  | "cancelled";

export type VoiceProblem = {
  kind: VoiceProblemKind;
  tone: "warn" | "err" | "info";
  title: string;
  message: string;
};

export type FileJob = {
  id: string;
  name: string;
  size: number;
  status: "working" | "done" | "failed";
  route: "json" | "multipart" | "whistle";
  dictationId?: string;
  error?: string;
  startedAt: number;
};

type Utterance = {
  final?: string;
  corrected?: string;
  interim?: string;
  /** The server's `formatted.insert`: exactly what to type, join included. */
  insert?: string;
  commands: number;
  decisions: DashboardTranscribeDecision[];
  /** The server's trail for this utterance ("dictionary 1/1", "rewrite returned nothing · kept text"). */
  steps: string[];
  outputs: Record<string, string>;
};

const FRAME_SAMPLES = 1600; // 100 ms of 16 kHz, 3,200 bytes of PCM16 — what the stream expects
const HOLD_MS = 300;
const DOUBLE_TAP_MS = 400;
const MAX_DICTATION_MS = 600_000;
const DOCUMENT_WAIT_MS = 6_000;
const WHISTLE_INTERIM_MS = 1_500;
const WHISTLE_INTERIM_WINDOW = 30 * SAMPLE_RATE;

function storageGet(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function storageSet(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function clean(s: string): string {
  return s.split(/\s+/u).filter(Boolean).join(" ");
}

function problemFrom(error: unknown, prefix: string): VoiceProblem {
  if (error instanceof VoiceError) {
    switch (error.kind) {
      case "rateLimited":
        return { kind: "rateLimited", tone: "warn", title: "Server busy.", message: error.message };
      case "unauthorized":
        return { kind: "unauthorized", tone: "err", title: "Signed out.", message: error.message };
      case "unreachable":
        return {
          kind: "unreachable",
          tone: "err",
          title: "Server unreachable.",
          message: `${prefix} ${error.message} Whistle runs on this device without a server.`,
        };
      default:
        return {
          kind: "engine",
          tone: "err",
          title: "The engine refused.",
          message: `${prefix} ${error.message}`,
        };
    }
  }
  return {
    kind: "engine",
    tone: "err",
    title: "Couldn't transcribe.",
    message: `${prefix} ${describeError(error)}`,
  };
}

let cueContext: AudioContext | null = null;

/** A soft tick when listening starts, a pop when it stops, a low tone on failure (Tink / Pop / Basso). */
function cue(kind: "start" | "stop" | "fail"): void {
  try {
    cueContext ??= new AudioContext();
    const ctx = cueContext;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const t = ctx.currentTime;
    osc.frequency.value = kind === "start" ? 1320 : kind === "stop" ? 880 : 220;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(kind === "fail" ? 0.08 : 0.05, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + (kind === "fail" ? 0.35 : 0.09));
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.4);
  } catch {
    /* no audio output; the visual state still says it */
  }
}

class DictationStore {
  // ── what the page shows ──
  phase = $state<Phase>("idle");
  committed = $state("");
  tail = $state("");
  handsFree = $state(false);
  /** The latest finished (or failed) dictation of this visit, for the result card. */
  current = $state<Dictation | null>(null);
  problem = $state<VoiceProblem | null>(null);
  /** A short status line for the orb ("Press Esc again to throw away 24 s"). */
  hint = $state<string | null>(null);
  analyser = $state.raw<AnalyserNode | null>(null);
  startedAt = $state(0);

  // ── what is remembered ──
  userId = $state<string | null>(null);
  settings = $state<VaaniSettings>(readSettings(null));
  dictionary = $state<DictEntry[]>([]);
  history = $state<Dictation[]>([]);
  /** Recording ids still in IndexedDB. */
  kept = $state<Set<string>>(new Set());
  storageNote = $state<string | null>(null);

  // ── the server ──
  caps = $state<DashboardVoiceCapabilities | null>(null);
  capsState = $state<"idle" | "loading" | "ok" | "failed">("idle");
  capsProblem = $state<VoiceProblem | null>(null);
  whistleStatus = $state<WhistleStatus>(whistle.status);
  whistleDetail = $state(whistle.detail);

  files = $state<FileJob[]>([]);
  retrying = $state<Set<string>>(new Set());

  /** Engines the server reports, as Vaani labels them, then the others it reports, then Whistle. */
  readonly engines = $derived.by<EngineInfo[]>(() => {
    const names = new Set((this.caps?.providers ?? []).map((p) => p.id));
    const vaani = VAANI_ENGINES.filter((e) => names.has(e.id));
    const known = new Set(vaani.map((e) => e.id));
    const others = [...names]
      .filter((n) => !known.has(n) && n !== WHISTLE_ENGINE)
      .map((n) => otherEngine(n));
    return [...vaani, ...others, WHISTLE_INFO];
  });

  readonly serverEngines = $derived(new Set((this.caps?.providers ?? []).map((p) => p.id)));

  /**
   * The engine a dictation uses: the chosen one when the server has it (Whistle always), else the
   * first Vaani engine the server has, else the server's default. Until the server answers, the
   * chosen one is used as is, as Vaani does.
   */
  readonly engine = $derived.by<string>(() => {
    const chosen = this.settings.engine;
    if (chosen === WHISTLE_ENGINE || !this.caps) return chosen;
    if (this.serverEngines.has(chosen)) return chosen;
    const vaani = VAANI_ENGINES.find((e) => this.serverEngines.has(e.id));
    return vaani?.id ?? this.caps.default ?? WHISTLE_ENGINE;
  });

  readonly mine = $derived(this.history.filter((d) => d.outcome !== "failed"));
  readonly recent = $derived(this.mine.slice(0, 5));

  readonly stats = $derived.by(() => {
    const today = new Date().toDateString();
    const mine = this.mine;
    const wordsToday = mine
      .filter((d) => new Date(d.date).toDateString() === today)
      .reduce((n, d) => n + dictationWords(d), 0);
    const totalWords = mine.reduce((n, d) => n + dictationWords(d), 0);
    const spoken = mine.filter((d) => d.seconds > 1);
    const secs = spoken.reduce((n, d) => n + d.seconds, 0);
    const wpm =
      secs > 5 ? Math.round((spoken.reduce((n, d) => n + dictationWords(d), 0) / secs) * 60) : null;
    const lat = mine
      .map((d) => d.latencyMs)
      .filter((x): x is number => typeof x === "number")
      .slice(0, 50)
      .sort((a, b) => a - b);
    const median = lat.length ? lat[Math.floor(lat.length / 2)]! : null;
    return { wordsToday, totalWords, wpm, median };
  });

  // ── one dictation's working state ──
  private _run = 0;
  private _mic: MicCapture | null = null;
  private _socket: TranscribeSocket | null = null;
  private _chunks: Float32Array[] = [];
  private _samples = 0;
  private _pending: Float32Array[] = [];
  private _pendingLength = 0;
  private _utterances = new Map<number, Utterance>();
  private _target: FormatTarget | undefined;
  private _appName: string | undefined;
  private _document: string | null = null;
  private _language: string | undefined;
  private _engineUsed: string | undefined;
  private _engineFor = "";
  private _streamError: string | null = null;
  private _stoppedAt = 0;
  private _keyDownAt = 0;
  private _awaitingSecondTap = false;
  private _escArmedUntil = 0;
  private _timers = {
    tap: 0,
    finish: 0,
    max: 0,
    document: 0,
    idle: 0,
    whistle: 0,
  };
  private _whistleBusy = false;
  private _whistleUnsub: (() => void) | null = null;

  // ── persistence ──

  private _key(name: string): string {
    return `nl.voice.${this.userId ?? "anon"}.${name}`;
  }

  /** Loads the signed-in user's settings, dictionary and history; idempotent per user. */
  bind(): void {
    const id = session.user?.id ?? "anon";
    if (!this._whistleUnsub) {
      this._whistleUnsub = whistle.onStatus((status, detail) => {
        this.whistleStatus = status;
        this.whistleDetail = detail;
      });
    }
    if (this.userId === id) return;
    this.userId = id;
    this.settings = readSettings(storageGet(this._key("settings")));
    const dict = readDictionary(storageGet(this._key("dictionary")));
    this.dictionary = dict ?? seedDictionary();
    if (!dict) this._saveDictionary();
    this.history = readHistory(storageGet(this._key("history")));
    void this.refreshKept();
    if (this.settings.engine === WHISTLE_ENGINE) whistle.start();
  }

  async refreshKept(): Promise<void> {
    this.kept = await keptRecordings(this.userId ?? "anon");
  }

  update(patch: Partial<VaaniSettings>): void {
    this.settings = { ...this.settings, ...patch };
    if (!storageSet(this._key("settings"), this.settings)) {
      this.storageNote =
        "This browser is not keeping settings (private window or storage blocked).";
    }
    if (patch.engine === WHISTLE_ENGINE) whistle.start();
  }

  private _saveDictionary(): void {
    if (!storageSet(this._key("dictionary"), this.dictionary)) {
      this.storageNote =
        "This browser is not keeping the dictionary (private window or storage blocked).";
    }
  }

  private _saveHistory(): void {
    if (!storageSet(this._key("history"), this.history)) {
      this.storageNote = "This browser is not keeping history (private window or storage blocked).";
    }
  }

  // ── dictionary (≤500 terms, ≤64 heard-as each) ──

  /** Adds or replaces a term; returns an error to show, or null. */
  saveTerm(entry: {
    id?: string;
    term: string;
    heardAs: string[];
    meaning: string;
  }): string | null {
    const term = entry.term.trim();
    if (!term) return "A term needs its spelling.";
    const heardAs = [...new Set(entry.heardAs.map((h) => h.trim()).filter(Boolean))];
    if (heardAs.length > MAX_HEARD_AS)
      return `At most ${MAX_HEARD_AS} ways it gets misheard, per term.`;
    const clash = this.dictionary.find(
      (e) => e.term.toLowerCase() === term.toLowerCase() && e.id !== entry.id,
    );
    if (clash) return `"${clash.term}" is already in the dictionary.`;
    const next: DictEntry = {
      id: entry.id ?? newId(),
      term,
      heardAs,
      meaning: entry.meaning.trim(),
    };
    if (entry.id && this.dictionary.some((e) => e.id === entry.id)) {
      this.dictionary = this.dictionary.map((e) => (e.id === entry.id ? next : e));
    } else {
      if (this.dictionary.length >= MAX_TERMS)
        return `The dictionary holds at most ${MAX_TERMS} terms.`;
      this.dictionary = [next, ...this.dictionary];
    }
    this._saveDictionary();
    return null;
  }

  removeTerm(id: string): void {
    this.dictionary = this.dictionary.filter((e) => e.id !== id);
    this._saveDictionary();
  }

  /** Merges an exported dictionary (by term); returns how many were added and updated. */
  importDictionary(raw: unknown): { added: number; updated: number; skipped: number } | string {
    const list = Array.isArray(raw)
      ? raw
      : raw &&
          typeof raw === "object" &&
          Array.isArray((raw as { dictionary?: unknown }).dictionary)
        ? (raw as { dictionary: unknown[] }).dictionary
        : null;
    const entries = list ? readDictionary(list) : null;
    if (!entries)
      return "That file is not a dictionary: expected a list of { term, heardAs, meaning }.";
    let added = 0;
    let updated = 0;
    let skipped = 0;
    const next = [...this.dictionary];
    for (const e of entries) {
      const at = next.findIndex((x) => x.term.toLowerCase() === e.term.toLowerCase());
      if (at >= 0) {
        next[at] = { ...e, id: next[at]!.id };
        updated++;
      } else if (next.length < MAX_TERMS) {
        next.push({ ...e, id: newId() });
        added++;
      } else skipped++;
    }
    this.dictionary = next;
    this._saveDictionary();
    return { added, updated, skipped };
  }

  // ── history ──

  private _add(d: Dictation): void {
    const next = [d, ...this.history];
    const dropped = next.splice(MAX_HISTORY);
    this.history = next;
    this._saveHistory();
    const audio = dropped.map((x) => x.audioId).filter((x): x is string => !!x);
    if (audio.length) void deleteRecordings(this.userId ?? "anon", audio);
  }

  private _replace(d: Dictation): void {
    this.history = this.history.map((x) => (x.id === d.id ? d : x));
    if (this.current?.id === d.id) this.current = d;
    this._saveHistory();
  }

  deleteDictations(ids: readonly string[]): void {
    const set = new Set(ids);
    const audio = this.history.filter((d) => set.has(d.id) && d.audioId).map((d) => d.audioId!);
    this.history = this.history.filter((d) => !set.has(d.id));
    if (this.current && set.has(this.current.id)) this.current = null;
    this._saveHistory();
    if (audio.length)
      void deleteRecordings(this.userId ?? "anon", audio).then(() => this.refreshKept());
  }

  clearHistory(): void {
    this.history = [];
    this.current = null;
    this._saveHistory();
    void deleteRecordings(this.userId ?? "anon").then(() => this.refreshKept());
  }

  recording(d: Dictation): Promise<Blob | null> {
    return d.audioId ? loadRecording(this.userId ?? "anon", d.audioId) : Promise.resolve(null);
  }

  private async _keep(id: string, wav: Blob): Promise<string | undefined> {
    const ok = await saveRecording(this.userId ?? "anon", id, wav);
    if (ok) {
      this.kept = new Set([...this.kept, id]);
      void this.refreshKept();
      return id;
    }
    this.storageNote = "This browser did not keep the recording (storage blocked or full).";
    return undefined;
  }

  // ── the server ──

  async loadCapabilities(): Promise<void> {
    if (this.capsState === "loading") return;
    this.capsState = "loading";
    try {
      this.caps = await voiceApi.capabilities();
      this.capsState = "ok";
      this.capsProblem = null;
    } catch (error) {
      this.capsState = "failed";
      this.capsProblem = problemFrom(error, "The voice server did not answer.");
    }
  }

  /** The server's engines are unknown or unreachable: dictation can still run on Whistle. */
  useWhistle(): void {
    this.update({ engine: WHISTLE_ENGINE });
    this.problem = null;
  }

  // ── key handling (Space and the button) ──

  keyDown(): void {
    this._keyDownAt = Date.now();
    if (this.phase === "listening" && this.handsFree) {
      this.finish();
      return;
    }
    if (this.phase === "listening" && this._awaitingSecondTap && this.settings.doubleTapHandsFree) {
      this._awaitingSecondTap = false;
      clearTimeout(this._timers.tap);
      this.handsFree = true;
      return;
    }
    if (this.phase !== "listening") void this.start();
  }

  keyUp(): void {
    if (this.phase !== "listening" || this.handsFree) return;
    if (Date.now() - this._keyDownAt >= HOLD_MS) {
      this.finish();
      return;
    }
    // A short tap: wait to see whether a second tap locks hands-free.
    this._awaitingSecondTap = true;
    const run = this._run;
    clearTimeout(this._timers.tap);
    this._timers.tap = window.setTimeout(() => {
      if (run !== this._run || !this._awaitingSecondTap || this.handsFree) return;
      this._awaitingSecondTap = false;
      this.cancel(true);
    }, DOUBLE_TAP_MS);
  }

  /** The hands-free button: press once to start, again to finish. */
  toggleHandsFree(): void {
    if (this.phase === "listening") {
      this.finish();
      return;
    }
    if (this.phase === "writing") return;
    void this.start().then(() => {
      if (this.phase === "listening") this.handsFree = true;
    });
    this.handsFree = true;
  }

  escape(): void {
    if (this.phase !== "listening" && this.phase !== "writing") return;
    const elapsed = (Date.now() - this.startedAt) / 1000;
    if (this.phase === "listening" && elapsed > 20 && Date.now() > this._escArmedUntil) {
      this._escArmedUntil = Date.now() + 2000;
      this.hint = `Press Esc again to throw away ${Math.round(elapsed)} s of dictation`;
      return;
    }
    this.cancel(false);
  }

  // ── session ──

  async start(): Promise<void> {
    if (this.phase === "listening" || this.phase === "writing") return;
    this._run += 1;
    const run = this._run;
    this._reset();
    const engine = this.engine;
    this._engineFor = engine;
    this._target = this.settings.formatting ? this.settings.target : undefined;
    this._appName = this.settings.appName.trim() || undefined;
    this.phase = "listening";
    this.startedAt = Date.now();

    if (engine === WHISTLE_ENGINE) {
      whistle.start();
      if (whistle.status === "failed") {
        this._flash({
          kind: "whistle",
          tone: "err",
          title: "Whistle could not load.",
          message: `${whistle.detail || "The on-device model did not start."} Choose a server engine in Settings.`,
        });
        return;
      }
    } else {
      const config = streamConfig(
        transcriptionConfig(
          { ...this.settings, engine },
          this.dictionary,
          this._appName,
          this._target,
        ),
      );
      try {
        const socket = new TranscribeSocket(config, {
          onevent: (event) => this._handle(event, run),
          onclose: (code, reason) => this._closed(code, reason, run),
        });
        this._socket = socket;
      } catch (error) {
        this._streamError = `The live stream could not open: ${describeError(error)}`;
      }
    }

    try {
      const mic = await openMicrophone((block) => this._onAudio(block, run));
      if (run !== this._run || this.phase !== "listening") {
        void mic.stop();
        return;
      }
      this._mic = mic;
      this.analyser = mic.analyser;
    } catch (error) {
      if (run !== this._run) return;
      this._socket?.close();
      this._socket = null;
      const denied =
        error instanceof DOMException &&
        (error.name === "NotAllowedError" || error.name === "SecurityError");
      const missing = error instanceof DOMException && error.name === "NotFoundError";
      this._flash({
        kind: "mic",
        tone: "err",
        title: denied ? "Microphone blocked." : missing ? "No microphone." : "Microphone failed.",
        message: denied
          ? "Allow the microphone for this site (the icon in the address bar), then press Space again."
          : missing
            ? "No microphone input is available. Plug one in, then try again."
            : describeError(error),
      });
      return;
    }

    if (this.settings.sounds) cue("start");
    clearTimeout(this._timers.max);
    this._timers.max = window.setTimeout(() => {
      if (run === this._run && this.phase === "listening") this.finish();
    }, MAX_DICTATION_MS);
    if (engine === WHISTLE_ENGINE) {
      clearInterval(this._timers.whistle);
      this._timers.whistle = window.setInterval(
        () => this._whistleInterim(run),
        WHISTLE_INTERIM_MS,
      );
    }
  }

  finish(): void {
    if (this.phase !== "listening") return;
    const run = this._run;
    clearTimeout(this._timers.tap);
    clearTimeout(this._timers.max);
    clearInterval(this._timers.whistle);
    this._stopMic();
    this._stoppedAt = Date.now();
    this.phase = "writing";
    this.hint = null;
    if (this.settings.sounds) cue("stop");
    const seconds = (this._stoppedAt - this.startedAt) / 1000;

    if (this._engineFor === WHISTLE_ENGINE) {
      void this._whistleFinish(run);
      return;
    }
    // The stream died while you were talking: transcribe the whole recording now.
    if (!this._socket && this._streamError) {
      void this._fallbackOrFinish(this._streamError, run);
      return;
    }
    this._socket?.end();
    clearTimeout(this._timers.finish);
    // Writing by meaning adds a model call per utterance and one for the whole dictation.
    const budget =
      this.settings.formatting && this.settings.smartFormat
        ? 22 + seconds * 0.4
        : 12 + seconds * 0.25;
    this._timers.finish = window.setTimeout(() => {
      if (run !== this._run || this.phase !== "writing") return;
      this._socket?.close("timeout");
      this._socket = null;
      void this._fallbackOrFinish("The live stream took too long.", run);
    }, budget * 1000);
  }

  cancel(quietly: boolean): void {
    this._clearTimers();
    this._stopMic();
    this._socket?.close();
    this._socket = null;
    this._run += 1;
    this.phase = "idle";
    this.handsFree = false;
    this.committed = "";
    this.tail = "";
    this.hint = null;
    if (!quietly) {
      this.problem = {
        kind: "cancelled",
        tone: "info",
        title: "Cancelled.",
        message: "Nothing was written.",
      };
    }
  }

  private _reset(): void {
    this._clearTimers();
    this._utterances = new Map();
    this._document = null;
    this._language = undefined;
    this._engineUsed = undefined;
    this._streamError = null;
    this._chunks = [];
    this._samples = 0;
    this._pending = [];
    this._pendingLength = 0;
    this._awaitingSecondTap = false;
    this._whistleBusy = false;
    this.committed = "";
    this.tail = "";
    this.problem = null;
    this.hint = null;
    this.handsFree = false;
  }

  private _clearTimers(): void {
    clearTimeout(this._timers.tap);
    clearTimeout(this._timers.finish);
    clearTimeout(this._timers.max);
    clearTimeout(this._timers.document);
    clearTimeout(this._timers.idle);
    clearInterval(this._timers.whistle);
  }

  private _stopMic(): void {
    this._flushFrame(true);
    const mic = this._mic;
    this._mic = null;
    this.analyser = null;
    if (mic) void mic.stop();
  }

  private _onAudio(block: Float32Array, run: number): void {
    if (run !== this._run || this.phase !== "listening" || !this._mic) return;
    const samples = resampleTo16k(block, this._mic.inputRate);
    this._chunks.push(samples);
    this._samples += samples.length;
    this._pending.push(samples);
    this._pendingLength += samples.length;
    this._flushFrame(false);
  }

  /** 100 ms PCM16 frames to the socket; `all` sends the remainder too (Vaani's `stop()`). */
  private _flushFrame(all: boolean): void {
    if (!this._pendingLength) return;
    if (!all && this._pendingLength < FRAME_SAMPLES) return;
    const joined = concatFloat(this._pending);
    let offset = 0;
    while (joined.length - offset >= FRAME_SAMPLES) {
      this._socket?.sendPcm(floatToPcm16(joined.subarray(offset, offset + FRAME_SAMPLES)));
      offset += FRAME_SAMPLES;
    }
    const rest = joined.subarray(offset);
    if (all && rest.length) {
      this._socket?.sendPcm(floatToPcm16(rest));
      this._pending = [];
      this._pendingLength = 0;
    } else {
      this._pending = rest.length ? [rest.slice()] : [];
      this._pendingLength = rest.length;
    }
  }

  private _utt(n: number): Utterance {
    let u = this._utterances.get(n);
    if (!u) {
      u = { commands: 0, decisions: [], steps: [], outputs: {} };
      this._utterances.set(n, u);
    }
    return u;
  }

  private _handle(event: VoiceStreamEvent, run: number): void {
    if (run !== this._run) return;
    switch (event.type) {
      case "interim":
        this._utt(event.utterance).interim = event.text;
        break;
      case "final": {
        const u = this._utt(event.utterance);
        u.final = event.text;
        u.interim = undefined;
        if (event.language) this._language = event.language;
        if (event.engine) this._engineUsed = event.engine;
        break;
      }
      case "corrected": {
        const u = this._utt(event.utterance);
        u.corrected = event.text;
        u.decisions = event.decisions ?? [];
        u.steps = event.steps ?? [];
        const f = event.formatted;
        if (f && typeof f.insert === "string") {
          u.insert = f.insert;
          u.commands = (f.commands ?? []).filter((c) => c.applied === true).length;
        }
        if (this.phase === "writing") this._waitForDocument(run);
        break;
      }
      case "output":
        if (event.text) this._utt(event.utterance).outputs[event.language] = event.text;
        break;
      case "document":
        if (event.changed && event.text) this._document = event.text;
        if (this.phase === "writing") {
          clearTimeout(this._timers.document);
          void this._complete("stream", run);
          this._socket?.close("done");
          this._socket = null;
        }
        break;
      case "language":
        this._language = event.language;
        break;
      case "error":
        if (!event.recoverable) this._streamError = event.message;
        break;
      default:
        break;
    }
    this._renderText();
  }

  private _closed(code: number, reason: string, run: number): void {
    if (run !== this._run) return;
    this._socket = null;
    if (this.phase !== "writing" && this.phase !== "listening") return;
    if (code === 1000 && !this._streamError) {
      if (this.phase === "listening") this.finish();
      void this._complete("stream", run);
      return;
    }
    const why =
      this._streamError ??
      (reason && reason !== "end timeout" ? reason : `The live stream closed (${code}).`);
    if (this.phase === "listening") {
      // The stream died mid-dictation: keep recording, transcribe the whole thing at the end.
      this._streamError = why;
      this.problem = {
        kind: "streamDropped",
        tone: "warn",
        title: "Live text stopped.",
        message: `${why} Keep talking — the whole recording is kept and will be transcribed when you stop.`,
      };
      return;
    }
    void this._fallbackOrFinish(why, run);
  }

  /** After you let go, a `document` may follow the last `corrected`. Wait up to six seconds for it. */
  private _waitForDocument(run: number): void {
    clearTimeout(this._timers.document);
    if (!this.settings.formatting || !this.settings.smartFormat) return;
    this._timers.document = window.setTimeout(() => {
      if (run !== this._run || this.phase !== "writing") return;
      void this._complete("stream", run);
      this._socket?.close("done");
      this._socket = null;
    }, DOCUMENT_WAIT_MS);
  }

  /** The text to show: each utterance's `insert` exactly as the server formatted it, else its text. */
  private _assembled(): { text: string; raw: string } {
    const keys = [...this._utterances.keys()].sort((a, b) => a - b);
    let text = "";
    for (const k of keys) {
      const u = this._utterances.get(k)!;
      if (u.insert !== undefined) {
        text += text ? u.insert : u.insert.replace(/^ +/u, "");
      } else {
        const t = u.corrected ?? u.final;
        const piece = t ? clean(t) : "";
        if (piece) text += (text ? " " : "") + piece;
      }
    }
    if (this._document) text = this._document;
    // A terminal never gets a new line (it would run the command).
    if (this._target === "terminal") text = text.replace(/[\r\n]/gu, " ");
    const raw = keys
      .map((k) => this._utterances.get(k)!.final)
      .filter((x): x is string => !!x)
      .join(" ");
    return { text: text.trim(), raw: clean(raw) };
  }

  private _renderText(): void {
    // Partial captions still hold the spoken words ("new line"); they are shown, never copied.
    this.committed = this._assembled().text.replace(/\n/gu, " ⏎ ");
    this.tail = clean(
      [...this._utterances.entries()]
        .sort((a, b) => a[0] - b[0])
        .filter(([, u]) => u.final === undefined && u.interim)
        .map(([, u]) => u.interim!)
        .join(" "),
    );
  }

  private _wav(): Blob {
    return floatToWav(concatFloat(this._chunks));
  }

  private async _fallbackOrFinish(reason: string, run: number): Promise<void> {
    clearTimeout(this._timers.finish);
    clearTimeout(this._timers.document);
    const wav = this._wav();
    this.problem = {
      kind: "streamDropped",
      tone: "warn",
      title: "Stream dropped.",
      message: `${reason} Saved — transcribing the recording instead.`,
    };
    try {
      const r = await voiceApi.transcribeHTTP(
        wav,
        "dictation.wav",
        multipartFields(
          { ...this.settings, engine: this._engineFor },
          this.dictionary,
          this._target,
          this._appName,
          this.serverEngines,
        ),
      );
      if (run !== this._run) return;
      this._utterances = new Map([
        [
          0,
          {
            final: r.raw || r.text,
            corrected: r.text,
            commands: 0,
            decisions: r.decisions ?? [],
            steps: r.steps ?? [],
            outputs: r.outputs ?? {},
          },
        ],
      ]);
      this._document = null;
      this._language = r.language ?? this._language;
      this._engineUsed = r.engine ?? this._engineUsed;
      this.problem = {
        kind: "streamDropped",
        tone: "info",
        title: "Live stream dropped.",
        message: "The whole recording was transcribed over HTTP instead, so nothing was lost.",
      };
      void this._complete("http", run, wav);
    } catch (error) {
      if (run !== this._run) return;
      if (this._assembled().text) {
        this.problem = {
          kind: "streamDropped",
          tone: "warn",
          title: "Kept what the stream wrote.",
          message: `${reason} The recording could not be sent again (${describeError(error)}); the text below is what arrived live.`,
        };
        void this._complete("stream (partial)", run, wav);
        return;
      }
      const id = newId();
      const audioId = await this._keep(id, wav);
      const p = problemFrom(error, reason);
      this._add({
        id,
        date: this.startedAt,
        raw: "",
        text: "",
        app: this._appName,
        seconds: (this._stoppedAt - this.startedAt) / 1000,
        outcome: "failed",
        note: `${reason} ${describeError(error)}`,
        audioId,
        target: this._target,
        engine: this._engineFor,
      });
      this.current = this.history[0] ?? null;
      this.phase = "failed";
      this.problem = {
        ...p,
        title: "Couldn't transcribe.",
        message: `${p.message} ${audioId ? "The audio is saved in History to retry." : "This browser could not keep the audio."}`,
      };
      if (this.settings.sounds) cue("fail");
    }
  }

  private async _complete(via: string, run: number, wav?: Blob): Promise<void> {
    if (run !== this._run || this.phase !== "writing") return;
    clearTimeout(this._timers.finish);
    clearTimeout(this._timers.document);
    const { text, raw } = this._assembled();
    const seconds = (this._stoppedAt - this.startedAt) / 1000;
    const latency = Date.now() - this._stoppedAt;
    if (!text) {
      this.phase = "idle";
      this.committed = "";
      this.tail = "";
      this.problem = {
        kind: "empty",
        tone: "info",
        title: "Didn't catch that.",
        message: "Nothing was written. Hold Space a little longer and speak after the tick.",
      };
      return;
    }
    // Stop listening for this run before anything async, so late events change nothing.
    this._run += 1;
    const id = newId();
    const keys = [...this._utterances.keys()].sort((a, b) => a - b);
    const decisions = keys.flatMap((k) => this._utterances.get(k)!.decisions);
    const steps = [...new Set(keys.flatMap((k) => this._utterances.get(k)!.steps))];
    const commands = keys.reduce((n, k) => n + this._utterances.get(k)!.commands, 0);
    const outputs: Record<string, string> = {};
    for (const k of keys) {
      for (const [tag, t] of Object.entries(this._utterances.get(k)!.outputs)) {
        outputs[tag] = outputs[tag] ? `${outputs[tag]} ${t}` : t;
      }
    }
    let copied = false;
    if (this.settings.autoCopy) {
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch {
        copied = false;
      }
    }
    const record: Dictation = {
      id,
      date: this.startedAt,
      raw,
      text,
      app: this._appName,
      language: this._language,
      engine: this._engineUsed ?? this._engineFor,
      seconds,
      latencyMs: latency,
      outcome: copied ? "copied" : "shown",
      note:
        via === "stream"
          ? undefined
          : via === "whistle"
            ? "Transcribed in this browser by Whistle."
            : `Transcribed by ${via}.`,
      target: this._target,
      commandsApplied: this._target ? commands : undefined,
      via,
      decisions: decisions.length ? decisions : undefined,
      steps: steps.length ? steps : undefined,
      outputs: Object.keys(outputs).length ? outputs : undefined,
    };
    this._add(record);
    this.current = record;
    this.committed = text;
    this.tail = "";
    this.phase = "done";
    this.handsFree = false;
    this._timers.idle = window.setTimeout(() => {
      if (this.phase === "done") this.phase = "idle";
    }, 1200);
    const audioId = await this._keep(id, wav ?? this._wav());
    if (audioId) this._replace({ ...record, audioId });
  }

  private _flash(problem: VoiceProblem): void {
    this._clearTimers();
    this._stopMic();
    this._socket?.close();
    this._socket = null;
    this._run += 1;
    this.problem = problem;
    this.phase = "failed";
    this.handsFree = false;
    if (this.settings.sounds) cue("fail");
  }

  // ── Whistle (in this browser) ──

  private _whistleOptions(): { language: string | null; keywords: string } {
    const lang = this.settings.language;
    return {
      language: lang && WHISTLE_LANGUAGES.includes(lang) ? lang : null,
      keywords: this.dictionary.map((e) => e.term).join(", "),
    };
  }

  private _whistleInterim(run: number): void {
    if (run !== this._run || this.phase !== "listening" || this._whistleBusy) return;
    if (whistle.status !== "ready" || this._samples < SAMPLE_RATE) return;
    const all = concatFloat(this._chunks);
    const window16k = all.slice(Math.max(0, all.length - WHISTLE_INTERIM_WINDOW));
    this._whistleBusy = true;
    whistle
      .transcribe(window16k, { ...this._whistleOptions(), timestamps: false })
      .then((r) => {
        if (run === this._run && this.phase === "listening") this.tail = clean(r.text ?? "");
      })
      .catch(() => {})
      .finally(() => {
        this._whistleBusy = false;
      });
  }

  private async _whistleFinish(run: number): Promise<void> {
    const wav = this._wav();
    try {
      const r = await whistle.transcribe(concatFloat(this._chunks), {
        ...this._whistleOptions(),
        timestamps: false,
      });
      if (run !== this._run) return;
      const text = clean(r.text ?? "");
      this._utterances = new Map([
        [0, { final: text, corrected: text, commands: 0, decisions: [], steps: [], outputs: {} }],
      ]);
      this._language = r.language;
      this._engineUsed = WHISTLE_ENGINE;
      void this._complete("whistle", run, wav);
    } catch (error) {
      if (run !== this._run) return;
      const id = newId();
      const audioId = await this._keep(id, wav);
      this._add({
        id,
        date: this.startedAt,
        raw: "",
        text: "",
        seconds: (this._stoppedAt - this.startedAt) / 1000,
        outcome: "failed",
        note: `Whistle failed: ${describeError(error)}`,
        audioId,
        engine: WHISTLE_ENGINE,
      });
      this.current = this.history[0] ?? null;
      this.phase = "failed";
      this.problem = {
        kind: "whistle",
        tone: "err",
        title: "Whistle couldn't transcribe.",
        message: `${describeError(error)} ${audioId ? "The audio is saved in History to retry." : ""}`,
      };
      if (this.settings.sounds) cue("fail");
    }
  }

  // ── retry and files: one recording with the same config as a live dictation ──

  /** `POST /api/agent/transcribe` with `transcriptionConfig` — what Vaani's shadow mode sends. */
  private async _transcribeWhole(
    audio: Blob,
    engine: string,
    target: FormatTarget | undefined,
    appName: string | undefined,
    fileName: string,
  ): Promise<{ result: VoiceTranscript; route: FileJob["route"] }> {
    if (engine === WHISTLE_ENGINE) {
      const pcm = await decodeAudioFile(audio);
      const r = await whistle.transcribe(pcm, { ...this._whistleOptions(), timestamps: false });
      const text = clean(r.text ?? "");
      return {
        result: { text, raw: text, language: r.language, engine: WHISTLE_ENGINE, serverMs: r.ms },
        route: "whistle",
      };
    }
    const settings = { ...this.settings, engine };
    if (audio.size > JSON_MAX_BYTES) {
      const result = await voiceApi.transcribeHTTP(
        audio,
        fileName,
        multipartFields(settings, this.dictionary, target, appName, this.serverEngines),
      );
      return { result, route: "multipart" };
    }
    const result = await voiceApi.transcribeJSON(
      audio,
      transcriptionConfig(settings, this.dictionary, appName, target),
    );
    return { result, route: "json" };
  }

  /** History's Retry: the kept recording, transcribed again with today's settings. */
  async retry(d: Dictation): Promise<void> {
    if (this.retrying.has(d.id)) return;
    const audio = await this.recording(d);
    if (!audio) {
      this._replace({
        ...d,
        note: "The recording is no longer kept in this browser, so it cannot be retried.",
      });
      return;
    }
    this.retrying = new Set([...this.retrying, d.id]);
    const t0 = Date.now();
    const target = this.settings.formatting ? this.settings.target : undefined;
    const appName = this.settings.appName.trim() || undefined;
    try {
      const { result } = await this._transcribeWhole(
        audio,
        this.engine,
        target,
        appName,
        "dictation.wav",
      );
      let copied = false;
      if (this.settings.autoCopy && result.text) {
        try {
          await navigator.clipboard.writeText(result.text);
          copied = true;
        } catch {
          copied = false;
        }
      }
      this._replace({
        ...d,
        text: result.text,
        raw: result.raw,
        language: result.language ?? d.language,
        engine: result.engine ?? this.engine,
        latencyMs: result.serverMs ?? Date.now() - t0,
        outcome: result.text ? (copied ? "copied" : "shown") : "failed",
        note: result.text
          ? `Retried${copied ? ". The text is on the clipboard." : "."}`
          : "Retried; the engine heard nothing in this recording.",
        via: "retry",
        target,
        decisions: result.decisions,
        steps: result.steps,
        outputs: result.outputs,
      });
    } catch (error) {
      this._replace({ ...d, note: problemFrom(error, "Retry failed.").message });
    } finally {
      this.retrying = new Set([...this.retrying].filter((x) => x !== d.id));
    }
  }

  /** The Files tab: one uploaded recording through the same config; the result lands in History. */
  async transcribeUpload(file: File): Promise<void> {
    const job: FileJob = {
      id: newId(),
      name: file.name,
      size: file.size,
      status: "working",
      route:
        this.engine === WHISTLE_ENGINE
          ? "whistle"
          : file.size > JSON_MAX_BYTES
            ? "multipart"
            : "json",
      startedAt: Date.now(),
    };
    this.files = [job, ...this.files];
    const patch = (p: Partial<FileJob>): void => {
      this.files = this.files.map((j) => (j.id === job.id ? { ...j, ...p } : j));
    };
    const target = this.settings.formatting ? this.settings.target : undefined;
    const appName = this.settings.appName.trim() || undefined;
    const engine = this.engine;
    try {
      const { result, route } = await this._transcribeWhole(
        file,
        engine,
        target,
        appName,
        file.name,
      );
      const id = newId();
      const record: Dictation = {
        id,
        date: Date.now(),
        raw: result.raw,
        text: result.text,
        app: appName,
        language: result.language,
        engine: result.engine ?? engine,
        seconds: result.duration ?? 0,
        latencyMs: Date.now() - job.startedAt,
        outcome: result.text ? "shown" : "failed",
        note: result.text ? `From ${file.name}.` : `The engine heard nothing in ${file.name}.`,
        target,
        via: "file",
        decisions: result.decisions,
        steps: result.steps,
        outputs: result.outputs,
        fileName: file.name,
      };
      this._add(record);
      patch({ status: "done", route, dictationId: id });
      if (file.size <= 10 * 1024 * 1024) {
        const audioId = await this._keep(id, file);
        if (audioId) this._replace({ ...record, audioId });
      }
    } catch (error) {
      patch({ status: "failed", error: problemFrom(error, "").message.trim() });
    }
  }

  dismissFile(id: string): void {
    this.files = this.files.filter((j) => j.id !== id);
  }

  dismissProblem(): void {
    this.problem = null;
    if (this.phase === "failed") this.phase = "idle";
  }

  engineLabel(id: string | undefined): string {
    return id ? engineInfo(id).label : "";
  }
}

export const dictation = new DictationStore();
