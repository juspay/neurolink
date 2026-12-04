/**
 * Read-only aggregates over the app events and sign-in tables for the
 * monitor's summary (`GET <base>/monitor/summary`). Every query reads at most
 * the last seven days of `app_events`, and the
 * summary is cached, so the monitor's polling costs the database next to
 * nothing. Nothing here returns dictated text: event data is reduced to a
 * handful of known keys before it leaves the repository.
 */

import type {
  DashboardMonitorAppMemory,
  DashboardMonitorAppWindow,
  DashboardMonitorAuth,
  DashboardMonitorIncident,
  DashboardMonitorPercentiles,
  DashboardMonitorVersionRow,
  DashboardMonitorWindow,
  DashboardSqlClient,
} from "../../../types/index.js";

/** Window name → seconds. `7d` is the baseline the others are compared against. */
const WINDOW_SECONDS: Record<DashboardMonitorWindow | "7d", number> = {
  "5m": 5 * 60,
  "15m": 15 * 60,
  "1h": 60 * 60,
  "24h": 24 * 60 * 60,
  "7d": 7 * 24 * 60 * 60,
};
const WINDOWS = Object.keys(WINDOW_SECONDS) as (
  | DashboardMonitorWindow
  | "7d"
)[];

/** Events an alert names one by one. */
const INCIDENT_TYPES = [
  "error.unclean_exit",
  "error.hang",
  "shortcuts.tap_disabled",
  "dictation.insert_failed",
  "fallback.failed",
  "dictation.fallback",
  "stream.error",
  "auth.sign_in_failed",
  "permission.revoked",
] as const;

/** The only event-data keys an incident's detail may quote. */
const DETAIL_KEYS = [
  "ok",
  "reason",
  "error",
  "code",
  "phase",
  "seconds",
  "app",
  "verdict",
  "previous_version",
  "previous_uptime_min",
  "footprint_mb",
  "http_ms",
] as const;

const LOST_SQL = `(type = 'fallback.failed' OR (type = 'dictation.fallback' AND d->>'ok' = 'false'))`;
const NUM = (path: string): string =>
  `CASE WHEN jsonb_typeof(${path}) = 'number' THEN (${path})::float8 END`;

function windowValues(nowS: number): string {
  return WINDOWS.map(
    (name) =>
      `('${name}', ${(nowS - WINDOW_SECONDS[name]).toFixed(3)}::float8)`,
  ).join(", ");
}

function emptyWindow(): DashboardMonitorAppWindow {
  return {
    types: {},
    users: 0,
    dictations: 0,
    lost: 0,
    usersLosing: 0,
    notPasted: 0,
  };
}

/** A person's label for an alert: first name, else the email's local part. */
export function monitorUserLabel(name: unknown, email: unknown): string {
  const first = typeof name === "string" ? name.trim().split(/\s+/)[0] : "";
  if (first) {
    return first.slice(0, 40);
  }
  const local = typeof email === "string" ? email.split("@")[0] : "";
  return (local || "someone").slice(0, 40);
}

/** A short, plain detail from whitelisted event-data keys. */
export function monitorIncidentDetail(data: unknown): string {
  if (typeof data !== "object" || data === null) {
    return "";
  }
  const record = data as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of DETAIL_KEYS) {
    const value = record[key];
    if (typeof value === "boolean") {
      parts.push(`${key}=${value}`);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      parts.push(`${key}=${Math.round(value * 10) / 10}`);
    } else if (typeof value === "string" && value.trim()) {
      parts.push(`${key}=${value.trim().slice(0, 120)}`);
    }
  }
  return parts.join(" · ").slice(0, 240);
}

function parseEventData(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function percentiles(
  row: Record<string, unknown> | undefined,
  field: string,
): DashboardMonitorPercentiles {
  const p50 = row?.[`${field}_p50`];
  const p90 = row?.[`${field}_p90`];
  return {
    p50: typeof p50 === "number" ? Math.round(p50) : null,
    p90: typeof p90 === "number" ? Math.round(p90) : null,
    n: Number(row?.[`${field}_n`] ?? 0),
  };
}

export class MonitorRepo {
  constructor(private readonly db: DashboardSqlClient) {}

  /** Event counts and dictation figures for each window, including the `7d` baseline. */
  async appWindows(
    nowS: number,
  ): Promise<Record<DashboardMonitorWindow | "7d", DashboardMonitorAppWindow>> {
    const since = nowS - WINDOW_SECONDS["7d"];
    const base = `WITH e AS (SELECT owner_id, type, ts, data_json::jsonb AS d FROM app_events WHERE ts >= $1),
      w(name, since) AS (VALUES ${windowValues(nowS)})`;
    const [types, figures] = await Promise.all([
      this.db.query<{ name: string; type: string; n: number }>(
        `${base} SELECT w.name, e.type, count(*)::int AS n FROM e JOIN w ON e.ts >= w.since GROUP BY w.name, e.type`,
        [since],
      ),
      this.db.query<{
        name: string;
        users: number;
        lost: number;
        users_losing: number;
        not_pasted: number;
        dictations: number;
      }>(
        `${base} SELECT w.name, count(DISTINCT e.owner_id)::int AS users,
           count(*) FILTER (WHERE ${LOST_SQL})::int AS lost,
           count(DISTINCT e.owner_id) FILTER (WHERE ${LOST_SQL})::int AS users_losing,
           count(*) FILTER (WHERE type = 'dictation.finished' AND coalesce(d->>'outcome', '') NOT LIKE 'pasted%')::int AS not_pasted,
           count(*) FILTER (WHERE type IN ('dictation.finished', 'dictation.empty') OR ${LOST_SQL})::int AS dictations
         FROM w LEFT JOIN e ON e.ts >= w.since GROUP BY w.name`,
        [since],
      ),
    ]);
    const out = Object.fromEntries(
      WINDOWS.map((name) => [name, emptyWindow()]),
    ) as Record<DashboardMonitorWindow | "7d", DashboardMonitorAppWindow>;
    for (const row of types.rows) {
      const window = out[row.name as DashboardMonitorWindow | "7d"];
      if (window) {
        window.types[row.type] = Number(row.n);
      }
    }
    for (const row of figures.rows) {
      const window = out[row.name as DashboardMonitorWindow | "7d"];
      if (window) {
        window.users = Number(row.users);
        window.lost = Number(row.lost);
        window.usersLosing = Number(row.users_losing);
        window.notPasted = Number(row.not_pasted);
        window.dictations = Number(row.dictations);
      }
    }
    return out;
  }

  /** p50/p90 of the dictation timings over the last hour and seven days. */
  async latency(nowS: number): Promise<{
    releaseToTypedMs: {
      "1h": DashboardMonitorPercentiles;
      "7d": DashboardMonitorPercentiles;
    };
    serverTotalMs: {
      "1h": DashboardMonitorPercentiles;
      "7d": DashboardMonitorPercentiles;
    };
    firstInterimMs: {
      "1h": DashboardMonitorPercentiles;
      "7d": DashboardMonitorPercentiles;
    };
  }> {
    const fields = {
      rtt: NUM("d->'timing'->'release_to_typed_ms'"),
      srv: NUM("d->'timing'->'server_steps_ms_max'->'totalMs'"),
      fi: NUM("d->'timing'->'first_interim_ms'"),
    };
    const select = Object.keys(fields)
      .map(
        (name) =>
          `percentile_cont(0.5) WITHIN GROUP (ORDER BY ${name}) AS ${name}_p50,
           percentile_cont(0.9) WITHIN GROUP (ORDER BY ${name}) AS ${name}_p90,
           count(${name})::int AS ${name}_n`,
      )
      .join(", ");
    const result = await this.db.query<Record<string, unknown>>(
      `WITH x AS (SELECT ts, ${Object.entries(fields)
        .map(([name, sql]) => `${sql} AS ${name}`)
        .join(", ")}
         FROM (SELECT ts, data_json::jsonb AS d FROM app_events WHERE type = 'dictation.finished' AND ts >= $1) f)
       SELECT '1h' AS name, ${select} FROM x WHERE ts >= $2
       UNION ALL SELECT '7d' AS name, ${select} FROM x`,
      [nowS - WINDOW_SECONDS["7d"], nowS - WINDOW_SECONDS["1h"]],
    );
    const byName = new Map(result.rows.map((row) => [String(row.name), row]));
    const pick = (field: string) => ({
      "1h": percentiles(byName.get("1h"), field),
      "7d": percentiles(byName.get("7d"), field),
    });
    return {
      releaseToTypedMs: pick("rtt"),
      serverTotalMs: pick("srv"),
      firstInterimMs: pick("fi"),
    };
  }

  /** Per app version over the last 24 hours. */
  async versions(nowS: number): Promise<DashboardMonitorVersionRow[]> {
    const result = await this.db.query<Record<string, unknown>>(
      `WITH e AS (SELECT owner_id, type, client_version, data_json::jsonb AS d FROM app_events WHERE ts >= $1)
       SELECT client_version AS version, count(DISTINCT owner_id)::int AS users,
         count(*) FILTER (WHERE type = 'dictation.finished')::int AS finished,
         count(*) FILTER (WHERE type = 'dictation.empty')::int AS empty,
         count(*) FILTER (WHERE ${LOST_SQL})::int AS lost,
         count(*) FILTER (WHERE type IN ('fallback.used', 'dictation.fallback'))::int AS fallbacks,
         count(*) FILTER (WHERE type = 'error.unclean_exit')::int AS crashes,
         count(*) FILTER (WHERE type = 'error.hang')::int AS hangs
       FROM e GROUP BY client_version ORDER BY client_version`,
      [nowS - WINDOW_SECONDS["24h"]],
    );
    return result.rows.map((row) => ({
      version: String(row.version ?? "").slice(0, 32),
      users: Number(row.users),
      finished: Number(row.finished),
      empty: Number(row.empty),
      lost: Number(row.lost),
      fallbacks: Number(row.fallbacks),
      crashes: Number(row.crashes),
      hangs: Number(row.hangs),
    }));
  }

  /** The last day's events an alert names one by one, newest first (at most 100). */
  async incidents(nowS: number): Promise<DashboardMonitorIncident[]> {
    const result = await this.db.query<{
      type: string;
      ts: number;
      client_version: string;
      data_json: string;
      name: string | null;
      email: string | null;
    }>(
      `SELECT e.type, e.ts::float8 AS ts, e.client_version, e.data_json, u.name, u.email
       FROM app_events e LEFT JOIN users u ON u.id = e.owner_id
       WHERE e.ts >= $1 AND e.type = ANY($2::text[])
       ORDER BY e.ts DESC LIMIT 100`,
      [nowS - WINDOW_SECONDS["24h"], [...INCIDENT_TYPES]],
    );
    return result.rows.map((row) => {
      const data = parseEventData(row.data_json);
      return {
        type: row.type,
        at: new Date(Number(row.ts) * 1000).toISOString(),
        user: monitorUserLabel(row.name, row.email),
        version: String(row.client_version ?? "").slice(0, 32),
        detail: monitorIncidentDetail(data),
      };
    });
  }

  /** Each install's latest memory reading (last two hours) and the one about six hours before. */
  async memory(nowS: number): Promise<DashboardMonitorAppMemory[]> {
    const query = (from: number, to: number) =>
      this.db.query<{
        install_id: string;
        client_version: string;
        ts: number;
        fp: number | null;
        name: string | null;
        email: string | null;
      }>(
        `SELECT DISTINCT ON (e.install_id) e.install_id, e.client_version, e.ts::float8 AS ts,
           ${NUM("e.data_json::jsonb->'footprint_mb'")} AS fp, u.name, u.email
         FROM app_events e LEFT JOIN users u ON u.id = e.owner_id
         WHERE e.type = 'app.health' AND e.ts >= $1 AND e.ts < $2
         ORDER BY e.install_id, e.ts DESC`,
        [from, to],
      );
    const [latest, earlier] = await Promise.all([
      query(nowS - 2 * 3600, nowS + 60),
      query(nowS - 7 * 3600, nowS - 5.5 * 3600),
    ]);
    const before = new Map(earlier.rows.map((row) => [row.install_id, row.fp]));
    return latest.rows
      .filter((row) => typeof row.fp === "number")
      .map((row) => {
        const prior = before.get(row.install_id);
        return {
          user: monitorUserLabel(row.name, row.email),
          version: String(row.client_version ?? "").slice(0, 32),
          install: String(row.install_id).slice(0, 8),
          footprintMb: Math.round(Number(row.fp)),
          footprintMb6hAgo:
            typeof prior === "number" ? Math.round(prior) : null,
          at: new Date(Number(row.ts) * 1000).toISOString(),
        };
      });
  }

  /** App events that happened in `[fromSeconds, toSeconds)` (event time, which is the telemetry copy's timestamp too). */
  async eventCount(fromSeconds: number, toSeconds: number): Promise<number> {
    const result = await this.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app_events WHERE ts >= $1 AND ts < $2",
      [fromSeconds, toSeconds],
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  /** Grants ended and sign-ins made in the last 24 hours. */
  async auth(): Promise<DashboardMonitorAuth> {
    const [revoked, created, recovered] = await Promise.all([
      this.db.query<{
        reason: string | null;
        at: string;
        name: string | null;
        email: string | null;
      }>(
        `SELECT f.revoked_reason AS reason, to_char(f.revoked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, u.name, u.email
         FROM app_token_families f JOIN users u ON u.id = f.user_id
         WHERE f.revoked_at > now() - interval '24 hours'
         ORDER BY f.revoked_at DESC LIMIT 100`,
      ),
      this.db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM app_token_families WHERE created_at > now() - interval '24 hours'",
      ),
      this.db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM app_tokens WHERE kind = 'refresh' AND superseded_at > now() - interval '24 hours'",
      ),
    ]);
    return {
      revocations24h: revoked.rows.map((row) => ({
        reason: String(row.reason ?? "unknown").slice(0, 40),
        user: monitorUserLabel(row.name, row.email),
        at: row.at,
      })),
      signIns24h: Number(created.rows[0]?.n ?? 0),
      refreshRecovered24h: Number(recovered.rows[0]?.n ?? 0),
    };
  }
}
