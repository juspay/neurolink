/**
 * Evaluate endpoints — the dashboard's view of `NeuroLink.evaluate()`, `getAvailableScorers()` and
 * `getEvaluationPresets()`. Shapes are the `DashboardEvaluate*` block of the server's `types/dashboard.ts`.
 */
import type {
  DashboardEvaluatePresetInfo,
  DashboardEvaluateRequest,
  DashboardEvaluateResponse,
  DashboardEvaluateScorerInfo,
} from "@nl-types";
import { api } from "./client";

const BASE = "/api/dashboard/evaluate";

export const evaluate = {
  /** Every registered scorer with what it reads and whether it costs a judge call. */
  scorers: () => api<DashboardEvaluateScorerInfo[]>(`${BASE}/scorers`),
  /** The eight pipeline presets: which scorers, how aggregated, what passes. */
  presets: () => api<DashboardEvaluatePresetInfo[]>(`${BASE}/presets`),
  /** Score one response: a preset or a scorer list → one `ScoreResult` per scorer and the aggregate. */
  run: (body: DashboardEvaluateRequest, signal?: AbortSignal) =>
    api<DashboardEvaluateResponse>(BASE, { method: "POST", body, signal }),
};
