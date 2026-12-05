/**
 * The dashboard's repositories: one small class per table, each taking the
 * SQL client and, where it must, the caller's user id on every method.
 * Nothing here reads `ctx`; the routes decide who is asking and the repos
 * answer only about that user. Numeric and temporal columns are cast in SQL
 * so every value crosses the wire as a JS number or ISO string, whatever the
 * driver's parsers do.
 */

import { randomUUID } from "node:crypto";
import type {
  DashboardAgent,
  DashboardAgentInput,
  DashboardAgentRow,
  DashboardDecryptedKey,
  DashboardKeyRow,
  DashboardLedgerRow,
  DashboardSqlClient,
  DashboardStoredKey,
  DashboardUsageRecord,
  DashboardUsageTokens,
  DashboardUserBudgetOverride,
  DashboardUserKey,
  DashboardUserRecord,
  DashboardUserRow,
} from "../../../types/index.js";
import { decryptSecret, encryptSecret } from "./crypto.js";

const ISO_TIMESTAMP = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const TS = (column: string): string =>
  `to_char(${column} AT TIME ZONE 'UTC', ${ISO_TIMESTAMP})`;

function stringList(json: unknown): string[] {
  if (typeof json !== "string") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function stringRecord(json: unknown): Record<string, string> {
  if (typeof json !== "string") {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(json);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** `YYYY-MM-DD` of `at` in UTC. */
export function utcDay(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------

const USER_COLUMNS = `id, email, name, picture, hd, ${TS("first_seen")} AS first_seen, ${TS("last_seen")} AS last_seen, disabled, budget_override, daily_budget_usd::float8 AS daily_budget_usd`;

function toUser(row: DashboardUserRow): DashboardUserRecord {
  const budget: DashboardUserBudgetOverride | undefined =
    row.budget_override === true
      ? typeof row.daily_budget_usd === "number"
        ? { mode: "limit", dailyUsd: Number(row.daily_budget_usd) }
        : { mode: "none" }
      : undefined;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    ...(row.picture ? { picture: row.picture } : {}),
    ...(row.hd ? { hd: row.hd } : {}),
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    disabled: row.disabled === true,
    ...(budget ? { budget } : {}),
  };
}

export class UsersRepo {
  constructor(private readonly db: DashboardSqlClient) {}

  /** Insert on first sign-in, refresh name, picture, `hd` and `last_seen` after that. */
  async upsert(user: {
    id: string;
    email: string;
    name: string;
    picture?: string;
    hd?: string;
  }): Promise<DashboardUserRecord> {
    const result = await this.db.query<DashboardUserRow>(
      `INSERT INTO users (id, email, name, picture, hd)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         email = EXCLUDED.email,
         name = EXCLUDED.name,
         picture = COALESCE(EXCLUDED.picture, users.picture),
         hd = EXCLUDED.hd,
         last_seen = now()
       RETURNING ${USER_COLUMNS}`,
      [user.id, user.email, user.name, user.picture ?? null, user.hd ?? null],
    );
    return toUser(result.rows[0]);
  }

  /** Every user, most recently seen first. */
  async list(): Promise<DashboardUserRecord[]> {
    const result = await this.db.query<DashboardUserRow>(
      `SELECT ${USER_COLUMNS} FROM users ORDER BY last_seen DESC, id`,
    );
    return result.rows.map(toUser);
  }

  /** An operator's switch: a disabled user's sessions and app tokens are refused. */
  async setDisabled(id: string, disabled: boolean): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      "UPDATE users SET disabled = $2 WHERE id = $1 RETURNING id",
      [id, disabled],
    );
    return result.rows.length > 0;
  }

  /** An operator's per-user budget: `undefined` restores the server-wide default. */
  async setBudget(
    id: string,
    budget: DashboardUserBudgetOverride | undefined,
  ): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      "UPDATE users SET budget_override = $2, daily_budget_usd = $3 WHERE id = $1 RETURNING id",
      [
        id,
        budget !== undefined,
        budget?.mode === "limit" ? budget.dailyUsd : null,
      ],
    );
    return result.rows.length > 0;
  }

  async get(id: string): Promise<DashboardUserRecord | null> {
    const result = await this.db.query<DashboardUserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE id = $1`,
      [id],
    );
    return result.rows[0] ? toUser(result.rows[0]) : null;
  }

  async touch(id: string): Promise<void> {
    await this.db.query("UPDATE users SET last_seen = now() WHERE id = $1", [
      id,
    ]);
  }
}

// ---------------------------------------------------------------------------
// user_keys
// ---------------------------------------------------------------------------

const KEY_COLUMNS = `user_id, provider, ciphertext, iv, tag, last4, extra_json, ${TS("created_at")} AS created_at`;

function toStoredKey(row: DashboardKeyRow): DashboardStoredKey {
  return {
    userId: row.user_id,
    provider: row.provider,
    ciphertext: row.ciphertext,
    iv: row.iv,
    tag: row.tag,
    last4: row.last4,
    extra: stringRecord(row.extra_json),
    createdAt: row.created_at,
  };
}

/** What the browser may see of a stored key: never the key, and of the extras only the base URL and a name. */
function publicKeyOf(stored: DashboardStoredKey): DashboardUserKey {
  const baseURL = stored.extra.baseURL;
  const name = stored.extra.name;
  return {
    provider: stored.provider,
    last4: stored.last4,
    createdAt: stored.createdAt,
    ...(baseURL ? { baseURL } : {}),
    ...(name ? { name } : {}),
  };
}

/**
 * Own provider keys, AES-256-GCM at rest. Every read but `getDecrypted()`
 * returns the public `DashboardUserKey` shape (provider, last4, createdAt);
 * `getDecrypted()` exists for the credentials resolver alone.
 */
export class UserKeysRepo {
  constructor(
    private readonly db: DashboardSqlClient,
    private readonly encryptionKey: Buffer,
  ) {}

  async put(
    userId: string,
    provider: string,
    apiKey: string,
    extra: Record<string, string> = {},
  ): Promise<DashboardUserKey> {
    const sealed = encryptSecret(this.encryptionKey, apiKey);
    const last4 = apiKey.length >= 4 ? apiKey.slice(-4) : apiKey;
    const result = await this.db.query<DashboardKeyRow>(
      `INSERT INTO user_keys (user_id, provider, ciphertext, iv, tag, last4, extra_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id, provider) DO UPDATE SET
         ciphertext = EXCLUDED.ciphertext,
         iv = EXCLUDED.iv,
         tag = EXCLUDED.tag,
         last4 = EXCLUDED.last4,
         extra_json = EXCLUDED.extra_json,
         created_at = now()
       RETURNING ${KEY_COLUMNS}`,
      [
        userId,
        provider,
        sealed.ciphertext,
        sealed.iv,
        sealed.tag,
        last4,
        Object.keys(extra).length > 0 ? JSON.stringify(extra) : null,
      ],
    );
    return publicKeyOf(toStoredKey(result.rows[0]));
  }

  async list(userId: string): Promise<DashboardUserKey[]> {
    const result = await this.db.query<DashboardKeyRow>(
      `SELECT ${KEY_COLUMNS} FROM user_keys WHERE user_id = $1 ORDER BY provider`,
      [userId],
    );
    return result.rows.map((row) => publicKeyOf(toStoredKey(row)));
  }

  async providers(userId: string): Promise<string[]> {
    const result = await this.db.query<{ provider: string }>(
      "SELECT provider FROM user_keys WHERE user_id = $1 ORDER BY provider",
      [userId],
    );
    return result.rows.map((row) => row.provider);
  }

  async delete(userId: string, provider: string): Promise<boolean> {
    const result = await this.db.query<{ provider: string }>(
      "DELETE FROM user_keys WHERE user_id = $1 AND provider = $2 RETURNING provider",
      [userId, provider],
    );
    return result.rows.length > 0;
  }

  /**
   * The plaintext key, for the credentials resolver only. `null` when the
   * user has no key for the provider or the record no longer decrypts (a
   * rotated secret); the latter is logged by the caller, never surfaced.
   */
  async getDecrypted(
    userId: string,
    provider: string,
  ): Promise<DashboardDecryptedKey | null> {
    const result = await this.db.query<DashboardKeyRow>(
      `SELECT ${KEY_COLUMNS} FROM user_keys WHERE user_id = $1 AND provider = $2`,
      [userId, provider],
    );
    const row = result.rows[0];
    if (!row) {
      return null;
    }
    const stored = toStoredKey(row);
    const apiKey = decryptSecret(this.encryptionKey, stored);
    return apiKey === null ? null : { apiKey, extra: stored.extra };
  }
}

// ---------------------------------------------------------------------------
// agents
// ---------------------------------------------------------------------------

const AGENT_COLUMNS = `id::text AS id, user_id, name, description, system_prompt, provider, model, temperature::float8 AS temperature, tools_json, mcp_servers_json, skills_json, collections_json, hitl, runs::int AS runs, ${TS("created_at")} AS created_at, ${TS("updated_at")} AS updated_at`;

function toAgent(row: DashboardAgentRow): DashboardAgent {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    systemPrompt: row.system_prompt,
    provider: row.provider,
    ...(row.model ? { model: row.model } : {}),
    ...(typeof row.temperature === "number"
      ? { temperature: row.temperature }
      : {}),
    tools: stringList(row.tools_json),
    mcpServers: stringList(row.mcp_servers_json),
    skills: stringList(row.skills_json),
    collections: stringList(row.collections_json),
    hitl: row.hitl === true,
    runs: Number(row.runs),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Saved agents. Every method is scoped by `userId`; another user's agent is `null`, never an error. */
export class AgentsRepo {
  constructor(private readonly db: DashboardSqlClient) {}

  async list(userId: string): Promise<DashboardAgent[]> {
    const result = await this.db.query<DashboardAgentRow>(
      `SELECT ${AGENT_COLUMNS} FROM agents WHERE user_id = $1 ORDER BY updated_at DESC`,
      [userId],
    );
    return result.rows.map(toAgent);
  }

  async get(userId: string, id: string): Promise<DashboardAgent | null> {
    if (!isUuid(id)) {
      return null;
    }
    const result = await this.db.query<DashboardAgentRow>(
      `SELECT ${AGENT_COLUMNS} FROM agents WHERE user_id = $1 AND id = $2::uuid`,
      [userId, id],
    );
    return result.rows[0] ? toAgent(result.rows[0]) : null;
  }

  async create(
    userId: string,
    input: DashboardAgentInput,
  ): Promise<DashboardAgent> {
    const id = randomUUID();
    const result = await this.db.query<DashboardAgentRow>(
      `INSERT INTO agents (id, user_id, name, description, system_prompt, provider, model, temperature,
                           tools_json, mcp_servers_json, skills_json, collections_json, hitl)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING ${AGENT_COLUMNS}`,
      [id, userId, ...agentValues(input)],
    );
    return toAgent(result.rows[0]);
  }

  async update(
    userId: string,
    id: string,
    input: DashboardAgentInput,
  ): Promise<DashboardAgent | null> {
    if (!isUuid(id)) {
      return null;
    }
    const result = await this.db.query<DashboardAgentRow>(
      `UPDATE agents SET
         name = $3, description = $4, system_prompt = $5, provider = $6, model = $7,
         temperature = $8, tools_json = $9, mcp_servers_json = $10, skills_json = $11,
         collections_json = $12, hitl = $13, updated_at = now()
       WHERE user_id = $1 AND id = $2::uuid
       RETURNING ${AGENT_COLUMNS}`,
      [userId, id, ...agentValues(input)],
    );
    return result.rows[0] ? toAgent(result.rows[0]) : null;
  }

  async delete(userId: string, id: string): Promise<boolean> {
    if (!isUuid(id)) {
      return false;
    }
    const result = await this.db.query<{ id: string }>(
      "DELETE FROM agents WHERE user_id = $1 AND id = $2::uuid RETURNING id::text AS id",
      [userId, id],
    );
    return result.rows.length > 0;
  }

  async recordRun(userId: string, id: string): Promise<void> {
    if (!isUuid(id)) {
      return;
    }
    await this.db.query(
      "UPDATE agents SET runs = runs + 1 WHERE user_id = $1 AND id = $2::uuid",
      [userId, id],
    );
  }
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function agentValues(input: DashboardAgentInput): unknown[] {
  return [
    input.name,
    input.description ?? null,
    input.systemPrompt,
    input.provider,
    input.model ?? null,
    typeof input.temperature === "number" ? input.temperature : null,
    JSON.stringify(input.tools),
    JSON.stringify(input.mcpServers),
    JSON.stringify(input.skills),
    JSON.stringify(input.collections),
    input.hitl === true,
  ];
}

// ---------------------------------------------------------------------------
// usage_ledger
// ---------------------------------------------------------------------------

const LEDGER_COLUMNS = `user_id, to_char(day, 'YYYY-MM-DD') AS day, provider, model, requests::int AS requests,
  tokens_in::float8 AS tokens_in, tokens_out::float8 AS tokens_out, cost_usd::float8 AS cost_usd, own_key`;

function toRecord(row: DashboardLedgerRow): DashboardUsageRecord {
  return {
    userId: row.user_id,
    day: row.day,
    provider: row.provider,
    model: row.model,
    requests: Number(row.requests),
    tokensIn: Number(row.tokens_in),
    tokensOut: Number(row.tokens_out),
    costUsd: Number(row.cost_usd),
    ownKey: row.own_key === true,
  };
}

/** The per-user, per-day, per-model ledger the budget reads and the usage page shows. */
export class UsageRepo {
  constructor(private readonly db: DashboardSqlClient) {}

  /** Add one call to its row, creating the row on first use. */
  async record(entry: {
    userId: string;
    day: string;
    provider: string;
    model: string;
    usage: DashboardUsageTokens;
    costUsd: number;
    ownKey: boolean;
  }): Promise<void> {
    const { userId, day, provider, model, usage, costUsd, ownKey } = entry;
    await this.db.query(
      `INSERT INTO usage_ledger (user_id, day, provider, model, requests, tokens_in, tokens_out, cost_usd, own_key)
       VALUES ($1, $2::date, $3, $4, 1, $5, $6, $7, $8)
       ON CONFLICT (user_id, day, provider, model, own_key) DO UPDATE SET
         requests = usage_ledger.requests + 1,
         tokens_in = usage_ledger.tokens_in + EXCLUDED.tokens_in,
         tokens_out = usage_ledger.tokens_out + EXCLUDED.tokens_out,
         cost_usd = usage_ledger.cost_usd + EXCLUDED.cost_usd`,
      [
        userId,
        day,
        provider,
        model,
        Math.max(0, Math.round(usage.input)),
        Math.max(0, Math.round(usage.output)),
        Math.max(0, costUsd),
        ownKey,
      ],
    );
  }

  /** House-key spend of one UTC day, in USD. */
  async spentOnHouseKey(userId: string, day: string): Promise<number> {
    const result = await this.db.query<{ spent: number }>(
      `SELECT COALESCE(SUM(cost_usd), 0)::float8 AS spent
       FROM usage_ledger WHERE user_id = $1 AND day = $2::date AND own_key = false`,
      [userId, day],
    );
    return Number(result.rows[0]?.spent ?? 0);
  }

  /** Requests and cost of every user over the last `days` UTC days (today included), by user. */
  async windowTotals(
    days: number,
  ): Promise<Map<string, { requests: number; costUsd: number }>> {
    const span = Math.max(1, Math.min(366, Math.floor(days)));
    const result = await this.db.query<{
      user_id: string;
      requests: number;
      cost_usd: number;
    }>(
      `SELECT user_id, SUM(requests)::int AS requests, SUM(cost_usd)::float8 AS cost_usd
       FROM usage_ledger WHERE day >= ($1::date - ($2::int - 1))
       GROUP BY user_id`,
      [utcDay(), span],
    );
    return new Map(
      result.rows.map((row) => [
        row.user_id,
        { requests: Number(row.requests), costUsd: Number(row.cost_usd) },
      ]),
    );
  }

  /** The last UTC day each user made a request on the ledger. */
  async lastActiveDays(): Promise<Map<string, string>> {
    const result = await this.db.query<{ user_id: string; day: string }>(
      "SELECT user_id, to_char(MAX(day), 'YYYY-MM-DD') AS day FROM usage_ledger GROUP BY user_id",
    );
    return new Map(result.rows.map((row) => [row.user_id, row.day]));
  }

  /** Requests on the ledger whose provider starts with `prefix`, over the last `days` UTC days, every user. */
  async requestsWithProviderPrefix(
    prefix: string,
    days: number,
  ): Promise<number> {
    const span = Math.max(1, Math.min(366, Math.floor(days)));
    const result = await this.db.query<{ requests: number }>(
      `SELECT COALESCE(SUM(requests), 0)::int AS requests FROM usage_ledger
       WHERE day >= ($1::date - ($2::int - 1)) AND starts_with(provider, $3)`,
      [utcDay(), span, prefix],
    );
    return Number(result.rows[0]?.requests ?? 0);
  }

  /** Every user's rows from `fromDay` (a UTC `YYYY-MM-DD`) on: what the analytics aggregate. */
  async rowsSince(fromDay: string): Promise<DashboardUsageRecord[]> {
    const result = await this.db.query<DashboardLedgerRow>(
      `SELECT ${LEDGER_COLUMNS} FROM usage_ledger
       WHERE day >= $1::date
       ORDER BY day, user_id, provider, model, own_key`,
      [fromDay],
    );
    return result.rows.map(toRecord);
  }

  /** Every row of the last `days` UTC days (today included), oldest first. */
  async rows(userId: string, days: number): Promise<DashboardUsageRecord[]> {
    const span = Math.max(1, Math.min(366, Math.floor(days)));
    const result = await this.db.query<DashboardLedgerRow>(
      `SELECT ${LEDGER_COLUMNS} FROM usage_ledger
       WHERE user_id = $1 AND day >= ($2::date - ($3::int - 1))
       ORDER BY day, provider, model, own_key`,
      [userId, utcDay(), span],
    );
    return result.rows.map(toRecord);
  }
}
