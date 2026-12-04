// Development mock for the dashboard's traces routes (Usage & traces surface, M5), loaded by dev/mock-api.mjs.
//   GET /api/dashboard/traces?limit=&provider=&status=&cursor=   → DashboardTracesPage (25 synthetic traces, last 24 h)
//   GET /api/dashboard/traces/:traceId                    → DashboardTraceDetail (4–9 nested spans)
//   MOCK_TRACES_OFF=1 answers 404 on both, to see the page fail open (usage still shows, traces say why).
// Shapes follow the `// ── Traces (M5) ──` block of src/lib/types/dashboard.ts. Span names, types and attribute
// keys mirror what NeuroLink's telemetry really records (SpanType values; `ai.provider`, `ai.model`,
// `ai.tokens.*`, `ai.cost.*`, `gen_ai.*`, `tool.*`, `mcp.*`, `decision.*` — see src/lib/telemetry/attributes.ts
// and the `decide` span in src/lib/neurolink.ts). Every duration, token count and cost here is synthetic; the
// per-token rates below are stand-ins for the demo, not pricing.ts.
import { pageOf } from "./paging.mjs";

const RETAINED = 1000;
const DAY_MS = 86_400_000;
const OFF = process.env.MOCK_TRACES_OFF === "1";
const now = () => new Date().toISOString();

// Seeded PRNG (mulberry32): the same 25 traces on every restart, so screenshots and tests are stable.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261102);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const between = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const hex = (n) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join("");
const round = (n, places = 6) => Number(n.toFixed(places));

const MODELS = [
  {
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    inRate: 3 / 1e6,
    outRate: 15 / 1e6,
    weight: 5,
  },
  {
    provider: "anthropic",
    model: "claude-haiku-5-5",
    inRate: 0.8 / 1e6,
    outRate: 4 / 1e6,
    weight: 2,
  },
  { provider: "litellm", model: "gpt-5.1", inRate: 1.25 / 1e6, outRate: 10 / 1e6, weight: 3 },
  { provider: "vertex", model: "gemini-3-pro", inRate: 2 / 1e6, outRate: 12 / 1e6, weight: 2 },
];
const weightedModel = () => {
  const total = MODELS.reduce((n, m) => n + m.weight, 0);
  let r = rand() * total;
  for (const m of MODELS) {
    r -= m.weight;
    if (r <= 0) return m;
  }
  return MODELS[0];
};

const TOOLS = [
  { name: "search_knowledge_base", type: "builtin" },
  { name: "http_fetch", type: "builtin" },
  { name: "jira.search_issues", type: "mcp", server: "jira", transport: "http" },
  { name: "slack.post_message", type: "mcp", server: "slack", transport: "sse" },
  { name: "github.list_pull_requests", type: "mcp", server: "github", transport: "http" },
];
const DECISION_SITES = ["routing", "toolRouting", "contextRelevance", "summaryGate", "ragPlan"];

// ---------------------------------------------------------------------------------------------
// Span builders. Offsets are milliseconds after the trace's first span; the root always starts at 0.
// ---------------------------------------------------------------------------------------------
function span(
  trace,
  { parentId, name, type, start, duration, status = "ok", statusMessage, attributes },
) {
  const s = {
    spanId: hex(16),
    ...(parentId ? { parentId } : {}),
    name,
    type,
    startOffsetMs: Math.round(start),
    durationMs: Math.round(duration),
    status,
    ...(statusMessage ? { statusMessage } : {}),
    attributes,
  };
  trace.spans.push(s);
  return s;
}

function modelCall(trace, parentId, start, m, { tokensIn, tokensOut, finish, fail }) {
  const duration = fail ? between(900, 2400) : 700 + tokensOut * between(9, 16) + between(0, 400);
  const costIn = round(tokensIn * m.inRate);
  const costOut = round(tokensOut * m.outRate);
  const attributes = {
    "gen_ai.system": m.provider,
    "gen_ai.operation.name": "generate",
    "gen_ai.request.model": m.model,
    "gen_ai.request.temperature": 0.7,
    "ai.provider": m.provider,
    "ai.model": m.model,
  };
  if (fail) {
    Object.assign(attributes, {
      "gen_ai.retry_count": 2,
      "neurolink.providerErrorClassified": "rate_limit",
      "neurolink.onErrorFired": true,
    });
    return span(trace, {
      parentId,
      name: `generation.${m.provider}`,
      type: "model.generation",
      start,
      duration,
      status: "error",
      statusMessage:
        "429 RESOURCE_EXHAUSTED: shared capacity for gemini-3-pro in us-central1 is exhausted; retried twice",
      attributes,
    });
  }
  Object.assign(attributes, {
    "gen_ai.usage.input_tokens": tokensIn,
    "gen_ai.usage.output_tokens": tokensOut,
    "gen_ai.response.finish_reason": finish,
    "gen_ai.response.model": m.model,
    "gen_ai.cost_usd": round(costIn + costOut),
    "ai.tokens.input": tokensIn,
    "ai.tokens.output": tokensOut,
    "ai.cost.input": costIn,
    "ai.cost.output": costOut,
    "ai.cost.total": round(costIn + costOut),
    "ai.finishReason": finish,
  });
  return span(trace, {
    parentId,
    name: `generation.${m.provider}`,
    type: "model.generation",
    start,
    duration,
    attributes,
  });
}

function toolCall(trace, parentId, start, tool, { fail = false } = {}) {
  const duration = fail ? 60_000 : between(120, 1800);
  const attributes = {
    "tool.name": tool.name,
    "tool.type": tool.type,
    "tool.input_size": between(40, 600),
    "tool.duration_ms": duration,
    "tool.success": !fail,
    "tool.result.status": fail ? "error" : "ok",
    ...(tool.type === "mcp"
      ? {
          "mcp.server_id": tool.server,
          "mcp.tool_name": tool.name.split(".")[1],
          "mcp.transport": tool.transport,
          "mcp.timeout_ms": 60_000,
        }
      : {}),
  };
  if (fail) {
    Object.assign(attributes, {
      "tool.error.category": "timeout",
      "tool.error.message": `MCP request to ${tool.server} did not answer within 60000 ms`,
      "tool.retry_count": 1,
      "tool.circuit_breaker.state": "half-open",
      "tool.circuit_breaker.failure_count": 3,
      "tool.circuit_breaker.retry_after_ms": 30_000,
      "mcp.circuit_state": "half-open",
    });
  }
  const s = span(trace, {
    parentId,
    name: `tool.${tool.name}`,
    type: "tool.call",
    start,
    duration,
    status: fail ? "error" : "ok",
    statusMessage: fail ? `Tool ${tool.name} timed out after 60000 ms` : undefined,
    attributes,
  });
  if (tool.type === "mcp") {
    span(trace, {
      parentId: s.spanId,
      name: `mcp.${tool.server}.call_tool`,
      type: "mcp.transport",
      start: start + between(5, 30),
      duration: Math.max(20, duration - between(10, 60)),
      status: fail ? "error" : "ok",
      attributes: {
        "mcp.server_id": tool.server,
        "mcp.transport": tool.transport,
        "mcp.tool_name": tool.name.split(".")[1],
        "mcp.enabled": true,
      },
    });
  }
  return s;
}

// A generate()/stream() turn: memory load → (compaction) → model call → (tools → model call) → memory store.
function generationTrace(startedAtMs, { stream, failModel = false, failTool = false }) {
  const trace = { spans: [] };
  const m = failModel ? MODELS[3] : weightedModel();
  const sessionId = `sess_${hex(8)}`;
  const toolCount = failTool ? 1 : rand() < 0.55 ? between(1, 2) : 0;
  const tools = Array.from({ length: toolCount }, () => (failTool ? TOOLS[2] : pick(TOOLS)));
  const root = span(trace, {
    name: stream ? "stream" : "generate",
    type: "model.generation",
    start: 0,
    duration: 0,
    attributes: {
      "gen_ai.system": m.provider,
      "gen_ai.operation.name": stream ? "stream" : "generate",
      "sdk.provider": m.provider,
      "sdk.model": m.model,
      stream_mode: stream,
      has_tools: toolCount > 0,
      tool_count: toolCount > 0 ? between(6, 14) : 0,
      message_count: between(2, 18),
      has_conversation_memory: true,
      "session.id": sessionId,
      request_id: `req_${hex(10)}`,
      input_length: between(80, 2400),
    },
  });
  let t = between(4, 20);
  span(trace, {
    parentId: root.spanId,
    name: "memory.load",
    type: "memory",
    start: t,
    duration: between(6, 40),
    attributes: {
      "memory.type": "in-memory",
      "session.id": sessionId,
      "message.count": root.attributes.message_count,
    },
  });
  t += between(20, 60);
  if (rand() < 0.3) {
    const before = between(90_000, 160_000);
    span(trace, {
      parentId: root.spanId,
      name: "context.compaction",
      type: "context.compaction",
      start: t,
      duration: between(300, 1400),
      attributes: {
        "compaction.stage": "prune",
        "compaction.tokens_before": before,
        "compaction.tokens_after": before - between(20_000, 60_000),
        "compaction.messages_dropped": between(2, 9),
      },
    });
    t += trace.spans.at(-1).durationMs + between(10, 40);
  }
  const first = modelCall(trace, root.spanId, t, m, {
    tokensIn: between(900, 24_000),
    tokensOut: toolCount ? between(60, 260) : between(180, 1600),
    finish: toolCount ? "tool-calls" : "stop",
    fail: failModel,
  });
  t += first.durationMs + between(10, 60);
  if (!failModel) {
    for (const [i, tool] of tools.entries()) {
      const tc = toolCall(trace, root.spanId, t, tool, { fail: failTool && i === 0 });
      t += tc.durationMs + between(10, 50);
    }
    if (toolCount) {
      const second = modelCall(trace, root.spanId, t, m, {
        tokensIn: between(2000, 30_000),
        tokensOut: between(200, 1800),
        finish: "stop",
      });
      t += second.durationMs + between(10, 60);
    }
    span(trace, {
      parentId: root.spanId,
      name: "memory.store",
      type: "memory",
      start: t,
      duration: between(5, 30),
      attributes: {
        "memory.type": "in-memory",
        "session.id": sessionId,
        "message.count": root.attributes.message_count + 2,
      },
    });
    t += trace.spans.at(-1).durationMs + between(2, 10);
  } else {
    t += between(5, 20);
  }
  root.durationMs = Math.round(t);
  if (failModel) {
    root.status = "error";
    root.statusMessage = "Provider vertex failed after 2 retries: 429 RESOURCE_EXHAUSTED";
  }
  if (!failModel && !failTool) root.attributes["output_length"] = between(300, 5000);
  return finish(trace, startedAtMs);
}

// A decide() call from one of the five internal sites: `decide` root → `decision.<provider>` upstream span.
function decisionTrace(startedAtMs) {
  const trace = { spans: [] };
  const site = pick(DECISION_SITES);
  const questions = {
    routing: 3,
    toolRouting: between(4, 12),
    contextRelevance: between(8, 40),
    summaryGate: 2,
    ragPlan: 4,
  }[site];
  const hostQuestions = rand() < 0.3 ? between(1, 3) : 0;
  const stateTokens = between(400, 9000);
  const upstream = between(140, 700);
  const root = span(trace, {
    name: "decide",
    type: "model.decision",
    start: 0,
    duration: 0,
    attributes: {
      "gen_ai.system": "xor",
      "gen_ai.operation.name": "decide",
      "ai.provider": "xor",
      "decision.site": site,
      "decision.question_count": questions + hostQuestions,
      "decision.host_question_count": hostQuestions,
      "decision.images.count": 0,
      "decision.audio.count": 0,
    },
  });
  const t0 = between(3, 12);
  span(trace, {
    parentId: root.spanId,
    name: "decision.xor",
    type: "model.decision",
    start: t0,
    duration: upstream + between(20, 90),
    attributes: {
      "ai.provider": "xor",
      "ai.model": "xor-latest",
      "ai.tokens.input": stateTokens,
      "ai.cost.total": round(stateTokens * (0.4 / 1e6)),
      "decision.question_count": questions + hostQuestions,
      "decision.answer_count": questions + hostQuestions,
      "decision.latency_ms": upstream + between(20, 90),
      "decision.upstream_ms": upstream,
      "decision.media.bytes": 0,
    },
  });
  root.durationMs = t0 + trace.spans.at(-1).durationMs + between(2, 8);
  return finish(trace, startedAtMs);
}

// A direct tool execution (Tools & MCP surface, or an agent-as-tool call) outside any model turn.
function toolTrace(startedAtMs, { fail = false } = {}) {
  const trace = { spans: [] };
  const tool = fail ? TOOLS[3] : pick(TOOLS.filter((x) => x.type === "mcp"));
  const root = toolCall(trace, undefined, 0, tool, { fail });
  root.attributes["request_id"] = `req_${hex(10)}`;
  return finish(trace, startedAtMs);
}

function finish(trace, startedAtMs) {
  trace.spans.sort((a, b) => a.startOffsetMs - b.startOffsetMs || (a.parentId ? 1 : -1));
  const root = trace.spans[0];
  const end = Math.max(...trace.spans.map((s) => s.startOffsetMs + s.durationMs));
  const modelSpans = trace.spans.filter(
    (s) => typeof s.attributes["ai.model"] === "string" && s.attributes["ai.model"],
  );
  const sum = (key) => {
    const vals = trace.spans.map((s) => s.attributes[key]).filter((v) => typeof v === "number");
    return vals.length ? round(vals.reduce((a, b) => a + b, 0)) : undefined;
  };
  const provider = modelSpans[0]?.attributes["ai.provider"] ?? root.attributes["ai.provider"];
  const model = modelSpans[0]?.attributes["ai.model"];
  const summary = {
    traceId: hex(32),
    startedAt: new Date(startedAtMs).toISOString(),
    durationMs: end,
    rootName: root.name,
    ...(typeof provider === "string" ? { provider } : {}),
    ...(typeof model === "string" ? { model } : {}),
    status: trace.spans.some((s) => s.status === "error") ? "error" : "ok",
    spanCount: trace.spans.length,
    ...(sum("ai.tokens.input") !== undefined ? { tokensIn: sum("ai.tokens.input") } : {}),
    ...(sum("ai.tokens.output") !== undefined ? { tokensOut: sum("ai.tokens.output") } : {}),
    ...(sum("ai.cost.total") !== undefined ? { costUsd: sum("ai.cost.total") } : {}),
    ...(typeof root.attributes["decision.site"] === "string"
      ? { site: root.attributes["decision.site"] }
      : {}),
  };
  return { summary, spans: trace.spans };
}

// ---------------------------------------------------------------------------------------------
// The 25 traces: 14 generations (4 streamed), 7 decisions, 4 tool runs; three carry an error.
// ---------------------------------------------------------------------------------------------
const startedAt0 = Date.now();
const plan = [
  ...Array.from({ length: 9 }, () => ({ kind: "generate" })),
  ...Array.from({ length: 3 }, () => ({ kind: "stream" })),
  { kind: "generate", failTool: true },
  { kind: "stream", failModel: true },
  ...Array.from({ length: 7 }, () => ({ kind: "decide" })),
  ...Array.from({ length: 3 }, () => ({ kind: "tool" })),
  { kind: "tool", fail: true },
];
const TRACES = plan
  .map((p) => {
    const startedAtMs = startedAt0 - Math.floor(rand() * DAY_MS);
    if (p.kind === "decide") return decisionTrace(startedAtMs);
    if (p.kind === "tool") return toolTrace(startedAtMs, { fail: p.fail });
    return generationTrace(startedAtMs, {
      stream: p.kind === "stream",
      failModel: p.failModel,
      failTool: p.failTool,
    });
  })
  .sort((a, b) => b.summary.startedAt.localeCompare(a.summary.startedAt));
const BY_ID = new Map(TRACES.map((t) => [t.summary.traceId, t]));

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------
const JSON_TYPE = { "content-type": "application/json; charset=utf-8" };
const requestId = () => `mock-${hex(8)}`;
function sendData(res, data) {
  res.writeHead(200, JSON_TYPE);
  res.end(JSON.stringify({ data, metadata: { requestId: requestId(), timestamp: now() } }));
  return true;
}
function sendError(res, status, code, message) {
  res.writeHead(status, JSON_TYPE);
  res.end(
    JSON.stringify({
      error: { code, message },
      metadata: { requestId: requestId(), timestamp: now() },
    }),
  );
  return true;
}

export async function handle(req, res, url) {
  const path = url.pathname;
  if (path !== "/api/dashboard/traces" && !path.startsWith("/api/dashboard/traces/")) return false;
  if (req.method !== "GET")
    return sendError(res, 405, "DASHBOARD_VALIDATION", "Traces are read-only");
  if (OFF)
    return sendError(
      res,
      404,
      "DASHBOARD_NOT_FOUND",
      "Traces are not available on this server: telemetry is off (set NEUROLINK_TELEMETRY=1).",
    );

  if (path === "/api/dashboard/traces") {
    const provider = url.searchParams.get("provider") || "";
    const status = url.searchParams.get("status") || "";
    if (status && status !== "ok" && status !== "error")
      return sendError(res, 400, "DASHBOARD_VALIDATION", "status must be ok or error");
    const matching = TRACES.filter(
      (t) =>
        (!provider || t.summary.provider === provider) && (!status || t.summary.status === status),
    );
    const page = pageOf(matching.map((t) => t.summary), url);
    return sendData(res, {
      traces: page.items,
      total: TRACES.length,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    });
  }

  const traceId = decodeURIComponent(path.slice("/api/dashboard/traces/".length));
  const trace = BY_ID.get(traceId);
  if (!trace)
    return sendError(
      res,
      404,
      "DASHBOARD_NOT_FOUND",
      `No trace ${traceId} in the last ${RETAINED} kept`,
    );
  return sendData(res, { ...trace.summary, spans: trace.spans });
}
