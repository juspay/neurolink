/**
 * The app sign-in tables (codes, token families, tokens) and the app events
 * table. Codes and tokens are kept only as SHA-256 hashes: a copy of the
 * database cannot be replayed against the server. Every timestamp crosses the
 * wire as an ISO string and every expiry check runs in SQL against `now()`,
 * so the server's clock and the database's agree by construction.
 */

import { randomUUID } from "node:crypto";
import type {
  DashboardAppCodeRow,
  DashboardAppFamilyRow,
  DashboardAppHousekeeping,
  DashboardAppTokenLookupRow,
  DashboardSqlClient,
  DashboardSttEventClient,
  DashboardSttEventInput,
  DashboardSttEventOwner,
  DashboardSttEventRecord,
  DashboardSttEventRow,
  DashboardSttEventsAccepted,
  DashboardSttEventsPageQuery,
  ServerOpenObserveRow,
  ServerSTTEventStore,
} from "../../../types/index.js";

/**
 * Live sign-ins one app may hold on one named device. Two, so a test build
 * that signs in as the same app does not sign the released one out; a third
 * sign-in retires the least recently used.
 */
export const APP_SIGNINS_PER_DEVICE = 2;

/**
 * How long after a rotation a refresh whose answer never reached the app may
 * be retried with the old token (its replacement never used): a device that
 * slept mid-request, or an app quit or updated before it stored the answer. Access
 * token rows are kept a day longer than this, because a deleted row would
 * erase the proof that the replacement was never used.
 */
export const APP_REFRESH_RETRY_WINDOW_SECONDS = 7 * 24 * 60 * 60;
/** Reissues one sign-in may get in a day before a further retry revokes it. */
export const APP_REFRESH_REISSUES_PER_DAY = 20;

const ISO_TIMESTAMP = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const TS = (column: string): string =>
  `to_char(${column} AT TIME ZONE 'UTC', ${ISO_TIMESTAMP})`;

const FAMILY_COLUMNS = `f.id::text AS id, f.user_id, f.client_id, f.device_name,
  ${TS("f.created_at")} AS created_at, ${TS("f.last_used_at")} AS last_used_at,
  (f.revoked_at IS NOT NULL) AS revoked,
  (SELECT ${TS("MAX(t.expires_at)")} FROM app_tokens t
     WHERE t.family_id = f.id AND t.kind = 'refresh' AND t.rotated_at IS NULL) AS refresh_expires_at`;

export class AppAuthRepo {
  constructor(private readonly db: DashboardSqlClient) {}

  async createCode(entry: {
    codeHash: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    userId: string;
    deviceName?: string;
    ttlSeconds: number;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO app_codes (code_hash, client_id, redirect_uri, code_challenge, user_id, device_name, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + ($7::int * interval '1 second'))`,
      [
        entry.codeHash,
        entry.clientId,
        entry.redirectUri,
        entry.codeChallenge,
        entry.userId,
        entry.deviceName ?? null,
        Math.max(1, Math.floor(entry.ttlSeconds)),
      ],
    );
  }

  /**
   * Mark a code used and return it, once. A second redemption gets the row
   * with `family_id` set (the grant the first one made) and `null` from
   * `firstUse`, so the caller can revoke what the replayed code produced.
   */
  async redeemCode(codeHash: string): Promise<{
    firstUse: DashboardAppCodeRow | null;
    replayOf: string | null;
  }> {
    const first = await this.db.query<DashboardAppCodeRow>(
      `UPDATE app_codes SET used_at = now()
       WHERE code_hash = $1 AND used_at IS NULL
       RETURNING client_id, redirect_uri, code_challenge, user_id, device_name,
                 (expires_at <= now()) AS expired, family_id::text AS family_id`,
      [codeHash],
    );
    if (first.rows[0]) {
      return { firstUse: first.rows[0], replayOf: null };
    }
    const used = await this.db.query<{ family_id: string | null }>(
      "SELECT family_id::text AS family_id FROM app_codes WHERE code_hash = $1",
      [codeHash],
    );
    return { firstUse: null, replayOf: used.rows[0]?.family_id ?? null };
  }

  async linkCodeToFamily(codeHash: string, familyId: string): Promise<void> {
    await this.db.query(
      "UPDATE app_codes SET family_id = $2::uuid WHERE code_hash = $1",
      [codeHash, familyId],
    );
  }

  /** Codes older than a day are of no use to anyone; dropped when a new one is made. */
  async pruneCodes(): Promise<void> {
    await this.db.query(
      "DELETE FROM app_codes WHERE expires_at < now() - interval '1 day'",
    );
  }

  async createFamily(entry: {
    userId: string;
    clientId: string;
    deviceName?: string;
  }): Promise<string> {
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO app_token_families (id, user_id, client_id, device_name)
       VALUES ($1::uuid, $2, $3, $4)`,
      [id, entry.userId, entry.clientId, entry.deviceName ?? null],
    );
    return id;
  }

  async addToken(entry: {
    tokenHash: string;
    familyId: string;
    kind: "access" | "refresh";
    ttlSeconds: number;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO app_tokens (token_hash, family_id, kind, expires_at)
       VALUES ($1, $2::uuid, $3, now() + ($4::int * interval '1 second'))`,
      [
        entry.tokenHash,
        entry.familyId,
        entry.kind,
        Math.floor(entry.ttlSeconds),
      ],
    );
  }

  /** A token's own state, its family's and its user's, or `null` when the hash is unknown. */
  async lookup(tokenHash: string): Promise<DashboardAppTokenLookupRow | null> {
    const result = await this.db.query<DashboardAppTokenLookupRow>(
      `SELECT t.family_id::text AS family_id, t.kind, (t.expires_at <= now()) AS expired,
              (t.rotated_at IS NOT NULL) AS rotated, f.client_id, f.user_id,
              (f.revoked_at IS NOT NULL) AS revoked,
              EXTRACT(EPOCH FROM (now() - f.last_used_at))::float8 AS last_used_age_s,
              u.email, u.name, u.hd, u.disabled,
              (t.used_at IS NOT NULL) AS used,
              EXTRACT(EPOCH FROM (now() - t.rotated_at))::float8 AS rotated_age_s,
              (t.superseded_at IS NOT NULL) AS superseded
       FROM app_tokens t
       JOIN app_token_families f ON f.id = t.family_id
       JOIN users u ON u.id = f.user_id
       WHERE t.token_hash = $1`,
      [tokenHash],
    );
    return result.rows[0] ?? null;
  }

  /** Rotate a refresh token: `true` only for the caller that rotated it (a concurrent second use loses). */
  async markRotated(tokenHash: string): Promise<boolean> {
    const result = await this.db.query<{ token_hash: string }>(
      `UPDATE app_tokens SET rotated_at = now(), used_at = COALESCE(used_at, now())
       WHERE token_hash = $1 AND rotated_at IS NULL RETURNING token_hash`,
      [tokenHash],
    );
    return result.rows.length > 0;
  }

  /** Record a token's first use (an access token presented); later uses write nothing. */
  async markUsed(tokenHash: string): Promise<void> {
    await this.db.query(
      "UPDATE app_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL",
      [tokenHash],
    );
  }

  /**
   * What became of the tokens the family minted when (or after) `tokenHash`
   * was rotated. `used`: any of them was presented, so presenting the old
   * refresh token again is not a lost response. `accessKept`: the access
   * token minted with the replacement still has its row; housekeeping drops
   * expired access rows, and with it the proof that it was never used, so
   * a missing row must count as used.
   */
  async replacementState(
    familyId: string,
    tokenHash: string,
  ): Promise<{ used: boolean; accessKept: boolean }> {
    const result = await this.db.query<{ used: boolean; access_kept: boolean }>(
      `SELECT
         EXISTS (
           SELECT 1 FROM app_tokens t, app_tokens old
           WHERE old.token_hash = $2 AND t.family_id = $1::uuid AND t.token_hash <> old.token_hash
             AND t.created_at >= old.rotated_at AND t.used_at IS NOT NULL
         ) AS used,
         EXISTS (
           SELECT 1 FROM app_tokens t, app_tokens old
           WHERE old.token_hash = $2 AND t.family_id = $1::uuid AND t.kind = 'access'
             AND t.created_at >= old.rotated_at
         ) AS access_kept`,
      [familyId, tokenHash],
    );
    const row = result.rows[0];
    return { used: row?.used === true, accessKept: row?.access_kept === true };
  }

  /**
   * A retried refresh replaces what `tokenHash`'s rotation minted: those
   * tokens (never used, or the retry would have been refused) are marked
   * superseded, and the access tokens among them stop working now. A
   * superseded refresh token presented later revokes the family.
   */
  async supersedeReplacements(
    familyId: string,
    tokenHash: string,
  ): Promise<number> {
    const result = await this.db.query<{ token_hash: string }>(
      `UPDATE app_tokens t
       SET superseded_at = now(),
           expires_at = CASE WHEN t.kind = 'access' THEN LEAST(t.expires_at, now()) ELSE t.expires_at END
       FROM app_tokens old
       WHERE old.token_hash = $2 AND t.family_id = $1::uuid AND t.token_hash <> old.token_hash
         AND t.created_at >= old.rotated_at AND t.superseded_at IS NULL AND t.rotated_at IS NULL
       RETURNING t.token_hash`,
      [familyId, tokenHash],
    );
    return result.rows.length;
  }

  /** Refreshes of this family reissued after a lost response in the last 24 hours. */
  async recentReissues(familyId: string): Promise<number> {
    const result = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app_tokens
       WHERE family_id = $1::uuid AND kind = 'refresh' AND superseded_at > now() - interval '1 day'`,
      [familyId],
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  /**
   * After `tokenHash` (a refresh token) was rotated, drop the family's other
   * live refresh tokens minted no later than it: the forks a retried refresh
   * left behind, which the app has shown it does not hold.
   */
  async retireForks(familyId: string, tokenHash: string): Promise<void> {
    await this.db.query(
      `DELETE FROM app_tokens t USING app_tokens kept
       WHERE kept.token_hash = $2 AND t.family_id = $1::uuid AND t.kind = 'refresh'
         AND t.token_hash <> kept.token_hash AND t.rotated_at IS NULL AND t.superseded_at IS NULL
         AND t.created_at <= kept.created_at`,
      [familyId, tokenHash],
    );
  }

  /**
   * Keep at most {@link APP_SIGNINS_PER_DEVICE} live sign-ins of `clientId`
   * on the same named device: `keepId` (the new one) and the most recently
   * used others; the rest are retired rather than left live for the refresh
   * token's lifetime.
   */
  async supersede(entry: {
    userId: string;
    clientId: string;
    deviceName?: string;
    keepId: string;
  }): Promise<number> {
    if (!entry.deviceName) {
      return 0;
    }
    const result = await this.db.query<{ id: string }>(
      `UPDATE app_token_families SET revoked_at = now(), revoked_reason = 'superseded'
       WHERE id IN (
         SELECT id FROM app_token_families
         WHERE user_id = $1 AND client_id = $2 AND device_name = $3
           AND id <> $4::uuid AND revoked_at IS NULL
         ORDER BY last_used_at DESC
         OFFSET $5)
       RETURNING id::text AS id`,
      [
        entry.userId,
        entry.clientId,
        entry.deviceName,
        entry.keepId,
        APP_SIGNINS_PER_DEVICE - 1,
      ],
    );
    return result.rows.length;
  }

  /**
   * Housekeeping, safe to run at any time:
   * - a device with more than {@link APP_SIGNINS_PER_DEVICE} live sign-ins
   *   of one app keeps the most recently used; the others, idle for a day,
   *   are retired as superseded (sign-ins made before {@link supersede});
   * - access tokens expired over a day longer ago than the retry window
   *   ({@link APP_REFRESH_RETRY_WINDOW_SECONDS}) are deleted;
   * - sign-ins revoked, or whose refresh tokens all expired, over 30 days ago
   *   are deleted with their tokens.
   */
  async housekeeping(): Promise<DashboardAppHousekeeping> {
    const superseded = await this.db.query<{ id: string }>(
      `UPDATE app_token_families f SET revoked_at = now(), revoked_reason = 'superseded'
       FROM (SELECT id, row_number() OVER (
               PARTITION BY user_id, client_id, device_name ORDER BY last_used_at DESC) AS rank
             FROM app_token_families
             WHERE revoked_at IS NULL AND device_name IS NOT NULL) ranked
       WHERE f.id = ranked.id AND ranked.rank > $1
         AND f.last_used_at < now() - interval '1 day'
       RETURNING f.id::text AS id`,
      [APP_SIGNINS_PER_DEVICE],
    );
    const tokens = await this.db.query<{ token_hash: string }>(
      `DELETE FROM app_tokens WHERE kind = 'access' AND expires_at < now() - ($1::int * interval '1 second')
       RETURNING token_hash`,
      [APP_REFRESH_RETRY_WINDOW_SECONDS + 24 * 60 * 60],
    );
    const families = await this.db.query<{ id: string }>(
      `DELETE FROM app_token_families f
       WHERE f.revoked_at < now() - interval '30 days'
          OR (f.revoked_at IS NULL AND f.created_at < now() - interval '1 day' AND NOT EXISTS (
                SELECT 1 FROM app_tokens t WHERE t.family_id = f.id AND t.kind = 'refresh'
                  AND t.expires_at > now() - interval '30 days'))
       RETURNING f.id::text AS id`,
    );
    return {
      superseded: superseded.rows.length,
      deletedTokens: tokens.rows.length,
      deletedFamilies: families.rows.length,
    };
  }

  async touchFamily(familyId: string): Promise<void> {
    await this.db.query(
      "UPDATE app_token_families SET last_used_at = now() WHERE id = $1::uuid",
      [familyId],
    );
  }

  /** Revoke one family; `userId` limits it to that user's own. */
  async revokeFamily(
    familyId: string,
    reason: string,
    userId?: string,
  ): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      `UPDATE app_token_families SET revoked_at = COALESCE(revoked_at, now()), revoked_reason = COALESCE(revoked_reason, $2)
       WHERE id = $1::uuid AND ($3::text IS NULL OR user_id = $3)
       RETURNING id::text AS id`,
      [familyId, reason, userId ?? null],
    );
    return result.rows.length > 0;
  }

  async revokeAllForUser(userId: string, reason: string): Promise<number> {
    const result = await this.db.query<{ id: string }>(
      `UPDATE app_token_families SET revoked_at = now(), revoked_reason = $2
       WHERE user_id = $1 AND revoked_at IS NULL RETURNING id::text AS id`,
      [userId, reason],
    );
    return result.rows.length;
  }

  async getFamily(familyId: string): Promise<DashboardAppFamilyRow | null> {
    const result = await this.db.query<DashboardAppFamilyRow>(
      `SELECT ${FAMILY_COLUMNS} FROM app_token_families f WHERE f.id = $1::uuid`,
      [familyId],
    );
    return result.rows[0] ?? null;
  }

  /** The user's live grants (not revoked, refresh token not expired), most recently used first. */
  async activeFamilies(userId?: string): Promise<DashboardAppFamilyRow[]> {
    const result = await this.db.query<DashboardAppFamilyRow>(
      `SELECT ${FAMILY_COLUMNS} FROM app_token_families f
       WHERE f.revoked_at IS NULL AND ($1::text IS NULL OR f.user_id = $1)
         AND EXISTS (SELECT 1 FROM app_tokens t WHERE t.family_id = f.id AND t.kind = 'refresh'
                     AND t.rotated_at IS NULL AND t.expires_at > now())
       ORDER BY f.last_used_at DESC`,
      [userId ?? null],
    );
    return result.rows;
  }
}

function toEvent(row: DashboardSttEventRow): DashboardSttEventRecord {
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.data_json);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = {};
  }
  return {
    id: row.event_id,
    ts: Number(row.ts),
    type: row.type,
    ...(row.call_id ? { call_id: row.call_id } : {}),
    data,
    install_id: row.install_id,
    client: {
      name: row.client_name,
      version: row.client_version,
      os: row.client_os,
    },
    user_id: row.owner_id,
    ...(row.user_email ? { user_email: row.user_email } : {}),
    ...(row.grant_id ? { grant_id: row.grant_id } : {}),
    received_at: Number(row.received_at),
  };
}

/**
 * The steps of a dictation's timeline, in order, and where each sits in the
 * `timing` object the app reports with `dictation.finished`. Server steps are
 * the slowest utterance of the dictation (`server_steps_ms_max`).
 */
export const DICTATION_TIMING_STEPS: readonly {
  key: string;
  label: string;
  description: string;
  path: readonly string[];
}[] = [
  {
    key: "connect",
    label: "Connecting",
    description:
      "From pressing the shortcut until the server accepts the live audio stream.",
    path: ["connect_ms"],
  },
  {
    key: "firstText",
    label: "First words on screen",
    description:
      "From pressing the shortcut until the first live text appears (time to first text).",
    path: ["first_interim_ms"],
  },
  {
    key: "engine",
    label: "Speech engine (server)",
    description:
      "The STT engine transcribing one utterance; the slowest utterance of each dictation.",
    path: ["server_steps_ms_max", "transcribeMs"],
  },
  {
    key: "decide",
    label: "Dictionary check (server)",
    description:
      "The decision provider deciding whether a heard word was meant as a dictionary term.",
    path: ["server_steps_ms_max", "decideMs"],
  },
  {
    key: "rewrite",
    label: "Formatting (server)",
    description:
      "The rewrite model formatting the text for the app it is typed into. Absent when formatting is off.",
    path: ["server_steps_ms_max", "rewriteMs"],
  },
  {
    key: "correction",
    label: "Correction total (server)",
    description:
      "The whole correction pass on one utterance: the dictionary check, the rewrite and the work around them.",
    path: ["server_steps_ms_max", "correctionMs"],
  },
  {
    key: "server",
    label: "Server total per utterance",
    description:
      "Everything the server does for one utterance, engine and correction together.",
    path: ["server_steps_ms_max", "totalMs"],
  },
  {
    key: "releaseToTyped",
    label: "Release to typed",
    description:
      "From releasing the shortcut until the final text is in the app: the wait the person feels.",
    path: ["release_to_typed_ms"],
  },
];

/** App events in pglite: idempotent by (owner, event id). */
export class AppEventsRepo implements ServerSTTEventStore {
  constructor(private readonly db: DashboardSqlClient) {}

  async accept(
    client: DashboardSttEventClient,
    events: DashboardSttEventInput[],
    owner: DashboardSttEventOwner,
  ): Promise<DashboardSttEventsAccepted> {
    let accepted = 0;
    const receivedAt = Date.now() / 1000;
    for (const event of events) {
      const result = await this.db.query<{ event_id: string }>(
        `INSERT INTO app_events (owner_id, event_id, ts, type, call_id, data_json, install_id,
                                 client_name, client_version, client_os, user_email, grant_id, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (owner_id, event_id) DO NOTHING
         RETURNING event_id`,
        [
          owner.userId,
          event.id,
          event.ts,
          event.type,
          event.call_id ?? null,
          JSON.stringify(event.data),
          client.install_id,
          client.name,
          client.version,
          client.os,
          owner.email ?? null,
          owner.grantId ?? null,
          receivedAt,
        ],
      );
      accepted += result.rows.length;
    }
    return { accepted, duplicates: events.length - accepted };
  }

  async query(
    query: DashboardSttEventsPageQuery,
  ): Promise<DashboardSttEventRecord[]> {
    const result = await this.db.query<DashboardSttEventRow>(
      `SELECT owner_id, event_id, ts::float8 AS ts, type, call_id, data_json, install_id,
              client_name, client_version, client_os, user_email, grant_id, received_at::float8 AS received_at
       FROM app_events
       WHERE ($1::text IS NULL OR owner_id = $1)
         AND ($2::text IS NULL OR type = $2)
         AND ($3::float8 IS NULL OR ts >= $3)
         AND ($4::text IS NULL OR install_id = $4)
         AND ($6::float8 IS NULL OR ts < $6
              OR (ts = $6 AND (owner_id > $7 OR (owner_id = $7 AND event_id > $8))))
       ORDER BY ts DESC, owner_id, event_id
       LIMIT $5`,
      [
        query.userId ?? null,
        query.type ?? null,
        query.since ?? null,
        query.installId ?? null,
        Math.max(1, Math.floor(query.limit)),
        query.after?.ts ?? null,
        query.after?.ownerId ?? "",
        query.after?.eventId ?? "",
      ],
    );
    return result.rows.map(toEvent);
  }

  /**
   * p50/p90 of each {@link DICTATION_TIMING_STEPS} step over the finished
   * dictations in `[fromSeconds, toSeconds)`, keyed by step.
   */
  async dictationTimings(
    fromSeconds: number,
    toSeconds: number,
  ): Promise<
    Record<string, { p50: number | null; p90: number | null; n: number }>
  > {
    const value = (path: readonly string[]): string => {
      const json = `d${path.map((part) => `->'${part}'`).join("")}`;
      return `CASE WHEN jsonb_typeof(${json}) = 'number' THEN (${json})::float8 END`;
    };
    const columns = DICTATION_TIMING_STEPS.map(
      (step) => `${value(step.path)} AS "${step.key}"`,
    ).join(", ");
    const aggregates = DICTATION_TIMING_STEPS.map(
      (
        step,
      ) => `percentile_cont(0.5) WITHIN GROUP (ORDER BY "${step.key}") AS "${step.key}_p50",
         percentile_cont(0.9) WITHIN GROUP (ORDER BY "${step.key}") AS "${step.key}_p90",
         count("${step.key}")::int AS "${step.key}_n"`,
    ).join(", ");
    const result = await this.db.query<Record<string, number | null>>(
      `SELECT ${aggregates} FROM (
         SELECT ${columns} FROM (
           SELECT data_json::jsonb -> 'timing' AS d FROM app_events
           WHERE type = 'dictation.finished' AND ts >= $1 AND ts < $2
         ) timings
       ) steps`,
      [fromSeconds, toSeconds],
    );
    const row = result.rows[0] ?? {};
    const rounded = (v: unknown): number | null =>
      typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
    return Object.fromEntries(
      DICTATION_TIMING_STEPS.map((step) => [
        step.key,
        {
          p50: rounded(row[`${step.key}_p50`]),
          p90: rounded(row[`${step.key}_p90`]),
          n: Number(row[`${step.key}_n`] ?? 0),
        },
      ]),
    );
  }

  // ── Analytics aggregates ──
  //
  // The analytics read app events here, the complete record, rather than the
  // telemetry store's copy, which misses whatever it refused or got too late
  // (OpenObserve discards records older than its ingest window). Rows use the
  // telemetry store's column names, so the analytics fold them the same way:
  // `bucket` in epoch ms, `first_ts` / `last_ts` in epoch microseconds.

  /** Events by type in `[from, to)` seconds, optionally one person's. */
  async analyticsTypeCounts(
    from: number,
    to: number,
    userId?: string,
  ): Promise<ServerOpenObserveRow[]> {
    const result = await this.db.query<ServerOpenObserveRow>(
      `SELECT type AS event_type, count(*)::int AS n FROM app_events
       WHERE ts >= $1 AND ts < $2 AND ($3::text IS NULL OR owner_id = $3)
       GROUP BY type`,
      [from, to, userId ?? null],
    );
    return result.rows;
  }

  /** Per bucket: events of one type, or every error event (`type` null). */
  async analyticsSeries(
    from: number,
    to: number,
    bucketSeconds: number,
    type: string | null,
  ): Promise<ServerOpenObserveRow[]> {
    const result = await this.db.query<ServerOpenObserveRow>(
      `SELECT (floor(ts / $3) * $3 * 1000)::float8 AS bucket, count(*)::int AS n FROM app_events
       WHERE ts >= $1 AND ts < $2 AND (CASE WHEN $4::text IS NULL THEN type ~* '(error|fail)' ELSE type = $4 END)
       GROUP BY 1`,
      [from, to, bucketSeconds, type],
    );
    return result.rows;
  }

  /** Insert checks by verdict (`landed`, else `verdict`, else `outcome`). */
  async analyticsInsertVerdicts(
    from: number,
    to: number,
  ): Promise<ServerOpenObserveRow[]> {
    const result = await this.db.query<ServerOpenObserveRow>(
      `SELECT type AS event_type,
         coalesce(data_json::jsonb->>'landed', data_json::jsonb->>'verdict', data_json::jsonb->>'outcome') AS verdict,
         count(*)::int AS n
       FROM app_events
       WHERE ts >= $1 AND ts < $2 AND type IN ('dictation.insert', 'dictation.inserted')
       GROUP BY 1, 2`,
      [from, to],
    );
    return result.rows;
  }

  /** Each install's app, version and OS, with its latest event. */
  async analyticsInstalls(
    from: number,
    to: number,
    userId?: string,
  ): Promise<ServerOpenObserveRow[]> {
    const result = await this.db.query<ServerOpenObserveRow>(
      `SELECT install_id AS service_instance_id, client_name AS service_name,
         client_version AS service_version, client_os AS os_description,
         (max(ts) * 1000000)::float8 AS last_ts
       FROM app_events
       WHERE ts >= $1 AND ts < $2 AND ($3::text IS NULL OR owner_id = $3)
       GROUP BY 1, 2, 3, 4`,
      [from, to, userId ?? null],
    );
    return result.rows;
  }

  /**
   * Per person and app version: dictations, error events, the latest event,
   * and the audio Vaani recorded (dictations' `audio_seconds` plus meetings'
   * `duration_sec`).
   */
  async analyticsUsers(
    from: number,
    to: number,
  ): Promise<ServerOpenObserveRow[]> {
    const result = await this.db.query<ServerOpenObserveRow>(
      `SELECT e.owner_id AS enduser_id, coalesce(max(u.email), '') AS email,
         e.client_version AS service_version,
         count(*) FILTER (WHERE e.type = 'dictation.started')::int AS dictations,
         count(*) FILTER (WHERE e.type ~* '(error|fail)')::int AS errors,
         (max(e.ts) * 1000000)::float8 AS last_ts,
         coalesce(sum(CASE
           WHEN e.type = 'dictation.finished' AND jsonb_typeof(e.data_json::jsonb->'timing'->'audio_seconds') = 'number'
             THEN (e.data_json::jsonb->'timing'->>'audio_seconds')::float8
           WHEN e.type = 'meeting.ended' AND jsonb_typeof(e.data_json::jsonb->'duration_sec') = 'number'
             THEN (e.data_json::jsonb->>'duration_sec')::float8
         END), 0)::float8 AS audio_s
       FROM app_events e LEFT JOIN users u ON u.id = e.owner_id
       WHERE e.ts >= $1 AND e.ts < $2
       GROUP BY e.owner_id, e.client_version`,
      [from, to],
    );
    return result.rows;
  }

  /** Each person's newest app version ever reported, with when (epoch microseconds). */
  async analyticsLatestVersions(): Promise<ServerOpenObserveRow[]> {
    const result = await this.db.query<ServerOpenObserveRow>(
      `SELECT DISTINCT ON (owner_id) owner_id AS enduser_id, client_version AS service_version,
         (ts * 1000000)::float8 AS last_ts
       FROM app_events ORDER BY owner_id, ts DESC`,
    );
    return result.rows;
  }

  /** Error events by type and person, with the first and last time each happened. */
  async analyticsErrors(
    from: number,
    to: number,
    userId?: string,
  ): Promise<ServerOpenObserveRow[]> {
    const result = await this.db.query<ServerOpenObserveRow>(
      `SELECT type AS event_type, owner_id AS enduser_id, count(*)::int AS n,
         (min(ts) * 1000000)::float8 AS first_ts, (max(ts) * 1000000)::float8 AS last_ts
       FROM app_events
       WHERE ts >= $1 AND ts < $2 AND type ~* '(error|fail)' AND ($3::text IS NULL OR owner_id = $3)
       GROUP BY 1, 2`,
      [from, to, userId ?? null],
    );
    return result.rows;
  }

  /** Who sent any event, per bucket. */
  async analyticsActive(
    from: number,
    to: number,
    bucketSeconds: number,
  ): Promise<ServerOpenObserveRow[]> {
    const result = await this.db.query<ServerOpenObserveRow>(
      `SELECT DISTINCT (floor(ts / $3) * $3 * 1000)::float8 AS bucket, owner_id AS enduser_id
       FROM app_events WHERE ts >= $1 AND ts < $2`,
      [from, to, bucketSeconds],
    );
    return result.rows;
  }

  async countByType(sinceSeconds: number): Promise<Record<string, number>> {
    const result = await this.db.query<{ type: string; n: number }>(
      "SELECT type, COUNT(*)::int AS n FROM app_events WHERE ts >= $1 GROUP BY type ORDER BY type",
      [sinceSeconds],
    );
    const out: Record<string, number> = {};
    for (const row of result.rows) {
      out[row.type] = Number(row.n);
    }
    return out;
  }
}
