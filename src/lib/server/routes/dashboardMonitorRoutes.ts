/**
 * The monitor's read side:
 *
 *   GET <base>/monitor/summary   aggregates for an external watchdog (see dashboard/monitor.ts)
 *
 * Two callers may read it. The monitor's token, but only on a direct
 * connection: a request carrying Cloudflare's forwarding headers came through
 * a public tunnel and is answered 404, so the token alone does not open the
 * summary to the internet. And an operator's dashboard session, from anywhere,
 * for a look at what the watchdog sees. Everyone else gets 404, as if the
 * route did not exist.
 */

import type {
  RouteGroup,
  ServerContext,
  ServerDashboardRuntime,
} from "../../types/index.js";
import { isDashboardMonitor } from "../dashboard/dashboardAuthMiddleware.js";
import { dashboardError, isErrorResult } from "./dashboardRoutes.js";
import { requireDashboardOperator } from "./dashboardAdminRoutes.js";

/** Headers Cloudflare adds to every request it forwards through a tunnel. */
const TUNNEL_HEADERS = ["cf-ray", "cf-connecting-ip", "cdn-loop"] as const;

function cameThroughTunnel(ctx: ServerContext): boolean {
  return TUNNEL_HEADERS.some((name) => {
    const value = ctx.headers[name];
    return typeof value === "string" && value.length > 0;
  });
}

export function createDashboardMonitorRoutes(
  basePath: string,
  deps: ServerDashboardRuntime,
): RouteGroup {
  const base = basePath.replace(/\/+$/, "");

  async function handleSummary(ctx: ServerContext): Promise<unknown> {
    const notFound = () =>
      dashboardError(ctx, "DASHBOARD_NOT_FOUND", "Not found.");
    if (isDashboardMonitor(ctx)) {
      if (cameThroughTunnel(ctx)) {
        return notFound();
      }
    } else {
      const operator = requireDashboardOperator(ctx);
      if (isErrorResult(operator)) {
        return notFound();
      }
    }
    const summary = await deps.monitor.summary();
    return new Response(JSON.stringify(summary), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  return {
    prefix: `${base}/monitor`,
    routes: [
      {
        method: "GET",
        path: `${base}/monitor/summary`,
        handler: handleSummary,
        description:
          "Aggregates for the external watchdog: request counts, app events, sign-ins, STT spans and dependency probes",
        tags: ["dashboard", "monitor"],
      },
    ],
  };
}
