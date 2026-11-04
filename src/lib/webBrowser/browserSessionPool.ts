/**
 * Session pool over one browser provider: a cap on open sessions, an idle
 * timeout per session and explicit close. It installs no process hooks; when
 * the last session closes it calls the provider's `onIdle`, so an idle pool
 * does not keep the process alive.
 */

import { randomUUID } from "node:crypto";
import type {
  BrowserPoolConfig,
  BrowserPoolEntry,
  BrowserPooledSession,
  BrowserProvider,
  BrowserProviderSession,
} from "../types/index.js";
import { logger } from "../utils/logger.js";

const DEFAULT_MAX_SESSIONS = 4;
const DEFAULT_IDLE_MS = 5 * 60_000;

const livePools = new Set<BrowserSessionPool>();

/** Close every live browser pool in this process (and their providers). */
export async function closeAllBrowserSessions(): Promise<void> {
  const pools = [...livePools];
  await Promise.all(pools.map((pool) => pool.close()));
}

export class BrowserSessionPool {
  readonly maxSessions: number;
  private readonly idleMs: number;
  private readonly sessions = new Map<string, BrowserPoolEntry>();
  private pending = 0;
  private closed = false;

  constructor(
    readonly provider: BrowserProvider,
    config: BrowserPoolConfig = {},
  ) {
    this.maxSessions = Math.max(1, config.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.idleMs = Math.max(0, config.sessionIdleTimeoutMs ?? DEFAULT_IDLE_MS);
    livePools.add(this);
  }

  /** Ids of the open sessions. */
  ids(): string[] {
    return [...this.sessions.keys()];
  }

  get size(): number {
    return this.sessions.size;
  }

  /** Open a session; rejects when `maxSessions` are already open. */
  async open(): Promise<BrowserPooledSession> {
    if (this.closed) {
      throw new Error("The browser session pool is closed");
    }
    if (this.sessions.size + this.pending >= this.maxSessions) {
      const open = this.ids();
      throw new Error(
        `Browser session limit reached (${this.maxSessions} open). ` +
          "Close a session with browserClose or reuse one by passing its sessionId" +
          (open.length ? `. Open sessions: ${open.join(", ")}` : "") +
          ".",
      );
    }
    this.pending += 1;
    this.provider.onActive?.();
    let session: BrowserProviderSession;
    try {
      session = await this.provider.createSession();
    } catch (error) {
      this.pending -= 1;
      await this.idle();
      throw error;
    }
    this.pending -= 1;
    if (this.closed) {
      await session.close().catch(() => {});
      throw new Error("The browser session pool is closed");
    }
    const now = Date.now();
    const record: BrowserPooledSession = {
      id: `bs_${randomUUID().slice(0, 12)}`,
      page: session.page,
      context: session.context,
      createdAt: now,
      lastUsedAt: now,
    };
    const entry: BrowserPoolEntry = { record, session, timer: undefined };
    this.sessions.set(record.id, entry);
    this.arm(entry);
    if (logger.shouldLog("debug")) {
      logger.debug("[browser] session opened", {
        id: record.id,
        provider: this.provider.name,
        open: this.sessions.size,
      });
    }
    return record;
  }

  /** The session with this id, marked as used; undefined when unknown. */
  get(id: string): BrowserPooledSession | undefined {
    const entry = this.sessions.get(id);
    if (!entry) {
      return undefined;
    }
    entry.record.lastUsedAt = Date.now();
    this.arm(entry);
    return entry.record;
  }

  private arm(entry: BrowserPoolEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    if (this.idleMs <= 0) {
      return;
    }
    entry.timer = setTimeout(() => {
      if (logger.shouldLog("debug")) {
        logger.debug("[browser] closing idle session", { id: entry.record.id });
      }
      void this.release(entry.record.id);
    }, this.idleMs);
    entry.timer.unref?.();
  }

  /** Close one session. Resolves false when the id is unknown. */
  async release(id: string): Promise<boolean> {
    const entry = this.sessions.get(id);
    if (!entry) {
      return false;
    }
    this.sessions.delete(id);
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    await entry.session.close().catch(() => {});
    await this.idle();
    return true;
  }

  /** Tell the provider when nothing is open or opening. Never throws. */
  private async idle(): Promise<void> {
    if (this.sessions.size > 0 || this.pending > 0 || this.closed) {
      return;
    }
    try {
      await this.provider.onIdle?.();
    } catch (error) {
      logger.warn("[browser] provider onIdle failed", {
        provider: this.provider.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Close every session and the provider. Idempotent; never throws. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    livePools.delete(this);
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    for (const entry of entries) {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
    }
    await Promise.all(entries.map((e) => e.session.close().catch(() => {})));
    await this.provider.close().catch(() => {});
  }
}
