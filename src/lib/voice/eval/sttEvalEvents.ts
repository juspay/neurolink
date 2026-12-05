/**
 * App events for the STT evaluation collector, kept in memory (and appended
 * to `<dir>/events.jsonl`, replayed on start, when a directory is set). The
 * dashboard server keeps them in its pglite store instead (`AppEventsRepo`);
 * both answer the same `ServerSTTEventStore` contract: idempotent by
 * (owner, event id), newest first, filtered by type, time and install.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  DashboardSttEventClient,
  DashboardSttEventInput,
  DashboardSttEventOwner,
  DashboardSttEventRecord,
  DashboardSttEventsAccepted,
  DashboardSttEventsPageQuery,
  ServerSTTEventStore,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";

const DEFAULT_MAX_EVENTS = 100_000;
const FILE_NAME = "events.jsonl";

export class STTEvalEventStore implements ServerSTTEventStore {
  private readonly _events = new Map<string, DashboardSttEventRecord>();
  private readonly _dir: string | undefined;
  private readonly _maxEvents: number;
  private _ready: Promise<void> | undefined;

  constructor(options: { dir?: string; maxEvents?: number } = {}) {
    const dir = options.dir ?? process.env.NEUROLINK_STT_EVAL_DIR?.trim();
    this._dir = dir ? dir : undefined;
    this._maxEvents = Math.max(1, options.maxEvents ?? DEFAULT_MAX_EVENTS);
  }

  async accept(
    client: DashboardSttEventClient,
    events: DashboardSttEventInput[],
    owner: DashboardSttEventOwner,
  ): Promise<DashboardSttEventsAccepted> {
    await this._load();
    const receivedAt = Date.now() / 1000;
    const fresh: DashboardSttEventRecord[] = [];
    for (const event of events) {
      const key = `${owner.userId}\u0000${event.id}`;
      if (this._events.has(key)) {
        continue;
      }
      const record: DashboardSttEventRecord = {
        id: event.id,
        ts: event.ts,
        type: event.type,
        ...(event.call_id ? { call_id: event.call_id } : {}),
        data: event.data,
        install_id: client.install_id,
        client: { name: client.name, version: client.version, os: client.os },
        user_id: owner.userId,
        ...(owner.email ? { user_email: owner.email } : {}),
        ...(owner.grantId ? { grant_id: owner.grantId } : {}),
        received_at: receivedAt,
      };
      this._events.set(key, record);
      fresh.push(record);
    }
    this._evict();
    if (this._dir && fresh.length > 0) {
      try {
        await appendFile(
          join(this._dir, FILE_NAME),
          fresh.map((record) => `${JSON.stringify(record)}\n`).join(""),
          "utf8",
        );
      } catch (error) {
        logger.warn("[stt-eval] could not persist app events", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { accepted: fresh.length, duplicates: events.length - fresh.length };
  }

  async query(
    query: DashboardSttEventsPageQuery,
  ): Promise<DashboardSttEventRecord[]> {
    await this._load();
    // Newest first, then owner and id: a total order, so a cursor walk is exact.
    const order = (a: DashboardSttEventRecord, b: DashboardSttEventRecord) =>
      b.ts - a.ts ||
      (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const after = query.after;
    return [...this._events.values()]
      .filter(
        (event) =>
          (query.userId === undefined || event.user_id === query.userId) &&
          (query.type === undefined || event.type === query.type) &&
          (query.since === undefined || event.ts >= query.since) &&
          (query.installId === undefined ||
            event.install_id === query.installId) &&
          (after === undefined ||
            order(event, {
              ...event,
              ts: after.ts,
              user_id: after.ownerId,
              id: after.eventId,
            }) > 0),
      )
      .sort(order)
      .slice(0, Math.max(1, Math.floor(query.limit)));
  }

  async countByType(sinceSeconds: number): Promise<Record<string, number>> {
    await this._load();
    const counts: Record<string, number> = {};
    for (const event of this._events.values()) {
      if (event.ts >= sinceSeconds) {
        counts[event.type] = (counts[event.type] ?? 0) + 1;
      }
    }
    return counts;
  }

  private _evict(): void {
    while (this._events.size > this._maxEvents) {
      const oldest = this._events.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      this._events.delete(oldest);
    }
  }

  private _load(): Promise<void> {
    this._ready ??= this._loadFile();
    return this._ready;
  }

  private async _loadFile(): Promise<void> {
    if (!this._dir) {
      return;
    }
    try {
      await mkdir(this._dir, { recursive: true });
      const text = await readFile(join(this._dir, FILE_NAME), "utf8").catch(
        () => "",
      );
      for (const line of text.split("\n")) {
        if (!line.trim()) {
          continue;
        }
        try {
          const record = JSON.parse(line) as DashboardSttEventRecord;
          if (
            typeof record.id === "string" &&
            typeof record.user_id === "string"
          ) {
            this._events.set(`${record.user_id}\u0000${record.id}`, record);
          }
        } catch {
          // A torn last line from a crash mid-write: skip it.
        }
      }
      this._evict();
    } catch (error) {
      logger.warn("[stt-eval] could not load stored app events", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
