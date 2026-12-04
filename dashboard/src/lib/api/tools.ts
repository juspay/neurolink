/**
 * Tools & MCP endpoints — the server's `toolRoutes.ts` and `mcpRoutes.ts` as typed calls.
 * Shapes mirror `ToolExecuteResponse` / `MCPServerStatusResponse` in the server's `types/server.ts`.
 */
import { api } from "./client";

const BASE = "/api";

/** The subset of JSON Schema a tool's `inputSchema` uses; enough to render one control per top-level parameter. */
export type JsonSchemaNode = {
  type?: string | string[];
  description?: string;
  enum?: Array<string | number | boolean | null>;
  default?: unknown;
  format?: string;
  minimum?: number;
  maximum?: number;
  items?: JsonSchemaNode;
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: unknown;
};

export type ToolSummary = {
  name: string;
  description?: string;
  /** `built-in`, or the name of the MCP server that provides it. */
  source: string;
};

export type ToolDetail = ToolSummary & { inputSchema?: JsonSchemaNode };

export type ToolListResponse = { tools: ToolDetail[]; total: number };
export type ToolSearchResponse = { tools: ToolSummary[]; total: number; query: string | null };

/** `ToolExecuteResponse`: an unknown tool or a failed run answers 200 with `success: false`, not an HTTP error. */
export type ToolExecuteResult = {
  success: boolean;
  data?: unknown;
  error?: string;
  duration: number;
  metadata?: Record<string, unknown>;
};

export const tools = {
  list: () => api<ToolListResponse>(`${BASE}/tools`),
  search: (q: string, signal?: AbortSignal) =>
    api<ToolSearchResponse>(`${BASE}/tools/search?q=${encodeURIComponent(q)}&limit=100`, {
      signal,
    }),
  get: (name: string) => api<ToolDetail>(`${BASE}/tools/${encodeURIComponent(name)}`),
  execute: (name: string, args: Record<string, unknown>) =>
    api<ToolExecuteResult>(`${BASE}/tools/${encodeURIComponent(name)}/execute`, {
      method: "POST",
      body: args,
    }),
};

/** `ExternalMCPServerStatus` on the server. */
export type McpServerStatus =
  | "initializing"
  | "connecting"
  | "connected"
  | "disconnected"
  | "failed"
  | "restarting"
  | "stopping"
  | "stopped";

/** Transports a browser user may register; `stdio` runs a command on the host and is operator-only. */
export type McpTransport = "http" | "sse" | "websocket" | "stdio";

export type McpServer = {
  serverId: string;
  name: string;
  status: McpServerStatus;
  toolCount: number;
  lastHealthCheck?: string;
  error?: string;
  /** Not in the server's list response today; shown when a server reports it. */
  transport?: string;
};

export type McpServersResponse = { servers: McpServer[]; total: number; message?: string };

export type McpServerTool = { name: string; description?: string; inputSchema?: JsonSchemaNode };
export type McpServerToolsResponse = { serverId: string; tools: McpServerTool[]; total: number };

export type McpServerDetail = McpServer & { tools: Array<{ name: string; description?: string }> };

export type McpActionResponse = {
  success: boolean;
  message?: string;
  server?: Partial<McpServer>;
};

export type McpRegisterInput = {
  name: string;
  transport: McpTransport;
  url?: string;
  command?: string;
  args?: string[];
};

export const mcp = {
  servers: () => api<McpServersResponse>(`${BASE}/mcp/servers`),
  get: (name: string) => api<McpServerDetail>(`${BASE}/mcp/servers/${encodeURIComponent(name)}`),
  tools: (name: string) =>
    api<McpServerToolsResponse>(`${BASE}/mcp/servers/${encodeURIComponent(name)}/tools`),
  register: (input: McpRegisterInput) =>
    api<McpActionResponse>(`${BASE}/mcp/servers`, { method: "POST", body: input }),
  reconnect: (name: string) =>
    api<McpActionResponse>(`${BASE}/mcp/servers/${encodeURIComponent(name)}/reconnect`, {
      method: "POST",
    }),
  remove: (name: string) =>
    api<McpActionResponse>(`${BASE}/mcp/servers/${encodeURIComponent(name)}`, { method: "DELETE" }),
};
