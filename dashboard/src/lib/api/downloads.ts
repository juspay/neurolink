import type { DashboardAppRelease } from "@nl-types";
import { api } from "./client";

/** The Vaani Mac app the server offers; the file is a plain same-origin link (`downloadUrl`). */
export const downloads = {
  vaani: () => api<DashboardAppRelease>("/api/dashboard/downloads/vaani"),
};
