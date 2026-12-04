/**
 * Operator admin endpoints, `/api/dashboard/admin/*`. Every route answers 403 `DASHBOARD_FORBIDDEN` to a
 * person who is not listed as an operator, so pages test `isForbidden` before treating a failure as an
 * error. Shapes are the `// ── Operator admin ──` block of the server's `types/dashboard.ts`.
 */
import type {
  DashboardAdminBudgetInput,
  DashboardAdminTelemetryPage,
  DashboardAdminTotals,
  DashboardAdminUser,
  DashboardAdminUserDetail,
  DashboardBudgetStatus,
  DashboardPage,
  DashboardPageQuery,
  DashboardSttEventRecord,
} from "@nl-types";
import { api, ApiError, pageQuery } from "./client";

const BASE = "/api/dashboard/admin";
const user = (id: string): string => `${BASE}/users/${encodeURIComponent(id)}`;

export type AdminStatusResult = { id: string; disabled: boolean; revokedApps: number };

export const admin = {
  totals: () => api<DashboardAdminTotals>(`${BASE}/totals`),
  /** One page of users, most recently active first; `q` matches email and name on the server. */
  users: (page: DashboardPageQuery & { q?: string } = {}) =>
    api<DashboardPage<DashboardAdminUser>>(
      `${BASE}/users${pageQuery({ limit: page.limit, cursor: page.cursor, q: page.q })}`,
    ),
  user: (id: string) => api<DashboardAdminUserDetail>(user(id)),
  /** One page of the user's app events, newest first. */
  events: (id: string, page: DashboardPageQuery & { type?: string } = {}) =>
    api<DashboardPage<DashboardSttEventRecord>>(
      `${user(id)}/events${pageQuery({ limit: page.limit, cursor: page.cursor, type: page.type })}`,
    ),
  /** Raw telemetry rows; the dashboard shows aggregates instead and links to OpenObserve for these. */
  telemetry: (id: string, hours = 24, page: DashboardPageQuery = {}) =>
    api<DashboardAdminTelemetryPage>(
      `${user(id)}/telemetry${pageQuery({ hours, limit: page.limit, cursor: page.cursor })}`,
    ),
  setBudget: (id: string, input: DashboardAdminBudgetInput) =>
    api<DashboardBudgetStatus>(`${user(id)}/budget`, { method: "PUT", body: input }),
  /** Disabling also revokes every app grant of the user; an operator cannot disable themself (400). */
  setDisabled: (id: string, disabled: boolean) =>
    api<AdminStatusResult>(`${user(id)}/status`, { method: "PUT", body: { disabled } }),
  /** One grant by id, or every grant of the user when `grantId` is omitted. */
  revokeApps: (id: string, grantId?: string) =>
    api<{ revoked: number }>(`${user(id)}/apps/revoke`, {
      method: "POST",
      body: grantId ? { id: grantId } : {},
    }),
};

/** True when the caller is signed in but is not an operator. */
export function isForbidden(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.status === 403 || error.code === "DASHBOARD_FORBIDDEN")
  );
}
