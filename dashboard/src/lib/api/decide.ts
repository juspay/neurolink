/**
 * Decide endpoints — the dashboard's view of `NeuroLink.decide()` and `decisionLimits()`.
 * Shapes are the `DashboardDecide*` block of the server's `types/dashboard.ts`.
 */
import type {
  DashboardDecideRequest,
  DashboardDecideResponse,
  DashboardDecisionProviderInfo,
} from "@nl-types";
import { api } from "./client";

const BASE = "/api";

export const decide = {
  /** The decision roster, configured or not, each with the limits its descriptor declares. */
  providers: () => api<DashboardDecisionProviderInfo[]>(`${BASE}/dashboard/decide/providers`),
  /** One state, a map of typed questions → one calibrated answer each. */
  run: (body: DashboardDecideRequest, signal?: AbortSignal) =>
    api<DashboardDecideResponse>(`${BASE}/dashboard/decide`, { method: "POST", body, signal }),
};
