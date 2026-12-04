/**
 * Workflow endpoints — the dashboard's view of the workflow engine: the five kinds the server compiles
 * to a `WorkflowConfig`, and a run through `runWorkflow()`. Shapes are the `DashboardWorkflow*` block of
 * the server's `types/dashboard.ts`.
 */
import type {
  DashboardWorkflowKind,
  DashboardWorkflowKindInfo,
  DashboardWorkflowRunRequest,
  DashboardWorkflowRunResponse,
} from "@nl-types";
import { api } from "./client";

const BASE = "/api/dashboard/workflows";

export const workflows = {
  kinds: () => api<DashboardWorkflowKindInfo[]>(`${BASE}/kinds`),
  run: (kind: DashboardWorkflowKind, body: DashboardWorkflowRunRequest, signal?: AbortSignal) =>
    api<DashboardWorkflowRunResponse>(`${BASE}/${kind}/run`, { method: "POST", body, signal }),
};
