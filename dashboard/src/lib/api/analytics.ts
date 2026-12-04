/**
 * Operator analytics, `/api/dashboard/admin/analytics/*`: aggregates the server computes over its
 * telemetry store (OpenObserve), usage ledger and STT evaluations. Never raw rows — those stay in
 * OpenObserve and Langfuse, and every figure carries `links` there. Every route answers 403
 * `DASHBOARD_FORBIDDEN` to a non-operator (test with `isForbidden` from `./admin`). Shapes are the
 * `// ── Analytics ──` block of the server's `types/dashboard.ts`.
 */
import type {
  DashboardAnalyticsErrorGroup,
  DashboardAnalyticsErrors,
  DashboardAnalyticsEvalCall,
  DashboardAnalyticsOverview,
  DashboardAnalyticsPage,
  DashboardAnalyticsQuality,
  DashboardAnalyticsRange,
  DashboardAnalyticsTopUser,
  DashboardAnalyticsUsage,
  DashboardAnalyticsUserActivity,
  DashboardAnalyticsVoice,
  DashboardAnalyticsPageQuery,
} from "@nl-types";
import { api, pageQuery } from "./client";

const BASE = "/api/dashboard/admin/analytics";

export const ANALYTICS_RANGES: ReadonlyArray<{ id: DashboardAnalyticsRange; label: string }> = [
  { id: "24h", label: "24 hours" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
];

const at = (
  path: string,
  range: DashboardAnalyticsRange,
  page: DashboardAnalyticsPageQuery = {},
): string =>
  `${BASE}${path}${pageQuery({ range, limit: page.limit, cursor: page.cursor, sort: page.sort, order: page.order })}`;

export const analytics = {
  overview: (range: DashboardAnalyticsRange, signal?: AbortSignal) =>
    api<DashboardAnalyticsOverview>(at("/overview", range), { signal }),
  usage: (range: DashboardAnalyticsRange, signal?: AbortSignal) =>
    api<DashboardAnalyticsUsage>(at("/usage", range), { signal }),
  voice: (range: DashboardAnalyticsRange, signal?: AbortSignal) =>
    api<DashboardAnalyticsVoice>(at("/voice", range), { signal }),
  quality: (range: DashboardAnalyticsRange, signal?: AbortSignal) =>
    api<DashboardAnalyticsQuality>(at("/quality", range), { signal }),
  errors: (range: DashboardAnalyticsRange, signal?: AbortSignal) =>
    api<DashboardAnalyticsErrors>(at("/errors", range), { signal }),
  /** The most active people, a page at a time. */
  topUsers: (range: DashboardAnalyticsRange, page: DashboardAnalyticsPageQuery = {}) =>
    api<DashboardAnalyticsPage<DashboardAnalyticsTopUser>>(at("/users", range, page)),
  /** Evaluated STT calls, worst disagreement first; no transcript text. */
  evalCalls: (range: DashboardAnalyticsRange, page: DashboardAnalyticsPageQuery = {}) =>
    api<DashboardAnalyticsPage<DashboardAnalyticsEvalCall>>(at("/quality/calls", range, page)),
  /** Error groups, most frequent first. */
  errorGroups: (range: DashboardAnalyticsRange, page: DashboardAnalyticsPageQuery = {}) =>
    api<DashboardAnalyticsPage<DashboardAnalyticsErrorGroup>>(at("/errors/groups", range, page)),
  /** One person's activity, aggregated. */
  user: (id: string, range: DashboardAnalyticsRange, signal?: AbortSignal) =>
    api<DashboardAnalyticsUserActivity>(at(`/users/${encodeURIComponent(id)}`, range), { signal }),
};
