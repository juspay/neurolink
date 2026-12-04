/**
 * `server_settings` (an operator's override per allowlisted key) and
 * `server_settings_audit` (append-only: who changed which key, when, from
 * what to what). The audit table is only ever inserted into and read; no
 * method updates or deletes a row of it.
 */

import type {
  DashboardServerSettingAuditAction,
  DashboardServerSettingAuditEntry,
  DashboardServerSettingAuditRow,
  DashboardServerSettingRow,
  DashboardSqlClient,
} from "../../../types/index.js";

const ISO_TIMESTAMP = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const TS = (column: string): string =>
  `to_char(${column} AT TIME ZONE 'UTC', ${ISO_TIMESTAMP})`;

function auditActionOf(value: string): DashboardServerSettingAuditAction {
  return value === "reset" || value === "restart" ? value : "set";
}

function toAuditEntry(
  row: DashboardServerSettingAuditRow,
): DashboardServerSettingAuditEntry {
  return {
    id: Number(row.id),
    at: row.at,
    by: row.actor,
    key: row.key,
    action: auditActionOf(row.action),
    oldValue: row.old_value,
    newValue: row.new_value,
  };
}

export class ServerSettingsRepo {
  constructor(private readonly db: DashboardSqlClient) {}

  /** Every stored override. */
  async list(): Promise<DashboardServerSettingRow[]> {
    const result = await this.db.query<DashboardServerSettingRow>(
      `SELECT key, value, updated_by, ${TS("updated_at")} AS updated_at FROM server_settings ORDER BY key`,
    );
    return result.rows;
  }

  async set(key: string, value: string, by: string): Promise<void> {
    await this.db.query(
      `INSERT INTO server_settings (key, value, updated_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET
         value = EXCLUDED.value,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()`,
      [key, value, by],
    );
  }

  async delete(key: string): Promise<boolean> {
    const result = await this.db.query<{ key: string }>(
      "DELETE FROM server_settings WHERE key = $1 RETURNING key",
      [key],
    );
    return result.rows.length > 0;
  }

  async appendAudit(entry: {
    by: string;
    key: string;
    action: DashboardServerSettingAuditAction;
    oldValue: string | null;
    newValue: string | null;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO server_settings_audit (actor, key, action, old_value, new_value)
       VALUES ($1, $2, $3, $4, $5)`,
      [entry.by, entry.key, entry.action, entry.oldValue, entry.newValue],
    );
  }

  /** Newest first; `beforeId` continues a page. */
  async audit(
    limit: number,
    beforeId?: number,
  ): Promise<DashboardServerSettingAuditEntry[]> {
    const result = await this.db.query<DashboardServerSettingAuditRow>(
      `SELECT id, ${TS("at")} AS at, actor, key, action, old_value, new_value
       FROM server_settings_audit
       ${beforeId !== undefined ? "WHERE id < $2" : ""}
       ORDER BY id DESC
       LIMIT $1`,
      beforeId !== undefined ? [limit, beforeId] : [limit],
    );
    return result.rows.map(toAuditEntry);
  }

  /** The newest change of each key. */
  async lastChanges(): Promise<Map<string, { by: string; at: string }>> {
    const result = await this.db.query<{
      key: string;
      actor: string;
      at: string;
    }>(
      `SELECT DISTINCT ON (key) key, actor, ${TS("at")} AS at
       FROM server_settings_audit
       WHERE action <> 'restart'
       ORDER BY key, id DESC`,
    );
    return new Map(
      result.rows.map((row) => [row.key, { by: row.actor, at: row.at }]),
    );
  }
}
