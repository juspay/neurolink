/**
 * The operators' control panel for the voice server, `/api/dashboard/admin/server/*`. Every route answers
 * 403 `DASHBOARD_FORBIDDEN` to a person who is not an operator (test with `isForbidden` from `./admin`).
 * Shapes are the `// ── Voice server settings ──` block of the server's `types/dashboard.ts`.
 */
import type {
  DashboardPage,
  DashboardPageQuery,
  DashboardServerRestartResult,
  DashboardServerRewriteTestInput,
  DashboardServerRewriteTestResult,
  DashboardServerSettingAuditEntry,
  DashboardServerSettingInput,
  DashboardServerSettings,
  DashboardServerStatus,
} from "@nl-types";
import { api, pageQuery } from "./client";

const BASE = "/api/dashboard/admin/server";
const setting = (key: string): string => `${BASE}/settings/${encodeURIComponent(key)}`;

export const serverSettings = {
  list: () => api<DashboardServerSettings>(`${BASE}/settings`),
  /** Checked against the key on the server; a refusal is a 400 whose message says why. Returns the new list. */
  set: (key: string, input: DashboardServerSettingInput) =>
    api<DashboardServerSettings>(setting(key), { method: "PUT", body: input }),
  /** Back to the value the server started with. Returns the new list. */
  reset: (key: string) => api<DashboardServerSettings>(setting(key), { method: "DELETE" }),
  audit: (page: DashboardPageQuery = {}) =>
    api<DashboardPage<DashboardServerSettingAuditEntry>>(
      `${BASE}/audit${pageQuery({ limit: page.limit, cursor: page.cursor })}`,
    ),
  /** Probes every STT endpoint; takes up to a few seconds. */
  status: () => api<DashboardServerStatus>(`${BASE}/status`),
  testRewrite: (input: DashboardServerRewriteTestInput = {}) =>
    api<DashboardServerRewriteTestResult>(`${BASE}/correction/test`, {
      method: "POST",
      body: input,
    }),
  restart: () =>
    api<DashboardServerRestartResult>(`${BASE}/restart`, {
      method: "POST",
      body: { confirm: true },
    }),
};
