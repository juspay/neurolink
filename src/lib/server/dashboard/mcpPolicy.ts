/**
 * Who may change the MCP servers over the API. There is one server-wide
 * set of MCP servers, and every caller's chats can reach their tools, so a
 * signed-in dashboard person (session or app token) who is not an operator
 * may not add, remove or reconnect one at all. Everyone else keeps the rules
 * below.
 *
 * A stdio server runs a command on this host, so it needs an operator
 * (`NEUROLINK_DASHBOARD_OPERATORS`), or, for a caller admitted through a
 * shared API key or not identified at all, an explicit
 * `NEUROLINK_SERVER_ALLOW_STDIO_MCP=1`. HTTP, SSE and WebSocket servers are
 * open to operators and to those callers; their URLs are checked by the route.
 */

import type {
  AuthenticatedUser,
  DashboardMcpPolicyDecision,
  ServerContext,
} from "../../types/index.js";
import { isDashboardPersonUser } from "./dashboardAuthMiddleware.js";

export const SERVER_ALLOW_STDIO_MCP_ENV = "NEUROLINK_SERVER_ALLOW_STDIO_MCP";

function stdioAllowedForSharedCallers(): boolean {
  const value = process.env[SERVER_ALLOW_STDIO_MCP_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

export function checkDashboardMcpPolicy(
  user: AuthenticatedUser | undefined,
  request: { transport?: string; command?: string },
): DashboardMcpPolicyDecision {
  const wantsStdio =
    request.transport === "stdio" ||
    (typeof request.command === "string" && request.command.trim().length > 0);
  if (!wantsStdio || user?.operator === true) {
    return { allowed: true };
  }
  if ((!user || user.shared === true) && stdioAllowedForSharedCallers()) {
    return { allowed: true };
  }
  return {
    allowed: false,
    message: `A stdio MCP server runs a command on this host. Only an operator listed in NEUROLINK_DASHBOARD_OPERATORS may register one, or a shared API key when ${SERVER_ALLOW_STDIO_MCP_ENV}=1. Use an http, sse or websocket server instead.`,
  };
}

/** Whether the caller may add, remove or reconnect an MCP server at all. */
export function checkDashboardMcpManagement(
  ctx: ServerContext,
): DashboardMcpPolicyDecision {
  if (!isDashboardPersonUser(ctx) || ctx.user?.operator === true) {
    return { allowed: true };
  }
  return {
    allowed: false,
    message:
      "MCP servers are shared by everyone on this server, so only an operator listed in NEUROLINK_DASHBOARD_OPERATORS may add, remove or reconnect one.",
  };
}
