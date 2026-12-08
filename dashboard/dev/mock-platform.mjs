// Development mock for the NeuroLink server's platform routes (tools, MCP, memory, skills), used by
// dev/mock-api.mjs so the dashboard can be built and screenshotted without the real server.
// Response field names mirror the real handlers in src/lib/server/routes/{toolRoutes,mcpRoutes,memoryRoutes,agentRoutes}.ts
// and the types they return: ToolExecuteResponse, MCPServerStatusResponse, ErrorResponse (src/lib/types/server.ts),
// RedisConversationObject, ChatMessage, ConversationMemoryStats (types/conversation.ts), SkillDefinition (types/skills.ts).
// Every name, number and timestamp here is synthetic demonstration data; providers and models are real NeuroLink ones.
import { randomUUID } from "node:crypto";

const ALLOW_STDIO = process.env.MOCK_OPERATOR !== "0";
const now = () => new Date().toISOString();
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();

// ---------------------------------------------------------------------------------------------
// Envelope — what the adapters (honoAdapter.ts and siblings) wrap every handler result in.
// ---------------------------------------------------------------------------------------------
const JSON_TYPE = { "content-type": "application/json; charset=utf-8" };

function sendData(res, data, requestId) {
  res.writeHead(200, JSON_TYPE);
  res.end(JSON.stringify({ data, metadata: { requestId, timestamp: now() } }));
  return true;
}

function sendError(res, status, code, message, requestId, details) {
  res.writeHead(status, JSON_TYPE);
  res.end(
    JSON.stringify({
      error: details === undefined ? { code, message } : { code, message, details },
      metadata: { requestId, timestamp: now() },
    }),
  );
  return true;
}

const validationError = (res, requestId, issues) =>
  sendError(res, 400, "VALIDATION_ERROR", "Invalid request body", requestId, issues);

async function readJsonBody(req) {
  if (req.body !== undefined) {
    return { ok: true, body: req.body };
  }
  if (req.readableEnded) {
    return { ok: true, body: {} };
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return { ok: true, body: {} };
  }
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------------------------
// Tools — ToolInfo rows as toolRoutes.ts projects them: name, description, inputSchema, source.
// ---------------------------------------------------------------------------------------------
const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

const BUILTIN_TOOLS = [
  {
    name: "search_knowledge_base",
    description: "Search the RAG knowledge base attached to this request and return the best-matching chunks.",
    inputSchema: schema(
      { query: { type: "string", description: "Natural-language query" }, topK: { type: "integer", minimum: 1, maximum: 20, default: 5 } },
      ["query"],
    ),
    source: "built-in",
  },
  {
    name: "http_fetch",
    description: "Fetch a URL over HTTP(S) and return the response body as text.",
    inputSchema: schema(
      { url: { type: "string", format: "uri" }, method: { type: "string", enum: ["GET", "POST"], default: "GET" }, headers: { type: "object", additionalProperties: { type: "string" } } },
      ["url"],
    ),
    source: "built-in",
  },
  {
    name: "calculator",
    description: "Evaluate an arithmetic expression and return the numeric result.",
    inputSchema: schema({ expression: { type: "string", description: "e.g. (1200 * 0.18) + 40" } }, ["expression"]),
    source: "built-in",
  },
  {
    name: "date",
    description: "Return the current date and time, optionally in a given IANA time zone.",
    inputSchema: schema({ timezone: { type: "string", default: "UTC" }, format: { type: "string", enum: ["iso", "unix", "human"], default: "iso" } }),
    source: "built-in",
  },
  {
    name: "json",
    description: "Query or transform a JSON document with a JSONPath expression.",
    inputSchema: schema({ document: { type: "string" }, path: { type: "string", description: "JSONPath, e.g. $.orders[*].amount" } }, ["document", "path"]),
    source: "built-in",
  },
  {
    name: "read_file",
    description: "Read a UTF-8 text file from the server's allowed roots.",
    inputSchema: schema({ path: { type: "string" }, maxBytes: { type: "integer", default: 65536 } }, ["path"]),
    source: "built-in",
  },
];

const mcpTool = (name, description, properties = {}, required = []) => ({ name, description, inputSchema: schema(properties, required) });

const DOCS_TOOLS = [
  mcpTool("search_docs", "Full-text search over the product docs.", { query: { type: "string" }, limit: { type: "integer", default: 5 } }, ["query"]),
  mcpTool("get_page", "Fetch one documentation page as Markdown.", { slug: { type: "string" } }, ["slug"]),
  mcpTool("list_sections", "List the top-level documentation sections."),
  mcpTool("get_api_reference", "Return the OpenAPI fragment for an endpoint.", { endpoint: { type: "string" } }, ["endpoint"]),
  mcpTool("get_changelog", "Return changelog entries since a date.", { since: { type: "string", format: "date" } }),
];

const JIRA_TOOLS = [
  mcpTool("jira_search", "Search issues with JQL.", { jql: { type: "string" }, maxResults: { type: "integer", default: 20 } }, ["jql"]),
  mcpTool("jira_get_issue", "Fetch one issue by key.", { issueKey: { type: "string" } }, ["issueKey"]),
  mcpTool("jira_create_issue", "Create an issue in a project.", { project: { type: "string" }, summary: { type: "string" }, issueType: { type: "string" } }, ["project", "summary"]),
  mcpTool("jira_update_issue", "Update fields on an issue.", { issueKey: { type: "string" }, fields: { type: "object" } }, ["issueKey", "fields"]),
  mcpTool("jira_add_comment", "Add a comment to an issue.", { issueKey: { type: "string" }, body: { type: "string" } }, ["issueKey", "body"]),
  mcpTool("jira_transition_issue", "Move an issue to another status.", { issueKey: { type: "string" }, transitionId: { type: "string" } }, ["issueKey", "transitionId"]),
  mcpTool("jira_get_transitions", "List the transitions available on an issue.", { issueKey: { type: "string" } }, ["issueKey"]),
  mcpTool("jira_list_projects", "List projects visible to the service account."),
  mcpTool("jira_get_sprints", "List sprints on a board.", { boardId: { type: "integer" } }, ["boardId"]),
  mcpTool("jira_add_worklog", "Log time against an issue.", { issueKey: { type: "string" }, timeSpent: { type: "string" } }, ["issueKey", "timeSpent"]),
  mcpTool("jira_assign_issue", "Assign an issue to a user.", { issueKey: { type: "string" }, accountId: { type: "string" } }, ["issueKey", "accountId"]),
  mcpTool("jira_link_issues", "Link two issues.", { inward: { type: "string" }, outward: { type: "string" }, linkType: { type: "string" } }, ["inward", "outward"]),
];

const LEGACY_SSE_TOOLS = [
  mcpTool("legacy_lookup", "Look up a record in the legacy ledger.", { id: { type: "string" } }, ["id"]),
  mcpTool("legacy_export", "Export a ledger range as CSV.", { from: { type: "string" }, to: { type: "string" } }),
  mcpTool("legacy_health", "Ping the legacy ledger."),
];

/** Module-scope MCP state. `transport`, `url` and `command` are registration config (MCPServerInfo); the list route does not expose them. */
const mcpServers = new Map(
  [
    { name: "acme-docs", transport: "http", url: "https://mcp.docs.example.com/mcp", status: "connected", tools: DOCS_TOOLS, lastHealthCheck: ago(1), error: undefined },
    { name: "jira", transport: "stdio", command: "npx", args: ["-y", "mcp-atlassian"], status: "connected", tools: JIRA_TOOLS, lastHealthCheck: ago(2), error: undefined },
    {
      name: "legacy-sse",
      transport: "sse",
      url: "https://ledger.internal.example/sse",
      status: "disconnected",
      tools: LEGACY_SSE_TOOLS,
      lastHealthCheck: ago(47),
      error: "SSE stream closed by upstream (HTTP 502) after 3 reconnect attempts",
    },
  ].map((s) => [s.name, s]),
);

/** The registry's view: built-ins plus every tool of every connected server, each stamped with its `source`. */
function listRegistryTools() {
  const tools = [...BUILTIN_TOOLS];
  for (const server of mcpServers.values()) {
    if (server.status === "connected") {
      for (const tool of server.tools) {
        tools.push({ ...tool, source: server.name });
      }
    }
  }
  return tools;
}

const connectedToolCount = (server) => (server.status === "connected" ? server.tools.length : 0);

const serverStatusResponse = (server) => ({
  serverId: server.name,
  name: server.name,
  status: server.status,
  toolCount: connectedToolCount(server),
  lastHealthCheck: server.lastHealthCheck,
  error: server.error,
});

/** A plausible echo result for a tool execution: the arguments the caller sent plus a short fake result string. */
function fakeToolResult(toolName, args, server) {
  return {
    tool: toolName,
    ...(server ? { server } : {}),
    arguments: args,
    result: `Mock result from ${toolName}: ${Object.keys(args).length} argument(s) received.`,
  };
}

const fakeDuration = () => 40 + Math.floor(Math.random() * 180);

// ---------------------------------------------------------------------------------------------
// Memory — RedisConversationObject sessions holding ChatMessage rows (types/conversation.ts).
// ---------------------------------------------------------------------------------------------
const USER_ID = "g-1";

function buildMessages(sessionId, startMinutesAgo, turns) {
  let minute = startMinutesAgo;
  return turns.map((turn, index) => {
    minute -= 1.5;
    const base = { id: `${sessionId}-m${index + 1}`, timestamp: ago(minute) };
    switch (turn.kind) {
      case "user":
        return { ...base, role: "user", content: turn.text };
      case "assistant":
        return {
          ...base,
          role: "assistant",
          content: turn.text,
          metadata: { provider: turn.provider ?? "anthropic", model: turn.model ?? "claude-sonnet-5-5" },
        };
      case "tool_call":
        return { ...base, role: "tool_call", content: "", tool: turn.tool, toolCallId: turn.toolCallId, args: turn.args };
      case "tool_result":
        return {
          ...base,
          role: "tool_result",
          content: turn.text,
          tool: turn.tool,
          toolCallId: turn.toolCallId,
          result: { success: true, type: turn.type ?? "text" },
        };
      default:
        throw new Error(`unknown turn kind ${turn.kind}`);
    }
  });
}

const SESSION_SEEDS = [
  {
    id: "s1",
    title: "Refund policy Q&A over docs",
    createdAgo: 95,
    updatedAgo: 12,
    turns: [
      { kind: "user", text: "What is the refund window for UPI transactions on Acme Pay?" },
      { kind: "tool_call", tool: "search_knowledge_base", toolCallId: "call_s1_01", args: { query: "UPI refund window", topK: 3 } },
      { kind: "tool_result", tool: "search_knowledge_base", toolCallId: "call_s1_01", type: "json", text: '[{"source":"refunds.md","score":0.91,"text":"UPI refunds can be initiated up to 180 days after capture…"}]' },
      { kind: "assistant", text: "UPI refunds can be initiated up to 180 days after capture. Partial refunds are allowed as long as the total does not exceed the captured amount." },
      { kind: "user", text: "And for cards?" },
      { kind: "assistant", text: "Card refunds follow the same 180-day window, but the issuer may take 5-7 working days to post the credit." },
      { kind: "user", text: "Does the merchant pay a fee on refunds?" },
      { kind: "assistant", text: "No. The original transaction fee is not reversed, but no additional fee is charged for the refund itself." },
    ],
  },
  {
    id: "s2",
    title: "UPI dispute summariser — test run",
    createdAgo: 70,
    updatedAgo: 61,
    turns: [
      { kind: "user", text: "Summarise the open UPI disputes in project PAY for this sprint." },
      { kind: "tool_call", tool: "jira_search", toolCallId: "call_s2_01", args: { jql: 'project = PAY AND labels = upi-dispute AND sprint in openSprints()', maxResults: 20 } },
      { kind: "tool_result", tool: "jira_search", toolCallId: "call_s2_01", type: "json", text: '{"total":3,"issues":[{"key":"PAY-4821","summary":"Duplicate debit, refund pending"},{"key":"PAY-4833","summary":"Chargeback received, no evidence"},{"key":"PAY-4840","summary":"Customer denies transaction"}]}' },
      { kind: "assistant", text: "Three UPI disputes are open this sprint: PAY-4821 (duplicate debit, refund pending), PAY-4833 (chargeback with no evidence attached) and PAY-4840 (customer denies the transaction). PAY-4833 is the only one with a deadline this week.", provider: "anthropic", model: "claude-haiku-5-5" },
      { kind: "user", text: "Draft a one-line status for each." },
      { kind: "assistant", text: "PAY-4821: refund approved, awaiting NPCI settlement. PAY-4833: evidence requested from merchant, due Friday. PAY-4840: transaction logs pulled, awaiting bank response.", provider: "anthropic", model: "claude-haiku-5-5" },
    ],
  },
  {
    id: "s3",
    title: "Live captions · hi-IN",
    createdAgo: 131,
    updatedAgo: 130,
    turns: [
      { kind: "user", text: "नमस्ते, आज की मीटिंग के मुख्य बिंदु क्या थे?" },
      { kind: "assistant", text: "आज की मीटिंग के तीन मुख्य बिंदु थे: रिफंड नीति की समीक्षा, नए मर्चेंट ऑनबोर्डिंग फ़्लो का डेमो, और अगले स्प्रिंट की योजना।" },
      { kind: "user", text: "Translate that to English, please." },
      { kind: "assistant", text: "Today's meeting had three main points: a review of the refund policy, a demo of the new merchant onboarding flow, and planning for the next sprint." },
      { kind: "user", text: "Who owns the onboarding demo follow-up?" },
      { kind: "assistant", text: "The transcript names the onboarding team lead; no individual owner was assigned during the call." },
    ],
  },
  {
    id: "s4",
    title: "Merchant onboarding checklist",
    createdAgo: 1520,
    updatedAgo: 1500,
    turns: [
      { kind: "user", text: "Give me the onboarding checklist for a new marketplace merchant." },
      { kind: "assistant", text: "1. KYC documents (PAN, GST, bank proof). 2. Settlement account verification. 3. Webhook endpoint registration. 4. Sandbox test transactions. 5. Go-live approval.", provider: "litellm", model: "gpt-5.1" },
      { kind: "user", text: "Which of those block go-live?" },
      { kind: "assistant", text: "KYC and settlement account verification are hard blockers. Webhook registration and sandbox tests can be completed after go-live approval but before the first live transaction.", provider: "litellm", model: "gpt-5.1" },
      { kind: "user", text: "How long does KYC usually take?" },
      { kind: "assistant", text: "Typically two to three working days once all documents are legible and match the registered business name.", provider: "litellm", model: "gpt-5.1" },
      { kind: "user", text: "Thanks, that is all." },
    ],
  },
];

/** Module-scope memory state, keyed by session id. */
const sessions = new Map(
  SESSION_SEEDS.map((seed) => {
    const messages = buildMessages(seed.id, seed.createdAgo, seed.turns);
    return [
      seed.id,
      {
        id: randomUUID(),
        title: seed.title,
        sessionId: seed.id,
        userId: USER_ID,
        createdAt: ago(seed.createdAgo),
        updatedAt: ago(seed.updatedAgo),
        messages,
      },
    ];
  }),
);

const MEMORY_TYPE = "RedisConversationMemoryManager";

function memoryStats() {
  let totalTurns = 0;
  for (const session of sessions.values()) {
    totalTurns += session.messages.filter((m) => m.role === "user" || m.role === "assistant").length;
  }
  return { totalSessions: sessions.size, totalTurns };
}

// ---------------------------------------------------------------------------------------------
// Skills — SkillDefinition rows; the list route strips `instructions` (SkillIndexItem).
// ---------------------------------------------------------------------------------------------
const skills = [
  {
    id: "5f1c9a2e-6b3d-4c8e-9a1f-2d7b8c4e0a11",
    name: "refund_escalation",
    displayName: "Refund escalation",
    description: "Applies when a customer asks about a refund that is late, partial, or disputed and the conversation needs an escalation path.",
    instructions:
      "1. Confirm the transaction id and the refund initiation date.\n2. If more than 7 working days have passed, open a PAY ticket with jira_create_issue tagged refund-delay.\n3. Reply with the ticket key and the expected settlement date.\n4. Never promise a date earlier than the issuer's posted window.",
    tags: ["payments", "escalation"],
    scope: "global",
    version: 3,
    status: "active",
    createdAt: ago(60 * 24 * 21),
    updatedAt: ago(60 * 24 * 4),
    resources: [{ path: "references/issuer-windows.md", size: 2140 }],
  },
  {
    id: "a8d2e4f0-1c3b-4a5d-8e6f-7b9c0d1e2f33",
    name: "merchant_onboarding",
    displayName: "Merchant onboarding",
    description: "Applies when a merchant or sales engineer asks how to go live, which documents are needed, or why onboarding is blocked.",
    instructions:
      "Walk the merchant through KYC, settlement verification, webhook registration and sandbox testing in that order. Cite the docs page for each step with search_docs. Flag hard blockers (KYC, settlement) before soft ones.",
    tags: ["onboarding", "merchants"],
    scope: "scoped",
    scopeIds: ["sales-eng", "support-tier-2"],
    version: 1,
    status: "active",
    createdAt: ago(60 * 24 * 9),
    updatedAt: ago(60 * 24 * 9),
  },
  {
    id: "c3b7f1a9-4e2d-4f6a-b1c8-9d0e2f3a4b55",
    name: "dispute_summary",
    displayName: "Dispute summary",
    description: "Applies when asked to summarise open UPI or card disputes for a project, sprint or merchant.",
    instructions:
      "Query Jira with jira_search scoped to the named project and the open sprint. Produce one line per dispute: key, type, blocking party, deadline. Order by deadline ascending. Do not include closed issues.",
    tags: ["payments", "jira", "reporting"],
    scope: "global",
    version: 2,
    status: "active",
    createdAt: ago(60 * 24 * 30),
    updatedAt: ago(60 * 24 * 2),
    resources: [
      { path: "references/dispute-types.md", size: 1380 },
      { path: "references/jql-cheatsheet.md", size: 960 },
    ],
  },
];

const skillIndexItem = ({ instructions: _instructions, ...rest }) => rest;

// ---------------------------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------------------------
function matchPath(pattern, pathname) {
  const want = pattern.split("/").filter(Boolean);
  const have = pathname.split("/").filter(Boolean);
  if (want.length !== have.length) {
    return null;
  }
  const params = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(":")) {
      params[want[i].slice(1)] = decodeURIComponent(have[i]);
    } else if (want[i] !== have[i]) {
      return null;
    }
  }
  return params;
}

// Literal segments before parameterised ones, as toolRoutes.ts insists.
const ROUTES = [
  ["GET", "/api/tools", handleListTools],
  ["GET", "/api/tools/search", handleSearchTools],
  ["POST", "/api/tools/execute", handleExecuteToolByBody],
  ["POST", "/api/tools/:name/execute", handleExecuteToolByName],
  ["GET", "/api/tools/:name", handleGetTool],

  ["GET", "/api/mcp/servers", handleListServers],
  ["POST", "/api/mcp/servers", handleRegisterServer],
  ["GET", "/api/mcp/health", handleMcpHealth],
  ["GET", "/api/mcp/servers/:name", handleGetServer],
  ["DELETE", "/api/mcp/servers/:name", handleRemoveServer],
  ["POST", "/api/mcp/servers/:name/reconnect", handleReconnectServer],
  ["GET", "/api/mcp/servers/:name/tools", handleListServerTools],
  ["POST", "/api/mcp/servers/:name/tools/:toolName/execute", handleExecuteServerTool],

  // GET /api/memory/sessions (the listing) is the caller's; it is deliberately absent here.
  ["GET", "/api/memory/stats", handleMemoryStats],
  ["GET", "/api/memory/health", handleMemoryHealth],
  ["GET", "/api/memory/sessions/:id/messages", handleGetSessionMessages],
  ["GET", "/api/memory/sessions/:id", handleGetSession],
  ["DELETE", "/api/memory/sessions/:id", handleClearSession],

  ["GET", "/api/agent/skills", handleListSkills],
  ["GET", "/api/agent/skills/:id", handleGetSkill],
];

/**
 * Serve one platform request. Returns true when a response was written, false when the
 * caller should fall through to its own routes (or its 404).
 */
export async function handlePlatform(req, res, url) {
  const pathname = url instanceof URL ? url.pathname : new URL(url ?? req.url ?? "/", "http://127.0.0.1").pathname;
  const search = url instanceof URL ? url.searchParams : new URL(url ?? req.url ?? "/", "http://127.0.0.1").searchParams;
  const method = (req.method ?? "GET").toUpperCase();

  for (const [routeMethod, pattern, handler] of ROUTES) {
    if (routeMethod !== method) {
      continue;
    }
    const params = matchPath(pattern, pathname);
    if (!params) {
      continue;
    }
    const requestId = randomUUID();
    let body = {};
    if (method === "POST" || method === "PUT") {
      const read = await readJsonBody(req);
      if (!read.ok) {
        return sendError(res, 400, "VALIDATION_ERROR", "Request body is not valid JSON", requestId);
      }
      body = read.body;
    }
    return handler({ req, res, params, query: search, body, requestId });
  }
  return false;
}

// ----------------------------------------------------------------------------- tools handlers

function handleListTools({ res, requestId }) {
  const tools = listRegistryTools();
  return sendData(
    res,
    {
      tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, source: t.source })),
      total: tools.length,
    },
    requestId,
  );
}

function handleSearchTools({ res, query, requestId }) {
  const q = query.get("q");
  const source = query.get("source");
  const limit = query.get("limit");
  let filtered = listRegistryTools();
  if (q) {
    const needle = q.toLowerCase();
    filtered = filtered.filter((t) => t.name.toLowerCase().includes(needle) || (t.description && t.description.toLowerCase().includes(needle)));
  }
  if (source) {
    filtered = filtered.filter((t) => t.source === source);
  }
  const maxResults = limit ? parseInt(limit, 10) : 50;
  filtered = filtered.slice(0, Number.isNaN(maxResults) ? 50 : maxResults);
  return sendData(
    res,
    {
      tools: filtered.map((t) => ({ name: t.name, description: t.description, source: t.source })),
      total: filtered.length,
      query: q || null,
    },
    requestId,
  );
}

function handleGetTool({ res, params, requestId }) {
  const tool = listRegistryTools().find((t) => t.name === params.name);
  if (!tool) {
    return sendError(res, 404, "TOOL_NOT_FOUND", `Tool '${params.name}' not found`, requestId);
  }
  return sendData(res, { name: tool.name, description: tool.description, inputSchema: tool.inputSchema, source: tool.source }, requestId);
}

/** ToolExecuteResponse: the real route answers an unknown tool with 200 + success:false, not a 404. */
function executeRegistryTool(res, name, args, requestId, metadata) {
  const started = Date.now();
  const tool = listRegistryTools().find((t) => t.name === name);
  if (!tool) {
    return sendData(res, { success: false, error: `Tool '${name}' not found`, duration: Date.now() - started }, requestId);
  }
  return sendData(
    res,
    {
      success: true,
      data: fakeToolResult(name, args, tool.source === "built-in" ? undefined : tool.source),
      duration: Date.now() - started + fakeDuration(),
      metadata,
    },
    requestId,
  );
}

function handleExecuteToolByBody({ res, body, requestId }) {
  if (typeof body?.name !== "string" || body.name.length === 0) {
    return validationError(res, requestId, [{ path: "name", message: "Tool name is required", code: "too_small" }]);
  }
  const args = body.arguments && typeof body.arguments === "object" ? body.arguments : {};
  return executeRegistryTool(res, body.name, args, requestId, { toolName: body.name, sessionId: body.sessionId || null });
}

function handleExecuteToolByName({ res, params, body, requestId }) {
  const args = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  return executeRegistryTool(res, params.name, args, requestId, { toolName: params.name });
}

// ----------------------------------------------------------------------------- mcp handlers

const mcpMeta = (requestId) => ({ timestamp: now(), requestId });

function handleListServers({ res, requestId }) {
  const servers = [...mcpServers.values()].map(serverStatusResponse);
  return sendData(res, { servers, total: servers.length, metadata: mcpMeta(requestId) }, requestId);
}

const TRANSPORTS = new Set(["stdio", "sse", "websocket", "http", "ws", "tcp", "unix"]);

/** Not in mcpRoutes.ts today — a dashboard-only registration door; its reply borrows the reconnect handler's shape. */
function handleRegisterServer({ res, body, requestId }) {
  const issues = [];
  if (typeof body?.name !== "string" || body.name.trim().length === 0) {
    issues.push({ path: "name", message: "Server name is required", code: "too_small" });
  }
  if (typeof body?.transport !== "string" || !TRANSPORTS.has(body.transport)) {
    issues.push({ path: "transport", message: `Expected one of ${[...TRANSPORTS].join(", ")}`, code: "invalid_enum_value" });
  }
  if (issues.length > 0) {
    return validationError(res, requestId, issues);
  }
  if (body.transport === "stdio" && !ALLOW_STDIO) {
    return sendError(res, 403, "FORBIDDEN", "stdio MCP servers run a command on the server host; only an operator may register one.", requestId);
  }
  const name = body.name.trim();
  if (mcpServers.has(name)) {
    return validationError(res, requestId, [{ path: "name", message: `MCP server '${name}' is already registered`, code: "custom" }]);
  }
  const server = {
    name,
    transport: body.transport,
    url: typeof body.url === "string" ? body.url : undefined,
    command: typeof body.command === "string" ? body.command : undefined,
    args: Array.isArray(body.args) ? body.args : undefined,
    status: "connected",
    tools: [
      mcpTool("list_resources", `List the resources exposed by ${name}.`),
      mcpTool("read_resource", `Read one resource from ${name}.`, { uri: { type: "string" } }, ["uri"]),
    ],
    lastHealthCheck: now(),
    error: undefined,
  };
  mcpServers.set(name, server);
  return sendData(
    res,
    {
      success: true,
      server: serverStatusResponse(server),
      message: `Server '${name}' registered and connected`,
      metadata: mcpMeta(requestId),
    },
    requestId,
  );
}

function handleGetServer({ res, params, requestId }) {
  const server = mcpServers.get(params.name);
  if (!server) {
    return sendError(res, 404, "SERVER_NOT_FOUND", `MCP server '${params.name}' not found`, requestId);
  }
  const tools = server.status === "connected" ? server.tools : [];
  return sendData(
    res,
    {
      serverId: server.name,
      name: server.name,
      status: server.status,
      toolCount: tools.length,
      tools: tools.map((t) => ({ name: t.name, description: t.description })),
      lastHealthCheck: server.lastHealthCheck,
      error: server.error,
      metadata: mcpMeta(requestId),
    },
    requestId,
  );
}

function handleReconnectServer({ res, params, requestId }) {
  const server = mcpServers.get(params.name);
  if (!server) {
    return sendError(res, 404, "SERVER_NOT_FOUND", `Server '${params.name}' not found`, requestId);
  }
  server.status = "connected";
  server.error = undefined;
  server.lastHealthCheck = now();
  return sendData(
    res,
    {
      success: true,
      server: { serverId: server.name, name: server.name, status: server.status, toolCount: connectedToolCount(server) },
      message: `Server '${server.name}' reconnected`,
      metadata: mcpMeta(requestId),
    },
    requestId,
  );
}

function handleRemoveServer({ res, params, requestId }) {
  if (!mcpServers.has(params.name)) {
    return sendError(res, 404, "SERVER_NOT_FOUND", `Server '${params.name}' not found`, requestId);
  }
  mcpServers.delete(params.name);
  return sendData(res, { success: true, message: `Server '${params.name}' removed`, metadata: mcpMeta(requestId) }, requestId);
}

function handleListServerTools({ res, params, requestId }) {
  const server = mcpServers.get(params.name);
  if (!server) {
    return sendError(res, 404, "SERVER_NOT_FOUND", `MCP server '${params.name}' not found`, requestId);
  }
  const tools = server.status === "connected" ? server.tools : [];
  return sendData(
    res,
    {
      serverId: server.name,
      tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      total: tools.length,
      metadata: mcpMeta(requestId),
    },
    requestId,
  );
}

function handleExecuteServerTool({ res, params, body, requestId }) {
  const started = Date.now();
  const server = mcpServers.get(params.name);
  const tool = server && server.status === "connected" ? server.tools.find((t) => t.name === params.toolName) : undefined;
  if (!tool) {
    return sendError(res, 404, "TOOL_NOT_FOUND", `Tool '${params.toolName}' not found on server '${params.name}'`, requestId);
  }
  const args = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  return sendData(
    res,
    {
      success: true,
      data: fakeToolResult(params.toolName, args, params.name),
      duration: Date.now() - started + fakeDuration(),
      metadata: { server: params.name, toolName: params.toolName, timestamp: now(), requestId },
    },
    requestId,
  );
}

function handleMcpHealth({ res, requestId }) {
  const servers = [...mcpServers.values()].map((s) => ({ name: s.name, healthy: s.status === "connected", error: s.error }));
  const allHealthy = servers.every((s) => s.healthy);
  const someHealthy = servers.some((s) => s.healthy);
  return sendData(
    res,
    {
      healthy: servers.length === 0 || allHealthy,
      status: servers.length === 0 ? "no_servers" : allHealthy ? "all_healthy" : someHealthy ? "degraded" : "unhealthy",
      servers,
      timestamp: now(),
    },
    requestId,
  );
}

// ----------------------------------------------------------------------------- memory handlers

function handleGetSession({ res, params, requestId }) {
  const session = sessions.get(params.id);
  if (!session) {
    return sendError(res, 404, "SESSION_NOT_FOUND", `Session '${params.id}' not found`, requestId);
  }
  return sendData(res, { session, metadata: mcpMeta(requestId) }, requestId);
}

function handleGetSessionMessages({ res, params, query, requestId }) {
  const session = sessions.get(params.id);
  if (!session) {
    return sendError(res, 404, "SESSION_NOT_FOUND", `Session '${params.id}' not found`, requestId);
  }
  const limitParam = query.get("limit") ? parseInt(query.get("limit"), 10) : 50;
  const offsetParam = query.get("offset") ? parseInt(query.get("offset"), 10) : 0;
  const limit = Number.isNaN(limitParam) || limitParam < 1 ? 50 : Math.min(limitParam, 100);
  const offset = Number.isNaN(offsetParam) || offsetParam < 0 ? 0 : offsetParam;
  return sendData(
    res,
    {
      sessionId: session.sessionId,
      messages: session.messages.slice(offset, offset + limit),
      total: session.messages.length,
      limit,
      offset,
      metadata: mcpMeta(requestId),
    },
    requestId,
  );
}

function handleClearSession({ res, params, requestId }) {
  if (!sessions.has(params.id)) {
    return sendError(res, 404, "SESSION_NOT_FOUND", `Session '${params.id}' not found`, requestId);
  }
  sessions.delete(params.id);
  return sendData(res, { success: true, sessionId: params.id, message: "Session cleared successfully", metadata: mcpMeta(requestId) }, requestId);
}

function handleMemoryStats({ res, requestId }) {
  return sendData(res, { available: true, type: MEMORY_TYPE, stats: memoryStats(), timestamp: now() }, requestId);
}

function handleMemoryHealth({ res, requestId }) {
  return sendData(res, { available: true, type: MEMORY_TYPE, timestamp: now() }, requestId);
}

// ----------------------------------------------------------------------------- skills handlers

function handleListSkills({ res, query, requestId }) {
  const scopeId = query.get("scopeId");
  const visible = skills.filter((s) => s.status !== "deprecated" && (!scopeId || s.scope !== "scoped" || (s.scopeIds ?? []).includes(scopeId)));
  const index = visible.map(skillIndexItem);
  return sendData(res, { skills: index, count: index.length }, requestId);
}

function handleGetSkill({ res, params, requestId }) {
  const skill = skills.find((s) => s.id === params.id || s.name === params.id);
  if (!skill) {
    return sendError(res, 404, "NOT_FOUND", `Skill "${params.id}" not found`, requestId);
  }
  return sendData(res, skill, requestId);
}
