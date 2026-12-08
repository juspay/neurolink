/**
 * The operator's analytics: aggregates over the telemetry store (OpenObserve),
 * the usage ledger and users (pglite) and the STT evaluation collector, for a
 * window of 24 h (hourly buckets), 7 d or 30 d (daily buckets, aligned to UTC
 * days) and the window of the same length before it.
 *
 * Only aggregates leave this module: counts, sums, percentiles and group keys
 * (routes, status codes, event types, engines, languages, app versions).
 * Never a log body, a span attribute dump or a transcript; the raw records
 * stay in OpenObserve and the STT evaluation Langfuse project, and every
 * figure carries a deep link there.
 *
 * Which figure comes from where:
 *   requests, 5xx, surfaces, per-user requests     access log  (logs  "default")
 *   transcriptions, audio, latency, engines, langs  STT spans   (traces "default")
 *   dictations, meetings, fallbacks, inserts,
 *   cancellations, app error events, per-person
 *   app figures (version, audio), app versions, OS   app events  (pglite: the complete record;
 *                                                    "vaani_events" only backs the deep links)
 *   dictation latency by step                        app events  (pglite)
 *   app error logs, app versions, OS                 app logs    (logs  "vaani")
 *   users, new users, apps, cost, providers         pglite (users, usage ledger, app grants)
 *   disagreement, shadow-missing, worst calls       the STT evaluation collector
 *
 * A column a stream does not have yet (nothing has sent it) leaves its figure
 * at zero rather than failing. A store that cannot be reached is named in
 * `unavailable` and its figures are null.
 */

import type {
  DashboardAnalyticsBreakdownRow,
  DashboardAnalyticsEngineRow,
  DashboardAnalyticsErrorGroup,
  DashboardAnalyticsErrorKind,
  DashboardAnalyticsErrors,
  DashboardAnalyticsEvalCall,
  DashboardAnalyticsHistogramBin,
  DashboardAnalyticsLatencyStep,
  DashboardAnalyticsLatency,
  DashboardAnalyticsLink,
  DashboardAnalyticsMeta,
  DashboardAnalyticsMetric,
  DashboardAnalyticsOverview,
  DashboardAnalyticsPoint,
  DashboardAnalyticsProviderRow,
  DashboardAnalyticsQuality,
  DashboardAnalyticsRange,
  DashboardAnalyticsTopUser,
  DashboardAnalyticsUsage,
  DashboardAnalyticsUserActivity,
  DashboardAnalyticsVoice,
  DashboardUsageRecord,
  ServerAnalyticsCacheEntry,
  ServerAnalyticsContext,
  ServerAnalyticsErrorGroupDraft,
  ServerAnalyticsSources,
  ServerAnalyticsTopUserDraft,
  ServerAnalyticsWindowBounds,
  ServerOpenObserveRow,
  ServerOpenObserveStreamType,
  ServerSTTEvalOperatorCall,
} from "../../types/index.js";
import { sqlLiteral } from "./openObserve.js";
import { DICTATION_TIMING_STEPS } from "./store/appRepositories.js";
import { utcDay } from "./store/repositories.js";

export const ANALYTICS_CACHE_TTL_MS = 60_000;

/** A Wispr Flow engine label in the STT evaluation collector ("wispr-flow", "Wispr Flow"). */
const WISPR_MODEL = /wispr/iu;
/** A partial answer (a store was down) is kept only briefly, so recovery shows soon. */
const PARTIAL_CACHE_TTL_MS = 5_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const ANALYTICS_STREAMS = {
  accessLog: "default",
  appLog: "vaani",
  appEvents: "vaani_events",
  traces: "default",
} as const;

const RANGES: readonly DashboardAnalyticsRange[] = ["24h", "7d", "30d"];

/** `?range=`: one of 24h, 7d, 30d; absent is 7d; anything else is refused (null). */
export function parseAnalyticsRange(
  raw: string | undefined,
): DashboardAnalyticsRange | null {
  if (raw === undefined || raw === "") {
    return "7d";
  }
  return (RANGES as readonly string[]).includes(raw)
    ? (raw as DashboardAnalyticsRange)
    : null;
}

/** The window for `range` ending at `now`: 24 hourly buckets, or 7 / 30 UTC days with today last. */
export function analyticsWindow(
  range: DashboardAnalyticsRange,
  now: number = Date.now(),
): ServerAnalyticsWindowBounds {
  if (range === "24h") {
    const start = Math.floor(now / HOUR_MS) * HOUR_MS - 23 * HOUR_MS;
    return {
      range,
      bucket: "hour",
      bucketMs: HOUR_MS,
      startMs: start,
      endMs: now,
      previousStartMs: start - 24 * HOUR_MS,
    };
  }
  const days = range === "7d" ? 7 : 30;
  const start = Math.floor(now / DAY_MS) * DAY_MS - (days - 1) * DAY_MS;
  return {
    range,
    bucket: "day",
    bucketMs: DAY_MS,
    startMs: start,
    endMs: now,
    previousStartMs: start - days * DAY_MS,
  };
}

// ── Small pure helpers ──

function num(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function optionalNum(value: unknown): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function round(value: number, places = 4): number {
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

export function metric(
  value: number | null,
  previous: number | null,
): DashboardAnalyticsMetric {
  return {
    value,
    previous,
    change:
      value === null || previous === null || previous === 0
        ? null
        : round(value / previous - 1),
  };
}

function ratio(part: number | null, whole: number | null): number | null {
  return part === null || whole === null || whole === 0
    ? null
    : round(part / whole);
}

/** An OpenObserve histogram bucket (`2026-11-03T05:00:00`, UTC) or a microsecond timestamp, as epoch ms. */
function bucketMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e14 ? Math.floor(value / 1000) : value;
  }
  if (typeof value === "string" && value.length > 0) {
    const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value}Z`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function isoOfMicros(value: unknown): string | null {
  const ms = bucketMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

/** Zero-filled buckets of the window, with `values` (bucket ms → value) summed in. */
function series(
  win: ServerAnalyticsWindowBounds,
  values: Map<number, number>,
): DashboardAnalyticsPoint[] {
  const points: DashboardAnalyticsPoint[] = [];
  for (let t = win.startMs; t < win.endMs; t += win.bucketMs) {
    points.push({ t: new Date(t).toISOString(), value: values.get(t) ?? 0 });
  }
  return points;
}

function addTo(
  map: Map<number, number>,
  key: number | null,
  value: number,
): void {
  if (key === null) {
    return;
  }
  map.set(key, (map.get(key) ?? 0) + value);
}

function breakdown(
  counts: Map<
    string,
    { label: string; count: number; link?: DashboardAnalyticsLink }
  >,
  limit = 20,
): DashboardAnalyticsBreakdownRow[] {
  const total = [...counts.values()].reduce((acc, row) => acc + row.count, 0);
  return [...counts.entries()]
    .filter(([, row]) => row.count > 0)
    .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1))
    .slice(0, limit)
    .map(([key, row]) => ({
      key,
      label: row.label,
      count: row.count,
      share: total > 0 ? round(row.count / total) : 0,
      ...(row.link ? { link: row.link } : {}),
    }));
}

function bump(
  counts: Map<
    string,
    { label: string; count: number; link?: DashboardAnalyticsLink }
  >,
  key: string,
  label: string,
  count: number,
): void {
  const entry = counts.get(key) ?? { label, count: 0 };
  entry.count += count;
  counts.set(key, entry);
}

/** Nearest-rank percentile of sorted values. */
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) {
    return null;
  }
  const rank = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(p * sorted.length) - 1),
  );
  return sorted[rank] ?? null;
}

function latest(...values: Array<string | null | undefined>): string | null {
  const present = values.filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  return present.length === 0
    ? null
    : present.reduce((a, b) => (a > b ? a : b));
}

// ── SQL vocabulary ──

/** Route families of the access log, most specific first. */
const SURFACES: ReadonlyArray<{
  key: string;
  label: string;
  like: readonly string[];
}> = [
  {
    key: "voice",
    label: "Voice",
    like: [
      "/v1/audio/%",
      "/v1/realtime%",
      "/v1/evals/stt%",
      "/api/agent/transcribe%",
    ],
  },
  {
    key: "decide",
    label: "Decide",
    like: ["/api/dashboard/decide%", "/api/agent/decide%"],
  },
  { key: "admin", label: "Admin", like: ["/api/dashboard/admin/%"] },
  { key: "agents", label: "Agents", like: ["/api/dashboard/agents%"] },
  {
    key: "chat",
    label: "Chat",
    like: [
      "/api/agent/stream%",
      "/api/agent/execute%",
      "/api/agent/embed%",
      "/v1/chat/%",
      "/v1/messages%",
      "/v1/models%",
      "/api/v1/%",
    ],
  },
  { key: "memory", label: "Memory", like: ["/api/memory/%"] },
  { key: "tools", label: "Tools & MCP", like: ["/api/tools%", "/api/mcp/%"] },
  { key: "signin", label: "Sign-in", like: ["/api/auth/%"] },
  { key: "dashboard", label: "Dashboard", like: ["/api/dashboard/%"] },
];

const SURFACE_LABELS = new Map<string, string>([
  ...SURFACES.map((surface): [string, string] => [surface.key, surface.label]),
  ["other", "Other"],
]);

const SURFACE_SQL = `CASE ${SURFACES.map(
  (surface) =>
    `WHEN ${surface.like.map((pattern) => `url_path LIKE '${pattern}'`).join(" OR ")} THEN '${surface.key}'`,
).join(" ")} ELSE 'other' END`;

/** API requests: health checks, OTLP ingest, the proxied log UI and static files are not counted. */
const API_REQUEST_SQL =
  "(url_path LIKE '/api/%' OR url_path LIKE '/v1/%') AND url_path NOT LIKE '/api/health%'";

/** An HTTP answer counted as an error: a server failure, or a refusal for load (429). */
const HTTP_ERROR_SQL =
  "(http_response_status_code >= 500 OR http_response_status_code = 429)";

const STT_SPAN_SQL =
  "operation_name IN ('stt.transcribe', 'stt.transcribeStream')";

/**
 * Callers that are not people using the product: the external watchdog and
 * its canary recordings (`monitor`). Left out of every figure.
 */
const INTERNAL_CALLERS = ["monitor"] as const;
const INTERNAL_CALLERS_SQL = `(enduser_id IS NULL OR enduser_id NOT IN (${INTERNAL_CALLERS.map((id) => `'${id}'`).join(", ")}))`;

/** What an access-log request was for, from its path; the labels the overview shows. */
const REQUEST_KINDS: readonly { key: string; label: string; sql: string }[] = [
  {
    key: "transcription",
    label: "Transcriptions (uploads)",
    sql: "url_path LIKE '/v1/audio/transcriptions%' OR url_path LIKE '/api/agent/transcribe%'",
  },
  {
    key: "app-reports",
    label: "App reports (events, Wispr comparisons)",
    sql: "url_path LIKE '/v1/evals/stt%'",
  },
  {
    key: "sign-in",
    label: "Sign-in and token refresh",
    sql: "url_path LIKE '/api/auth/%'",
  },
  {
    key: "dashboard",
    label: "Dashboard pages",
    sql: "url_path LIKE '/api/dashboard/%'",
  },
  {
    key: "speech",
    label: "Speech (voices, text to speech)",
    sql: "url_path LIKE '/v1/audio/%'",
  },
  {
    key: "agents",
    label: "Chat, agents, memory and tools",
    sql: "url_path LIKE '/api/agent/%' OR url_path LIKE '/api/memory%' OR url_path LIKE '/api/tools%' OR url_path LIKE '/api/mcp%'",
  },
];
const REQUEST_KIND_SQL = `CASE ${REQUEST_KINDS.map((kind) => `WHEN ${kind.sql} THEN '${kind.key}'`).join(" ")} ELSE 'other' END`;

const APP_LOG_ERROR_SQL = "upper(severity) IN ('ERROR', 'FATAL', 'CRITICAL')";

function q(stream: string): string {
  return `"${stream}"`;
}

/** Normalizes an access-log path for grouping: ids become `:id`. */
export function routeFamily(path: string): string {
  return path
    .split("?")[0]
    .split("/")
    .map((segment) =>
      /^\d+$/.test(segment) ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        segment,
      ) ||
      (segment.length >= 16 &&
        /\d/.test(segment) &&
        /^[A-Za-z0-9_.-]+$/.test(segment))
        ? ":id"
        : segment,
    )
    .join("/");
}

/** A vaani app-log area for grouping: `corrected #1` and `corrected #2` are one area. */
function areaFamily(area: string): string {
  return area.replace(/\s*#\d+$/u, "").trim() || "unknown";
}

/** The OpenObserve period string of a range. */
function periodOf(range: DashboardAnalyticsRange): string {
  return range;
}

/**
 * OpenObserve (v0.60) drops the newest, not yet compacted rows from a plain or
 * day-bucketed aggregate over a range wider than about a day, while the same
 * aggregate bucketed by hour is complete (measured against raw selects). So
 * every aggregate is run per hour (`_h`) and the hours are folded here.
 */
const HOUR_BUCKET = "histogram(_timestamp, '1 hour') AS _h";
const MIN_FIELDS = new Set(["first_ts"]);
const MAX_FIELDS = new Set(["last_ts"]);
const SUM_FIELDS = new Set([
  "n",
  "requests",
  "errors",
  "transcriptions",
  "audio_s",
  "stream_us",
  "fallbacks",
  "dictations",
]);

function isAggregate(sql: string): boolean {
  return (
    (/\b(count|sum|min|max)\(/i.test(sql) || / GROUP BY /.test(sql)) &&
    !/approx_percentile/i.test(sql)
  );
}

/** `sql` grouped by hour as well. */
export function hourlyAggregate(sql: string): string {
  const selected = sql.replace(/^SELECT /, `SELECT ${HOUR_BUCKET}, `);
  return / GROUP BY /.test(selected)
    ? selected.replace(/ GROUP BY /, " GROUP BY _h, ")
    : `${selected} GROUP BY _h`;
}

/** Rows of an hourly aggregate folded back to the query's own grouping. */
export function foldHours(
  rows: readonly ServerOpenObserveRow[],
): ServerOpenObserveRow[] {
  const folded = new Map<string, ServerOpenObserveRow>();
  for (const row of rows) {
    const keyParts: Array<[string, unknown]> = Object.entries(row)
      .filter(
        ([field]) =>
          field !== "_h" &&
          !SUM_FIELDS.has(field) &&
          !MIN_FIELDS.has(field) &&
          !MAX_FIELDS.has(field),
      )
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const key = JSON.stringify(keyParts);
    const held = folded.get(key);
    if (!held) {
      const copy: ServerOpenObserveRow = { ...row };
      delete copy._h;
      folded.set(key, copy);
      continue;
    }
    for (const [field, value] of Object.entries(row)) {
      if (SUM_FIELDS.has(field)) {
        held[field] = num(held[field]) + num(value);
      } else if (
        MIN_FIELDS.has(field) &&
        value !== null &&
        value !== undefined
      ) {
        held[field] =
          held[field] === null || held[field] === undefined
            ? value
            : Math.min(num(held[field]), num(value));
      } else if (
        MAX_FIELDS.has(field) &&
        value !== null &&
        value !== undefined
      ) {
        held[field] =
          held[field] === null || held[field] === undefined
            ? value
            : Math.max(num(held[field]), num(value));
      }
    }
  }
  return [...folded.values()];
}

/** Nearest-rank p50 / p90 / p99 of unsorted values. */
/** Append `values` to the list under `key`, in place. */
function appendTo<K>(
  lists: Map<K, number[]>,
  key: K,
  values: readonly number[],
): void {
  const list = lists.get(key);
  if (list) {
    list.push(...values);
  } else {
    lists.set(key, [...values]);
  }
}

function latencyOfValues(values: number[]): DashboardAnalyticsLatency {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p: number): number | null => {
    const value = percentile(sorted, p);
    return value === null ? null : round(value, 1);
  };
  return { p50: pick(0.5), p90: pick(0.9), p99: pick(0.99) };
}

// ── The service ──

export class DashboardAnalytics {
  private readonly _sources: ServerAnalyticsSources;
  private readonly _cache = new Map<string, ServerAnalyticsCacheEntry>();
  private readonly _now: () => number;

  constructor(sources: ServerAnalyticsSources, now: () => number = Date.now) {
    this._sources = sources;
    this._now = now;
  }

  /** `key`'s answer from the last minute, or a fresh one. */
  cached<T>(key: string, compute: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this._cache.get(key);
    if (hit && hit.expiresAt > now) {
      return hit.value as Promise<T>;
    }
    for (const [cachedKey, entry] of this._cache) {
      if (entry.expiresAt <= now) {
        this._cache.delete(cachedKey);
      }
    }
    const value = compute();
    const entry: ServerAnalyticsCacheEntry = {
      expiresAt: now + ANALYTICS_CACHE_TTL_MS,
      value,
    };
    this._cache.set(key, entry);
    value.then(
      (result) => {
        if (
          typeof result === "object" &&
          result !== null &&
          "unavailable" in result &&
          Array.isArray((result as { unavailable: unknown }).unavailable) &&
          (result as { unavailable: unknown[] }).unavailable.length > 0
        ) {
          entry.expiresAt = Math.min(
            entry.expiresAt,
            Date.now() + PARTIAL_CACHE_TTL_MS,
          );
        }
      },
      () => this._cache.delete(key),
    );
    return value;
  }

  // ── Plumbing ──

  private _meta(
    win: ServerAnalyticsWindowBounds,
    ctx: ServerAnalyticsContext,
  ): DashboardAnalyticsMeta {
    return {
      window: {
        range: win.range,
        bucket: win.bucket,
        start: new Date(win.startMs).toISOString(),
        end: new Date(win.endMs).toISOString(),
        previousStart: new Date(win.previousStartMs).toISOString(),
      },
      generatedAt: new Date(this._now()).toISOString(),
      unavailable: [...ctx.unavailable].sort(),
    };
  }

  /**
   * Rows of one aggregate query, or null when the store is unavailable. `[]`
   * when the stream or a `required` column does not exist (nothing sent it).
   */
  private async _rows(
    ctx: ServerAnalyticsContext,
    stream: string,
    type: ServerOpenObserveStreamType,
    required: readonly string[],
    build: (columns: Set<string>) => string | null,
    span: readonly [startMs: number, endMs: number, size?: number],
  ): Promise<ServerOpenObserveRow[] | null> {
    const [startMs, endMs, size = 1000] = span;
    const store = this._sources.openObserve;
    if (!store) {
      ctx.unavailable.add("openobserve");
      return null;
    }
    let columns: Set<string> | null;
    try {
      columns = await store.columns(stream, type);
    } catch {
      ctx.unavailable.add("openobserve");
      return null;
    }
    if (!columns || required.some((column) => !columns?.has(column))) {
      return [];
    }
    const sql = build(columns);
    if (sql === null) {
      return [];
    }
    try {
      if (!isAggregate(sql)) {
        return await store.search(sql, type, startMs, endMs, size);
      }
      return foldHours(
        await store.search(
          hourlyAggregate(sql),
          type,
          startMs,
          endMs,
          Math.max(size, 10_000),
        ),
      );
    } catch {
      ctx.unavailable.add("openobserve");
      return null;
    }
  }

  /**
   * App-event aggregates from the dashboard store (the complete record), or
   * null when it cannot be read. The telemetry store's copy is only for the
   * deep links: it misses whatever it refused or received too late.
   */
  private _appEvents(
    ctx: ServerAnalyticsContext,
    read: (
      events: ServerAnalyticsSources["store"]["appEvents"],
    ) => Promise<ServerOpenObserveRow[]>,
  ): Promise<ServerOpenObserveRow[] | null> {
    return this._ledger<ServerOpenObserveRow[] | null>(
      ctx,
      () => read(this._sources.store.appEvents),
      null,
    );
  }

  private async _ledger<T>(
    ctx: ServerAnalyticsContext,
    read: () => Promise<T>,
    fallback: T,
  ): Promise<T> {
    try {
      return await read();
    } catch {
      ctx.unavailable.add("ledger");
      return fallback;
    }
  }

  /** `AND enduser_id = '<id>'` when `userId` is given and the stream has the column; null when it cannot be filtered. */
  private _userClause(
    columns: Set<string>,
    userId: string | undefined,
  ): string | null {
    if (userId === undefined) {
      return columns.has("enduser_id") ? ` AND ${INTERNAL_CALLERS_SQL}` : "";
    }
    const literal = sqlLiteral(userId);
    return columns.has("enduser_id") && literal
      ? ` AND enduser_id = ${literal}`
      : null;
  }

  private _logsLink(
    label: string,
    stream: string,
    sql: string,
    range: DashboardAnalyticsRange,
  ): DashboardAnalyticsLink[] {
    const href = this._sources.openObserve?.logsUrl(
      stream,
      sql,
      periodOf(range),
    );
    return href ? [{ label, href, target: "openobserve" }] : [];
  }

  private _tracesLink(
    label: string,
    where: string,
    range: DashboardAnalyticsRange,
  ): DashboardAnalyticsLink[] {
    const href = this._sources.openObserve?.tracesUrl(
      ANALYTICS_STREAMS.traces,
      where,
      periodOf(range),
    );
    return href ? [{ label, href, target: "openobserve" }] : [];
  }

  // ── Building blocks (each one query) ──

  /** Access log: requests and HTTP errors over a span. */
  private async _accessTotals(
    ctx: ServerAnalyticsContext,
    startMs: number,
    endMs: number,
    userId?: string,
  ): Promise<{ requests: number; errors: number } | null> {
    const rows = await this._rows(
      ctx,
      ANALYTICS_STREAMS.accessLog,
      "logs",
      ["url_path", "http_response_status_code"],
      (columns) => {
        const user = this._userClause(columns, userId);
        return user === null
          ? null
          : `SELECT count(*) AS requests, sum(CASE WHEN ${HTTP_ERROR_SQL} THEN 1 ELSE 0 END) AS errors FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL}${user}`;
      },
      [startMs, endMs],
    );
    if (rows === null) {
      return null;
    }
    return { requests: num(rows[0]?.requests), errors: num(rows[0]?.errors) };
  }

  /** Access-log requests over a span by {@link REQUEST_KINDS}. */
  private async _requestKinds(
    ctx: ServerAnalyticsContext,
    startMs: number,
    endMs: number,
  ): Promise<DashboardAnalyticsBreakdownRow[] | null> {
    const rows = await this._rows(
      ctx,
      ANALYTICS_STREAMS.accessLog,
      "logs",
      ["url_path"],
      (columns) =>
        `SELECT ${REQUEST_KIND_SQL} AS kind, count(*) AS n FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL}${this._userClause(columns, undefined) ?? ""} GROUP BY kind`,
      [startMs, endMs],
    );
    if (rows === null) {
      return null;
    }
    const counts = new Map<string, { label: string; count: number }>();
    for (const row of rows) {
      const key = str(row.kind) ?? "other";
      const label =
        REQUEST_KINDS.find((kind) => kind.key === key)?.label ?? "Other";
      bump(counts, key, label, num(row.n));
    }
    return breakdown(counts);
  }

  /** STT spans: transcriptions, audio seconds, errors and fallbacks over a span. */
  private async _sttTotals(
    ctx: ServerAnalyticsContext,
    startMs: number,
    endMs: number,
    userId?: string,
  ): Promise<{
    transcriptions: number;
    audioSeconds: number | null;
    errors: number;
    fallbacks: number;
  } | null> {
    let audioKnown = false;
    const rows = await this._rows(
      ctx,
      ANALYTICS_STREAMS.traces,
      "traces",
      ["operation_name"],
      (columns) => {
        const user = this._userClause(columns, userId);
        if (user === null) {
          return null;
        }
        const audio: string[] = [];
        if (columns.has("stt_audio_duration_s")) {
          audio.push(
            "sum(TRY_CAST(stt_audio_duration_s AS DOUBLE)) AS audio_s",
          );
        }
        if (columns.has("duration")) {
          audio.push(
            "sum(CASE WHEN operation_name = 'stt.transcribeStream' THEN TRY_CAST(duration AS DOUBLE) ELSE 0 END) AS stream_us",
          );
        }
        audioKnown = audio.length > 0;
        const parts = [
          "count(*) AS transcriptions",
          ...audio,
          columns.has("stt_outcome")
            ? "sum(CASE WHEN stt_outcome = 'error' THEN 1 ELSE 0 END) AS errors"
            : "0 AS errors",
          columns.has("stt_fallback_used")
            ? "sum(CASE WHEN lower(CAST(stt_fallback_used AS VARCHAR)) = 'true' THEN 1 ELSE 0 END) AS fallbacks"
            : "0 AS fallbacks",
        ];
        return `SELECT ${parts.join(", ")} FROM ${q(ANALYTICS_STREAMS.traces)} WHERE ${STT_SPAN_SQL}${user}`;
      },
      [startMs, endMs],
    );
    if (rows === null) {
      return null;
    }
    const row = rows[0] ?? {};
    return {
      transcriptions: num(row.transcriptions),
      audioSeconds: audioKnown
        ? round(num(row.audio_s) + num(row.stream_us) / 1e6, 2)
        : null,
      errors: num(row.errors),
      fallbacks: num(row.fallbacks),
    };
  }

  /** App events by type over a span. */
  private async _eventCounts(
    ctx: ServerAnalyticsContext,
    startMs: number,
    endMs: number,
    userId?: string,
  ): Promise<Map<string, number> | null> {
    const rows = await this._appEvents(ctx, (events) =>
      events.analyticsTypeCounts(startMs / 1000, endMs / 1000, userId),
    );
    if (rows === null) {
      return null;
    }
    const counts = new Map<string, number>();
    for (const row of rows) {
      const type = str(row.event_type);
      if (type) {
        counts.set(type, (counts.get(type) ?? 0) + num(row.n));
      }
    }
    return counts;
  }

  /** App logs at ERROR over a span. */
  private async _appLogErrors(
    ctx: ServerAnalyticsContext,
    startMs: number,
    endMs: number,
    userId?: string,
  ): Promise<number | null> {
    const rows = await this._rows(
      ctx,
      ANALYTICS_STREAMS.appLog,
      "logs",
      ["severity"],
      (columns) => {
        const user = this._userClause(columns, userId);
        return user === null
          ? null
          : `SELECT count(*) AS n FROM ${q(ANALYTICS_STREAMS.appLog)} WHERE ${APP_LOG_ERROR_SQL}${user}`;
      },
      [startMs, endMs],
    );
    return rows === null ? null : num(rows[0]?.n);
  }

  /** Distinct people per UTC day, over the access log, app logs and spans (telemetry) and app events (the store). */
  private async _activeDays(
    ctx: ServerAnalyticsContext,
    startMs: number,
    endMs: number,
    bucket: "1 hour" | "1 day",
  ): Promise<Map<number, Set<string>> | null> {
    const sources: Array<[string, ServerOpenObserveStreamType]> = [
      [ANALYTICS_STREAMS.accessLog, "logs"],
      [ANALYTICS_STREAMS.appLog, "logs"],
      [ANALYTICS_STREAMS.traces, "traces"],
    ];
    const results = await Promise.all([
      ...sources.map(([stream, type]) =>
        this._rows(
          ctx,
          stream,
          type,
          ["enduser_id"],
          () =>
            `SELECT histogram(_timestamp, '${bucket}') AS bucket, enduser_id FROM ${q(stream)} WHERE enduser_id IS NOT NULL GROUP BY bucket, enduser_id`,
          [startMs, endMs, 50_000],
        ),
      ),
      // App events from the dashboard store, the complete record.
      this._appEvents(ctx, (events) =>
        events.analyticsActive(
          startMs / 1000,
          endMs / 1000,
          bucket === "1 hour" ? 3600 : 86_400,
        ),
      ),
    ]);
    if (results.some((rows) => rows === null)) {
      return null;
    }
    // Only people with an account: the watchdog, the shared API key and dev sign-ins are not users.
    const people = await this._sources.store.users
      .list()
      .then((users) => new Set(users.map((user) => user.id)))
      .catch(() => null);
    const byBucket = new Map<number, Set<string>>();
    for (const rows of results) {
      for (const row of rows ?? []) {
        const at = bucketMs(row.bucket);
        const user = str(row.enduser_id);
        if (at === null || !user || (people !== null && !people.has(user))) {
          continue;
        }
        const set = byBucket.get(at) ?? new Set<string>();
        set.add(user);
        byBucket.set(at, set);
      }
    }
    return byBucket;
  }

  // ── Overview ──

  async overview(
    range: DashboardAnalyticsRange,
  ): Promise<DashboardAnalyticsOverview> {
    const ctx: ServerAnalyticsContext = { unavailable: new Set() };
    const win = analyticsWindow(range, this._now());
    const now = win.endMs;
    const today = Math.floor(now / DAY_MS) * DAY_MS;
    const activityStart = today - 59 * DAY_MS;
    const { store } = this._sources;

    const [
      users,
      families,
      ledgerRows,
      accessNow,
      accessPrev,
      sttNow,
      sttPrev,
      eventsNow,
      eventsPrev,
      logErrNow,
      logErrPrev,
      activeDays,
    ] = await Promise.all([
      this._ledger(ctx, () => store.users.list(), []),
      this._ledger(ctx, () => store.appAuth.activeFamilies(), []),
      this._ledger(
        ctx,
        () =>
          store.usage.rowsSince(
            utcDay(new Date(Math.min(activityStart, win.previousStartMs))),
          ),
        [] as DashboardUsageRecord[],
      ),
      this._accessTotals(ctx, win.startMs, win.endMs),
      this._accessTotals(ctx, win.previousStartMs, win.startMs),
      this._sttTotals(ctx, win.startMs, win.endMs),
      this._sttTotals(ctx, win.previousStartMs, win.startMs),
      this._eventCounts(ctx, win.startMs, win.endMs),
      this._eventCounts(ctx, win.previousStartMs, win.startMs),
      this._appLogErrors(ctx, win.startMs, win.endMs),
      this._appLogErrors(ctx, win.previousStartMs, win.startMs),
      this._activeDays(ctx, activityStart, now, "1 day"),
    ]);
    const requestKinds = await this._requestKinds(ctx, win.startMs, win.endMs);

    // Activity per UTC day: telemetry, the ledger, and the sign-in timestamps pglite keeps.
    const activity = new Map<number, Set<string>>(
      [...(activeDays ?? new Map<number, Set<string>>()).entries()].map(
        ([day, set]): [number, Set<string>] => [day, new Set(set)],
      ),
    );
    const mark = (dayMs: number, user: string): void => {
      const set = activity.get(dayMs) ?? new Set<string>();
      set.add(user);
      activity.set(dayMs, set);
    };
    for (const row of ledgerRows) {
      mark(Date.parse(`${row.day}T00:00:00Z`), row.userId);
    }
    // Only people with an account count as active: the watchdog, the shared
    // API key and local dev sign-ins appear in telemetry but are not users.
    const people = new Set(users.map((user) => user.id));
    for (const set of activity.values()) {
      for (const id of [...set]) {
        if (!people.has(id)) {
          set.delete(id);
        }
      }
    }
    for (const user of users) {
      for (const at of [user.firstSeen, user.lastSeen]) {
        const ms = Date.parse(at);
        if (Number.isFinite(ms)) {
          mark(Math.floor(ms / DAY_MS) * DAY_MS, user.id);
        }
      }
    }
    const activeOver = (fromDay: number, days: number): number => {
      const set = new Set<string>();
      for (let d = 0; d < days; d++) {
        for (const user of activity.get(fromDay + d * DAY_MS) ?? []) {
          set.add(user);
        }
      }
      return set.size;
    };
    const active = (days: number): DashboardAnalyticsMetric =>
      metric(
        activeOver(today - (days - 1) * DAY_MS, days),
        activeOver(today - (2 * days - 1) * DAY_MS, days),
      );

    const firstSeenIn = (from: number, to: number): number =>
      users.filter((user) => {
        const ms = Date.parse(user.firstSeen);
        return ms >= from && ms < to;
      }).length;

    const costDays = range === "24h" ? 1 : range === "7d" ? 7 : 30;
    const costOver = (fromDay: number): number =>
      round(
        ledgerRows
          .filter((row) => {
            const ms = Date.parse(`${row.day}T00:00:00Z`);
            return ms >= fromDay && ms < fromDay + costDays * DAY_MS;
          })
          .reduce((acc, row) => acc + row.costUsd, 0),
        6,
      );
    const ledgerDown = ctx.unavailable.has("ledger");

    const appErrors = (counts: Map<string, number> | null): number | null =>
      counts === null
        ? null
        : [...counts.entries()]
            .filter(([type]) => /error|fail/i.test(type))
            .reduce((acc, [, n]) => acc + n, 0);
    const errorsOf = (
      access: { errors: number } | null,
      events: Map<string, number> | null,
      logs: number | null,
    ): number | null =>
      access === null || events === null || logs === null
        ? null
        : access.errors + (appErrors(events) ?? 0) + logs;

    const devices = new Set(
      families.map(
        (family) =>
          `${family.user_id}\u0000${family.device_name ?? family.client_id}`,
      ),
    );

    return {
      ...this._meta(win, ctx),
      users: {
        total: users.length,
        new: metric(
          ledgerDown ? null : firstSeenIn(win.startMs, win.endMs),
          ledgerDown ? null : firstSeenIn(win.previousStartMs, win.startMs),
        ),
        dau: active(1),
        wau: active(7),
        mau: active(30),
      },
      apps: { signedIn: families.length, devices: devices.size },
      requests: metric(
        accessNow?.requests ?? null,
        accessPrev?.requests ?? null,
      ),
      requestsByKind: requestKinds ?? [],
      dictations: metric(
        eventsNow === null ? null : (eventsNow.get("dictation.started") ?? 0),
        eventsPrev === null ? null : (eventsPrev.get("dictation.started") ?? 0),
      ),
      meetings: metric(
        eventsNow === null ? null : (eventsNow.get("meeting.started") ?? 0),
        eventsPrev === null ? null : (eventsPrev.get("meeting.started") ?? 0),
      ),
      transcriptions: metric(
        sttNow?.transcriptions ?? null,
        sttPrev?.transcriptions ?? null,
      ),
      errors: metric(
        errorsOf(accessNow, eventsNow, logErrNow),
        errorsOf(accessPrev, eventsPrev, logErrPrev),
      ),
      errorRate: metric(
        accessNow ? ratio(accessNow.errors, accessNow.requests) : null,
        accessPrev ? ratio(accessPrev.errors, accessPrev.requests) : null,
      ),
      costUsd: metric(
        ledgerDown ? null : costOver(today - (costDays - 1) * DAY_MS),
        ledgerDown ? null : costOver(today - (2 * costDays - 1) * DAY_MS),
      ),
      links: [
        ...this._logsLink(
          "Requests in OpenObserve",
          ANALYTICS_STREAMS.accessLog,
          `SELECT * FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL}`,
          range,
        ),
        ...this._logsLink(
          "Errors in OpenObserve",
          ANALYTICS_STREAMS.accessLog,
          `SELECT * FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL} AND ${HTTP_ERROR_SQL}`,
          range,
        ),
        ...this._logsLink(
          "Dictations in OpenObserve",
          ANALYTICS_STREAMS.appEvents,
          `SELECT * FROM ${q(ANALYTICS_STREAMS.appEvents)} WHERE event_type = 'dictation.started'`,
          range,
        ),
        ...this._tracesLink(
          "Transcriptions in OpenObserve",
          STT_SPAN_SQL,
          range,
        ),
      ],
    };
  }

  // ── Usage ──

  async usage(
    range: DashboardAnalyticsRange,
  ): Promise<DashboardAnalyticsUsage> {
    const ctx: ServerAnalyticsContext = { unavailable: new Set() };
    const win = analyticsWindow(range, this._now());
    const histogram = win.bucket === "hour" ? "1 hour" : "1 day";
    const [
      requestRows,
      surfaceRows,
      dictationRows,
      activeBuckets,
      ledgerRows,
      installs,
    ] = await Promise.all([
      this._rows(
        ctx,
        ANALYTICS_STREAMS.accessLog,
        "logs",
        ["url_path"],
        (columns) =>
          `SELECT histogram(_timestamp, '${histogram}') AS bucket, count(*) AS n FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL}${this._userClause(columns, undefined) ?? ""} GROUP BY bucket`,
        [win.startMs, win.endMs],
      ),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.accessLog,
        "logs",
        ["url_path"],
        (columns) =>
          `SELECT ${SURFACE_SQL} AS surface, count(*) AS n FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL}${this._userClause(columns, undefined) ?? ""} GROUP BY surface`,
        [win.startMs, win.endMs],
      ),
      this._appEvents(ctx, (events) =>
        events.analyticsSeries(
          win.startMs / 1000,
          win.endMs / 1000,
          win.bucketMs / 1000,
          "dictation.started",
        ),
      ),
      this._activeDays(ctx, win.startMs, win.endMs, histogram),
      this._ledger(
        ctx,
        () =>
          this._sources.store.usage.rowsSince(utcDay(new Date(win.startMs))),
        [] as DashboardUsageRecord[],
      ),
      this._installs(ctx, win.startMs, win.endMs),
    ]);

    const requestSeries = new Map<number, number>();
    for (const row of requestRows ?? []) {
      addTo(requestSeries, bucketMs(row.bucket), num(row.n));
    }
    const dictationSeries = new Map<number, number>();
    for (const row of dictationRows ?? []) {
      addTo(dictationSeries, bucketMs(row.bucket), num(row.n));
    }
    const activeSeries = new Map<number, number>();
    for (const [at, set] of activeBuckets ?? []) {
      activeSeries.set(at, set.size);
    }

    const surfaces = new Map<
      string,
      { label: string; count: number; link?: DashboardAnalyticsLink }
    >();
    for (const row of surfaceRows ?? []) {
      const key = str(row.surface) ?? "other";
      bump(surfaces, key, SURFACE_LABELS.get(key) ?? key, num(row.n));
    }
    for (const surface of SURFACES) {
      const entry = surfaces.get(surface.key);
      const link = this._logsLink(
        `${surface.label} requests in OpenObserve`,
        ANALYTICS_STREAMS.accessLog,
        `SELECT * FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${surface.like.map((pattern) => `url_path LIKE '${pattern}'`).join(" OR ")}`,
        range,
      )[0];
      if (entry && link) {
        entry.link = link;
      }
    }

    const providers = new Map<string, DashboardAnalyticsProviderRow>();
    for (const row of ledgerRows) {
      const key = `${row.provider}\u0000${row.model}`;
      const entry = providers.get(key) ?? {
        provider: row.provider,
        model: row.model,
        requests: 0,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
      };
      entry.requests += row.requests;
      entry.tokensIn += row.tokensIn;
      entry.tokensOut += row.tokensOut;
      entry.costUsd = round(entry.costUsd + row.costUsd, 6);
      providers.set(key, entry);
    }

    return {
      ...this._meta(win, ctx),
      series: {
        requests: series(win, requestSeries),
        dictations: series(win, dictationSeries),
        activeUsers: series(win, activeSeries),
      },
      bySurface: breakdown(surfaces),
      byProvider: [...providers.values()].sort(
        (a, b) =>
          b.requests - a.requests ||
          b.costUsd - a.costUsd ||
          (a.provider < b.provider ? -1 : 1),
      ),
      byApp: installs?.byApp ?? [],
      byOs: installs?.byOs ?? [],
      links: this._logsLink(
        "Access log in OpenObserve",
        ANALYTICS_STREAMS.accessLog,
        `SELECT * FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL}`,
        range,
      ),
    };
  }

  /** Distinct app installs by app + version and by OS, from app events and app logs. */
  private async _installs(
    ctx: ServerAnalyticsContext,
    startMs: number,
    endMs: number,
    userId?: string,
  ): Promise<{
    byApp: DashboardAnalyticsBreakdownRow[];
    byOs: DashboardAnalyticsBreakdownRow[];
  } | null> {
    const build =
      (stream: string, osColumns: (columns: Set<string>) => string[]) =>
      (columns: Set<string>): string | null => {
        const user = this._userClause(columns, userId);
        if (user === null) {
          return null;
        }
        const os = osColumns(columns);
        const select = [
          "service_instance_id",
          "service_name",
          columns.has("service_version")
            ? "service_version"
            : "'' AS service_version",
          ...os,
          "max(_timestamp) AS last_ts",
        ];
        const group = [
          "service_instance_id",
          "service_name",
          "service_version",
          ...os.map((expr) => expr.split(" AS ").pop() ?? expr),
        ].filter((column) => columns.has(column));
        return `SELECT ${select.join(", ")} FROM ${q(stream)} WHERE service_instance_id IS NOT NULL${user} GROUP BY ${group.join(", ")}`;
      };
    const [eventRows, logRows] = await Promise.all([
      this._appEvents(ctx, (events) =>
        events.analyticsInstalls(startMs / 1000, endMs / 1000, userId),
      ),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.appLog,
        "logs",
        ["service_instance_id", "service_name"],
        build(ANALYTICS_STREAMS.appLog, (columns) =>
          ["os_type", "os_version"].filter((column) => columns.has(column)),
        ),
        [startMs, endMs, 5000],
      ),
    ]);
    if (eventRows === null || logRows === null) {
      return null;
    }
    // One entry per install: the newest app name/version it reported, and an OS label.
    const perInstall = new Map<
      string,
      { app: string; version: string; os?: string; ts: number }
    >();
    for (const row of [...eventRows, ...logRows]) {
      const install = str(row.service_instance_id);
      if (!install) {
        continue;
      }
      const ts = num(row.last_ts);
      const name = str(row.service_name) ?? "app";
      const app = name.charAt(0).toUpperCase() + name.slice(1);
      const version = str(row.service_version) ?? "unknown";
      const osType = str(row.os_type);
      const os =
        str(row.os_description) ??
        (osType
          ? `${osType === "darwin" ? "macOS" : osType} ${str(row.os_version) ?? ""}`.trim()
          : undefined);
      const held = perInstall.get(install);
      if (!held || ts > held.ts) {
        perInstall.set(install, { app, version, os: os ?? held?.os, ts });
      } else if (!held.os && os) {
        held.os = os;
      }
    }
    const apps = new Map<string, { label: string; count: number }>();
    const systems = new Map<string, { label: string; count: number }>();
    for (const entry of perInstall.values()) {
      bump(
        apps,
        `${entry.app}@${entry.version}`,
        `${entry.app} ${entry.version}`,
        1,
      );
      const os = (entry.os ?? "unknown").replace(/\s*\(Build [^)]*\)/u, "");
      bump(systems, os, os, 1);
    }
    return { byApp: breakdown(apps), byOs: breakdown(systems) };
  }

  // ── Top users ──

  /** Every person active in the window, most active first (requests + dictations, then cost). */
  async topUsers(range: DashboardAnalyticsRange): Promise<{
    users: DashboardAnalyticsTopUser[];
    meta: DashboardAnalyticsMeta;
  }> {
    const ctx: ServerAnalyticsContext = { unavailable: new Set() };
    const win = analyticsWindow(range, this._now());
    const { store } = this._sources;
    const [records, families, ledgerRows, accessRows, eventRows, sttRows] =
      await Promise.all([
        this._ledger(ctx, () => store.users.list(), []),
        this._ledger(ctx, () => store.appAuth.activeFamilies(), []),
        this._ledger(
          ctx,
          () => store.usage.rowsSince(utcDay(new Date(win.startMs))),
          [] as DashboardUsageRecord[],
        ),
        this._rows(
          ctx,
          ANALYTICS_STREAMS.accessLog,
          "logs",
          ["enduser_id", "url_path"],
          (columns) =>
            `SELECT enduser_id, ${columns.has("enduser_email") ? "max(enduser_email)" : "''"} AS email, count(*) AS requests, ${columns.has("http_response_status_code") ? `sum(CASE WHEN ${HTTP_ERROR_SQL} THEN 1 ELSE 0 END)` : "0"} AS errors, max(_timestamp) AS last_ts FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE enduser_id IS NOT NULL AND ${API_REQUEST_SQL} GROUP BY enduser_id`,
          [win.startMs, win.endMs, 5000],
        ),
        this._appEvents(ctx, (events) =>
          events.analyticsUsers(win.startMs / 1000, win.endMs / 1000),
        ),
        this._rows(
          ctx,
          ANALYTICS_STREAMS.traces,
          "traces",
          ["enduser_id", "operation_name"],
          (columns) => {
            const audio = [
              columns.has("stt_audio_duration_s")
                ? "sum(TRY_CAST(stt_audio_duration_s AS DOUBLE))"
                : "0",
              columns.has("duration")
                ? "sum(CASE WHEN operation_name = 'stt.transcribeStream' THEN TRY_CAST(duration AS DOUBLE) ELSE 0 END) / 1000000.0"
                : "0",
            ];
            return `SELECT enduser_id, count(*) AS transcriptions, ${audio.join(" + ")} AS audio_s, max(_timestamp) AS last_ts FROM ${q(ANALYTICS_STREAMS.traces)} WHERE enduser_id IS NOT NULL AND ${STT_SPAN_SQL} GROUP BY enduser_id`;
          },
          [win.startMs, win.endMs, 5000],
        ),
      ]);

    const rows = new Map<string, ServerAnalyticsTopUserDraft>();
    const rowOf = (id: string): ServerAnalyticsTopUserDraft => {
      let row = rows.get(id);
      if (!row) {
        const record = records.find((candidate) => candidate.id === id);
        row = {
          userId: id,
          email: record?.email ?? "",
          ...(record?.name ? { name: record.name } : {}),
          requests: 0,
          dictations: 0,
          audioMinutes: null,
          costUsd: 0,
          errors: 0,
          lastActive: null,
          appVersion: null,
          links: [],
          versionTs: 0,
          ledgerRequests: 0,
        };
        rows.set(id, row);
      }
      return row;
    };
    const skip = (id: string | undefined): id is undefined =>
      !id ||
      id === "api-key" ||
      id === "anonymous" ||
      (INTERNAL_CALLERS as readonly string[]).includes(id);

    for (const row of ledgerRows) {
      const entry = rowOf(row.userId);
      entry.costUsd = round(entry.costUsd + row.costUsd, 6);
      entry.ledgerRequests += row.requests;
      entry.lastActive = latest(entry.lastActive, `${row.day}T00:00:00.000Z`);
    }
    for (const row of accessRows ?? []) {
      const id = str(row.enduser_id);
      if (skip(id)) {
        continue;
      }
      const entry = rowOf(id);
      entry.requests += num(row.requests);
      entry.errors += num(row.errors);
      entry.email ||= str(row.email) ?? "";
      entry.lastActive = latest(entry.lastActive, isoOfMicros(row.last_ts));
    }
    for (const row of eventRows ?? []) {
      const id = str(row.enduser_id);
      if (skip(id)) {
        continue;
      }
      const entry = rowOf(id);
      entry.dictations += num(row.dictations);
      entry.errors += num(row.errors);
      entry.email ||= str(row.email) ?? "";
      // Audio Vaani recorded for them: dictations and meetings, as the app reports them.
      entry.audioMinutes = round(
        (entry.audioMinutes ?? 0) + num(row.audio_s) / 60,
        2,
      );
      const ts = num(row.last_ts);
      entry.lastActive = latest(entry.lastActive, isoOfMicros(row.last_ts));
      const version = str(row.service_version);
      if (version && ts >= entry.versionTs) {
        entry.appVersion = version;
        entry.versionTs = ts;
      }
    }
    for (const row of sttRows ?? []) {
      const id = str(row.enduser_id);
      if (skip(id)) {
        continue;
      }
      // Server spans only date the activity: live streams are not tagged with the person reliably,
      // so audio comes from the app's own reports above.
      const entry = rowOf(id);
      entry.lastActive = latest(entry.lastActive, isoOfMicros(row.last_ts));
    }
    for (const family of families) {
      const entry = rows.get(family.user_id);
      if (entry && Date.parse(family.last_used_at) >= win.startMs) {
        entry.lastActive = latest(entry.lastActive, family.last_used_at);
      }
    }
    for (const record of records) {
      const entry = rows.get(record.id);
      if (entry && Date.parse(record.lastSeen) >= win.startMs) {
        entry.lastActive = latest(entry.lastActive, record.lastSeen);
      }
    }

    // Someone with no app events in the window still has an app: show the newest version they ever sent.
    const versions = await this._appEvents(ctx, (events) =>
      events.analyticsLatestVersions(),
    );
    for (const row of versions ?? []) {
      const entry = rows.get(str(row.enduser_id) ?? "");
      const version = str(row.service_version);
      if (entry && !entry.appVersion && version) {
        entry.appVersion = version;
      }
    }

    const evalTraces = this._sources.evalTraces;
    const users = await Promise.all(
      [...rows.values()]
        .filter(
          (row) =>
            row.requests + row.dictations + row.ledgerRequests + row.errors >
              0 || row.costUsd > 0,
        )
        .map(async (row) => {
          const literal = sqlLiteral(row.userId) ?? "''";
          const links: DashboardAnalyticsLink[] = [
            ...this._logsLink(
              "Requests in OpenObserve",
              ANALYTICS_STREAMS.accessLog,
              `SELECT * FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE enduser_id = ${literal}`,
              range,
            ),
            ...this._logsLink(
              "App events in OpenObserve",
              ANALYTICS_STREAMS.appEvents,
              `SELECT * FROM ${q(ANALYTICS_STREAMS.appEvents)} WHERE enduser_id = ${literal}`,
              range,
            ),
            ...(evalTraces
              ? [
                  {
                    label: "Langfuse",
                    href: await evalTraces.userUrl(row.userId),
                    target: "langfuse" as const,
                  },
                ]
              : []),
          ];
          const { versionTs, ledgerRequests, ...rest } = row;
          void versionTs;
          void ledgerRequests;
          return { ...rest, links };
        }),
    );
    return { users, meta: this._meta(win, ctx) };
  }

  // ── Voice ──

  /** Per-step dictation timings from the app's own reports (pglite), this window and the one before. */
  private async _dictationLatency(
    ctx: ServerAnalyticsContext,
    win: ServerAnalyticsWindowBounds,
  ): Promise<DashboardAnalyticsLatencyStep[]> {
    const [now, before] = await Promise.all([
      this._ledger(
        ctx,
        () =>
          this._sources.store.appEvents.dictationTimings(
            win.startMs / 1000,
            win.endMs / 1000,
          ),
        null,
      ),
      this._ledger(
        ctx,
        () =>
          this._sources.store.appEvents.dictationTimings(
            win.previousStartMs / 1000,
            win.startMs / 1000,
          ),
        null,
      ),
    ]);
    return DICTATION_TIMING_STEPS.map((step) => ({
      key: step.key,
      label: step.label,
      description: step.description,
      p50: now?.[step.key]?.p50 ?? null,
      p90: now?.[step.key]?.p90 ?? null,
      n: now?.[step.key]?.n ?? 0,
      previousP50: before?.[step.key]?.p50 ?? null,
      previousP90: before?.[step.key]?.p90 ?? null,
    }));
  }

  async voice(
    range: DashboardAnalyticsRange,
  ): Promise<DashboardAnalyticsVoice> {
    const ctx: ServerAnalyticsContext = { unavailable: new Set() };
    const win = analyticsWindow(range, this._now());
    const histogram = win.bucket === "hour" ? "1 hour" : "1 day";
    const latencyColumn = (columns: Set<string>): string | null =>
      columns.has("stt_latency_ms")
        ? "TRY_CAST(stt_latency_ms AS DOUBLE)"
        : columns.has("duration")
          ? "TRY_CAST(duration AS DOUBLE) / 1000.0"
          : null;
    const languageColumn = (columns: Set<string>): string | null =>
      columns.has("stt_language") && columns.has("stt_language_requested")
        ? "coalesce(stt_language, stt_language_requested)"
        : columns.has("stt_language")
          ? "stt_language"
          : columns.has("stt_language_requested")
            ? "stt_language_requested"
            : null;

    const [
      sttNow,
      sttPrev,
      eventsNow,
      eventsPrev,
      latencyRows,
      engineRows,
      languageRows,
      outcomeRows,
      sttSeriesRows,
      dictationSeriesRows,
      insertRows,
    ] = await Promise.all([
      this._sttTotals(ctx, win.startMs, win.endMs),
      this._sttTotals(ctx, win.previousStartMs, win.startMs),
      this._eventCounts(ctx, win.startMs, win.endMs),
      this._eventCounts(ctx, win.previousStartMs, win.startMs),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.traces,
        "traces",
        ["operation_name"],
        (columns) => {
          const latency = latencyColumn(columns);
          return latency
            ? `SELECT histogram(_timestamp, '${histogram}') AS bucket, ${columns.has("stt_provider") ? "stt_provider" : "''"} AS engine, ${latency} AS v, count(*) AS n FROM ${q(ANALYTICS_STREAMS.traces)} WHERE operation_name = 'stt.transcribe'${this._userClause(columns, undefined)} GROUP BY bucket, engine, v`
            : null;
        },
        [win.startMs, win.endMs, 50_000],
      ),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.traces,
        "traces",
        ["operation_name", "stt_provider"],
        (columns) => {
          const audio = [
            columns.has("stt_audio_duration_s")
              ? "sum(TRY_CAST(stt_audio_duration_s AS DOUBLE))"
              : "0",
            columns.has("duration")
              ? "sum(CASE WHEN operation_name = 'stt.transcribeStream' THEN TRY_CAST(duration AS DOUBLE) ELSE 0 END) / 1000000.0"
              : "0",
          ];
          const errors = columns.has("stt_outcome")
            ? "sum(CASE WHEN stt_outcome = 'error' THEN 1 ELSE 0 END)"
            : "0";
          return `SELECT stt_provider AS engine, count(*) AS n, ${audio.join(" + ")} AS audio_s, ${errors} AS errors FROM ${q(ANALYTICS_STREAMS.traces)} WHERE ${STT_SPAN_SQL}${this._userClause(columns, undefined)} GROUP BY engine`;
        },
        [win.startMs, win.endMs],
      ),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.traces,
        "traces",
        ["operation_name"],
        (columns) => {
          const language = languageColumn(columns);
          return language
            ? `SELECT ${language} AS language, count(*) AS n FROM ${q(ANALYTICS_STREAMS.traces)} WHERE ${STT_SPAN_SQL}${this._userClause(columns, undefined)} GROUP BY language`
            : null;
        },
        [win.startMs, win.endMs],
      ),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.traces,
        "traces",
        ["operation_name", "stt_outcome"],
        (columns) =>
          `SELECT stt_outcome AS outcome, count(*) AS n FROM ${q(ANALYTICS_STREAMS.traces)} WHERE ${STT_SPAN_SQL}${this._userClause(columns, undefined)} GROUP BY outcome`,
        [win.startMs, win.endMs],
      ),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.traces,
        "traces",
        ["operation_name"],
        (columns) =>
          `SELECT histogram(_timestamp, '${histogram}') AS bucket, count(*) AS n FROM ${q(ANALYTICS_STREAMS.traces)} WHERE ${STT_SPAN_SQL}${this._userClause(columns, undefined)} GROUP BY bucket`,
        [win.startMs, win.endMs],
      ),
      this._appEvents(ctx, (events) =>
        events.analyticsSeries(
          win.startMs / 1000,
          win.endMs / 1000,
          win.bucketMs / 1000,
          "dictation.started",
        ),
      ),
      this._appEvents(ctx, (events) =>
        events.analyticsInsertVerdicts(win.startMs / 1000, win.endMs / 1000),
      ),
    ]);

    // Percentiles from the value distribution (value → count), which folds per hour exactly.
    const allLatencies: number[] = [];
    const byEngineLatency = new Map<string, number[]>();
    const byBucketLatency = new Map<number, number[]>();
    for (const row of latencyRows ?? []) {
      const value = optionalNum(row.v);
      const at = bucketMs(row.bucket);
      if (value === null) {
        continue;
      }
      const copies: number[] = Array.from(
        { length: Math.min(10_000, Math.max(1, num(row.n))) },
        () => value,
      );
      allLatencies.push(...copies);
      const engine = str(row.engine);
      if (engine) {
        appendTo(byEngineLatency, engine, copies);
      }
      if (at !== null) {
        appendTo(byBucketLatency, at, copies);
      }
    }
    const engineLatency = new Map<string, DashboardAnalyticsLatency>(
      [...byEngineLatency.entries()].map(
        ([engine, values]): [string, DashboardAnalyticsLatency] => [
          engine,
          latencyOfValues(values),
        ],
      ),
    );
    const audioKnown = sttNow?.audioSeconds !== null && sttNow !== null;
    const byEngine: DashboardAnalyticsEngineRow[] = (engineRows ?? [])
      .map((row) => {
        const engine = str(row.engine) ?? "unknown";
        const literal = sqlLiteral(engine) ?? "''";
        const link = this._tracesLink(
          `${engine} transcriptions in OpenObserve`,
          `${STT_SPAN_SQL} AND stt_provider = ${literal}`,
          range,
        )[0];
        return {
          engine,
          transcriptions: num(row.n),
          audioMinutes: audioKnown ? round(num(row.audio_s) / 60, 2) : null,
          errors: num(row.errors),
          latencyMs: engineLatency.get(engine) ?? {
            p50: null,
            p90: null,
            p99: null,
          },
          ...(link ? { link } : {}),
        };
      })
      .sort(
        (a, b) =>
          b.transcriptions - a.transcriptions || (a.engine < b.engine ? -1 : 1),
      );

    const languages = new Map<string, { label: string; count: number }>();
    let languageUnknown = 0;
    for (const row of languageRows ?? []) {
      const language = str(row.language);
      if (!language || language === "unknown") {
        languageUnknown += num(row.n);
        continue;
      }
      bump(languages, language, language, num(row.n));
    }
    const outcomes = new Map<string, { label: string; count: number }>();
    for (const row of outcomeRows ?? []) {
      const outcome = str(row.outcome) ?? "unknown";
      bump(outcomes, outcome, outcome, num(row.n));
    }
    if (sttNow && sttNow.fallbacks > 0) {
      bump(outcomes, "fallback", "fallback", sttNow.fallbacks);
    }

    const sttSeries = new Map<number, number>();
    for (const row of sttSeriesRows ?? []) {
      addTo(sttSeries, bucketMs(row.bucket), num(row.n));
    }
    const latencySeries = new Map<number, number>();
    for (const [bucket, values] of byBucketLatency) {
      latencySeries.set(bucket, latencyOfValues(values).p90 ?? 0);
    }
    const dictationSeries = new Map<number, number>();
    for (const row of dictationSeriesRows ?? []) {
      addTo(dictationSeries, bucketMs(row.bucket), num(row.n));
    }

    const inserts = { landed: 0, notLanded: 0, unknown: 0 };
    for (const row of insertRows ?? []) {
      const raw = row.verdict;
      const verdict = typeof raw === "string" ? raw.toLowerCase() : raw;
      const n = num(row.n);
      if (
        verdict === true ||
        verdict === "true" ||
        verdict === "landed" ||
        verdict === "ok" ||
        verdict === "pasted" ||
        verdict === "inserted" ||
        ((verdict === null || verdict === undefined || verdict === "") &&
          row.event_type === "dictation.inserted")
      ) {
        inserts.landed += n;
      } else if (
        verdict === false ||
        verdict === "false" ||
        verdict === "not_landed" ||
        verdict === "not landed" ||
        verdict === "notlanded" ||
        verdict === "missed" ||
        verdict === "failed"
      ) {
        inserts.notLanded += n;
      } else {
        inserts.unknown += n;
      }
    }

    const dictationLatency = await this._dictationLatency(ctx, win);
    const started =
      eventsNow === null ? null : (eventsNow.get("dictation.started") ?? 0);
    const startedPrev =
      eventsPrev === null ? null : (eventsPrev.get("dictation.started") ?? 0);
    const streamFallbacks =
      eventsNow === null ? null : (eventsNow.get("dictation.fallback") ?? 0);
    const audioMinutes = (totals: typeof sttNow): number | null =>
      totals === null || totals.audioSeconds === null
        ? null
        : round(totals.audioSeconds / 60, 2);

    return {
      ...this._meta(win, ctx),
      dictations: metric(started, startedPrev),
      transcriptions: metric(
        sttNow?.transcriptions ?? null,
        sttPrev?.transcriptions ?? null,
      ),
      audioMinutes: metric(audioMinutes(sttNow), audioMinutes(sttPrev)),
      latencyMs: latencyOfValues(allLatencies),
      series: {
        dictations: series(win, dictationSeries),
        transcriptions: series(win, sttSeries),
        latencyP90: series(win, latencySeries),
      },
      byEngine,
      byLanguage: breakdown(languages),
      outcomes: breakdown(outcomes),
      fallbackRate: sttNow
        ? ratio(sttNow.fallbacks, sttNow.transcriptions)
        : null,
      streamFallbackRate: ratio(streamFallbacks, started),
      inserts,
      cancellations: eventsNow?.get("dictation.cancelled") ?? 0,
      dictationOutcomes: {
        started: started ?? 0,
        finished: eventsNow?.get("dictation.finished") ?? 0,
        empty: eventsNow?.get("dictation.empty") ?? 0,
        cancelled: eventsNow?.get("dictation.cancelled") ?? 0,
        lost: eventsNow?.get("fallback.failed") ?? 0,
      },
      dictationLatency,
      languageUnknown,
      links: [
        ...this._tracesLink(
          "Transcriptions in OpenObserve",
          STT_SPAN_SQL,
          range,
        ),
        ...this._logsLink(
          "Dictation events in OpenObserve",
          ANALYTICS_STREAMS.appEvents,
          `SELECT * FROM ${q(ANALYTICS_STREAMS.appEvents)} WHERE event_type LIKE 'dictation.%'`,
          range,
        ),
      ],
    };
  }

  // ── Quality (STT evaluations) ──

  private async _evalCalls(
    ctx: ServerAnalyticsContext,
    win: ServerAnalyticsWindowBounds,
  ): Promise<ServerSTTEvalOperatorCall[] | null> {
    const reader = this._sources.evals.reader;
    if (!reader) {
      return [];
    }
    try {
      return (await reader.operatorCalls()).filter(
        (call) =>
          call.updated_at >= win.startMs && call.updated_at < win.endMs + 1,
      );
    } catch {
      ctx.unavailable.add("evals");
      return null;
    }
  }

  async quality(
    range: DashboardAnalyticsRange,
  ): Promise<DashboardAnalyticsQuality> {
    const ctx: ServerAnalyticsContext = { unavailable: new Set() };
    const win = analyticsWindow(range, this._now());
    const calls = (await this._evalCalls(ctx, win)) ?? [];
    const ranShadow = calls.filter(
      (call) => call.models.shadow && call.models.shadow !== "none",
    );
    const evaluated = ranShadow.filter(
      (call) =>
        call.segments.shadow > 0 &&
        call.segments.primary > 0 &&
        call.overall.disagreement !== null,
    );
    const values = evaluated
      .map((call) => call.overall.disagreement ?? 0)
      .sort((a, b) => a - b);
    const histogram: DashboardAnalyticsHistogramBin[] = Array.from(
      { length: 10 },
      (_, index) => ({
        from: round(index / 10, 2),
        to: round((index + 1) / 10, 2),
        count: 0,
      }),
    );
    for (const value of values) {
      const bin = histogram[Math.min(9, Math.max(0, Math.floor(value * 10)))];
      if (bin) {
        bin.count += 1;
      }
    }
    const mean = (list: readonly number[]): number | null =>
      list.length === 0
        ? null
        : round(list.reduce((a, b) => a + b, 0) / list.length);

    const pairs = new Map<
      string,
      { primary: string; shadow: string; values: number[]; calls: number }
    >();
    const languages = new Map<string, { values: number[]; calls: number }>();
    for (const call of ranShadow) {
      const key = `${call.models.primary}\u0000${call.models.shadow}`;
      const pair = pairs.get(key) ?? {
        primary: call.models.primary,
        shadow: call.models.shadow,
        values: [],
        calls: 0,
      };
      pair.calls += 1;
      const language = languageOfCall(call) ?? "unknown";
      const lang = languages.get(language) ?? { values: [], calls: 0 };
      lang.calls += 1;
      if (evaluated.includes(call)) {
        pair.values.push(call.overall.disagreement ?? 0);
        lang.values.push(call.overall.disagreement ?? 0);
      }
      pairs.set(key, pair);
      languages.set(language, lang);
    }
    const shadowMissing = ranShadow.filter(
      (call) => call.segments.shadow === 0 && call.segments.primary > 0,
    ).length;
    const tails = evaluated
      .filter((call) => WISPR_MODEL.test(call.models.primary))
      .map((call) => call.trailingWordsLost)
      .filter((value): value is number => typeof value === "number");
    const evalTraces = this._sources.evalTraces;
    return {
      ...this._meta(win, ctx),
      callsCollected: calls.length,
      callsEvaluated: evaluated.length,
      callsWithoutShadow: calls.length - ranShadow.length,
      disagreement: {
        mean: mean(values),
        p50: percentile(values, 0.5),
        p90: percentile(values, 0.9),
        histogram,
      },
      shadowMissingRate: ratio(shadowMissing, ranShadow.length),
      tailLossVsWispr: {
        calls: tails.length,
        shareLosing2Plus: ratio(
          tails.filter((value) => value >= 2).length,
          tails.length,
        ),
        meanWordsLost: mean(tails),
      },
      byEnginePair: [...pairs.values()]
        .map((pair) => ({
          primary: pair.primary,
          shadow: pair.shadow,
          calls: pair.calls,
          meanDisagreement: mean(pair.values),
        }))
        .sort((a, b) => b.calls - a.calls || (a.primary < b.primary ? -1 : 1)),
      byLanguage: [...languages.entries()]
        .map(([language, entry]) => ({
          language,
          calls: entry.calls,
          meanDisagreement: mean(entry.values),
        }))
        .sort(
          (a, b) => b.calls - a.calls || (a.language < b.language ? -1 : 1),
        ),
      evalTraces: evalTraces
        ? { configured: true, projectUrl: await evalTraces.projectUrl() }
        : { configured: false },
      links: evalTraces
        ? [
            {
              label: "Langfuse",
              href: await evalTraces.projectUrl(),
              target: "langfuse",
            },
          ]
        : [],
    };
  }

  /** Evaluated calls, worst first. No transcript text. */
  async evalCallList(range: DashboardAnalyticsRange): Promise<{
    calls: DashboardAnalyticsEvalCall[];
    meta: DashboardAnalyticsMeta;
  }> {
    const ctx: ServerAnalyticsContext = { unavailable: new Set() };
    const win = analyticsWindow(range, this._now());
    const calls = (await this._evalCalls(ctx, win)) ?? [];
    const evalTraces = this._sources.evalTraces;
    const evalColumns = await this._safeColumns(ANALYTICS_STREAMS.appEvents);
    const listed = await Promise.all(
      calls
        .filter(
          (call) =>
            call.models.shadow &&
            call.models.shadow !== "none" &&
            call.segments.shadow > 0 &&
            call.overall.disagreement !== null,
        )
        .map(async (call): Promise<DashboardAnalyticsEvalCall> => {
          const literal = sqlLiteral(call.call_id);
          const links: DashboardAnalyticsLink[] = [
            ...(evalTraces
              ? [
                  {
                    label: "Langfuse trace",
                    href: await evalTraces.callUrl(call.call_id),
                    target: "langfuse" as const,
                  },
                ]
              : []),
            ...(literal && evalColumns?.has("call_id")
              ? this._logsLink(
                  "App events in OpenObserve",
                  ANALYTICS_STREAMS.appEvents,
                  `SELECT * FROM ${q(ANALYTICS_STREAMS.appEvents)} WHERE call_id = ${literal}`,
                  range,
                )
              : []),
          ];
          return {
            callId: call.call_id,
            primary: call.models.primary,
            shadow: call.models.shadow,
            language: languageOfCall(call),
            disagreement: call.overall.disagreement,
            phoneticDisagreement: call.overall.phonetic_disagreement,
            updatedAt: new Date(call.updated_at).toISOString(),
            links,
          };
        }),
    );
    return { calls: listed, meta: this._meta(win, ctx) };
  }

  private async _safeColumns(stream: string): Promise<Set<string> | null> {
    try {
      return (await this._sources.openObserve?.columns(stream, "logs")) ?? null;
    } catch {
      return null;
    }
  }

  // ── Errors ──

  async errors(
    range: DashboardAnalyticsRange,
  ): Promise<DashboardAnalyticsErrors> {
    const ctx: ServerAnalyticsContext = { unavailable: new Set() };
    const win = analyticsWindow(range, this._now());
    const histogram = win.bucket === "hour" ? "1 hour" : "1 day";
    const [
      accessNow,
      accessPrev,
      eventsNow,
      eventsPrev,
      logsNow,
      logsPrev,
      httpSeries,
      eventSeries,
      logSeries,
      groups,
    ] = await Promise.all([
      this._accessTotals(ctx, win.startMs, win.endMs),
      this._accessTotals(ctx, win.previousStartMs, win.startMs),
      this._eventCounts(ctx, win.startMs, win.endMs),
      this._eventCounts(ctx, win.previousStartMs, win.startMs),
      this._appLogErrors(ctx, win.startMs, win.endMs),
      this._appLogErrors(ctx, win.previousStartMs, win.startMs),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.accessLog,
        "logs",
        ["url_path", "http_response_status_code"],
        () =>
          `SELECT histogram(_timestamp, '${histogram}') AS bucket, count(*) AS n FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL} AND ${HTTP_ERROR_SQL} GROUP BY bucket`,
        [win.startMs, win.endMs],
      ),
      this._appEvents(ctx, (events) =>
        events.analyticsSeries(
          win.startMs / 1000,
          win.endMs / 1000,
          win.bucketMs / 1000,
          null,
        ),
      ),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.appLog,
        "logs",
        ["severity"],
        () =>
          `SELECT histogram(_timestamp, '${histogram}') AS bucket, count(*) AS n FROM ${q(ANALYTICS_STREAMS.appLog)} WHERE ${APP_LOG_ERROR_SQL} GROUP BY bucket`,
        [win.startMs, win.endMs],
      ),
      this._errorGroups(ctx, range, win),
    ]);
    const appErrors = (counts: Map<string, number> | null): number | null =>
      counts === null
        ? null
        : [...counts.entries()]
            .filter(([type]) => /error|fail/i.test(type))
            .reduce((acc, [, n]) => acc + n, 0);
    const total = (
      access: { errors: number } | null,
      events: Map<string, number> | null,
      logs: number | null,
    ): number | null =>
      access === null || events === null || logs === null
        ? null
        : access.errors + (appErrors(events) ?? 0) + logs;

    const http = new Map<number, number>();
    for (const row of httpSeries ?? []) {
      addTo(http, bucketMs(row.bucket), num(row.n));
    }
    const app = new Map<number, number>();
    for (const row of [...(eventSeries ?? []), ...(logSeries ?? [])]) {
      addTo(app, bucketMs(row.bucket), num(row.n));
    }
    const kinds = new Map<string, { label: string; count: number }>();
    bump(kinds, "http", "Server responses (5xx, 429)", accessNow?.errors ?? 0);
    bump(kinds, "app_event", "App error events", appErrors(eventsNow) ?? 0);
    bump(kinds, "app_log", "App error logs", logsNow ?? 0);
    return {
      ...this._meta(win, ctx),
      total: metric(
        total(accessNow, eventsNow, logsNow),
        total(accessPrev, eventsPrev, logsPrev),
      ),
      affectedUsers: groups === null ? null : groups.affected,
      series: { http: series(win, http), app: series(win, app) },
      byKind: breakdown(kinds),
      links: [
        ...this._logsLink(
          "Server errors in OpenObserve",
          ANALYTICS_STREAMS.accessLog,
          `SELECT * FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL} AND ${HTTP_ERROR_SQL}`,
          range,
        ),
        ...this._logsLink(
          "App errors in OpenObserve",
          ANALYTICS_STREAMS.appLog,
          `SELECT * FROM ${q(ANALYTICS_STREAMS.appLog)} WHERE ${APP_LOG_ERROR_SQL}`,
          range,
        ),
      ],
    };
  }

  /** Error groups, most frequent first, with the users each one reached. */
  async errorGroupList(range: DashboardAnalyticsRange): Promise<{
    groups: DashboardAnalyticsErrorGroup[];
    meta: DashboardAnalyticsMeta;
  }> {
    const ctx: ServerAnalyticsContext = { unavailable: new Set() };
    const win = analyticsWindow(range, this._now());
    const groups = await this._errorGroups(ctx, range, win);
    return { groups: groups?.groups ?? [], meta: this._meta(win, ctx) };
  }

  private async _errorGroups(
    ctx: ServerAnalyticsContext,
    range: DashboardAnalyticsRange,
    win: ServerAnalyticsWindowBounds,
    userId?: string,
  ): Promise<{
    groups: DashboardAnalyticsErrorGroup[];
    affected: number;
  } | null> {
    const userCol = (columns: Set<string>): string =>
      columns.has("enduser_id") ? "enduser_id" : "'' AS enduser_id";
    const groupUser = (columns: Set<string>): string =>
      columns.has("enduser_id") ? ", enduser_id" : "";
    const [httpRows, eventRows, logRows] = await Promise.all([
      this._rows(
        ctx,
        ANALYTICS_STREAMS.accessLog,
        "logs",
        ["url_path", "http_response_status_code"],
        (columns) => {
          const user = this._userClause(columns, userId);
          const method = columns.has("http_request_method")
            ? "http_request_method"
            : "'' AS http_request_method";
          return user === null
            ? null
            : `SELECT ${method}, url_path, http_response_status_code AS status, ${userCol(columns)}, count(*) AS n, min(_timestamp) AS first_ts, max(_timestamp) AS last_ts FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL} AND ${HTTP_ERROR_SQL}${user} GROUP BY ${columns.has("http_request_method") ? "http_request_method, " : ""}url_path, status${groupUser(columns)}`;
        },
        [win.startMs, win.endMs, 10_000],
      ),
      this._appEvents(ctx, (events) =>
        events.analyticsErrors(win.startMs / 1000, win.endMs / 1000, userId),
      ),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.appLog,
        "logs",
        ["severity"],
        (columns) => {
          const user = this._userClause(columns, userId);
          const area = columns.has("vaani_area")
            ? "vaani_area"
            : "'' AS vaani_area";
          return user === null
            ? null
            : `SELECT ${area}, ${userCol(columns)}, count(*) AS n, min(_timestamp) AS first_ts, max(_timestamp) AS last_ts FROM ${q(ANALYTICS_STREAMS.appLog)} WHERE ${APP_LOG_ERROR_SQL}${user} GROUP BY ${columns.has("vaani_area") ? "vaani_area" : "severity"}${groupUser(columns)}`;
        },
        [win.startMs, win.endMs, 10_000],
      ),
    ]);
    if (httpRows === null && eventRows === null && logRows === null) {
      return null;
    }
    const groups = new Map<string, ServerAnalyticsErrorGroupDraft>();
    const everyone = new Set<string>();
    const add = (
      kind: DashboardAnalyticsErrorKind,
      key: string,
      title: string,
      row: ServerOpenObserveRow,
      link: () => DashboardAnalyticsLink[],
    ): void => {
      const id = `${kind}:${key}`;
      let acc = groups.get(id);
      if (!acc) {
        acc = {
          kind,
          key,
          title,
          count: 0,
          users: new Set(),
          first: Number.POSITIVE_INFINITY,
          last: 0,
          links: link(),
        };
        groups.set(id, acc);
      }
      acc.count += num(row.n);
      const user = str(row.enduser_id);
      if (
        user &&
        user !== "api-key" &&
        user !== "anonymous" &&
        !(INTERNAL_CALLERS as readonly string[]).includes(user)
      ) {
        acc.users.add(user);
        everyone.add(user);
      }
      const first = bucketMs(row.first_ts);
      const last = bucketMs(row.last_ts);
      if (first !== null) {
        acc.first = Math.min(acc.first, first);
      }
      if (last !== null) {
        acc.last = Math.max(acc.last, last);
      }
    };
    for (const row of httpRows ?? []) {
      const path = str(row.url_path) ?? "/";
      const family = routeFamily(path);
      const method = str(row.http_request_method) ?? "";
      const status = num(row.status);
      const key = `${method} ${family} ${status}`.trim();
      add(
        "http",
        key,
        `${method ? `${method} ` : ""}${family} → ${status}`,
        row,
        () => {
          const like = sqlLiteral(family.replace(/:id/g, "%"));
          const methodClause =
            method && sqlLiteral(method)
              ? ` AND http_request_method = ${sqlLiteral(method)}`
              : "";
          return like
            ? this._logsLink(
                "Open in OpenObserve",
                ANALYTICS_STREAMS.accessLog,
                `SELECT * FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE url_path LIKE ${like} AND http_response_status_code = ${status}${methodClause}`,
                range,
              )
            : [];
        },
      );
    }
    for (const row of eventRows ?? []) {
      const type = str(row.event_type) ?? "unknown";
      add("app_event", type, type, row, () => {
        const literal = sqlLiteral(type);
        return [
          ...(literal
            ? this._logsLink(
                "Open in OpenObserve",
                ANALYTICS_STREAMS.appEvents,
                `SELECT * FROM ${q(ANALYTICS_STREAMS.appEvents)} WHERE event_type = ${literal}`,
                range,
              )
            : []),
          ...this._evalTracesFor(type),
        ];
      });
    }
    for (const row of logRows ?? []) {
      const area = areaFamily(str(row.vaani_area) ?? "");
      add("app_log", area, `${area} (app log)`, row, () => {
        const literal = sqlLiteral(`${area}%`);
        return [
          ...(literal
            ? this._logsLink(
                "Open in OpenObserve",
                ANALYTICS_STREAMS.appLog,
                `SELECT * FROM ${q(ANALYTICS_STREAMS.appLog)} WHERE ${APP_LOG_ERROR_SQL} AND vaani_area LIKE ${literal}`,
                range,
              )
            : []),
          ...this._evalTracesFor(area),
        ];
      });
    }
    const evalTracesUrl = this._sources.evalTraces
      ? await this._sources.evalTraces.projectUrl()
      : undefined;
    return {
      affected: everyone.size,
      groups: [...groups.entries()].map(([id, acc]) => ({
        id,
        kind: acc.kind,
        title: acc.title,
        count: acc.count,
        affectedUsers: acc.users.size,
        firstSeen: Number.isFinite(acc.first)
          ? new Date(acc.first).toISOString()
          : null,
        lastSeen: acc.last > 0 ? new Date(acc.last).toISOString() : null,
        links: acc.links.map((link) =>
          link.target === "langfuse" && evalTracesUrl
            ? { ...link, href: evalTracesUrl }
            : link,
        ),
      })),
    };
  }

  /** A Langfuse link placeholder for error groups about evaluations; its href is filled in once the project is known. */
  private _evalTracesFor(name: string): DashboardAnalyticsLink[] {
    return this._sources.evalTraces && /eval/i.test(name)
      ? [
          {
            label: "Open in Langfuse",
            href: this._sources.evalTraces.config.baseUrl,
            target: "langfuse",
          },
        ]
      : [];
  }

  // ── One person ──

  async userActivity(
    userId: string,
    range: DashboardAnalyticsRange,
  ): Promise<DashboardAnalyticsUserActivity> {
    const ctx: ServerAnalyticsContext = { unavailable: new Set() };
    const win = analyticsWindow(range, this._now());
    const literalOk = sqlLiteral(userId) !== null;
    const [
      access,
      stt,
      events,
      logErrors,
      surfaceRows,
      latencyRows,
      installs,
      groups,
    ] = await Promise.all([
      this._accessTotals(ctx, win.startMs, win.endMs, userId),
      this._sttTotals(ctx, win.startMs, win.endMs, userId),
      this._eventCounts(ctx, win.startMs, win.endMs, userId),
      this._appLogErrors(ctx, win.startMs, win.endMs, userId),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.accessLog,
        "logs",
        ["url_path", "enduser_id"],
        (columns) => {
          const user = this._userClause(columns, userId);
          return user === null
            ? null
            : `SELECT ${SURFACE_SQL} AS surface, count(*) AS n FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE ${API_REQUEST_SQL}${user} GROUP BY surface`;
        },
        [win.startMs, win.endMs],
      ),
      this._rows(
        ctx,
        ANALYTICS_STREAMS.traces,
        "traces",
        ["operation_name", "enduser_id"],
        (columns) => {
          const user = this._userClause(columns, userId);
          const latency = columns.has("stt_latency_ms")
            ? "TRY_CAST(stt_latency_ms AS DOUBLE)"
            : null;
          return user === null || latency === null
            ? null
            : `SELECT ${latency} AS v, count(*) AS n FROM ${q(ANALYTICS_STREAMS.traces)} WHERE operation_name = 'stt.transcribe'${user} GROUP BY v`;
        },
        [win.startMs, win.endMs, 50_000],
      ),
      this._installs(ctx, win.startMs, win.endMs, userId),
      this._errorGroups(ctx, range, win, userId),
    ]);
    const surfaces = new Map<string, { label: string; count: number }>();
    for (const row of surfaceRows ?? []) {
      const key = str(row.surface) ?? "other";
      bump(surfaces, key, SURFACE_LABELS.get(key) ?? key, num(row.n));
    }
    const eventTypes = new Map<string, { label: string; count: number }>();
    for (const [type, n] of events ?? []) {
      bump(eventTypes, type, type, n);
    }
    const appErrors =
      events === null
        ? null
        : [...events.entries()]
            .filter(([type]) => /error|fail/i.test(type))
            .reduce((acc, [, n]) => acc + n, 0);
    const literal = sqlLiteral(userId) ?? "''";
    const evalTraces = this._sources.evalTraces;
    const userLatency = latencyOfValues(
      (latencyRows ?? []).flatMap((row) => {
        const value = optionalNum(row.v);
        return value === null
          ? []
          : Array.from(
              { length: Math.min(10_000, Math.max(1, num(row.n))) },
              () => value,
            );
      }),
    );
    return {
      ...this._meta(win, ctx),
      userId,
      requests: access?.requests ?? null,
      dictations:
        events === null ? null : (events.get("dictation.started") ?? 0),
      transcriptions: stt?.transcriptions ?? null,
      audioMinutes:
        stt?.audioSeconds === null || stt === null
          ? null
          : round(stt.audioSeconds / 60, 2),
      errors:
        access === null || appErrors === null || logErrors === null
          ? null
          : access.errors + appErrors + logErrors,
      latencyMs: userLatency,
      bySurface: breakdown(surfaces),
      byApp: installs?.byApp ?? [],
      byOs: installs?.byOs ?? [],
      eventsByType: breakdown(eventTypes, 30),
      errorGroups: (groups?.groups ?? [])
        .sort((a, b) => b.count - a.count)
        .slice(0, 10),
      links: literalOk
        ? [
            ...this._logsLink(
              "Requests in OpenObserve",
              ANALYTICS_STREAMS.accessLog,
              `SELECT * FROM ${q(ANALYTICS_STREAMS.accessLog)} WHERE enduser_id = ${literal}`,
              range,
            ),
            ...this._logsLink(
              "App events in OpenObserve",
              ANALYTICS_STREAMS.appEvents,
              `SELECT * FROM ${q(ANALYTICS_STREAMS.appEvents)} WHERE enduser_id = ${literal}`,
              range,
            ),
            ...this._logsLink(
              "App logs in OpenObserve",
              ANALYTICS_STREAMS.appLog,
              `SELECT * FROM ${q(ANALYTICS_STREAMS.appLog)} WHERE enduser_id = ${literal}`,
              range,
            ),
            ...this._tracesLink(
              "Traces in OpenObserve",
              `enduser_id = ${literal}`,
              range,
            ),
            ...(evalTraces
              ? [
                  {
                    label: "Langfuse",
                    href: await evalTraces.userUrl(userId),
                    target: "langfuse" as const,
                  },
                ]
              : []),
          ]
        : [],
    };
  }
}

/** The primary's most frequent language across the call's speakers. */
function languageOfCall(call: ServerSTTEvalOperatorCall): string | null {
  for (const speaker of call.speakers_compared) {
    const language = speaker.primary.languages[0];
    if (language) {
      return language;
    }
  }
  return null;
}
