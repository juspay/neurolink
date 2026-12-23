/**
 * BullMQ Backend — Production-grade task scheduling via Redis.
 *
 * - Cron tasks → BullMQ repeatable jobs with cron pattern
 * - Interval tasks → BullMQ repeatable jobs with `every` option
 * - One-shot tasks → BullMQ delayed jobs
 * - Survives process restarts (Redis-persisted)
 */

import type { Queue, Worker, Job } from "bullmq";
import { logger } from "../../utils/logger.js";
import { tryImport } from "../../utils/tryImport.js";
import { TaskError } from "../errors.js";
import {
  type Task,
  type TaskBackend,
  type TaskExecutorFn,
  type TaskManagerConfig,
  TASK_DEFAULTS,
} from "../../types/index.js";

async function loadBullMQ() {
  return tryImport<typeof import("bullmq")>("bullmq", "BullMQ task backend");
}

const QUEUE_NAME = "neurolink-tasks";

/** "[::1]" → "::1": ioredis takes an IPv6 host without URL brackets. */
function unbracketHost(host: string): string {
  return host.replace(/^\[(.*)\]$/, "$1");
}

const MONTH_NAMES = [
  "", // months count from 1
  ..."jan feb mar apr may jun jul aug sep oct nov dec".split(" "),
];
const WEEKDAY_NAMES = "sun mon tue wed thu fri sat".split(" ");

// second, minute, hour, day of month, month, weekday
const CRON_FIELDS = [
  { min: 0, max: 59, names: [] as string[] },
  { min: 0, max: 59, names: [] as string[] },
  { min: 0, max: 23, names: [] as string[] },
  { min: 1, max: 31, names: [] as string[] },
  { min: 1, max: 12, names: MONTH_NAMES },
  { min: 0, max: 7, names: WEEKDAY_NAMES },
];

const PLAIN_PART = /^(?:(\*)|([a-z]+|\d+)(?:-([a-z]+|\d+))?)(?:\/(\d+))?$/i;

/**
 * The values a field selects, or undefined when any part is not a plain valid
 * one, so that the parser still judges it. Repeats are kept: cron-parser 4.9
 * counted them when deciding whether a day field meant "any day".
 */
function expandCronField(
  field: string,
  { min, max, names }: (typeof CRON_FIELDS)[number],
): number[] | undefined {
  const toValue = (token: string): number | undefined => {
    const named = names.indexOf(token.toLowerCase());
    const value =
      named >= 0 ? named : /^\d+$/.test(token) ? Number(token) : NaN;
    return value >= min && value <= max ? value : undefined;
  };
  const values: number[] = [];
  for (const part of field.split(",")) {
    const match = PLAIN_PART.exec(part);
    if (!match) {
      return undefined;
    }
    const [, star, from, to, every] = match;
    const step = every === undefined ? 1 : Number(every);
    const first = star ? min : toValue(from);
    // "5/10" runs from 5 to the end of the field.
    const open = star || (to === undefined && every !== undefined);
    const last = open ? max : to === undefined ? first : toValue(to);
    if (first === undefined || last === undefined || first > last || step < 1) {
      return undefined;
    }
    // 4.9 added Sunday to any weekday range or step that reaches 7, even when
    // the step skips 7 itself.
    const ranged = to !== undefined || every !== undefined;
    if (max === 7 && last === 7 && first > 0 && ranged) {
      values.push(0);
    }
    for (let value = first; value <= last; value += step) {
      values.push(value);
    }
  }
  return values;
}

/**
 * cron-parser 5 (BullMQ 6) reads only a literal `*` as "any day" and refuses
 * repeated values, where 4.9 did neither. Rewrite those forms so that stored
 * expressions keep their schedule: without this `0 0 1-31 * 1` runs daily.
 */
function toBullMQCronPattern(expression: string): string {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) {
    return expression;
  }
  const specs = CRON_FIELDS.slice(CRON_FIELDS.length - fields.length);
  const values = fields.map((field, i) => expandCronField(field, specs[i]));
  const day = fields.length - 3;
  const weekday = fields.length - 1;

  const pattern = fields.map((field, i) => {
    const selected = values[i];
    if (!selected) {
      return field;
    }
    const unique = [
      ...new Set(selected.map((v) => (i === weekday ? v % 7 : v))),
    ].sort((a, b) => a - b);
    // Weekday steps and ranges to 7 select different days in the two versions.
    const rewrite =
      i === weekday
        ? /[,/]|-7/.test(field)
        : field.includes(",") && unique.length < selected.length;
    return rewrite ? unique.join(",") : field;
  });

  // 4.9 counted values: exactly 8 made the weekday "any", and at least as many
  // as the month has days made the day of month "any".
  const anyWeekday = values[weekday]?.length === 8;
  if (anyWeekday) {
    pattern[weekday] = "*";
  }
  const days = values[day];
  // With both fields "any", 4.9 still ran only on the days listed.
  if (days && days.length >= 31 && (!anyWeekday || new Set(days).size === 31)) {
    pattern[day] = "*";
  }
  return pattern.join(" ");
}

/** Why a schedule may not run when it used to, if no pattern can express it. */
function describeCronChange(
  expression: string,
  pattern: string,
): string | undefined {
  const written = expression.trim().split(/\s+/);
  const fields = pattern.split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) {
    return undefined;
  }
  const day = fields.length - 3;
  const weekday = fields.length - 1;
  // Only a restricted day of month and a restricted weekday interact.
  if ([fields[day], fields[weekday]].some((f) => f === "*" || f === "?")) {
    return undefined;
  }
  const mixesLastOrAny = [written[day], written[weekday]].some(
    (field) =>
      field.includes(",") &&
      field.split(",").some((part) => part === "?" || /l/i.test(part)),
  );
  if (mixesLastOrAny) {
    return "lists L or ? together with other days";
  }
  if (fields[weekday].includes("#")) {
    return "combines an nth weekday with a day of month, which used to need both and now takes either";
  }
  const days = expandCronField(written[day], CRON_FIELDS[3])?.length ?? 0;
  if (days >= 28 && days < 31) {
    return "selects 28 to 30 days of month with a weekday, which used to depend on the length of the month";
  }
  return undefined;
}

export class BullMQBackend implements TaskBackend {
  readonly name = "bullmq";
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private executors = new Map<string, TaskExecutorFn>();
  private config: TaskManagerConfig;

  constructor(config: TaskManagerConfig) {
    this.config = config;
  }

  async initialize(): Promise<void> {
    const { Queue: BullQueue, Worker: BullWorker } = await loadBullMQ();
    const connection = this.getConnectionConfig();

    this.queue = new BullQueue(QUEUE_NAME, { connection });

    this.worker = new BullWorker(
      QUEUE_NAME,
      async (job: Job) => {
        const taskId = job.data.taskId as string;
        const task = job.data.task as Task;
        const executor = this.executors.get(taskId);

        if (!executor) {
          logger.warn("[BullMQ] No executor found for task", { taskId });
          return;
        }

        logger.info("[BullMQ] Executing task", { taskId, name: task.name });
        const result = await executor(task);
        return result;
      },
      {
        connection,
        concurrency:
          this.config.maxConcurrentRuns ?? TASK_DEFAULTS.maxConcurrentRuns,
      },
    );

    this.worker.on("failed", (job, err) => {
      logger.error("[BullMQ] Job failed", {
        taskId: job?.data?.taskId,
        error: String(err),
      });
    });

    this.worker.on("error", (err) => {
      logger.error("[BullMQ] Worker error", { error: String(err) });
    });

    logger.info("[BullMQ] Backend initialized");
  }

  async shutdown(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
    this.executors.clear();
    logger.info("[BullMQ] Backend shut down");
  }

  async schedule(task: Task, executor: TaskExecutorFn): Promise<void> {
    const queue = this.getQueue();
    this.executors.set(task.id, executor);

    try {
      const jobData = { taskId: task.id, task };
      const schedule = task.schedule;

      if (schedule.type === "cron") {
        const pattern = toBullMQCronPattern(schedule.expression);
        await queue.upsertJobScheduler(
          task.id,
          {
            pattern,
            ...(schedule.timezone ? { tz: schedule.timezone } : {}),
          },
          { name: task.name, data: jobData },
        );
        const change = describeCronChange(schedule.expression, pattern);
        if (change) {
          // Changes when the task runs, so it must show without debug logging.
          logger.alwaysStderr(
            `[BullMQ] Task "${task.name}" (${schedule.expression}) ${change}: run times may change`,
          );
        }
      } else if (schedule.type === "interval") {
        await queue.upsertJobScheduler(
          task.id,
          { every: schedule.every },
          { name: task.name, data: jobData },
        );
      } else if (schedule.type === "once") {
        const at =
          typeof schedule.at === "string" ? new Date(schedule.at) : schedule.at;
        const delay = Math.max(0, at.getTime() - Date.now());
        await queue.add(task.name, jobData, {
          jobId: task.id,
          delay,
        });
      }
    } catch (error) {
      this.executors.delete(task.id);
      throw error;
    }

    logger.info("[BullMQ] Task scheduled", {
      taskId: task.id,
      type: task.schedule.type,
    });
  }

  async cancel(taskId: string): Promise<void> {
    const queue = this.getQueue();
    this.executors.delete(taskId);

    // Remove repeatable job scheduler
    try {
      await queue.removeJobScheduler(taskId);
    } catch {
      // May not be a repeatable job — try removing by job ID
    }

    // Remove delayed/waiting job
    try {
      const job = await queue.getJob(taskId);
      if (job) {
        await job.remove();
      }
    } catch {
      // Job may already be processed/removed
    }

    logger.info("[BullMQ] Task cancelled", { taskId });
  }

  async pause(taskId: string): Promise<void> {
    // BullMQ doesn't have per-job pause, so we fully cancel the job scheduler
    // and executor. This is intentionally destructive — cancel() removes both
    // the executor from the map and the job/scheduler from Redis.
    //
    // Resume flow (orchestrated by TaskManager):
    //   1. TaskManager.resume() updates task status to "active" in the store
    //   2. TaskManager.resume() calls backend.schedule(task, newExecutor)
    //   3. schedule() re-registers the executor and creates a new job/scheduler
    //
    // Because TaskManager always supplies a fresh executor on schedule(),
    // there is no need to preserve the old executor here.
    await this.cancel(taskId);
    logger.info(
      "[BullMQ] Task paused (cancelled pending jobs; TaskManager will re-schedule on resume)",
      { taskId },
    );
  }

  async resume(taskId: string): Promise<void> {
    // No-op: BullMQ resume is handled by TaskManager calling schedule() after
    // this method returns. See TaskManager.resume() which calls:
    //   backend.schedule(updatedTask, executor)
    // That call re-registers the executor and creates the job/scheduler in Redis.
    logger.info(
      "[BullMQ] Task resume requested (awaiting re-schedule from TaskManager)",
      { taskId },
    );
  }

  async isHealthy(): Promise<boolean> {
    if (!this.queue) {
      return false;
    }
    try {
      // Check if the queue can reach Redis
      await this.queue.getJobCounts();
      return true;
    } catch {
      return false;
    }
  }

  // ── Internal ──────────────────────────────────────────

  /**
   * Returns a connection options object for BullMQ / ioredis.
   * When a URL is provided we parse it fully, preserving TLS (`rediss://`),
   * ACL username, password, db index, and any query-string parameters so
   * nothing is silently dropped.
   */
  private getConnectionConfig(): Record<string, unknown> {
    const redis = this.config.redis ?? {};

    if (redis.url) {
      const parsed = new URL(redis.url);
      const opts: Record<string, unknown> = {
        // URL hostnames keep IPv6 brackets ("[::1]"); ioredis wants it bare.
        host: unbracketHost(parsed.hostname) || "localhost",
        port: Number(parsed.port) || 6379,
        db: parsed.pathname ? Number(parsed.pathname.slice(1)) || 0 : 0,
      };

      if (parsed.password) {
        opts.password = decodeURIComponent(parsed.password);
      }
      if (parsed.username) {
        opts.username = decodeURIComponent(parsed.username);
      }

      // rediss:// scheme → enable TLS
      if (parsed.protocol === "rediss:") {
        opts.tls = {};
      }

      return opts;
    }

    return {
      host: unbracketHost(redis.host ?? TASK_DEFAULTS.redis.host),
      port: redis.port ?? TASK_DEFAULTS.redis.port,
      ...(redis.password ? { password: redis.password } : {}),
      db: redis.db ?? 0,
    };
  }

  private ensureInitialized(): void {
    if (!this.queue) {
      throw TaskError.create(
        "BACKEND_NOT_INITIALIZED",
        "[BullMQ] Backend not initialized. Call initialize() first.",
      );
    }
  }

  private getQueue(): Queue {
    this.ensureInitialized();

    if (!this.queue) {
      throw TaskError.create(
        "BACKEND_NOT_INITIALIZED",
        "[BullMQ] Queue is unavailable after initialization.",
      );
    }

    return this.queue;
  }
}
