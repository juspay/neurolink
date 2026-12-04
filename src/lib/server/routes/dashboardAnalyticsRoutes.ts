/**
 * The operator's analytics, `/api/dashboard/admin/analytics/*`: aggregates
 * only (see dashboard/analytics.ts for which figure comes from where). Every
 * route answers 403 `DASHBOARD_FORBIDDEN` to anyone who is not an operator;
 * the authentication middleware has already answered 401 to a caller with no
 * credential. Each answer is cached for 60 s per (endpoint, range).
 *
 *   GET overview              users, active users, apps, requests, dictations, errors, cost
 *   GET usage                 series, surfaces, providers and models, apps, OS
 *   GET users                 top users, paginated (?limit=&cursor=)
 *   GET users/:id             one person's activity, aggregated
 *   GET voice                 dictations, audio, latency, engines, languages, outcomes
 *   GET quality               STT evaluation: disagreement, shadow-missing, engine pairs
 *   GET quality/calls         evaluated calls, worst first, paginated
 *   GET errors                error totals and series
 *   GET errors/groups         error groups, most frequent first, paginated
 *
 * All take `?range=24h|7d|30d` (default 7d). A store that cannot be reached
 * makes a partial answer with `unavailable: [...]`, never a 500.
 */

import type {
  DashboardAnalyticsPage,
  DashboardAnalyticsRange,
  DashboardPageKey,
  DashboardUser,
  ErrorResponse,
  RouteGroup,
  ServerContext,
  ServerDashboardRuntime,
  ServerSTTEvalReaderSlot,
} from "../../types/index.js";
import {
  DashboardAnalytics,
  parseAnalyticsRange,
} from "../dashboard/analytics.js";
import { DashboardOpenObserve } from "../dashboard/openObserve.js";
import {
  decodeCursor,
  paginate,
  parsePageLimit,
} from "../dashboard/pagination.js";
import { DashboardEvalTraces } from "../dashboard/evalTraces.js";
import {
  dashboardError,
  isErrorResult,
  sessionUser,
} from "./dashboardRoutes.js";

/** A version as text that sorts numerically: `0.2.10` after `0.2.9`; `""` for none. */
function versionKey(version: string | null): string {
  return (version ?? "")
    .split(/[.-]/)
    .map((part) => (/^\d+$/.test(part) ? part.padStart(6, "0") : part))
    .join(".");
}

function pageOf<T>(
  ctx: ServerContext,
  items: readonly T[],
  keyOf: (item: T) => DashboardPageKey,
  directions: ReadonlyArray<"asc" | "desc">,
): { items: T[]; nextCursor?: string } | ErrorResponse {
  const cursor = decodeCursor(ctx.query.cursor);
  if (cursor === null) {
    return dashboardError(
      ctx,
      "DASHBOARD_VALIDATION",
      "cursor is not one this server issued; start again without it.",
    );
  }
  return paginate(
    items,
    keyOf,
    directions,
    parsePageLimit(ctx.query.limit),
    cursor,
  );
}

/**
 * A page of `items` in the order the caller asked for: `?sort=` one of
 * `columns` (default `defaultSort`), `?order=asc|desc` (default
 * `defaultOrder`), ties broken by `idOf` ascending so every walk is exact.
 * A missing number sorts as the lowest (`-1`); text columns give `""`.
 */
function sortedPageOf<T>(
  ctx: ServerContext,
  items: readonly T[],
  /** Numbers may be null (missing); text columns must give a string. */
  columns: Record<string, (item: T) => string | number | null>,
  defaultSort: string,
  defaultOrder: "asc" | "desc",
  idOf: (item: T) => string,
): { items: T[]; nextCursor?: string } | ErrorResponse {
  const sort = ctx.query.sort?.trim() || defaultSort;
  const value = Object.hasOwn(columns, sort) ? columns[sort] : undefined;
  if (!value) {
    return dashboardError(
      ctx,
      "DASHBOARD_VALIDATION",
      `sort must be one of ${Object.keys(columns).join(", ")}.`,
    );
  }
  const raw = ctx.query.order?.trim();
  if (raw !== undefined && raw !== "" && raw !== "asc" && raw !== "desc") {
    return dashboardError(
      ctx,
      "DASHBOARD_VALIDATION",
      "order must be asc or desc.",
    );
  }
  const order: "asc" | "desc" =
    raw === "asc" || raw === "desc" ? raw : defaultOrder;
  return pageOf(
    ctx,
    items,
    (item) => {
      const v = value(item);
      return [v === null ? -1 : v, idOf(item)];
    },
    [order, "asc"],
  );
}

export function createDashboardAnalyticsRoutes(
  basePath: string,
  deps: ServerDashboardRuntime,
  evals: ServerSTTEvalReaderSlot = {},
  sources: {
    openObserve?: DashboardOpenObserve | null;
    evalTraces?: DashboardEvalTraces | null;
  } = {},
): RouteGroup {
  const base = basePath.replace(/\/+$/, "");
  const root = `${base}/dashboard/admin/analytics`;
  const openObserve =
    sources.openObserve === null
      ? undefined
      : (sources.openObserve ??
        DashboardOpenObserve.fromEnv(deps.config.publicUrl));
  const evalTraces =
    sources.evalTraces === null
      ? undefined
      : (sources.evalTraces ?? DashboardEvalTraces.fromEnv());
  const analytics = new DashboardAnalytics({
    store: deps.store,
    ...(openObserve ? { openObserve } : {}),
    evals,
    ...(evalTraces ? { evalTraces } : {}),
    isOperator: (email) => deps.sessions.isOperator(email),
  });

  function operatorOf(ctx: ServerContext): DashboardUser | ErrorResponse {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    if (!user.operator) {
      return dashboardError(
        ctx,
        "DASHBOARD_FORBIDDEN",
        "Only an operator of this server (NEUROLINK_DASHBOARD_OPERATORS) may read the analytics.",
      );
    }
    return user;
  }

  /** The operator check and `?range=`, or the error to answer with. */
  function rangeOf(
    ctx: ServerContext,
  ): DashboardAnalyticsRange | ErrorResponse {
    const operator = operatorOf(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    const range = parseAnalyticsRange(ctx.query.range);
    return (
      range ??
      dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "range must be one of 24h, 7d, 30d.",
      )
    );
  }

  const simple =
    (
      name: string,
      compute: (range: DashboardAnalyticsRange) => Promise<unknown>,
    ) =>
    async (ctx: ServerContext): Promise<unknown> => {
      const range = rangeOf(ctx);
      if (isErrorResult(range)) {
        return range;
      }
      return analytics.cached(`${name}:${range}`, () => compute(range));
    };

  async function handleTopUsers(ctx: ServerContext): Promise<unknown> {
    const range = rangeOf(ctx);
    if (isErrorResult(range)) {
      return range;
    }
    const { users, meta } = await analytics.cached(`users:${range}`, () =>
      analytics.topUsers(range),
    );
    const page = sortedPageOf(
      ctx,
      users,
      {
        activity: (user) => user.requests + user.dictations,
        name: (user) => (user.name || user.email).toLowerCase(),
        requests: (user) => user.requests,
        dictations: (user) => user.dictations,
        audio: (user) => user.audioMinutes,
        cost: (user) => user.costUsd,
        errors: (user) => user.errors,
        lastActive: (user) => user.lastActive ?? "",
        version: (user) => versionKey(user.appVersion),
      },
      "activity",
      "desc",
      (user) => user.userId,
    );
    if (isErrorResult(page)) {
      return page;
    }
    const answer: DashboardAnalyticsPage<(typeof users)[number]> = {
      ...meta,
      ...page,
    };
    return answer;
  }

  async function handleUser(ctx: ServerContext): Promise<unknown> {
    const range = rangeOf(ctx);
    if (isErrorResult(range)) {
      return range;
    }
    const id = ctx.params.id ?? "";
    const record = await deps.store.users.get(id).catch(() => null);
    if (!record) {
      return dashboardError(
        ctx,
        "DASHBOARD_NOT_FOUND",
        "No such user on this server.",
      );
    }
    return analytics.cached(`user:${id}:${range}`, () =>
      analytics.userActivity(id, range),
    );
  }

  async function handleEvalCalls(ctx: ServerContext): Promise<unknown> {
    const range = rangeOf(ctx);
    if (isErrorResult(range)) {
      return range;
    }
    const { calls, meta } = await analytics.cached(
      `quality-calls:${range}`,
      () => analytics.evalCallList(range),
    );
    const page = sortedPageOf(
      ctx,
      calls,
      {
        disagreement: (call) => call.disagreement,
        phonetic: (call) => call.phoneticDisagreement,
        language: (call) => call.language ?? "",
        engines: (call) => `${call.primary} → ${call.shadow}`.toLowerCase(),
        updated: (call) => call.updatedAt,
      },
      "disagreement",
      "desc",
      (call) => call.callId,
    );
    if (isErrorResult(page)) {
      return page;
    }
    const answer: DashboardAnalyticsPage<(typeof calls)[number]> = {
      ...meta,
      ...page,
    };
    return answer;
  }

  async function handleErrorGroups(ctx: ServerContext): Promise<unknown> {
    const range = rangeOf(ctx);
    if (isErrorResult(range)) {
      return range;
    }
    const { groups, meta } = await analytics.cached(
      `error-groups:${range}`,
      () => analytics.errorGroupList(range),
    );
    const page = sortedPageOf(
      ctx,
      groups,
      {
        count: (group) => group.count,
        users: (group) => group.affectedUsers,
        lastSeen: (group) => group.lastSeen ?? "",
        firstSeen: (group) => group.firstSeen ?? "",
        title: (group) => group.title.toLowerCase(),
        kind: (group) => group.kind,
      },
      "count",
      "desc",
      (group) => group.id,
    );
    if (isErrorResult(page)) {
      return page;
    }
    const answer: DashboardAnalyticsPage<(typeof groups)[number]> = {
      ...meta,
      ...page,
    };
    return answer;
  }

  const route = (
    path: string,
    handler: (ctx: ServerContext) => Promise<unknown>,
    description: string,
  ) => ({
    method: "GET" as const,
    path: `${root}${path}`,
    handler,
    description: `Operators: ${description} (?range=24h|7d|30d)`,
    tags: ["dashboard", "admin", "analytics"],
  });

  return {
    prefix: base,
    routes: [
      route(
        "/overview",
        simple("overview", (range) => analytics.overview(range)),
        "users, active users, apps, requests, dictations, errors and cost, with the previous period",
      ),
      route(
        "/usage",
        simple("usage", (range) => analytics.usage(range)),
        "request, dictation and active-user series; surfaces, providers, apps and OS",
      ),
      route(
        "/users",
        handleTopUsers,
        "the most active people, paginated (&limit=&cursor=)",
      ),
      route("/users/:id", handleUser, "one person's activity, aggregated"),
      route(
        "/voice",
        simple("voice", (range) => analytics.voice(range)),
        "dictations, audio minutes, latency, engines, languages and outcomes",
      ),
      route(
        "/quality",
        simple("quality", (range) => analytics.quality(range)),
        "STT evaluation: disagreement distribution, engine pairs, languages, shadow-missing rate",
      ),
      route(
        "/quality/calls",
        handleEvalCalls,
        "evaluated calls, worst first, paginated; no transcript text",
      ),
      route(
        "/errors",
        simple("errors", (range) => analytics.errors(range)),
        "error totals and series by kind",
      ),
      route(
        "/errors/groups",
        handleErrorGroups,
        "error groups, most frequent first, paginated",
      ),
    ],
  };
}
