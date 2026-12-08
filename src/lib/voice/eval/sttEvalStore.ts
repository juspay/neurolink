/**
 * STT evaluation collector: keeps what two STTs wrote for the same call, side
 * by side, and measures how far apart they are per speaker.
 *
 * A sender (the call agent) posts batches of finalized segments, one STT
 * labelled `primary` (shown to people) and the other `shadow` (run only to be
 * compared). Segment ids are the sender's and stable, so a resent batch
 * replaces what it sent before rather than doubling it.
 *
 * With a directory, every accepted batch is appended to `<dir>/<call>.jsonl`
 * and replayed on start, so comparisons survive a restart; without one, calls
 * live in memory only. With `NEUROLINK_STT_EVAL_LANGFUSE_*` set, every batch
 * and the call's comparison are also exported to that Langfuse project (see
 * sttEvalLangfuse.ts); only the environment decides that, never a request.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  DashboardSttEventClient,
  DashboardSttEventOwner,
  DashboardSttEventRecord,
  ServerSTTEvalBatchRequest,
  ServerSTTEvalAlignment,
  ServerSTTEvalBatchResponse,
  ServerSTTEvalCallRecord,
  ServerSTTEvalCallSummary,
  ServerSTTEvalComparison,
  ServerSTTEvalOperatorCall,
  ServerSTTEvalOptions,
  ServerSTTEvalReport,
  ServerSTTEvalSegment,
  ServerSTTEvalSide,
  ServerSTTEvalStoredBatch,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { phoneticKey } from "../codeMix.js";
import {
  STTEvalLangfuseExporter,
  sttEvalLangfuseConfigFromEnv,
} from "./sttEvalLangfuse.js";

const DEFAULT_MAX_CALLS = 1000;
const DEFAULT_MAX_SEGMENTS = 50_000;
/** Bytes of segments held in memory across every call. */
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** Words per side above which a speaker is aligned in time windows instead of whole. */
const FULL_ALIGN_MAX_WORDS = 4000;
const WINDOW_S = 300;

/** Roughly what a segment costs in memory: its JSON, which is what is kept. */
function segmentBytes(segment: ServerSTTEvalSegment): number {
  return JSON.stringify(segment).length;
}

export class STTEvalStore {
  private readonly _dir: string | undefined;
  private readonly _maxCalls: number;
  private readonly _maxSegments: number;
  private readonly _maxBytes: number;
  private _totalBytes = 0;
  private readonly _calls = new Map<string, ServerSTTEvalCallRecord>();
  /** Per call: the tail of its accept queue, so batches apply and append in arrival order. */
  private readonly _queues = new Map<string, Promise<unknown>>();
  private _ready: Promise<void> | undefined;
  /** Per call: its trailing-words-lost count and the segment state it was computed from. */
  private readonly _tails = new Map<
    string,
    { version: string; value: number | null }
  >();
  private readonly _langfuse: STTEvalLangfuseExporter | undefined;

  constructor(options: ServerSTTEvalOptions = {}) {
    const dir = options.dir ?? process.env.NEUROLINK_STT_EVAL_DIR?.trim();
    this._dir = dir ? dir : undefined;
    this._maxCalls = Math.max(1, options.maxCalls ?? DEFAULT_MAX_CALLS);
    this._maxSegments = Math.max(
      1,
      options.maxSegmentsPerCall ?? DEFAULT_MAX_SEGMENTS,
    );
    this._maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_BYTES);
    const langfuse = sttEvalLangfuseConfigFromEnv();
    this._langfuse = langfuse
      ? new STTEvalLangfuseExporter(langfuse)
      : undefined;
  }

  /** Bytes of segments held in memory right now, across every call. */
  get heldBytes(): number {
    return this._totalBytes;
  }

  /**
   * Take a batch. `owner` is the authenticated caller, when the server
   * identified one: a call created with an owner accepts batches only from
   * that owner, and `undefined` is returned for anyone else's.
   */
  async accept(
    batch: ServerSTTEvalBatchRequest,
    owner?: string,
  ): Promise<ServerSTTEvalBatchResponse | undefined> {
    await this._load();
    return this._serial(batch.call_id, async () => {
      const held = await this._callFor(batch.call_id);
      if (held && !this._visibleTo(held, owner)) {
        return undefined;
      }
      const call = held ?? this._create(batch, owner);
      const counts = this._apply(call, batch);
      if (this._dir) {
        try {
          const stored: ServerSTTEvalStoredBatch = owner
            ? { ...batch, owner }
            : batch;
          await appendFile(
            this._fileFor(batch.call_id),
            `${JSON.stringify(stored)}\n`,
            "utf8",
          );
        } catch (error) {
          logger.warn("[stt-eval] could not persist batch", {
            callId: batch.call_id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (this._langfuse) {
        // Background: Langfuse never delays or fails the sender's batch.
        // With the segments: the trace carries both transcripts.
        void this._langfuse.export(batch, this._reportOf(call, true));
      }
      this._evict();
      return {
        call_id: call.callId,
        batch: batch.batch,
        final: call.final,
        ...counts,
        segments: countBySource(call),
      };
    });
  }

  /** Whether `callId` was collected (held, or on disk). */
  async hasCall(callId: string): Promise<boolean> {
    await this._load();
    return (await this._callFor(callId)) !== undefined;
  }

  /** Send app events to the Langfuse project, on their call's trace when it was collected. No-op without Langfuse. */
  async exportAppEvents(
    client: DashboardSttEventClient,
    owner: DashboardSttEventOwner,
    events: readonly DashboardSttEventRecord[],
  ): Promise<void> {
    if (!this._langfuse || events.length === 0) {
      return;
    }
    const known = new Set<string>();
    for (const event of events) {
      if (
        event.call_id &&
        !known.has(event.call_id) &&
        (await this.hasCall(event.call_id))
      ) {
        known.add(event.call_id);
      }
    }
    await this._langfuse.exportAppEvents(client, owner, events, (id) =>
      known.has(id),
    );
  }

  /** Calls visible to `owner`: theirs and the unowned ones (see `_visibleTo`). */
  async list(owner?: string): Promise<ServerSTTEvalCallSummary[]> {
    await this._load();
    return [...this._calls.values()]
      .filter((call) => this._visibleTo(call, owner))
      .sort(newestFirst)
      .map(summarize);
  }

  /**
   * The full comparison of the most recent calls visible to `owner`, newest
   * first: what a comparison screen needs in one request instead of one per
   * call. At most `limit` calls.
   */
  async reports(
    owner: string | undefined,
    limit: number,
    includeSegments: boolean,
  ): Promise<ServerSTTEvalReport[]> {
    await this._load();
    return [...this._calls.values()]
      .filter((call) => this._visibleTo(call, owner))
      .sort(newestFirst)
      .slice(0, Math.max(0, limit))
      .map((call) => this._reportOf(call, includeSegments));
  }

  /**
   * Every call, whoever owns it, newest first, compared without segment text:
   * what the operator's analytics read. Never exposed to an app.
   */
  async operatorCalls(): Promise<ServerSTTEvalOperatorCall[]> {
    await this._load();
    return [...this._calls.values()].sort(newestFirst).map((call) => {
      let audioSeconds = 0;
      for (const segment of call.segments.values()) {
        if (
          segment.source === "primary" &&
          typeof segment.start_time === "number" &&
          typeof segment.end_time === "number" &&
          segment.end_time > segment.start_time
        ) {
          audioSeconds += segment.end_time - segment.start_time;
        }
      }
      return {
        ...this._reportOf(call, false),
        ...(call.owner !== undefined ? { owner: call.owner } : {}),
        audioSeconds: round(audioSeconds),
        trailingWordsLost: this._trailingWordsLost(call),
      };
    });
  }

  /** {@link trailingWordsLost} for a call, remembered until its segments change. */
  private _trailingWordsLost(call: ServerSTTEvalCallRecord): number | null {
    const version = `${call.segments.size}:${call.updatedAt}:${call.bytes}`;
    const cached = this._tails.get(call.callId);
    if (cached?.version === version) {
      return cached.value;
    }
    const ordered = [...call.segments.values()].sort(
      (a, b) => timeOf(a) - timeOf(b),
    );
    const side = (source: "primary" | "shadow"): string =>
      ordered
        .filter((segment) => segment.source === source)
        .map((segment) => segment.text)
        .join(" ");
    const value = trailingWordsLost(side("primary"), side("shadow"));
    this._tails.set(call.callId, { version, value });
    return value;
  }

  async report(
    callId: string,
    includeSegments = false,
    owner?: string,
  ): Promise<ServerSTTEvalReport | undefined> {
    await this._load();
    const call = await this._callFor(callId);
    return call && this._visibleTo(call, owner)
      ? this._reportOf(call, includeSegments)
      : undefined;
  }

  /**
   * A call an identified caller created is theirs alone. A call with no owner
   * (made under no authentication or a shared key) is visible to everyone, as
   * every call was before owners existed.
   */
  private _visibleTo(
    call: ServerSTTEvalCallRecord,
    owner: string | undefined,
  ): boolean {
    return call.owner === undefined || call.owner === owner;
  }

  private _reportOf(
    call: ServerSTTEvalCallRecord,
    includeSegments: boolean,
  ): ServerSTTEvalReport {
    const ordered = [...call.segments.values()].sort(
      (a, b) => timeOf(a) - timeOf(b),
    );
    const bySpeaker = new Map<string, ServerSTTEvalSegment[]>();
    for (const segment of ordered) {
      const list = bySpeaker.get(segment.participant_identity) ?? [];
      list.push(segment);
      bySpeaker.set(segment.participant_identity, list);
    }
    let distance = 0;
    let refWords = 0;
    let phoneticDistance = 0;
    const speakers: ServerSTTEvalComparison[] = [];
    for (const [identity, segments] of bySpeaker) {
      const compared = compareSpeaker(identity, segments, call.models);
      speakers.push(compared.comparison);
      distance += compared.plain.distance;
      phoneticDistance += compared.phonetic.distance;
      refWords += compared.plain.refWords;
    }
    return {
      ...summarize(call),
      overall: {
        disagreement: refWords ? round(distance / refWords) : null,
        phonetic_disagreement: refWords
          ? round(phoneticDistance / refWords)
          : null,
      },
      speakers_compared: speakers,
      ...(includeSegments ? { segment_list: ordered } : {}),
    };
  }

  /** Runs `task` after every earlier task for the same call has settled. */
  private _serial<T>(callId: string, task: () => Promise<T>): Promise<T> {
    const previous = this._queues.get(callId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => undefined);
    this._queues.set(callId, tail);
    void tail.then(() => {
      if (this._queues.get(callId) === tail) {
        this._queues.delete(callId);
      }
    });
    return run;
  }

  private _create(
    batch: ServerSTTEvalBatchRequest,
    owner?: string,
  ): ServerSTTEvalCallRecord {
    const call: ServerSTTEvalCallRecord = {
      callId: batch.call_id,
      room: batch.room ?? null,
      models: { ...batch.models },
      final: false,
      batches: new Set(),
      segments: new Map(),
      updatedAt: Date.now(),
      bytes: 0,
      ...(owner ? { owner } : {}),
    };
    this._calls.set(batch.call_id, call);
    return call;
  }

  private _apply(
    call: ServerSTTEvalCallRecord,
    batch: ServerSTTEvalBatchRequest,
  ): { inserted: number; updated: number; ignored: number } {
    let inserted = 0;
    let updated = 0;
    let ignored = 0;
    for (const segment of batch.segments) {
      const previous = call.segments.get(segment.id);
      if (previous) {
        updated++;
        this._charge(call, -segmentBytes(previous));
      } else if (call.segments.size >= this._maxSegments) {
        ignored++;
        continue;
      } else {
        inserted++;
      }
      call.segments.set(segment.id, { ...segment });
      this._charge(call, segmentBytes(segment));
    }
    call.batches.add(batch.batch);
    call.final = call.final || batch.final === true;
    call.room = batch.room ?? call.room;
    call.models = { ...batch.models };
    call.updatedAt = Date.now();
    // Re-insert so Map order tracks recency for eviction.
    this._calls.delete(call.callId);
    this._tails.delete(call.callId);
    this._calls.set(call.callId, call);
    return { inserted, updated, ignored };
  }

  private async _callFor(
    callId: string,
  ): Promise<ServerSTTEvalCallRecord | undefined> {
    const held = this._calls.get(callId);
    if (held || !this._dir) {
      return held;
    }
    // Evicted from memory but still on disk. Replaying re-registers the call
    // and its bytes; the next eviction pass trims the budget again.
    const text = await readFile(this._fileFor(callId), "utf8").catch(
      () => undefined,
    );
    if (text === undefined) {
      return undefined;
    }
    const call = this._replay(text);
    this._evict();
    return call;
  }

  private _charge(call: ServerSTTEvalCallRecord, delta: number): void {
    call.bytes += delta;
    this._totalBytes = Math.max(0, this._totalBytes + delta);
  }

  /**
   * Drop the least recently updated calls while there are more than
   * `maxCalls`, or while the held segments exceed `maxBytes`; a dropped call
   * is still on disk when there is a directory. The newest call is never
   * dropped, so a single call larger than the budget stays.
   */
  private _evict(): void {
    while (
      this._calls.size > 1 &&
      (this._calls.size > this._maxCalls || this._totalBytes > this._maxBytes)
    ) {
      const oldest = this._calls.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      const call = this._calls.get(oldest);
      this._calls.delete(oldest);
      this._tails.delete(oldest);
      if (call) {
        this._totalBytes = Math.max(0, this._totalBytes - call.bytes);
      }
    }
  }

  private _fileFor(callId: string): string {
    const safe = callId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 80);
    const hash = createHash("sha256").update(callId).digest("hex").slice(0, 10);
    return join(this._dir ?? "", `${safe}-${hash}.jsonl`);
  }

  /** Replays the directory once; every caller awaits the same load. */
  private _load(): Promise<void> {
    this._ready ??= this._loadDir();
    return this._ready;
  }

  private async _loadDir(): Promise<void> {
    const dir = this._dir;
    if (!dir) {
      return;
    }
    try {
      await mkdir(dir, { recursive: true });
      const files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
      for (const file of files) {
        this._replay(await readFile(join(dir, file), "utf8"));
      }
      // Replay order is filesystem order; keep the most recent calls.
      const recent = [...this._calls.values()].sort(
        (a, b) => a.updatedAt - b.updatedAt,
      );
      this._calls.clear();
      this._totalBytes = 0;
      for (const call of recent) {
        this._calls.set(call.callId, call);
        this._totalBytes += call.bytes;
      }
      this._evict();
    } catch (error) {
      logger.warn("[stt-eval] could not load stored calls", {
        dir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private _replay(text: string): ServerSTTEvalCallRecord | undefined {
    let call: ServerSTTEvalCallRecord | undefined;
    let lastSeen = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) {
        continue;
      }
      try {
        const batch = JSON.parse(line) as ServerSTTEvalStoredBatch;
        call = call ?? this._create(batch, batch.owner);
        this._apply(call, batch);
        for (const segment of batch.segments) {
          lastSeen = Math.max(lastSeen, segment.received_at * 1000);
        }
      } catch {
        // A torn last line from a crash mid-write: skip it.
      }
    }
    if (call && lastSeen > 0) {
      call.updatedAt = lastSeen;
    }
    return call;
  }
}

function summarize(call: ServerSTTEvalCallRecord): ServerSTTEvalCallSummary {
  let first: number | null = null;
  let last: number | null = null;
  const speakers = new Set<string>();
  for (const segment of call.segments.values()) {
    speakers.add(segment.participant_identity);
    first =
      first === null
        ? segment.received_at
        : Math.min(first, segment.received_at);
    last =
      last === null ? segment.received_at : Math.max(last, segment.received_at);
  }
  return {
    call_id: call.callId,
    room: call.room,
    models: call.models,
    final: call.final,
    batches: call.batches.size,
    segments: countBySource(call),
    speakers: speakers.size,
    first_received_at: first,
    last_received_at: last,
    updated_at: call.updatedAt,
  };
}

function countBySource(call: ServerSTTEvalCallRecord): {
  primary: number;
  shadow: number;
} {
  let primary = 0;
  let shadow = 0;
  for (const segment of call.segments.values()) {
    if (segment.source === "primary") {
      primary++;
    } else {
      shadow++;
    }
  }
  return { primary, shadow };
}

/** Lower-case words without punctuation; combining marks stay with their letters. */
function alignWords(text: string): string[] {
  return text
    .split(/\s+/u)
    .map((word) => word.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, ""))
    .filter(Boolean);
}

/** Words of each side's end that the alignment looks at: enough to span any lost tail. */
const TAIL_ALIGN_WORDS = 400;

/**
 * How many words at the end of `reference` the `other` text lacks: align the
 * two (word LCS, over the last {@link TAIL_ALIGN_WORDS} words of each) and
 * count the reference words after the alignment's last common word. A
 * mis-heard last word counts as lost too, as it does for a reader.
 */
function trailingWordsLost(reference: string, other: string): number | null {
  const b = alignWords(reference).slice(-TAIL_ALIGN_WORDS);
  const a = alignWords(other).slice(-TAIL_ALIGN_WORDS);
  if (a.length === 0 || b.length === 0) {
    return null;
  }
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const dp = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i] === b[j]
          ? dp[(i + 1) * width + j + 1] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  let lastMatched = -1;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lastMatched = j;
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return m - 1 - lastMatched;
}

function timeOf(segment: ServerSTTEvalSegment): number {
  return segment.start_time ?? segment.end_time ?? segment.received_at;
}

function compareSpeaker(
  identity: string,
  segments: ServerSTTEvalSegment[],
  models: { primary: string; shadow: string },
): {
  comparison: ServerSTTEvalComparison;
  plain: ServerSTTEvalAlignment;
  phonetic: ServerSTTEvalAlignment;
} {
  const primary = segments.filter((s) => s.source === "primary");
  const shadow = segments.filter((s) => s.source === "shadow");
  const name =
    segments.find((s) => s.participant_name)?.participant_name ?? identity;
  const words = (list: ServerSTTEvalSegment[]): string[] =>
    list.flatMap((s) => wordsOf(s.text));
  const primaryWords = words(primary);
  const shadowWords = words(shadow);
  const windowed =
    primaryWords.length > FULL_ALIGN_MAX_WORDS ||
    shadowWords.length > FULL_ALIGN_MAX_WORDS;
  const plain = windowed
    ? alignWindows(primary, shadow, (t) => t)
    : align(primaryWords, shadowWords);
  const phonetic = windowed
    ? alignWindows(primary, shadow, phoneticKey)
    : align(primaryWords.map(phoneticKey), shadowWords.map(phoneticKey));
  return {
    comparison: {
      participant_identity: identity,
      participant_name: name,
      primary: sideOf(primary, models.primary, primaryWords.length),
      shadow: sideOf(shadow, models.shadow, shadowWords.length),
      disagreement: plain.refWords
        ? round(plain.distance / plain.refWords)
        : null,
      phonetic_disagreement: phonetic.refWords
        ? round(phonetic.distance / phonetic.refWords)
        : null,
      method: windowed ? "windowed" : "full",
    },
    plain,
    phonetic,
  };
}

function sideOf(
  segments: ServerSTTEvalSegment[],
  fallbackModel: string,
  words: number,
): ServerSTTEvalSide {
  const languages = new Map<string, number>();
  let latencySum = 0;
  let latencyCount = 0;
  for (const segment of segments) {
    if (segment.language) {
      languages.set(
        segment.language,
        (languages.get(segment.language) ?? 0) + 1,
      );
    }
    if (typeof segment.end_time === "number") {
      const latency = segment.received_at - segment.end_time;
      if (latency >= 0 && latency < 600) {
        latencySum += latency;
        latencyCount++;
      }
    }
  }
  return {
    model: segments[0]?.model ?? fallbackModel,
    segments: segments.length,
    words,
    languages: [...languages.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([language]) => language),
    mean_latency_s: latencyCount ? round(latencySum / latencyCount) : null,
  };
}

/** Long speakers: align consecutive 5-minute windows, so cost stays bounded. */
function alignWindows(
  primary: ServerSTTEvalSegment[],
  shadow: ServerSTTEvalSegment[],
  key: (word: string) => string,
): ServerSTTEvalAlignment {
  const bucket = (list: ServerSTTEvalSegment[]): Map<number, string[]> => {
    const out = new Map<number, string[]>();
    for (const segment of list) {
      const w = Math.floor(timeOf(segment) / WINDOW_S);
      const words = out.get(w) ?? [];
      words.push(...wordsOf(segment.text).map(key));
      out.set(w, words);
    }
    return out;
  };
  const p = bucket(primary);
  const s = bucket(shadow);
  let distance = 0;
  let refWords = 0;
  for (const w of new Set([...p.keys(), ...s.keys()])) {
    const result = align(p.get(w) ?? [], s.get(w) ?? []);
    distance += result.distance;
    refWords += result.refWords;
  }
  return { distance, refWords };
}

function align(ref: string[], hyp: string[]): ServerSTTEvalAlignment {
  const row = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= hyp.length; j++) {
      const above = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        previous + (ref[i - 1] === hyp[j - 1] ? 0 : 1),
      );
      previous = above;
    }
  }
  return { distance: row[hyp.length], refWords: ref.length };
}

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{M}\p{N}\s']/gu, " ")
    .split(/\s+/u)
    .filter(Boolean);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Most recently updated first; calls updated in the same millisecond by the
 * latest segment they received, so the order is stable.
 */
function newestFirst(
  a: ServerSTTEvalCallRecord,
  b: ServerSTTEvalCallRecord,
): number {
  return b.updatedAt - a.updatedAt || latestReceived(b) - latestReceived(a);
}

function latestReceived(call: ServerSTTEvalCallRecord): number {
  let latest = 0;
  for (const segment of call.segments.values()) {
    latest = Math.max(latest, segment.received_at);
  }
  return latest;
}
