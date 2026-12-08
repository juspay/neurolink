/**
 * Versioned schema for the dashboard store. Each entry runs once, in order,
 * and is recorded in `schema_version`; a new change is a new entry, never an
 * edit of an applied one.
 */

import type { DashboardSqlClient } from "../../../types/index.js";

export const DASHBOARD_MIGRATIONS: readonly { version: number; sql: string }[] =
  [
    {
      version: 1,
      sql: `
        CREATE TABLE IF NOT EXISTS users (
          id text PRIMARY KEY,
          email text NOT NULL,
          name text NOT NULL DEFAULT '',
          picture text,
          first_seen timestamptz NOT NULL DEFAULT now(),
          last_seen timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS users_email_idx ON users (lower(email));

        CREATE TABLE IF NOT EXISTS user_keys (
          user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          provider text NOT NULL,
          ciphertext text NOT NULL,
          iv text NOT NULL,
          tag text NOT NULL,
          last4 text NOT NULL,
          extra_json text,
          created_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (user_id, provider)
        );

        CREATE TABLE IF NOT EXISTS agents (
          id uuid PRIMARY KEY,
          user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name text NOT NULL,
          description text,
          system_prompt text NOT NULL,
          provider text NOT NULL,
          model text,
          temperature double precision,
          tools_json text NOT NULL DEFAULT '[]',
          mcp_servers_json text NOT NULL DEFAULT '[]',
          skills_json text NOT NULL DEFAULT '[]',
          collections_json text NOT NULL DEFAULT '[]',
          hitl boolean NOT NULL DEFAULT false,
          runs int NOT NULL DEFAULT 0,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS agents_user_idx ON agents (user_id, updated_at DESC);

        CREATE TABLE IF NOT EXISTS usage_ledger (
          id serial PRIMARY KEY,
          user_id text NOT NULL,
          day date NOT NULL,
          provider text NOT NULL,
          model text NOT NULL,
          requests int NOT NULL DEFAULT 0,
          tokens_in bigint NOT NULL DEFAULT 0,
          tokens_out bigint NOT NULL DEFAULT 0,
          cost_usd numeric(18, 8) NOT NULL DEFAULT 0,
          own_key boolean NOT NULL DEFAULT false,
          UNIQUE (user_id, day, provider, model, own_key)
        );
        CREATE INDEX IF NOT EXISTS usage_ledger_user_day_idx ON usage_ledger (user_id, day);
      `,
    },
    {
      // App sign-in (RFC 8252 + PKCE): codes, token families and tokens, all
      // stored as SHA-256 hashes; app events; and the operator's per-user
      // switches (disabled, budget) plus the Workspace domain the allowlist
      // re-checks on an app refresh.
      version: 2,
      sql: `
        ALTER TABLE users ADD COLUMN IF NOT EXISTS hd text;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled boolean NOT NULL DEFAULT false;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS budget_override boolean NOT NULL DEFAULT false;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_budget_usd double precision;

        CREATE TABLE IF NOT EXISTS app_codes (
          code_hash text PRIMARY KEY,
          client_id text NOT NULL,
          redirect_uri text NOT NULL,
          code_challenge text NOT NULL,
          user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          device_name text,
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL,
          used_at timestamptz,
          family_id uuid
        );

        CREATE TABLE IF NOT EXISTS app_token_families (
          id uuid PRIMARY KEY,
          user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          client_id text NOT NULL,
          device_name text,
          created_at timestamptz NOT NULL DEFAULT now(),
          last_used_at timestamptz NOT NULL DEFAULT now(),
          revoked_at timestamptz,
          revoked_reason text
        );
        CREATE INDEX IF NOT EXISTS app_token_families_user_idx ON app_token_families (user_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS app_tokens (
          token_hash text PRIMARY KEY,
          family_id uuid NOT NULL REFERENCES app_token_families(id) ON DELETE CASCADE,
          kind text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          expires_at timestamptz NOT NULL,
          rotated_at timestamptz
        );
        CREATE INDEX IF NOT EXISTS app_tokens_family_idx ON app_tokens (family_id, kind);

        CREATE TABLE IF NOT EXISTS app_events (
          owner_id text NOT NULL,
          event_id text NOT NULL,
          ts double precision NOT NULL,
          type text NOT NULL,
          call_id text,
          data_json text NOT NULL,
          install_id text NOT NULL,
          client_name text NOT NULL,
          client_version text NOT NULL,
          client_os text NOT NULL,
          user_email text,
          grant_id text,
          received_at double precision NOT NULL,
          PRIMARY KEY (owner_id, event_id)
        );
        CREATE INDEX IF NOT EXISTS app_events_ts_idx ON app_events (ts DESC);
        CREATE INDEX IF NOT EXISTS app_events_owner_ts_idx ON app_events (owner_id, ts DESC);
      `,
    },
    {
      // Operators' overrides of the voice server's settings (an allowlisted
      // set of environment variables, see dashboard/serverSettings.ts), and
      // the append-only log of every change to them.
      version: 3,
      sql: `
        CREATE TABLE IF NOT EXISTS server_settings (
          key text PRIMARY KEY,
          value text NOT NULL,
          updated_by text NOT NULL,
          updated_at timestamptz NOT NULL DEFAULT now()
        );

        CREATE TABLE IF NOT EXISTS server_settings_audit (
          id serial PRIMARY KEY,
          at timestamptz NOT NULL DEFAULT now(),
          actor text NOT NULL,
          key text NOT NULL,
          action text NOT NULL,
          old_value text,
          new_value text
        );
        CREATE INDEX IF NOT EXISTS server_settings_audit_key_idx ON server_settings_audit (key, id DESC);
      `,
    },
    {
      // When a token was first used, so a refresh retried after a lost
      // response (its replacement never used) can be told apart from a stolen
      // refresh token; and the lookup of a device's other sign-ins.
      version: 4,
      sql: `
        ALTER TABLE app_tokens ADD COLUMN IF NOT EXISTS used_at timestamptz;
        CREATE INDEX IF NOT EXISTS app_token_families_device_idx
          ON app_token_families (user_id, client_id, device_name) WHERE revoked_at IS NULL;
      `,
    },
    {
      // When a retried refresh retired the replacement the app never used:
      // presenting that replacement later means two parties hold the grant.
      version: 5,
      sql: `
        ALTER TABLE app_tokens ADD COLUMN IF NOT EXISTS superseded_at timestamptz;
      `,
    },
    {
      // Speaking time per person and language, counted from dictations (the
      // person's own voice), so transcription can weigh their languages. The
      // seconds decay with a 60-day half-life; no transcript text is kept.
      version: 6,
      sql: `
        CREATE TABLE IF NOT EXISTS user_language_stats (
          user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          language text NOT NULL,
          seconds double precision NOT NULL DEFAULT 0,
          utterances int NOT NULL DEFAULT 0,
          updated_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (user_id, language)
        );
      `,
    },
  ];

/** Create `schema_version` if needed and apply every migration not yet recorded. */
export async function applyDashboardMigrations(
  db: DashboardSqlClient,
): Promise<number> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS schema_version (
       version int PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
  const applied = await db.query<{ version: number }>(
    "SELECT version FROM schema_version ORDER BY version",
  );
  const done = new Set(applied.rows.map((row) => Number(row.version)));
  let current = done.size > 0 ? Math.max(...done) : 0;
  for (const migration of DASHBOARD_MIGRATIONS) {
    if (done.has(migration.version)) {
      continue;
    }
    // One script, one transaction: a prepared statement cannot carry several
    // commands, so the migration runs through the simple-protocol `exec`.
    // The version is this module's own integer literal, never input.
    const version = Math.trunc(migration.version);
    try {
      await db.exec(
        `BEGIN;\n${migration.sql}\nINSERT INTO schema_version (version) VALUES (${version});\nCOMMIT;`,
      );
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    current = version;
  }
  return current;
}
