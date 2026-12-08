/**
 * The dashboard's store: one pglite database in `dbDir`, opened lazily and
 * once per process per directory (pglite is single-connection, and two
 * instances on one directory would fight over its files). `close()` releases
 * it; the next `openDashboardStore()` reopens.
 *
 * `@electric-sql/pglite` is loaded with a dynamic import, as the adapters load
 * their frameworks, so a package that does not ship it fails at `open()` with
 * an install hint rather than at import time of the server module.
 */

import { mkdirSync } from "node:fs";
import type { DashboardSqlClient } from "../../../types/index.js";
import { logger } from "../../../utils/logger.js";
import { MissingDependencyError } from "../../errors.js";
import { deriveKeyEncryptionKey } from "./crypto.js";
import { applyDashboardMigrations } from "./migrations.js";
import { AppAuthRepo, AppEventsRepo } from "./appRepositories.js";
import {
  AgentsRepo,
  UsageRepo,
  UserKeysRepo,
  UsersRepo,
} from "./repositories.js";
import { LanguageStatsRepo } from "./languageStatsRepo.js";
import { MonitorRepo } from "./monitorRepo.js";
import { ServerSettingsRepo } from "./serverSettingsRepo.js";

const PGLITE_PACKAGE = "@electric-sql/pglite";

async function openSqlClient(dbDir: string): Promise<DashboardSqlClient> {
  let pglite: typeof import("@electric-sql/pglite");
  try {
    pglite = await import(PGLITE_PACKAGE);
  } catch {
    throw new MissingDependencyError(
      PGLITE_PACKAGE,
      "dashboard store",
      `pnpm add ${PGLITE_PACKAGE}`,
    );
  }
  mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  const db = await pglite.PGlite.create({ dataDir: dbDir });
  return db as DashboardSqlClient;
}

export class DashboardStore {
  readonly users: UsersRepo;
  readonly keys: UserKeysRepo;
  readonly agents: AgentsRepo;
  readonly usage: UsageRepo;
  readonly appAuth: AppAuthRepo;
  readonly appEvents: AppEventsRepo;
  readonly serverSettings: ServerSettingsRepo;
  readonly languageStats: LanguageStatsRepo;
  /** Read-only aggregates for the monitor's summary. */
  readonly monitor: MonitorRepo;

  private constructor(
    readonly dbDir: string,
    private readonly db: DashboardSqlClient,
    secret: string,
  ) {
    this.users = new UsersRepo(db);
    this.keys = new UserKeysRepo(db, deriveKeyEncryptionKey(secret));
    this.agents = new AgentsRepo(db);
    this.usage = new UsageRepo(db);
    this.appAuth = new AppAuthRepo(db);
    this.appEvents = new AppEventsRepo(db);
    this.serverSettings = new ServerSettingsRepo(db);
    this.languageStats = new LanguageStatsRepo(db);
    this.monitor = new MonitorRepo(db);
  }

  /** Open (or create) the database in `dbDir` and bring its schema up to date. */
  static async open(dbDir: string, secret: string): Promise<DashboardStore> {
    const db = await openSqlClient(dbDir);
    try {
      const version = await applyDashboardMigrations(db);
      logger.debug("[DashboardStore] opened", {
        dbDir,
        schemaVersion: version,
      });
    } catch (error) {
      await db.close().catch(() => undefined);
      throw error;
    }
    return new DashboardStore(dbDir, db, secret);
  }

  /** A read that proves the database answers; used by health reporting. */
  async ping(): Promise<boolean> {
    try {
      await this.db.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.db.close();
    if (OPEN_STORES.get(this.dbDir) === this) {
      OPEN_STORES.delete(this.dbDir);
    }
  }
}

const OPEN_STORES = new Map<string, DashboardStore>();
const OPENING = new Map<string, Promise<DashboardStore>>();

/**
 * The process-wide store for `dbDir`: opened on first use, shared after.
 * Concurrent first calls share one opening.
 */
export async function openDashboardStore(
  dbDir: string,
  secret: string,
): Promise<DashboardStore> {
  const open = OPEN_STORES.get(dbDir);
  if (open) {
    return open;
  }
  const pending = OPENING.get(dbDir);
  if (pending) {
    return pending;
  }
  const opening = DashboardStore.open(dbDir, secret)
    .then((store) => {
      OPEN_STORES.set(dbDir, store);
      return store;
    })
    .finally(() => {
      OPENING.delete(dbDir);
    });
  OPENING.set(dbDir, opening);
  return opening;
}
