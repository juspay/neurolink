/**
 * Media endpoints — the dashboard's view of image, video, music, avatar and PPT generation: a job per
 * request, polled until it is done. Shapes are the `DashboardMedia*` block of the server's
 * `types/dashboard.ts`.
 */
import type {
  DashboardMediaInputFile,
  DashboardMediaJob,
  DashboardMediaProviderInfo,
  DashboardMediaRequest,
  DashboardPage,
  DashboardPageQuery,
} from "@nl-types";
import { api, pageQuery } from "./client";

const BASE = "/api/dashboard/media";

export const media = {
  /** Every handler the media catalog knows, per mode, configured or not. */
  providers: () => api<DashboardMediaProviderInfo[]>(`${BASE}/providers`),
  /** Starts a job; the answer is the job in `queued` state. */
  create: (request: DashboardMediaRequest, signal?: AbortSignal) =>
    api<DashboardMediaJob>(`${BASE}/${request.mode}`, { method: "POST", body: request, signal }),
  /** One page of jobs, newest first. */
  jobs: (page: DashboardPageQuery = {}) =>
    api<DashboardPage<DashboardMediaJob>>(`${BASE}/jobs${pageQuery({ ...page })}`),
  job: (id: string, signal?: AbortSignal) =>
    api<DashboardMediaJob>(`${BASE}/jobs/${encodeURIComponent(id)}`, { signal }),
  remove: (id: string) => api<void>(`${BASE}/jobs/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

/** A browser `File` as the request carries it (base64, with its name and type). */
export async function readMediaInput(file: File): Promise<DashboardMediaInputFile> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return {
    name: file.name,
    mimeType: file.type || "application/octet-stream",
    size: file.size,
    base64: btoa(binary),
  };
}
