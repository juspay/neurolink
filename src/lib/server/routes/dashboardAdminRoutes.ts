/**
 * The operator's admin views, `/api/dashboard/admin/*`. Every route answers
 * 403 `DASHBOARD_FORBIDDEN` unless the caller is a person listed in
 * `NEUROLINK_DASHBOARD_OPERATORS` (the shared server key is not a person and
 * is refused too); the authentication middleware has already answered 401
 * for a caller with no credential.
 *
 *   GET  admin/totals                     users, activity, dictations, events by type, errors
 *   GET  admin/users                      every user: activity, apps, usage windows, budget (paginated)
 *   GET  admin/users/:id                  one user, plus usage by provider, recent events, traces
 *   GET  admin/users/:id/events           the user's app events (paginated)
 *   GET  admin/users/:id/telemetry        the user's recent records in the telemetry store (paginated)
 *   PUT  admin/users/:id/budget           { mode: "default" | "none" | "limit", dailyUsd? }
 *   PUT  admin/users/:id/status           { disabled: boolean } (disabling revokes every app grant)
 *   POST admin/users/:id/apps/revoke      { id? }: one app grant, or all of them
 *
 * Telemetry is read server-side from the OTLP target's search API (an
 * OpenObserve organisation base such as `http://127.0.0.1:5080/api/default`,
 * `POST <base>/_search`, see dashboard/openObserve.ts), with the server's own
 * credentials; the browser never sees them. OpenObserve flattens `enduser.id`
 * to the column `enduser_id`. The dashboard shows aggregates of it
 * (admin/analytics/*) and links into OpenObserve for the raw records.
 */

import type {
  DashboardAdminBudgetInput,
  DashboardAdminTelemetryPage,
  DashboardAdminTelemetryRecord,
  DashboardAdminTotals,
  DashboardAdminUsageWindow,
  DashboardAdminUser,
  DashboardAdminUserDetail,
  DashboardAppGrant,
  DashboardPage,
  DashboardSttEventRecord,
  DashboardUsageByProvider,
  DashboardUser,
  DashboardUserBudgetOverride,
  DashboardUserRecord,
  ErrorResponse,
  RouteGroup,
  ServerContext,
  ServerDashboardRuntime,
} from "../../types/index.js";
import { listUserTraces } from "../dashboard/traces.js";
import { utcDay } from "../dashboard/store/repositories.js";
import { DashboardOpenObserve, sqlLiteral } from "../dashboard/openObserve.js";
import {
  decodeCursor,
  encodeCursor,
  paginate,
  parsePageLimit,
} from "../dashboard/pagination.js";
import { logger } from "../../utils/logger.js";
import {
  dashboardError,
  isErrorResult,
  sessionUser,
} from "./dashboardRoutes.js";

const DAY_S = 24 * 60 * 60;
/** Records a telemetry walk may page through before it must narrow its window. */
const MAX_TELEMETRY_DEPTH = 5000;
const MAX_TELEMETRY_STREAMS = 8;
const DEFAULT_TELEMETRY_LIMIT = 50;
const MAX_TELEMETRY_LIMIT = 200;
const STREAM_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** Stream-row fields that are the record itself rather than an attribute. */
const TELEMETRY_CORE_FIELDS = new Set([
  "_timestamp",
  "body",
  "severity",
  "severity_text",
]);

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function windowOf(
  totals: Map<string, { requests: number; costUsd: number }>,
  userId: string,
): DashboardAdminUsageWindow {
  const entry = totals.get(userId);
  return {
    requests: entry?.requests ?? 0,
    costUsd: roundUsd(entry?.costUsd ?? 0),
  };
}

function latest(...values: Array<string | undefined>): string {
  return values
    .filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    )
    .reduce((a, b) => (a > b ? a : b), "");
}

/** A raw telemetry row as the admin page's record: core fields, then scalar attributes (long text cut). */
function telemetryRecordOf(
  stream: string,
  hit: Record<string, unknown>,
): DashboardAdminTelemetryRecord {
  const attributes: DashboardAdminTelemetryRecord["attributes"] = {};
  for (const [key, value] of Object.entries(hit)) {
    if (
      !TELEMETRY_CORE_FIELDS.has(key) &&
      (typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean" ||
        value === null)
    ) {
      attributes[key] =
        typeof value === "string" ? value.slice(0, 2000) : value;
    }
  }
  const micros = Number(hit._timestamp);
  const severity = hit.severity_text ?? hit.severity;
  return {
    stream,
    timestamp: Number.isFinite(micros)
      ? new Date(Math.floor(micros / 1000)).toISOString()
      : new Date(0).toISOString(),
    ...(typeof severity === "string" ? { severity } : {}),
    ...(typeof hit.body === "string" ? { body: hit.body.slice(0, 4000) } : {}),
    attributes,
  };
}

function badCursor(ctx: ServerContext): ErrorResponse {
  return dashboardError(
    ctx,
    "DASHBOARD_VALIDATION",
    "cursor is not one this server issued; start again without it.",
  );
}

/**
 * The signed-in person when they are an operator; else the 401 (no person:
 * the shared API key is not one) or the 403 `DASHBOARD_FORBIDDEN`.
 */
export function requireDashboardOperator(
  ctx: ServerContext,
): DashboardUser | ErrorResponse {
  const user = sessionUser(ctx);
  if (isErrorResult(user)) {
    return user;
  }
  if (!user.operator) {
    return dashboardError(
      ctx,
      "DASHBOARD_FORBIDDEN",
      "Only an operator of this server (NEUROLINK_DASHBOARD_OPERATORS) may use the admin views.",
    );
  }
  return user;
}

export function createDashboardAdminRoutes(
  basePath: string,
  deps: ServerDashboardRuntime,
): RouteGroup {
  const base = basePath.replace(/\/+$/, "");
  const admin = `${base}/dashboard/admin`;
  const { store, budget, appAuth, sessions } = deps;
  const telemetry = DashboardOpenObserve.fromEnv(deps.config.publicUrl);

  const operatorOf = requireDashboardOperator;

  async function describeUsers(
    records: DashboardUserRecord[],
  ): Promise<DashboardAdminUser[]> {
    const [today, week, month, lastDays, families] = await Promise.all([
      store.usage.windowTotals(1),
      store.usage.windowTotals(7),
      store.usage.windowTotals(30),
      store.usage.lastActiveDays(),
      store.appAuth.activeFamilies(),
    ]);
    const grantsByUser = new Map<string, DashboardAppGrant[]>();
    for (const family of families) {
      const list = grantsByUser.get(family.user_id) ?? [];
      list.push(appAuth.toGrant(family));
      grantsByUser.set(family.user_id, list);
    }
    return Promise.all(
      records.map(async (record) => {
        const apps = grantsByUser.get(record.id) ?? [];
        const lastDay = lastDays.get(record.id);
        return {
          id: record.id,
          email: record.email,
          name: record.name,
          firstSeen: record.firstSeen,
          lastActive: latest(
            record.lastSeen,
            lastDay ? `${lastDay}T00:00:00.000Z` : undefined,
            ...apps.map((app) => app.lastUsedAt),
          ),
          signInMethods: apps.length > 0 ? ["web", "app"] : ["web"],
          operator: sessions.isOperator(record.email),
          disabled: record.disabled,
          apps,
          usage: {
            today: windowOf(today, record.id),
            last7d: windowOf(week, record.id),
            last30d: windowOf(month, record.id),
          },
          budget: await budget.status(record.id),
          ...(record.budget ? { budgetOverride: record.budget } : {}),
        };
      }),
    );
  }

  /** `{ items, nextCursor }`, most recently active first; `?q=` matches email and name. */
  async function handleUsers(ctx: ServerContext): Promise<unknown> {
    const operator = operatorOf(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    const cursor = decodeCursor(ctx.query.cursor);
    if (cursor === null) {
      return badCursor(ctx);
    }
    const search = (ctx.query.q ?? "").trim().toLowerCase();
    const records = (await store.users.list()).filter(
      (record) =>
        search === "" ||
        record.email.toLowerCase().includes(search) ||
        record.name.toLowerCase().includes(search),
    );
    const page: DashboardPage<DashboardAdminUser> = paginate(
      await describeUsers(records),
      (user) => [user.lastActive, user.id],
      ["desc", "asc"],
      parsePageLimit(ctx.query.limit),
      cursor,
    );
    return page;
  }

  /** `GET admin/users/:id/events`: the user's app events, newest first, a page at a time. */
  async function handleUserEvents(ctx: ServerContext): Promise<unknown> {
    const record = await targetUser(ctx);
    if (isErrorResult(record)) {
      return record;
    }
    const cursor = decodeCursor(ctx.query.cursor);
    if (
      cursor === null ||
      (cursor !== undefined &&
        (cursor.length !== 3 ||
          typeof cursor[0] !== "number" ||
          typeof cursor[1] !== "string" ||
          typeof cursor[2] !== "string"))
    ) {
      return badCursor(ctx);
    }
    const limit = parsePageLimit(ctx.query.limit);
    const fetched = await store.appEvents.query({
      userId: record.id,
      ...(ctx.query.type ? { type: ctx.query.type } : {}),
      ...(cursor
        ? {
            after: {
              ts: Number(cursor[0]),
              ownerId: String(cursor[1]),
              eventId: String(cursor[2]),
            },
          }
        : {}),
      limit: limit + 1,
    });
    const items = fetched.slice(0, limit);
    const last = items[items.length - 1];
    const page: DashboardPage<DashboardSttEventRecord> = {
      items,
      ...(fetched.length > limit && last
        ? { nextCursor: encodeCursor([last.ts, last.user_id, last.id]) }
        : {}),
    };
    return page;
  }

  async function targetUser(
    ctx: ServerContext,
  ): Promise<DashboardUserRecord | ErrorResponse> {
    const operator = operatorOf(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    const record = await store.users.get(ctx.params.id ?? "");
    return (
      record ??
      dashboardError(ctx, "DASHBOARD_NOT_FOUND", "No such user on this server.")
    );
  }

  async function handleUser(ctx: ServerContext): Promise<unknown> {
    const record = await targetUser(ctx);
    if (isErrorResult(record)) {
      return record;
    }
    const [described] = await describeUsers([record]);
    const rows = await store.usage.rows(record.id, 30);
    const byProvider = new Map<string, DashboardUsageByProvider>();
    for (const row of rows) {
      const key = `${row.provider}\u0000${row.model}\u0000${row.ownKey ? 1 : 0}`;
      const entry = byProvider.get(key) ?? {
        provider: row.provider,
        model: row.model,
        requests: 0,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        ownKey: row.ownKey,
      };
      entry.requests += row.requests;
      entry.tokensIn += row.tokensIn;
      entry.tokensOut += row.tokensOut;
      entry.costUsd = roundUsd(entry.costUsd + row.costUsd);
      byProvider.set(key, entry);
    }
    const detail: DashboardAdminUserDetail = {
      ...described,
      usageByProvider: [...byProvider.values()].sort(
        (a, b) => b.costUsd - a.costUsd || b.requests - a.requests,
      ),
      events: await store.appEvents.query({ userId: record.id, limit: 50 }),
      traces: listUserTraces(ctx.neurolink.getTraces(), record.id, {
        limit: 20,
      }).traces,
    };
    return detail;
  }

  async function handleBudget(ctx: ServerContext): Promise<unknown> {
    const record = await targetUser(ctx);
    if (isErrorResult(record)) {
      return record;
    }
    const body = (ctx.body ?? {}) as Partial<DashboardAdminBudgetInput> & {
      dailyUsd?: unknown;
    };
    let override: DashboardUserBudgetOverride | undefined;
    if (body.mode === "default") {
      override = undefined;
    } else if (body.mode === "none") {
      override = { mode: "none" };
    } else if (
      body.mode === "limit" &&
      typeof body.dailyUsd === "number" &&
      Number.isFinite(body.dailyUsd) &&
      body.dailyUsd >= 0 &&
      body.dailyUsd <= 100_000
    ) {
      override = { mode: "limit", dailyUsd: body.dailyUsd };
    } else {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        'Send { mode: "default" }, { mode: "none" } or { mode: "limit", dailyUsd: <0 to 100000> }.',
      );
    }
    await store.users.setBudget(record.id, override);
    return budget.status(record.id);
  }

  async function handleStatus(ctx: ServerContext): Promise<unknown> {
    const record = await targetUser(ctx);
    if (isErrorResult(record)) {
      return record;
    }
    const body = (ctx.body ?? {}) as { disabled?: unknown };
    if (typeof body.disabled !== "boolean") {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "Send { disabled: true | false }.",
      );
    }
    if (body.disabled && ctx.user?.id === record.id) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "An operator cannot disable their own account.",
      );
    }
    await store.users.setDisabled(record.id, body.disabled);
    const revokedApps = body.disabled
      ? await store.appAuth.revokeAllForUser(record.id, "user_disabled")
      : 0;
    logger.info("[Dashboard] an operator changed a user's status", {
      requestId: ctx.requestId,
      disabled: body.disabled,
    });
    return { id: record.id, disabled: body.disabled, revokedApps };
  }

  async function handleRevokeApps(ctx: ServerContext): Promise<unknown> {
    const record = await targetUser(ctx);
    if (isErrorResult(record)) {
      return record;
    }
    const body = (ctx.body ?? {}) as { id?: unknown };
    if (typeof body.id === "string" && body.id.length > 0) {
      return {
        revoked: (await appAuth.revoke({ userId: record.id, grantId: body.id }))
          ? 1
          : 0,
      };
    }
    return {
      revoked: await store.appAuth.revokeAllForUser(
        record.id,
        "operator_revoked",
      ),
    };
  }

  async function handleTotals(ctx: ServerContext): Promise<unknown> {
    const operator = operatorOf(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    const [
      users,
      today,
      week,
      lastDays,
      eventsByType,
      families,
      dictationsToday,
      dictations7d,
    ] = await Promise.all([
      store.users.list(),
      store.usage.windowTotals(1),
      store.usage.windowTotals(7),
      store.usage.lastActiveDays(),
      store.appEvents.countByType(Date.now() / 1000 - 7 * DAY_S),
      store.appAuth.activeFamilies(),
      store.usage.requestsWithProviderPrefix("stt:", 1),
      store.usage.requestsWithProviderPrefix("stt:", 7),
    ]);
    const todayDay = utcDay();
    const weekAgo = utcDay(new Date(Date.now() - 6 * DAY_S * 1000));
    const activeOn = (since: string): number =>
      users.filter((user) => {
        const lastDay = lastDays.get(user.id);
        const seenDay = user.lastSeen.slice(0, 10);
        const appDay = families
          .filter((family) => family.user_id === user.id)
          .map((family) => family.last_used_at.slice(0, 10))
          .reduce((a, b) => (a > b ? a : b), "");
        return latest(lastDay, seenDay, appDay) >= since;
      }).length;
    const sum = (map: Map<string, { requests: number; costUsd: number }>) =>
      [...map.values()].reduce(
        (acc, entry) => ({
          requests: acc.requests + entry.requests,
          costUsd: acc.costUsd + entry.costUsd,
        }),
        { requests: 0, costUsd: 0 },
      );
    const todayTotals = sum(today);
    const weekTotals = sum(week);
    const totals: DashboardAdminTotals = {
      users: users.length,
      disabledUsers: users.filter((user) => user.disabled).length,
      activeToday: activeOn(todayDay),
      active7d: activeOn(weekAgo),
      dictations: { today: dictationsToday, last7d: dictations7d },
      requests: { today: todayTotals.requests, last7d: weekTotals.requests },
      costUsd: {
        today: roundUsd(todayTotals.costUsd),
        last7d: roundUsd(weekTotals.costUsd),
      },
      eventsByType,
      errors7d: Object.entries(eventsByType)
        .filter(([type]) => /error|fail/i.test(type))
        .reduce((acc, [, count]) => acc + count, 0),
      activeAppTokens: families.length,
    };
    return totals;
  }

  /**
   * `GET admin/users/:id/telemetry`: the user's raw records, newest first, a
   * page at a time. The cursor pins the first page's end time and counts the
   * records already returned, so records arriving meanwhile do not shift it.
   */
  async function handleTelemetry(ctx: ServerContext): Promise<unknown> {
    const record = await targetUser(ctx);
    if (isErrorResult(record)) {
      return record;
    }
    if (!telemetry) {
      const empty: DashboardAdminTelemetryPage = {
        configured: false,
        records: [],
        failedStreams: [],
      };
      return empty;
    }
    const cursor = decodeCursor(ctx.query.cursor);
    if (
      cursor === null ||
      (cursor !== undefined &&
        (cursor.length !== 2 ||
          typeof cursor[0] !== "number" ||
          typeof cursor[1] !== "number" ||
          cursor[1] < 0 ||
          cursor[1] > MAX_TELEMETRY_DEPTH))
    ) {
      return badCursor(ctx);
    }
    const hours = Math.min(24 * 30, Math.max(1, Number(ctx.query.hours) || 24));
    const limit = parsePageLimit(
      ctx.query.limit,
      DEFAULT_TELEMETRY_LIMIT,
      MAX_TELEMETRY_LIMIT,
    );
    const endMs = cursor ? Number(cursor[0]) : Date.now();
    const offset = cursor ? Number(cursor[1]) : 0;
    const startMs = endMs - hours * 3600 * 1000;
    let streams: string[];
    if (ctx.query.stream) {
      streams = [ctx.query.stream];
    } else {
      try {
        streams = (await telemetry.logStreams()).slice(
          0,
          MAX_TELEMETRY_STREAMS,
        );
      } catch {
        streams = [];
      }
    }
    const literal = sqlLiteral(record.id);
    const records: DashboardAdminTelemetryRecord[] = [];
    const failedStreams: string[] = [];
    for (const stream of streams) {
      if (!literal || !STREAM_NAME_PATTERN.test(stream)) {
        continue;
      }
      try {
        const rows = await telemetry.searchRows(
          `SELECT * FROM "${stream}" WHERE enduser_id = ${literal} ORDER BY _timestamp DESC`,
          "logs",
          startMs,
          endMs,
          0,
          offset + limit + 1,
        );
        if (rows !== "not_applicable") {
          records.push(...rows.map((hit) => telemetryRecordOf(stream, hit)));
        }
      } catch {
        failedStreams.push(stream);
      }
    }
    records.sort((a, b) =>
      a.timestamp < b.timestamp
        ? 1
        : a.timestamp > b.timestamp
          ? -1
          : a.stream < b.stream
            ? -1
            : a.stream > b.stream
              ? 1
              : 0,
    );
    const pageRecords = records.slice(offset, offset + limit);
    const response: DashboardAdminTelemetryPage = {
      configured: true,
      records: pageRecords,
      failedStreams,
      ...(records.length > offset + limit &&
      offset + limit <= MAX_TELEMETRY_DEPTH
        ? { nextCursor: encodeCursor([endMs, offset + limit]) }
        : {}),
    };
    return response;
  }

  return {
    prefix: base,
    routes: [
      {
        method: "GET",
        path: `${admin}/totals`,
        handler: handleTotals,
        description:
          "Operators: users, activity, dictations, app events by type and errors",
        tags: ["dashboard", "admin"],
      },
      {
        method: "GET",
        path: `${admin}/users`,
        handler: handleUsers,
        description:
          "Operators: every user with activity, apps, usage and budget, a page at a time: { items, nextCursor } (?limit=50&cursor=&q=)",
        tags: ["dashboard", "admin"],
      },
      {
        method: "GET",
        path: `${admin}/users/:id`,
        handler: handleUser,
        description:
          "Operators: one user with usage by provider, recent app events and traces",
        tags: ["dashboard", "admin"],
      },
      {
        method: "GET",
        path: `${admin}/users/:id/telemetry`,
        handler: handleTelemetry,
        description:
          "Operators: the user's recent records in the telemetry store, newest first (?hours=24&limit=50&stream=&cursor=)",
        tags: ["dashboard", "admin"],
      },
      {
        method: "GET",
        path: `${admin}/users/:id/events`,
        handler: handleUserEvents,
        description:
          "Operators: the user's app events, newest first, a page at a time: { items, nextCursor } (?limit=50&cursor=&type=)",
        tags: ["dashboard", "admin"],
      },
      {
        method: "PUT",
        path: `${admin}/users/:id/budget`,
        handler: handleBudget,
        description:
          'Operators: the user\'s daily budget, { mode: "default" | "none" | "limit", dailyUsd? }',
        tags: ["dashboard", "admin"],
      },
      {
        method: "PUT",
        path: `${admin}/users/:id/status`,
        handler: handleStatus,
        description:
          "Operators: disable or enable a user, { disabled }; disabling revokes their app grants",
        tags: ["dashboard", "admin"],
      },
      {
        method: "POST",
        path: `${admin}/users/:id/apps/revoke`,
        handler: handleRevokeApps,
        description:
          "Operators: revoke one of the user's app grants ({ id }) or all of them",
        tags: ["dashboard", "admin"],
      },
    ],
  };
}
