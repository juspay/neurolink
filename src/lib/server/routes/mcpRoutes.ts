/**
 * MCP Routes
 * Endpoints for MCP server management
 */

import { SpanStatusCode } from "@opentelemetry/api";
import { z } from "zod";
import type {
  MCPServerInfo,
  MCPServerStatusResponse,
  RouteGroup,
  ServerContext,
  ServerSensitiveRouteOptions,
} from "../../types/index.js";
import { withSpan } from "../../telemetry/withSpan.js";
import { tracers } from "../../telemetry/tracers.js";
import { shapeRouteError } from "../utils/clientError.js";
import {
  checkDashboardMcpManagement,
  checkDashboardMcpPolicy,
} from "../dashboard/mcpPolicy.js";
import { checkUserBaseUrl } from "../dashboard/urlSafety.js";
import {
  refuseToolExecutionForNonOperator,
  refuseUnauthenticatedExecution,
} from "./toolRoutes.js";
import {
  createErrorResponse,
  MCPServerRegisterSchema,
  ServerNameParamSchema,
  ToolArgumentsSchema,
  validateParams,
  validateRequest,
} from "../utils/validation.js";

/** The route's error response for an exception: a fixed message, the detail logged. */
function mcpFailure(
  code: string,
  ctx: ServerContext,
  error: unknown,
  details?: unknown,
): ReturnType<typeof createErrorResponse> {
  const shaped = shapeRouteError("mcpRoutes", ctx.requestId, error);
  return createErrorResponse(
    code,
    shaped.message,
    details,
    ctx.requestId,
    shaped.status,
  );
}

/**
 * Wrap a route handler with an OTel span for HTTP observability.
 */
function tracedMcpHandler<T>(
  name: string,
  route: string,
  fn: (ctx: ServerContext) => Promise<T>,
): (ctx: ServerContext) => Promise<T> {
  return (ctx: ServerContext) =>
    withSpan(
      {
        name,
        tracer: tracers.http,
        attributes: {
          "http.route": route,
          "http.request.id": ctx.requestId,
        },
      },
      async (otelSpan) => {
        const result = await fn(ctx);
        // Detect returned error responses (not thrown) and mark span as failed.
        // Only flag when the error value is truthy to avoid false positives
        // from handlers that always include an `error` key (e.g. handleGetServer).
        if (result && typeof result === "object") {
          const errVal = (result as Record<string, unknown>).error;
          if (errVal !== undefined && errVal !== null) {
            const errMsg =
              typeof errVal === "string"
                ? errVal
                : typeof (errVal as { message?: unknown })?.message === "string"
                  ? (errVal as { message: string }).message
                  : "MCP handler error";
            otelSpan.setStatus({ code: SpanStatusCode.ERROR, message: errMsg });
          }
        }
        return result;
      },
    );
}

/**
 * MCP tool execution params schema
 */
const MCPToolExecuteParamsSchema = z.object({
  name: z.string().min(1, "Server name is required"),
  toolName: z.string().min(1, "Tool name is required"),
});

/**
 * Handler: List all MCP servers
 */
async function handleListServers(ctx: ServerContext) {
  const manager = ctx.externalServerManager;

  if (!manager) {
    return {
      servers: [],
      total: 0,
      message: "External server manager not available",
      metadata: {
        timestamp: new Date().toISOString(),
        requestId: ctx.requestId,
      },
    };
  }

  const serverInfos = manager.listServers();
  const statuses = manager.getServerStatuses();

  // Create a map of statuses by serverId for quick lookup
  const statusMap = new Map(statuses.map((s) => [s.serverId, s]));

  const servers: MCPServerStatusResponse[] = serverInfos.map((info) => {
    const status = statusMap.get(info.name);
    return {
      serverId: info.name,
      name: info.name,
      status: status?.status || "disconnected",
      toolCount: status?.toolCount || 0,
      lastHealthCheck: status?.checkedAt?.toISOString(),
      error: status?.issues?.[0],
    };
  });

  return {
    servers,
    total: servers.length,
    metadata: {
      timestamp: new Date().toISOString(),
      requestId: ctx.requestId,
    },
  };
}

/**
 * Handler: Get MCP server status
 */
async function handleGetServer(ctx: ServerContext) {
  // Validate params
  const paramValidation = validateParams(
    ServerNameParamSchema,
    ctx.params,
    ctx.requestId,
  );

  if (!paramValidation.success) {
    return paramValidation.error;
  }

  const { name } = paramValidation.data;
  const manager = ctx.externalServerManager;

  if (!manager) {
    return createErrorResponse(
      "MCP_UNAVAILABLE",
      "External server manager not available",
      undefined,
      ctx.requestId,
    );
  }

  const serverInfos = manager.listServers();
  const serverInfo = serverInfos.find((s) => s.name === name);

  if (!serverInfo) {
    return createErrorResponse(
      "SERVER_NOT_FOUND",
      `MCP server '${name}' not found`,
      undefined,
      ctx.requestId,
    );
  }

  const statuses = manager.getServerStatuses();
  const status = statuses.find((s) => s.serverId === name);

  // Get tools for this server
  const tools = await ctx.toolRegistry.listTools();
  const serverTools = tools.filter((t) => t.source === name);

  return {
    serverId: name,
    name,
    status: status?.status || "disconnected",
    toolCount: status?.toolCount || 0,
    tools: serverTools.map((t) => ({
      name: t.name,
      description: t.description,
    })),
    lastHealthCheck: status?.checkedAt?.toISOString(),
    error: status?.issues?.[0],
    metadata: {
      timestamp: new Date().toISOString(),
      requestId: ctx.requestId,
    },
  };
}

/**
 * Handler: Register an MCP server. A dashboard person who is not an operator
 * never gets here (`checkDashboardMcpManagement`); `checkDashboardMcpPolicy`
 * decides who may add a stdio server. A remote server's URL named by a person
 * (so an operator) must still be a well-formed http(s) or ws(s) URL; an
 * operator may name an address on the server's own network.
 */
async function handleRegisterServer(ctx: ServerContext) {
  const bodyValidation = validateRequest(
    MCPServerRegisterSchema,
    ctx.body ?? {},
    ctx.requestId,
  );
  if (!bodyValidation.success) {
    return bodyValidation.error;
  }
  const body = bodyValidation.data;

  const policy = checkDashboardMcpPolicy(ctx.user, body);
  if (!policy.allowed) {
    return createErrorResponse(
      "DASHBOARD_FORBIDDEN",
      policy.message,
      undefined,
      ctx.requestId,
      403,
    );
  }

  if (body.url && ctx.user && ctx.user.shared !== true) {
    const check = await checkUserBaseUrl(
      body.url.replace(/^ws(s?):/i, "http$1:"),
      {
        operator: ctx.user.operator === true,
      },
    );
    if (!check.ok) {
      return createErrorResponse(
        "DASHBOARD_ENDPOINT_REFUSED",
        `The MCP server URL cannot be used: ${check.reason}.`,
        undefined,
        ctx.requestId,
        400,
      );
    }
  }

  const manager = ctx.externalServerManager;
  if (!manager) {
    return createErrorResponse(
      "MCP_UNAVAILABLE",
      "External server manager not available",
      undefined,
      ctx.requestId,
    );
  }
  if (manager.listServers().some((server) => server.name === body.name)) {
    return createErrorResponse(
      "SERVER_EXISTS",
      `MCP server '${body.name}' is already registered`,
      undefined,
      ctx.requestId,
      409,
    );
  }

  const serverInfo: MCPServerInfo = {
    id: body.name,
    name: body.name,
    description: body.description ?? "",
    transport: body.transport,
    status: "disconnected",
    tools: [],
    ...(body.command ? { command: body.command } : {}),
    ...(body.args ? { args: body.args } : {}),
    ...(body.env ? { env: body.env } : {}),
    ...(body.url ? { url: body.url } : {}),
    ...(body.headers ? { headers: body.headers } : {}),
    ...(body.timeout ? { timeout: body.timeout } : {}),
  };

  try {
    const result = await manager.addServer(body.name, serverInfo);
    if (!result.success) {
      return createErrorResponse(
        "REGISTER_FAILED",
        result.error || "Failed to register server",
        undefined,
        ctx.requestId,
        502,
      );
    }
    const status = manager
      .getServerStatuses()
      .find((entry) => entry.serverId === body.name);
    return {
      success: true,
      server: {
        serverId: body.name,
        name: body.name,
        status: status?.status || "connecting",
        toolCount: status?.toolCount || 0,
      },
      metadata: {
        timestamp: new Date().toISOString(),
        requestId: ctx.requestId,
      },
    };
  } catch (error) {
    return mcpFailure("REGISTER_FAILED", ctx, error);
  }
}

/**
 * Handler: Reconnect to an MCP server
 */
async function handleReconnectServer(ctx: ServerContext) {
  // Validate params
  const paramValidation = validateParams(
    ServerNameParamSchema,
    ctx.params,
    ctx.requestId,
  );

  if (!paramValidation.success) {
    return paramValidation.error;
  }

  const { name } = paramValidation.data;
  const manager = ctx.externalServerManager;

  if (!manager) {
    return createErrorResponse(
      "MCP_UNAVAILABLE",
      "External server manager not available",
      undefined,
      ctx.requestId,
    );
  }

  try {
    // To reconnect, we need to get the existing config and re-add
    const serverInfos = manager.listServers();
    const serverInfo = serverInfos.find((s) => s.name === name);

    if (!serverInfo) {
      return createErrorResponse(
        "SERVER_NOT_FOUND",
        `Server '${name}' not found`,
        undefined,
        ctx.requestId,
      );
    }

    // Note: Full reconnect would require storing config
    // For now, return the current status
    const statuses = manager.getServerStatuses();
    const status = statuses.find((s) => s.serverId === name);

    return {
      success: true,
      server: {
        serverId: name,
        name,
        status: status?.status || "disconnected",
        toolCount: status?.toolCount || 0,
      },
      message:
        "Server status retrieved (full reconnect requires server restart)",
      metadata: {
        timestamp: new Date().toISOString(),
        requestId: ctx.requestId,
      },
    };
  } catch (error) {
    return mcpFailure("RECONNECT_FAILED", ctx, error);
  }
}

/**
 * Handler: Remove an MCP server
 */
async function handleRemoveServer(ctx: ServerContext) {
  // Validate params
  const paramValidation = validateParams(
    ServerNameParamSchema,
    ctx.params,
    ctx.requestId,
  );

  if (!paramValidation.success) {
    return paramValidation.error;
  }

  const { name } = paramValidation.data;
  const manager = ctx.externalServerManager;

  if (!manager) {
    return createErrorResponse(
      "MCP_UNAVAILABLE",
      "External server manager not available",
      undefined,
      ctx.requestId,
    );
  }

  try {
    const result = await manager.removeServer(name);

    if (!result.success) {
      return createErrorResponse(
        "REMOVE_FAILED",
        result.error || "Failed to remove server",
        undefined,
        ctx.requestId,
      );
    }

    return {
      success: true,
      message: `Server '${name}' removed`,
      metadata: {
        timestamp: new Date().toISOString(),
        requestId: ctx.requestId,
      },
    };
  } catch (error) {
    return mcpFailure("REMOVE_FAILED", ctx, error);
  }
}

/**
 * Handler: List tools from a specific MCP server
 */
async function handleListServerTools(ctx: ServerContext) {
  // Validate params
  const paramValidation = validateParams(
    ServerNameParamSchema,
    ctx.params,
    ctx.requestId,
  );

  if (!paramValidation.success) {
    return paramValidation.error;
  }

  const { name } = paramValidation.data;

  // Get tools from this specific server
  const tools = await ctx.toolRegistry.listTools();
  const serverTools = tools.filter((t) => t.source === name);

  if (serverTools.length === 0) {
    // Check if server exists
    const manager = ctx.externalServerManager;
    if (manager) {
      const serverInfos = manager.listServers();
      const serverInfo = serverInfos.find((s) => s.name === name);
      if (!serverInfo) {
        return createErrorResponse(
          "SERVER_NOT_FOUND",
          `MCP server '${name}' not found`,
          undefined,
          ctx.requestId,
        );
      }
    }
  }

  return {
    serverId: name,
    tools: serverTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
    total: serverTools.length,
    metadata: {
      timestamp: new Date().toISOString(),
      requestId: ctx.requestId,
    },
  };
}

/**
 * Handler: Execute a tool from a specific MCP server
 */
async function handleExecuteTool(ctx: ServerContext) {
  // Validate params
  const paramValidation = validateParams(
    MCPToolExecuteParamsSchema,
    ctx.params,
    ctx.requestId,
  );

  if (!paramValidation.success) {
    return paramValidation.error;
  }

  const { name, toolName } = paramValidation.data;

  // Validate body (tool arguments)
  const bodyValidation = validateRequest(
    ToolArgumentsSchema,
    ctx.body || {},
    ctx.requestId,
  );

  if (!bodyValidation.success) {
    return bodyValidation.error;
  }

  const args = bodyValidation.data;
  const startTime = Date.now();

  try {
    // Verify tool exists for this server
    const tools = await ctx.toolRegistry.listTools();
    const tool = tools.find((t) => t.name === toolName && t.source === name);

    if (!tool) {
      return createErrorResponse(
        "TOOL_NOT_FOUND",
        `Tool '${toolName}' not found on server '${name}'`,
        undefined,
        ctx.requestId,
      );
    }

    // Execute the tool
    const result = await ctx.toolRegistry.executeTool(toolName, args);

    return {
      success: true,
      data: result,
      duration: Date.now() - startTime,
      metadata: {
        server: name,
        toolName,
        timestamp: new Date().toISOString(),
        requestId: ctx.requestId,
      },
    };
  } catch (error) {
    return mcpFailure("EXECUTION_FAILED", ctx, error, {
      duration: Date.now() - startTime,
    });
  }
}

/**
 * Handler: Health check for all MCP servers
 */
async function handleMCPHealth(ctx: ServerContext) {
  const manager = ctx.externalServerManager;

  if (!manager) {
    return {
      healthy: false,
      message: "External server manager not available",
      servers: [],
    };
  }

  const statuses = manager.getServerStatuses();
  const serverStatuses = statuses.map((s) => ({
    name: s.serverId,
    healthy: s.isHealthy,
    error: s.issues?.[0],
  }));

  const allHealthy = serverStatuses.every((s) => s.healthy);
  const someHealthy = serverStatuses.some((s) => s.healthy);

  return {
    healthy: serverStatuses.length === 0 || allHealthy,
    status:
      serverStatuses.length === 0
        ? "no_servers"
        : allHealthy
          ? "all_healthy"
          : someHealthy
            ? "degraded"
            : "unhealthy",
    servers: serverStatuses,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Create MCP server management routes
 *
 * @param options - `hasAuthentication` / `allowUnauthenticated`: whether the
 *   routes that change or use servers (reconnect, remove, execute a tool)
 *   answer an unauthenticated caller (see `ServerSensitiveRouteOptions`).
 */
export function createMCPRoutes(
  basePath: string = "/api",
  options?: ServerSensitiveRouteOptions,
): RouteGroup {
  const guarded =
    <T>(
      handler: (ctx: ServerContext) => Promise<T>,
    ): ((
      ctx: ServerContext,
    ) => Promise<T | ReturnType<typeof createErrorResponse>>) =>
    async (ctx) =>
      refuseUnauthenticatedExecution(ctx, options) ?? (await handler(ctx));
  // Adding, removing or reconnecting a server changes what every caller's
  // chats can reach: a dashboard person who is not an operator is refused.
  const managed =
    <T>(
      handler: (ctx: ServerContext) => Promise<T>,
    ): ((
      ctx: ServerContext,
    ) => Promise<T | ReturnType<typeof createErrorResponse>>) =>
    async (ctx) => {
      const decision = checkDashboardMcpManagement(ctx);
      if (!decision.allowed) {
        return createErrorResponse(
          "DASHBOARD_FORBIDDEN",
          decision.message,
          undefined,
          ctx.requestId,
          403,
        );
      }
      return handler(ctx);
    };
  return {
    prefix: `${basePath}/mcp`,
    routes: [
      {
        method: "GET",
        path: `${basePath}/mcp/servers`,
        handler: tracedMcpHandler(
          "http.mcp.listServers",
          `${basePath}/mcp/servers`,
          handleListServers,
        ),
        description: "List all MCP servers",
        tags: ["mcp"],
      },
      {
        method: "POST",
        path: `${basePath}/mcp/servers`,
        handler: tracedMcpHandler(
          "http.mcp.registerServer",
          `${basePath}/mcp/servers`,
          guarded(managed(handleRegisterServer)),
        ),
        description:
          "Register an MCP server (a dashboard person must be an operator; stdio needs an operator or a shared key with NEUROLINK_SERVER_ALLOW_STDIO_MCP=1)",
        tags: ["mcp"],
      },
      {
        method: "GET",
        path: `${basePath}/mcp/servers/:name`,
        handler: tracedMcpHandler(
          "http.mcp.getServer",
          `${basePath}/mcp/servers/:name`,
          handleGetServer,
        ),
        description: "Get MCP server status",
        tags: ["mcp"],
      },
      {
        method: "POST",
        path: `${basePath}/mcp/servers/:name/reconnect`,
        handler: tracedMcpHandler(
          "http.mcp.reconnectServer",
          `${basePath}/mcp/servers/:name/reconnect`,
          guarded(managed(handleReconnectServer)),
        ),
        description: "Reconnect to an MCP server",
        tags: ["mcp"],
      },
      {
        method: "DELETE",
        path: `${basePath}/mcp/servers/:name`,
        handler: tracedMcpHandler(
          "http.mcp.removeServer",
          `${basePath}/mcp/servers/:name`,
          guarded(managed(handleRemoveServer)),
        ),
        description: "Remove an MCP server",
        tags: ["mcp"],
      },
      {
        method: "GET",
        path: `${basePath}/mcp/servers/:name/tools`,
        handler: tracedMcpHandler(
          "http.mcp.listServerTools",
          `${basePath}/mcp/servers/:name/tools`,
          handleListServerTools,
        ),
        description: "List tools from a specific MCP server",
        tags: ["mcp", "tools"],
      },
      {
        method: "POST",
        path: `${basePath}/mcp/servers/:name/tools/:toolName/execute`,
        handler: tracedMcpHandler(
          "http.mcp.executeTool",
          `${basePath}/mcp/servers/:name/tools/:toolName/execute`,
          guarded(
            async (ctx: ServerContext) =>
              refuseToolExecutionForNonOperator(ctx) ??
              (await handleExecuteTool(ctx)),
          ),
        ),
        description: "Execute a tool from a specific MCP server",
        tags: ["mcp", "tools"],
      },
      {
        method: "GET",
        path: `${basePath}/mcp/health`,
        handler: tracedMcpHandler(
          "http.mcp.health",
          `${basePath}/mcp/health`,
          handleMCPHealth,
        ),
        description: "Health check for all MCP servers",
        tags: ["mcp", "health"],
      },
    ],
  };
}
