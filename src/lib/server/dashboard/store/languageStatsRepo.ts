/**
 * `user_language_stats`: speech seconds per person and language, halved every
 * 60 days. A write decays the stored total to now before adding, and a read
 * decays it to now, so `updated_at` is the only clock and no job runs.
 */

import type {
  DashboardLanguageStat,
  DashboardSqlClient,
} from "../../../types/index.js";

const HALF_LIFE_SECONDS = 60 * 24 * 60 * 60;
const DECAY = (table: string): string =>
  `power(0.5, extract(epoch from (now() - ${table}.updated_at)) / ${HALF_LIFE_SECONDS})`;

export class LanguageStatsRepo {
  constructor(private readonly db: DashboardSqlClient) {}

  /** Add counted speech for one person and language. */
  async add(
    userId: string,
    language: string,
    seconds: number,
    utterances: number,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO user_language_stats (user_id, language, seconds, utterances, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (user_id, language) DO UPDATE SET
         seconds = user_language_stats.seconds * ${DECAY("user_language_stats")} + EXCLUDED.seconds,
         utterances = user_language_stats.utterances + EXCLUDED.utterances,
         updated_at = now()`,
      [userId, language, seconds, utterances],
    );
  }

  /** One person's counts, decayed to now, most spoken first. */
  async list(userId: string): Promise<DashboardLanguageStat[]> {
    const result = await this.db.query<{
      language: string;
      seconds: number | string;
      utterances: number | string;
      updated_at: string;
    }>(
      `SELECT s.language,
              s.seconds * ${DECAY("s")} AS seconds,
              s.utterances,
              to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
         FROM user_language_stats s
        WHERE s.user_id = $1
        ORDER BY seconds DESC, s.language`,
      [userId],
    );
    return result.rows.map((row) => ({
      language: row.language,
      seconds: Number(row.seconds),
      utterances: Number(row.utterances),
      updatedAt: row.updated_at,
    }));
  }

  /** People with at least one counted language, for the monitor. */
  async countUsers(): Promise<number> {
    const result = await this.db.query<{ n: number | string }>(
      "SELECT count(DISTINCT user_id) AS n FROM user_language_stats",
    );
    return Number(result.rows[0]?.n ?? 0);
  }
}
