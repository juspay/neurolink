/**
 * The server's side of external monitoring: one cached summary an outside
 * watchdog polls (`GET <base>/monitor/summary`) and decides alerts from. The
 * server computes aggregates and probes its own dependencies; thresholds,
 * deduplication and notification delivery live in the watchdog, so the server never sends a
 * notification and a threshold change needs no deploy.
 *
 * Cost, by design:
 * - response counts are per-minute buckets in memory (24 hours, fixed size),
 *   fed by the adapter's `request` / `response` / `error` events;
 * - the database aggregates read at most seven days of app events, and the
 *   whole summary is cached for {@link MONITOR_SUMMARY_TTL_MS};
 * - dependency probes are cached for {@link MONITOR_PROBE_TTL_MS}, and the
 *   one-word Claude request for {@link MONITOR_CLAUDE_TTL_MS};
 * - concurrent callers share one computation.
 *
 * The monitor's credential is a bearer token whose SHA-256 is configured
 * (`NEUROLINK_DASHBOARD_MONITOR_TOKEN_SHA256`); the token itself is never
 * stored. {@link monitorTokenMatches} compares in constant time.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { readdir, stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import type {
  DashboardConfig,
  DashboardMonitorBucket,
  DashboardMonitorDependencies,
  DashboardMonitorProbe,
  DashboardMonitorRequestWindow,
  DashboardMonitorRequests,
  DashboardMonitorServer,
  DashboardMonitorStt,
  DashboardMonitorSummary,
  DashboardMonitorWindow,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { RawBodyTooLargeError } from "../utils/rawBody.js";
import { ANALYTICS_STREAMS, routeFamily } from "./analytics.js";
import { dashboardPackageVersion } from "./config.js";
import { DashboardOpenObserve } from "./openObserve.js";
import type { DashboardStore } from "./store/dashboardStore.js";

export const MONITOR_SUMMARY_TTL_MS = 60_000;
export const MONITOR_PROBE_TTL_MS = 5 * 60_000;
export const MONITOR_CLAUDE_TTL_MS = 15 * 60_000;
const MONITOR_DISK_TTL_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 4_000;
const CLAUDE_TIMEOUT_MS = 15_000;
const BUCKETS = 24 * 60;
/** Requests seen but not yet answered; past this many, entries older than {@link PENDING_MAX_AGE_MS} are dropped. */
const MAX_PENDING = 2_000;
/** A streamed answer may never report a status; its entry is forgotten after this long. */
const PENDING_MAX_AGE_MS = 10 * 60_000;

const WINDOW_MINUTES: Record<DashboardMonitorWindow, number> = {
  "5m": 5,
  "15m": 15,
  "1h": 60,
  "24h": 24 * 60,
};

/** Paths whose answers say nothing about the service (probes, static files). */
const UNCOUNTED =
  /^\/(?:_app\/|favicon|robots\.txt)|\/health(?:\/|$)|\/ready$|\/live$/;

/** The SHA-256 (hex) of a monitor token, as `NEUROLINK_DASHBOARD_MONITOR_TOKEN_SHA256` holds it. */
export function monitorTokenSha256(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Whether `presented` is the token whose SHA-256 is `expectedHex`; constant time. */
export function monitorTokenMatches(
  expectedHex: string | undefined,
  presented: string | undefined,
): boolean {
  if (!expectedHex || !presented) {
    return false;
  }
  const expected = Buffer.from(expectedHex, "hex");
  const actual = createHash("sha256").update(presented, "utf8").digest();
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function zeroWindow(): DashboardMonitorRequestWindow {
  return {
    total: 0,
    s4xx: 0,
    s5xx: 0,
    rejected413: 0,
    unauthorized401: 0,
    rateLimited429: 0,
    unhandled: 0,
  };
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, " ").slice(0, 160);
}

function isLoopbackUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname;
    return (
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      host.startsWith("127.")
    );
  } catch {
    return false;
  }
}

/** Cached value with an expiry, refreshed by one caller at a time. */
class Cached<T> {
  private value: T | undefined;
  private expiresAt = 0;
  private pending: Promise<T> | undefined;

  constructor(
    private readonly ttlMs: number,
    private readonly load: () => Promise<T>,
    private readonly now: () => number,
  ) {}

  get(): Promise<T> {
    if (this.value !== undefined && this.expiresAt > this.now()) {
      return Promise.resolve(this.value);
    }
    if (!this.pending) {
      this.pending = this.load()
        .then((value) => {
          this.value = value;
          this.expiresAt = this.now() + this.ttlMs;
          return value;
        })
        .finally(() => {
          this.pending = undefined;
        });
    }
    return this.pending;
  }
}

export class DashboardMonitor {
  private readonly buckets: (DashboardMonitorBucket | undefined)[] = new Array(
    BUCKETS,
  );
  private readonly pendingRoutes = new Map<
    string,
    { route: string; at: number }
  >();
  private readonly startedAt: number;
  private readonly openObserve: DashboardOpenObserve | undefined;
  private readonly summaryCache: Cached<DashboardMonitorSummary>;
  private readonly probeCache: Cached<
    Omit<DashboardMonitorDependencies, "claudeCall">
  >;
  private readonly claudeCache: Cached<DashboardMonitorProbe | null>;
  private readonly diskCache: Cached<
    Pick<DashboardMonitorServer, "dbBytes" | "diskFreeBytes" | "diskTotalBytes">
  >;
  private readonly sttCache: Cached<DashboardMonitorStt>;

  constructor(
    private readonly config: DashboardConfig,
    private readonly store: DashboardStore,
    private readonly options: {
      fetch?: typeof fetch;
      now?: () => number;
      env?: NodeJS.ProcessEnv;
      openObserve?: DashboardOpenObserve | null;
    } = {},
  ) {
    const now = this.now;
    this.startedAt = now();
    this.openObserve =
      options.openObserve === null
        ? undefined
        : (options.openObserve ??
          DashboardOpenObserve.fromEnv(config.publicUrl, this.env));
    this.summaryCache = new Cached(
      MONITOR_SUMMARY_TTL_MS,
      () => this.compute(),
      now,
    );
    this.probeCache = new Cached(
      MONITOR_PROBE_TTL_MS,
      () => this.probeDependencies(),
      now,
    );
    this.claudeCache = new Cached(
      MONITOR_CLAUDE_TTL_MS,
      () => this.probeClaudeCall(),
      now,
    );
    this.diskCache = new Cached(
      MONITOR_DISK_TTL_MS,
      () => this.measureDisk(),
      now,
    );
    this.sttCache = new Cached(
      MONITOR_PROBE_TTL_MS,
      () => this.sttSpans(),
      now,
    );
  }

  /** Whether the monitor's credential is configured at all. */
  get enabled(): boolean {
    return Boolean(this.config.monitorTokenSha256);
  }

  /** Whether `presented` is the configured monitor token. */
  tokenMatches(presented: string | undefined): boolean {
    return monitorTokenMatches(this.config.monitorTokenSha256, presented);
  }

  // ---------------------------------------------------------------- counters

  /** Adapter `request` event: remember the route family until the response. */
  onRequest(requestId: string, path: string): void {
    if (UNCOUNTED.test(path)) {
      return;
    }
    if (this.pendingRoutes.size >= MAX_PENDING) {
      const cutoff = this.now() - PENDING_MAX_AGE_MS;
      for (const [id, entry] of this.pendingRoutes) {
        if (entry.at < cutoff) {
          this.pendingRoutes.delete(id);
        }
      }
      if (this.pendingRoutes.size >= MAX_PENDING) {
        return;
      }
    }
    this.pendingRoutes.set(requestId, {
      route: routeFamily(path),
      at: this.now(),
    });
  }

  /** Adapter `response` event. Requests the monitor did not see start are not counted. */
  onResponse(requestId: string, statusCode: number): void {
    const entry = this.pendingRoutes.get(requestId);
    if (entry === undefined) {
      return;
    }
    this.pendingRoutes.delete(requestId);
    this.count(statusCode, entry.route);
  }

  /**
   * Adapter `error` event. A body over its limit is refused before routing
   * (no `request` event), so it is counted here as a 413; anything else is a
   * handler that threw, answered 500.
   */
  onError(error: unknown, requestId?: string): void {
    const entry = requestId ? this.pendingRoutes.get(requestId) : undefined;
    if (requestId) {
      this.pendingRoutes.delete(requestId);
    }
    if (error instanceof RawBodyTooLargeError) {
      this.count(413, entry?.route ?? "(body refused)");
      return;
    }
    this.bucket().counts.unhandled += 1;
    if (entry) {
      this.count(500, entry.route);
    }
  }

  private now = (): number => (this.options.now ?? Date.now)();

  private get env(): NodeJS.ProcessEnv {
    return this.options.env ?? process.env;
  }

  private get fetcher(): typeof fetch {
    return this.options.fetch ?? fetch;
  }

  private bucket(): DashboardMonitorBucket {
    const minute = Math.floor(this.now() / 60_000);
    const index = minute % BUCKETS;
    const existing = this.buckets[index];
    if (existing && existing.minute === minute) {
      return existing;
    }
    const fresh: DashboardMonitorBucket = {
      minute,
      counts: zeroWindow(),
      routes5xx: new Map(),
    };
    this.buckets[index] = fresh;
    return fresh;
  }

  private count(statusCode: number, route: string): void {
    const counts = this.bucket().counts;
    counts.total += 1;
    if (statusCode >= 500) {
      counts.s5xx += 1;
      const routes = this.bucket().routes5xx;
      if (routes.size < 50 || routes.has(route)) {
        routes.set(route, (routes.get(route) ?? 0) + 1);
      }
    } else if (statusCode >= 400) {
      counts.s4xx += 1;
    }
    if (statusCode === 413) {
      counts.rejected413 += 1;
    } else if (statusCode === 401) {
      counts.unauthorized401 += 1;
    } else if (statusCode === 429) {
      counts.rateLimited429 += 1;
    }
  }

  requests(): DashboardMonitorRequests {
    const nowMinute = Math.floor(this.now() / 60_000);
    const windows = Object.fromEntries(
      (Object.keys(WINDOW_MINUTES) as DashboardMonitorWindow[]).map((name) => [
        name,
        zeroWindow(),
      ]),
    ) as Record<DashboardMonitorWindow, DashboardMonitorRequestWindow>;
    const routes = new Map<string, number>();
    for (const bucket of this.buckets) {
      if (!bucket) {
        continue;
      }
      const age = nowMinute - bucket.minute;
      if (age < 0 || age >= BUCKETS) {
        continue;
      }
      for (const name of Object.keys(
        WINDOW_MINUTES,
      ) as DashboardMonitorWindow[]) {
        if (age < WINDOW_MINUTES[name]) {
          const target = windows[name];
          for (const key of Object.keys(
            target,
          ) as (keyof DashboardMonitorRequestWindow)[]) {
            target[key] += bucket.counts[key];
          }
        }
      }
      if (age < 60) {
        for (const [route, n] of bucket.routes5xx) {
          routes.set(route, (routes.get(route) ?? 0) + n);
        }
      }
    }
    const top5xx = [...routes.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([route, n]) => ({ route, n }));
    return { windows, top5xx };
  }

  // ----------------------------------------------------------------- summary

  private openSockets:
    | (() => DashboardMonitorSummary["liveSockets"])
    | undefined;

  /** Where to read the transcription sockets open right now (set by `serve` once the socket server is up). */
  setOpenSockets(read: () => DashboardMonitorSummary["liveSockets"]): void {
    this.openSockets = read;
  }

  /** The cached summary (one computation at a time, at most once a minute), with the open sockets read fresh. */
  async summary(): Promise<DashboardMonitorSummary> {
    const cached = await this.summaryCache.get();
    return { ...cached, liveSockets: this.openSockets?.() ?? null };
  }

  private async compute(): Promise<DashboardMonitorSummary> {
    const nowMs = this.now();
    const nowS = nowMs / 1000;
    const repo = this.store.monitor;
    const [
      windows,
      latency,
      versions,
      incidents,
      memory,
      auth,
      dependencies,
      claudeCall,
      disk,
      stt,
    ] = await Promise.all([
      repo.appWindows(nowS),
      repo.latency(nowS),
      repo.versions(nowS),
      repo.incidents(nowS),
      repo.memory(nowS),
      repo.auth(),
      this.probeCache.get(),
      this.claudeCache.get(),
      this.diskCache.get(),
      this.sttCache.get(),
    ]);
    const { "7d": baseline7d, ...current } = windows;
    const memoryUsage = process.memoryUsage();
    return {
      generatedAt: new Date(nowMs).toISOString(),
      server: {
        version: dashboardPackageVersion(),
        pid: process.pid,
        uptimeS: Math.round((nowMs - this.startedAt) / 1000),
        rssMb: Math.round(memoryUsage.rss / 1024 / 1024),
        heapUsedMb: Math.round(memoryUsage.heapUsed / 1024 / 1024),
        ...disk,
      },
      requests: this.requests(),
      app: {
        windows: current,
        latency,
        baseline7d,
        versions24h: versions,
        incidents24h: incidents,
        memory,
      },
      auth,
      stt,
      dependencies: { ...dependencies, claudeCall },
      liveSockets: null,
    };
  }

  // ------------------------------------------------------------ dependencies

  private async probe(
    name: string,
    url: string,
    init: RequestInit = {},
    timeoutMs = PROBE_TIMEOUT_MS,
  ): Promise<DashboardMonitorProbe> {
    const started = this.now();
    try {
      const response = await this.fetcher(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      await response.arrayBuffer().catch(() => undefined);
      return {
        name,
        ok: response.ok,
        ms: this.now() - started,
        status: response.status,
        ...(response.ok ? {} : { error: `HTTP ${response.status}` }),
        at: new Date().toISOString(),
      };
    } catch (error) {
      return {
        name,
        ok: false,
        ms: this.now() - started,
        error: errorText(error),
        at: new Date().toISOString(),
      };
    }
  }

  /** The STT endpoints the operator configured, one probe per distinct base URL. */
  private sttTargets(): { name: string; url: string }[] {
    const text = this.env.NEUROLINK_STT_ENDPOINTS?.trim();
    if (!text) {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return [];
    }
    if (typeof parsed !== "object" || parsed === null) {
      return [];
    }
    const byBase = new Map<string, string[]>();
    for (const [name, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      const base =
        typeof value === "object" && value !== null
          ? (value as { baseURL?: unknown }).baseURL
          : undefined;
      if (typeof base === "string" && /^https?:\/\//i.test(base)) {
        const key = base.replace(/\/+$/, "");
        byBase.set(key, [...(byBase.get(key) ?? []), name]);
      }
    }
    return [...byBase.entries()].map(([base, names]) => ({
      name: `${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ""} (${new URL(base).host})`,
      url: `${base}/models`,
    }));
  }

  private async probeDependencies(): Promise<
    Omit<DashboardMonitorDependencies, "claudeCall">
  > {
    const anthropicBase = this.env.ANTHROPIC_BASE_URL?.trim();
    const proxy =
      anthropicBase && isLoopbackUrl(anthropicBase)
        ? this.probe(
            "claude-proxy",
            `${anthropicBase.replace(/\/+$/, "")}/health`,
          )
        : Promise.resolve(null);
    const stt = Promise.all(
      this.sttTargets().map((target) => this.probe(target.name, target.url)),
    );
    const openObserve = this.openObserve
      ? this.probe(
          "openobserve",
          `${new URL(this.openObserve.config.apiBase).origin}/healthz`,
        )
      : Promise.resolve(null);
    const [claudeProxy, sttProbes, openObserveProbe] = await Promise.all([
      proxy,
      stt,
      openObserve,
    ]);
    return { claudeProxy, stt: sttProbes, openObserve: openObserveProbe };
  }

  /**
   * A five-token request to the writing model, when writing runs on
   * Anthropic: proves the key (or the proxy's accounts) still answer.
   */
  private async probeClaudeCall(): Promise<DashboardMonitorProbe | null> {
    const provider =
      this.env.NEUROLINK_STT_REWRITE_PROVIDER?.trim().toLowerCase();
    const key = this.env.ANTHROPIC_API_KEY?.trim();
    if (provider !== "anthropic" || !key) {
      return null;
    }
    const base = (
      this.env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com"
    ).replace(/\/+$/, "");
    const model =
      this.env.NEUROLINK_STT_REWRITE_MODEL?.trim() || "claude-haiku-4-5";
    return this.probe(
      "claude-call",
      `${base}/v1/messages`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 5,
          messages: [{ role: "user", content: "Reply with: ok" }],
        }),
      },
      CLAUDE_TIMEOUT_MS,
    );
  }

  /** Server-side STT spans over the last hour and error log lines over 15 minutes, from OpenObserve. */
  private async sttSpans(): Promise<DashboardMonitorStt> {
    const store = this.openObserve;
    if (!store) {
      return null;
    }
    const endMs = this.now();
    try {
      const columns = await store.columns(ANALYTICS_STREAMS.traces, "traces");
      const has = (name: string) => columns?.has(name) === true;
      const flag = (name: string) =>
        has(name)
          ? `sum(CASE WHEN CAST(${name} AS VARCHAR) = 'true' THEN 1 ELSE 0 END)`
          : "0";
      const providerRows =
        has("operation_name") && has("stt_provider")
          ? await store.search(
              `SELECT stt_provider AS provider, count(*) AS n,
               ${has("stt_outcome") ? "sum(CASE WHEN stt_outcome = 'error' THEN 1 ELSE 0 END)" : "0"} AS errors,
               ${flag("stt_fallback_used")} AS fallbacks,
               ${
                 // Whole recordings record whether formatting applied; live streams do not, so the
                 // ratio reads only recordings that asked for correction (formatting rides on it).
                 has("stt_formatted") && has("stt_correction_enabled")
                   ? "sum(CASE WHEN stt_formatted IS NOT NULL AND CAST(stt_correction_enabled AS VARCHAR) = 'true' THEN 1 ELSE 0 END)"
                   : "0"
               } AS format_enabled,
               ${flag("stt_formatted")} AS formatted
             FROM "${ANALYTICS_STREAMS.traces}"
             WHERE operation_name IN ('stt.transcribe', 'stt.transcribeStream')
             GROUP BY stt_provider`,
              "traces",
              endMs - 60 * 60_000,
              endMs,
            )
          : [];
      const errorLogs15m: Record<string, number> = {};
      for (const stream of [
        ANALYTICS_STREAMS.appLog,
        ANALYTICS_STREAMS.accessLog,
      ]) {
        const logColumns = await store
          .columns(stream, "logs")
          .catch(() => null);
        if (!logColumns?.has("severity")) {
          continue;
        }
        const rows = await store.search(
          `SELECT count(*) AS n FROM "${stream}" WHERE upper(severity) IN ('ERROR', 'FATAL')`,
          "logs",
          endMs - 15 * 60_000,
          endMs,
        );
        errorLogs15m[stream] = Number(rows[0]?.n ?? 0);
      }
      const num = (value: unknown) =>
        Number.isFinite(Number(value)) ? Number(value) : 0;
      // The telemetry copy of the app events, against the database: the analytics read the copy.
      const mirrorFrom = endMs - 24 * 60 * 60_000;
      const mirrorTo = endMs - 10 * 60_000;
      let appEventsMirror: { database: number; telemetry: number } | null =
        null;
      try {
        const [database, mirrored] = await Promise.all([
          this.store.monitor.eventCount(mirrorFrom / 1000, mirrorTo / 1000),
          store.search(
            `SELECT count(*) AS n FROM "${ANALYTICS_STREAMS.appEvents}"`,
            "logs",
            mirrorFrom,
            mirrorTo,
          ),
        ]);
        appEventsMirror = { database, telemetry: num(mirrored[0]?.n) };
      } catch {
        appEventsMirror = null;
      }
      const byProvider = providerRows.map((row) => ({
        provider: String(row.provider ?? "unknown").slice(0, 40),
        n: num(row.n),
        errors: num(row.errors),
      }));
      const sum = (key: string) =>
        providerRows.reduce((total, row) => total + num(row[key]), 0);
      return {
        spans: sum("n"),
        errors: sum("errors"),
        fallbacks: sum("fallbacks"),
        formatEnabled: sum("format_enabled"),
        formatted: sum("formatted"),
        byProvider,
        errorLogs15m,
        appEventsMirror,
      };
    } catch (error) {
      logger.debug("[DashboardMonitor] OpenObserve query failed", {
        error: errorText(error),
      });
      return null;
    }
  }

  private async measureDisk(): Promise<
    Pick<DashboardMonitorServer, "dbBytes" | "diskFreeBytes" | "diskTotalBytes">
  > {
    const dir = this.config.dbDir;
    const dbBytes = await directorySize(dir, 0).catch(() => null);
    try {
      const fs = await statfs(dir);
      return {
        dbBytes,
        diskFreeBytes: Number(fs.bavail) * Number(fs.bsize),
        diskTotalBytes: Number(fs.blocks) * Number(fs.bsize),
      };
    } catch {
      return { dbBytes, diskFreeBytes: null, diskTotalBytes: null };
    }
  }
}

async function directorySize(dir: string, depth: number): Promise<number> {
  if (depth > 6) {
    return 0;
  }
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await directorySize(path, depth + 1);
    } else if (entry.isFile()) {
      total += (await stat(path)).size;
    }
  }
  return total;
}
