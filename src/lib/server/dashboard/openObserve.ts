/**
 * The dashboard's read side of its telemetry store, OpenObserve: aggregate
 * SQL over `POST <org>/_search`, the columns a stream has, and deep links into
 * OpenObserve's own UI. The store's address and credentials are the ones the
 * OTLP forwarder writes with (`NEUROLINK_TELEMETRY_OTLP_ENDPOINT` /
 * `_HEADERS`, read by `telemetryForwardConfigFromEnv`), so there is one source
 * for both; the browser never sees them.
 *
 * OpenObserve answers 400 for a query naming a column the stream does not
 * have, which a stream lacks until something sends it, so callers ask
 * `columns()` first and leave a figure out rather than fail. Every query is
 * bounded by `timeoutMs` (8 s); a store that does not answer throws, and the
 * analytics routes report it as unavailable.
 */

import type {
  ServerOpenObserveConfig,
  ServerOpenObserveRow,
  ServerOpenObserveStreamType,
} from "../../types/index.js";
import { telemetryForwardConfigFromEnv } from "../utils/otlpIngest.js";

export const OPENOBSERVE_QUERY_TIMEOUT_MS = 8_000;
const SCHEMA_TTL_MS = 60_000;

/** The SQL string literal for `value`: single quotes doubled, control characters refused. */
export function sqlLiteral(value: string): string | null {
  return [...value].some((char) => char.charCodeAt(0) < 32)
    ? null
    : `'${value.replace(/'/g, "''")}'`;
}

/** OpenObserve's URL encoding of a query: URL-safe base64 with `.` for padding. */
export function openObserveQueryParam(text: string): string {
  return Buffer.from(text, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, ".");
}

export class DashboardOpenObserve {
  readonly config: ServerOpenObserveConfig;
  private readonly _schemas = new Map<
    string,
    { expiresAt: number; columns: Promise<Set<string> | null> }
  >();

  constructor(config: ServerOpenObserveConfig) {
    this.config = config;
  }

  /**
   * From the environment: the OTLP forward target when it is an OpenObserve
   * organisation base (`…/api/<org>`). Deep links point at `<publicUrl>/openobserve/web`
   * when the dashboard proxies the UI there (`NEUROLINK_DASHBOARD_OPENOBSERVE_URL` set).
   */
  static fromEnv(
    publicUrl: string | undefined,
    env: NodeJS.ProcessEnv = process.env,
  ): DashboardOpenObserve | undefined {
    const forward = telemetryForwardConfigFromEnv(env);
    if (!forward) {
      return undefined;
    }
    let org: string;
    try {
      const segments = new URL(forward.endpoint).pathname
        .split("/")
        .filter((segment) => segment.length > 0);
      org = segments[segments.length - 1] ?? "default";
      if (segments.length < 2 || segments[segments.length - 2] !== "api") {
        org = "default";
      }
    } catch {
      return undefined;
    }
    const proxied = env.NEUROLINK_DASHBOARD_OPENOBSERVE_URL?.trim();
    const uiBase =
      proxied && publicUrl
        ? `${publicUrl.replace(/\/+$/, "")}/openobserve/web`
        : undefined;
    return new DashboardOpenObserve({
      apiBase: forward.endpoint,
      org,
      headers: forward.headers,
      ...(uiBase ? { uiBase } : {}),
      timeoutMs: OPENOBSERVE_QUERY_TIMEOUT_MS,
    });
  }

  /**
   * The stream's columns, cached for a minute; `null` when the stream does not
   * exist. Throws when the store cannot be reached.
   */
  columns(
    stream: string,
    type: ServerOpenObserveStreamType,
  ): Promise<Set<string> | null> {
    const key = `${type}\u0000${stream}`;
    const cached = this._schemas.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.columns;
    }
    const columns = this._fetchColumns(stream, type);
    this._schemas.set(key, { expiresAt: Date.now() + SCHEMA_TTL_MS, columns });
    columns.catch(() => this._schemas.delete(key));
    return columns;
  }

  /** Aggregate rows of `sql` over `[startMs, endMs)`. Throws when the store fails or does not answer in time. */
  async search(
    sql: string,
    type: ServerOpenObserveStreamType,
    startMs: number,
    endMs: number,
    size = 1000,
  ): Promise<ServerOpenObserveRow[]> {
    const response = await fetch(
      `${this.config.apiBase}/_search?type=${type}`,
      {
        method: "POST",
        headers: { ...this.config.headers, "content-type": "application/json" },
        body: JSON.stringify({
          query: {
            sql,
            start_time: Math.floor(startMs) * 1000,
            end_time: Math.ceil(endMs) * 1000,
            from: 0,
            size,
          },
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      },
    );
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      throw new Error(`OpenObserve search answered ${response.status}`);
    }
    const body = (await response.json()) as { hits?: unknown };
    return (Array.isArray(body.hits) ? body.hits : []).filter(
      (hit): hit is ServerOpenObserveRow =>
        typeof hit === "object" && hit !== null,
    );
  }

  /** Raw search for the per-user telemetry route: rows, or `"not_applicable"` for a 400/404. */
  async searchRows(
    sql: string,
    type: ServerOpenObserveStreamType,
    startMs: number,
    endMs: number,
    from: number,
    size: number,
  ): Promise<ServerOpenObserveRow[] | "not_applicable"> {
    const response = await fetch(
      `${this.config.apiBase}/_search?type=${type}`,
      {
        method: "POST",
        headers: { ...this.config.headers, "content-type": "application/json" },
        body: JSON.stringify({
          query: {
            sql,
            start_time: Math.floor(startMs) * 1000,
            end_time: Math.ceil(endMs) * 1000,
            from,
            size,
          },
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      },
    );
    if (response.status === 400 || response.status === 404) {
      await response.arrayBuffer().catch(() => undefined);
      return "not_applicable";
    }
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      throw new Error(`OpenObserve search answered ${response.status}`);
    }
    const body = (await response.json()) as { hits?: unknown };
    return (Array.isArray(body.hits) ? body.hits : []).filter(
      (hit): hit is ServerOpenObserveRow =>
        typeof hit === "object" && hit !== null,
    );
  }

  /** Names of the organisation's log streams. Throws when the store cannot be reached. */
  async logStreams(): Promise<string[]> {
    const response = await fetch(`${this.config.apiBase}/streams?type=logs`, {
      headers: this.config.headers,
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      throw new Error(`OpenObserve streams answered ${response.status}`);
    }
    const body = (await response.json()) as { list?: unknown };
    return (Array.isArray(body.list) ? body.list : [])
      .map((entry) =>
        typeof entry === "object" && entry !== null
          ? (entry as { name?: unknown }).name
          : undefined,
      )
      .filter((name): name is string => typeof name === "string");
  }

  /**
   * The logs explorer on `stream` with `sql` in SQL mode over the last
   * `period` (`24h`, `7d`, `30d`). Undefined when the UI is not served.
   */
  logsUrl(stream: string, sql: string, period: string): string | undefined {
    if (!this.config.uiBase) {
      return undefined;
    }
    const params = new URLSearchParams({
      stream_type: "logs",
      stream,
      period,
      refresh: "0",
      sql_mode: "true",
      query: openObserveQueryParam(sql),
      org_identifier: this.config.org,
      quick_mode: "false",
      show_histogram: "true",
    });
    return `${this.config.uiBase}/logs?${params.toString()}`;
  }

  /** The traces explorer on `stream` filtered by `where` over the last `period`. */
  tracesUrl(stream: string, where: string, period: string): string | undefined {
    if (!this.config.uiBase) {
      return undefined;
    }
    const params = new URLSearchParams({
      stream,
      period,
      ...(where ? { query: openObserveQueryParam(where) } : {}),
      org_identifier: this.config.org,
    });
    return `${this.config.uiBase}/traces?${params.toString()}`;
  }

  private async _fetchColumns(
    stream: string,
    type: ServerOpenObserveStreamType,
  ): Promise<Set<string> | null> {
    const response = await fetch(
      `${this.config.apiBase}/streams/${encodeURIComponent(stream)}/schema?type=${type}`,
      {
        headers: this.config.headers,
        signal: AbortSignal.timeout(this.config.timeoutMs),
      },
    );
    if (response.status === 404) {
      await response.arrayBuffer().catch(() => undefined);
      return null;
    }
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      throw new Error(`OpenObserve schema answered ${response.status}`);
    }
    const body = (await response.json()) as { schema?: unknown };
    const names = (Array.isArray(body.schema) ? body.schema : [])
      .map((field) =>
        typeof field === "object" && field !== null
          ? (field as { name?: unknown }).name
          : undefined,
      )
      .filter((name): name is string => typeof name === "string");
    return new Set(names);
  }
}
