// Development mock for signed-in apps (Settings) and the operator Admin page, loaded by dev/mock-api.mjs.
//   GET  /api/dashboard/apps                          → DashboardPage<DashboardAppGrant> (the signed-in person's apps)
//   POST /api/auth/app/revoke { id }                  → { revoked: boolean }
//   GET  /api/dashboard/admin/totals                  → DashboardAdminTotals
//   GET  /api/dashboard/admin/users                   → DashboardPage<DashboardAdminUser> (?limit=&cursor=&q=)
//   GET  /api/dashboard/admin/users/:id/events        → DashboardPage<DashboardSttEventRecord>
//   GET  /api/dashboard/admin/users/:id               → DashboardAdminUserDetail
//   GET  /api/dashboard/admin/users/:id/telemetry     → DashboardAdminTelemetryResponse (?hours=&limit=)
//   PUT  /api/dashboard/admin/users/:id/budget        → DashboardBudgetStatus
//   PUT  /api/dashboard/admin/users/:id/status        → { id, disabled, revokedApps }
//   POST /api/dashboard/admin/users/:id/apps/revoke   → { revoked: number }
// Env: MOCK_NOT_OPERATOR=1 (admin routes answer 403), MOCK_TELEMETRY_OFF=1 (telemetry not configured),
// MOCK_BUDGET_LIMIT=<usd> (the server-wide default daily limit; none when unset).
// Shapes follow the `// ── Operator admin ──` and `// ── App sign-in ──` blocks of src/lib/types/dashboard.ts.
// Every person, number and event here is synthetic.

import { pageOf } from "./paging.mjs";

const NOT_OPERATOR = process.env.MOCK_NOT_OPERATOR === "1";
const TELEMETRY_OFF = process.env.MOCK_TELEMETRY_OFF === "1";
const DEFAULT_LIMIT = process.env.MOCK_BUDGET_LIMIT ? Number(process.env.MOCK_BUDGET_LIMIT) : null;
const SELF_ID = "g-1";

const now = () => new Date().toISOString();
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const daysAgo = (d) => ago(d * 1440);
const midnight = () => {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.toISOString();
};
const round = (n) => Math.round(n * 10000) / 10000;

let grantSeq = 100;
const grant = (clientId, clientName, deviceName, createdDays, usedMin) => ({
  id: `fam_${(grantSeq++).toString(36)}${clientId.slice(0, 3)}`,
  clientId,
  clientName,
  ...(deviceName ? { deviceName } : {}),
  createdAt: daysAgo(createdDays),
  lastUsedAt: ago(usedMin),
  refreshExpiresAt: new Date(Date.now() + 60 * 86_400_000 - usedMin * 60_000).toISOString(),
});

// One record per person: what the server knows, plus the spend that drives the usage windows.
const USERS = [
  {
    id: SELF_ID, email: "alex.rivera@example.com", name: "Alex Rivera", operator: true, disabled: false,
    firstSeen: daysAgo(31), webSeenMin: 3, spend: [0.84, 4.9, 18.2], requests: [37, 210, 860],
    apps: [grant("vaani", "Vaani", "Alex's MacBook Pro", 12, 4), grant("vaani", "Vaani", "Pixel 9", 3, 95)],
  },
  {
    id: "g-2", email: "ananya.rao@example.com", name: "Ananya Rao", operator: false, disabled: false,
    firstSeen: daysAgo(24), webSeenMin: 42, spend: [1.37, 6.12, 21.4], requests: [64, 301, 1140],
    apps: [grant("vaani", "Vaani", "ananya-thinkpad", 20, 11)], override: { mode: "limit", dailyUsd: 5 },
  },
  {
    id: "g-3", email: "rohit.menon@example.com", name: "Rohit Menon", operator: false, disabled: false,
    firstSeen: daysAgo(18), webSeenMin: 260, spend: [0.12, 1.8, 7.75], requests: [9, 88, 342], apps: [],
  },
  {
    id: "g-4", email: "meera.iyer@example.com", name: "Meera Iyer", operator: true, disabled: false,
    firstSeen: daysAgo(30), webSeenMin: 1500, spend: [0, 2.44, 11.02], requests: [0, 120, 480],
    apps: [grant("neurolink-cli", "NeuroLink CLI", null, 9, 2900)], override: { mode: "none" },
  },
  {
    id: "g-5", email: "kabir.shah@example.com", name: "Kabir Shah", operator: false, disabled: false,
    firstSeen: daysAgo(6), webSeenMin: 18, spend: [2.91, 3.6, 3.6], requests: [118, 150, 150],
    apps: [grant("vaani", "Vaani", "Kabir's iPhone", 5, 18), grant("vaani", "Vaani", "Kabir's Mac mini", 6, 60), grant("neurolink-cli", "NeuroLink CLI", "kabir-dev", 2, 700)],
  },
  {
    id: "g-6", email: "deepa.n@example.com", name: "", operator: false, disabled: true,
    firstSeen: daysAgo(27), webSeenMin: 9000, spend: [0, 0, 1.04], requests: [0, 0, 51], apps: [],
  },
  {
    id: "g-7", email: "sanjay.kulkarni@example.com", name: "Sanjay Kulkarni", operator: false, disabled: false,
    firstSeen: daysAgo(2), webSeenMin: 2700, spend: [0, 0.31, 0.31], requests: [0, 14, 14], apps: [],
  },
];

const PROVIDERS = [
  { provider: "anthropic", model: "claude-sonnet-5-5", share: 0.55, tokensPerUsd: 120_000 },
  { provider: "litellm", model: "gpt-5.1", share: 0.25, tokensPerUsd: 180_000 },
  { provider: "whistle", model: "whistle-base", share: 0, tokensPerUsd: 0 },
  { provider: "xor", model: "xor-latest", share: 0.2, tokensPerUsd: 400_000 },
];
const EVENT_TYPES = ["dictation.started", "dictation.finished", "correction.applied", "hotkey.pressed", "dictation.error", "upload.failed"];

function lastActive(u) {
  const times = [ago(u.webSeenMin), ...u.apps.map((a) => a.lastUsedAt)];
  return times.sort().at(-1);
}

function budgetFor(u) {
  const o = u.override;
  const limit = o?.mode === "limit" ? o.dailyUsd : o?.mode === "none" ? null : DEFAULT_LIMIT;
  const limitSource = o ? "user" : DEFAULT_LIMIT === null ? "none" : "default";
  const spent = u.spend[0];
  return {
    dailyLimitUsd: limit,
    limitSource,
    spentUsd: spent,
    remainingUsd: limit === null ? null : round(Math.max(0, limit - spent)),
    resetsAt: midnight(),
    ownKeyProviders: u.id === "g-2" ? ["openai"] : [],
  };
}

function rowOf(u) {
  const win = (i) => ({ requests: u.requests[i], costUsd: u.spend[i] });
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    firstSeen: u.firstSeen,
    lastActive: lastActive(u),
    signInMethods: u.apps.length > 0 ? ["web", "app"] : ["web"],
    operator: u.operator,
    disabled: u.disabled,
    apps: u.apps,
    usage: { today: win(0), last7d: win(1), last30d: win(2) },
    budget: budgetFor(u),
    ...(u.override ? { budgetOverride: u.override } : {}),
  };
}

function eventsOf(u) {
  if (u.apps.length === 0) return [];
  const out = [];
  const base = Math.floor(Date.now() / 1000);
  const n = Math.min(24, 4 + u.requests[1] / 12);
  for (let i = 0; i < n; i++) {
    const g = u.apps[i % u.apps.length];
    const type = EVENT_TYPES[(i * 7 + u.id.length) % EVENT_TYPES.length];
    const ts = base - i * 1260 - (i % 3) * 37;
    out.push({
      id: `ev_${u.id}_${i}`,
      ts,
      type,
      ...(type.startsWith("dictation") ? { call_id: `stt_${(ts % 100000).toString(36)}` } : {}),
      data:
        type === "dictation.finished"
          ? { durationMs: 2400 + i * 130, words: 18 + (i % 9), engine: "whistle", language: "en-IN" }
          : type === "dictation.error"
            ? { code: "MIC_PERMISSION", retryable: false }
            : type === "upload.failed"
              ? { status: 502, attempt: 2 }
              : type === "correction.applied"
                ? { candidates: 3, accepted: 2 }
                : {},
      install_id: `inst_${g.id.slice(-6)}`,
      client: { name: g.clientName, version: "0.9.4", os: g.deviceName?.includes("iPhone") ? "iOS 20.1" : g.deviceName?.includes("Pixel") ? "Android 17" : "macOS 26.1" },
      user_id: u.id,
      user_email: u.email,
      grant_id: g.id,
      received_at: ts + 1,
    });
  }
  return out;
}

function tracesOf(u) {
  const out = [];
  for (let i = 0; i < Math.min(8, u.requests[0] + 2); i++) {
    const p = PROVIDERS[i % 2];
    out.push({
      traceId: `${u.id.replace("-", "")}${(9_000_000 + i * 7919).toString(16)}abcdef0123456789`.slice(0, 32),
      startedAt: ago(7 + i * 23),
      durationMs: 900 + i * 410,
      rootName: i % 3 === 2 ? "neurolink.decide" : "neurolink.stream",
      provider: i % 3 === 2 ? "xor" : p.provider,
      model: i % 3 === 2 ? "xor-latest" : p.model,
      status: i === 4 ? "error" : "ok",
      spanCount: 3 + (i % 5),
      tokensIn: 1200 + i * 300,
      tokensOut: 300 + i * 40,
      costUsd: i % 3 === 2 ? 0 : round(0.004 + i * 0.0021),
    });
  }
  return out;
}

function detailOf(u) {
  return {
    ...rowOf(u),
    usageByProvider: PROVIDERS.filter((p) => p.share > 0 || u.apps.length > 0).map((p, i) => {
      const cost = round(u.spend[2] * p.share);
      const tokens = Math.round(cost * p.tokensPerUsd);
      return {
        provider: p.provider,
        model: p.model,
        requests: p.share > 0 ? Math.round(u.requests[2] * p.share) : Math.round(u.requests[2] * 0.3),
        tokensIn: Math.round(tokens * 0.82),
        tokensOut: Math.round(tokens * 0.18),
        costUsd: cost,
        ownKey: u.id === "g-2" && i === 1,
      };
    }).filter((r) => r.requests > 0),
    events: eventsOf(u),
    traces: tracesOf(u),
  };
}

function telemetryOf(u, hours, limit) {
  if (TELEMETRY_OFF) return { configured: false, records: [], failedStreams: [] };
  const records = [];
  const span = hours * 3600_000;
  const count = Math.min(limit, u.disabled ? 0 : Math.max(0, Math.round(u.requests[0] / 3) + Math.min(hours, 12)));
  for (let i = 0; i < count; i++) {
    const at = new Date(Date.now() - ((i + 1) * span) / (count + 1));
    const kind = i % 4;
    records.push({
      stream: kind === 3 ? "neurolink_traces" : "neurolink_logs",
      timestamp: at.toISOString(),
      severity: kind === 1 ? "WARN" : i % 9 === 5 ? "ERROR" : "INFO",
      body:
        kind === 0
          ? "POST /api/agent/stream 200"
          : kind === 1
            ? "provider vertex answered 429 RESOURCE_EXHAUSTED; retried on anthropic"
            : kind === 2
              ? "transcribe: whistle final pass 2.4s (en-IN)"
              : "neurolink.stream",
      attributes: {
        enduser_id: u.id,
        "service.name": "neurolink-server",
        ...(kind === 3 ? { "ai.provider": "anthropic", "ai.model": "claude-sonnet-5-5", duration_ms: 1400 + i * 37 } : {}),
        ...(kind === 0 ? { "http.status_code": 200, "http.route": "/api/agent/stream" } : {}),
        ...(kind === 1 ? { retry: true, from_provider: "vertex" } : {}),
        grant_id: u.apps[0]?.id ?? null,
      },
    });
  }
  return { configured: true, records, failedStreams: u.id === "g-5" ? ["vaani_events"] : [] };
}

function totals() {
  const rows = USERS.map(rowOf);
  const dayMs = 86_400_000;
  const activeWithin = (ms) => rows.filter((r) => Date.now() - new Date(r.lastActive).getTime() < ms).length;
  const eventsByType = {};
  for (const u of USERS) for (const e of eventsOf(u)) eventsByType[e.type] = (eventsByType[e.type] ?? 0) + 1;
  const errors7d = Object.entries(eventsByType).filter(([t]) => /error|fail/i.test(t)).reduce((n, [, c]) => n + c, 0);
  const sum = (f) => USERS.reduce((n, u) => n + f(u), 0);
  return {
    users: USERS.length,
    disabledUsers: USERS.filter((u) => u.disabled).length,
    activeToday: activeWithin(dayMs),
    active7d: activeWithin(7 * dayMs),
    dictations: { today: sum((u) => (u.apps.length ? Math.round(u.requests[0] * 0.4) : 0)), last7d: sum((u) => (u.apps.length ? Math.round(u.requests[1] * 0.4) : 0)) },
    requests: { today: sum((u) => u.requests[0]), last7d: sum((u) => u.requests[1]) },
    costUsd: { today: round(sum((u) => u.spend[0])), last7d: round(sum((u) => u.spend[1])) },
    eventsByType,
    errors7d,
    activeAppTokens: sum((u) => u.apps.length),
  };
}

// ---------------------------------------------------------------------------------------------
const JSON_TYPE = { "content-type": "application/json; charset=utf-8" };
function sendData(res, data) {
  res.writeHead(200, JSON_TYPE);
  res.end(JSON.stringify({ data, metadata: { requestId: `mock-admin-${Date.now().toString(36)}`, timestamp: now() } }));
  return true;
}
function sendError(res, status, code, message) {
  res.writeHead(status, JSON_TYPE);
  res.end(JSON.stringify({ error: { code, message }, metadata: { requestId: "mock-admin", timestamp: now() } }));
  return true;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function handle(req, res, url, body) {
  const path = url.pathname;
  // The analytics routes are dev/mock-analytics.mjs's.
  if (path.startsWith("/api/dashboard/admin/analytics")) return false;
  const self = USERS.find((u) => u.id === SELF_ID);

  if (path === "/api/dashboard/apps" && req.method === "GET") return sendData(res, pageOf(self.apps, url));
  if (path === "/api/auth/app/revoke" && req.method === "POST") {
    const id = typeof body?.id === "string" ? body.id : "";
    if (!id) return sendError(res, 400, "DASHBOARD_VALIDATION", "Name the grant to revoke ({ id }).");
    const before = self.apps.length;
    self.apps = self.apps.filter((a) => a.id !== id);
    return sendData(res, { revoked: self.apps.length < before });
  }

  if (!path.startsWith("/api/dashboard/admin/")) return false;
  if (NOT_OPERATOR) return sendError(res, 403, "DASHBOARD_FORBIDDEN", "Only operators can use the admin views.");
  await sleep(200);

  if (path === "/api/dashboard/admin/totals" && req.method === "GET") return sendData(res, totals());
  if (path === "/api/dashboard/admin/users" && req.method === "GET") {
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const rows = USERS.map(rowOf)
      .filter((r) => !q || r.email.toLowerCase().includes(q) || r.name.toLowerCase().includes(q))
      .sort((a, b) => (a.lastActive < b.lastActive ? 1 : -1));
    return sendData(res, pageOf(rows, url));
  }

  const m = /^\/api\/dashboard\/admin\/users\/([^/]+)(\/telemetry|\/events|\/budget|\/status|\/apps\/revoke)?$/.exec(path);
  if (!m) return sendError(res, 404, "DASHBOARD_NOT_FOUND", `No admin route ${req.method} ${path}`);
  const u = USERS.find((x) => x.id === decodeURIComponent(m[1]));
  if (!u) return sendError(res, 404, "DASHBOARD_NOT_FOUND", "No such user.");
  const sub = m[2] ?? "";

  if (sub === "" && req.method === "GET") return sendData(res, detailOf(u));
  if (sub === "/events" && req.method === "GET") return sendData(res, pageOf(eventsOf(u), url));
  if (sub === "/telemetry" && req.method === "GET") {
    const hours = Math.min(168, Math.max(1, Number(url.searchParams.get("hours")) || 24));
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    return sendData(res, telemetryOf(u, hours, limit));
  }
  if (sub === "/budget" && req.method === "PUT") {
    const mode = body?.mode;
    if (mode === "default") delete u.override;
    else if (mode === "none") u.override = { mode: "none" };
    else if (mode === "limit") {
      const dailyUsd = Number(body?.dailyUsd);
      if (!Number.isFinite(dailyUsd) || dailyUsd < 0 || dailyUsd > 10_000)
        return sendError(res, 400, "DASHBOARD_VALIDATION", "dailyUsd must be a number from 0 to 10000.");
      u.override = { mode: "limit", dailyUsd };
    } else return sendError(res, 400, "DASHBOARD_VALIDATION", "mode must be default, none or limit.");
    return sendData(res, budgetFor(u));
  }
  if (sub === "/status" && req.method === "PUT") {
    if (typeof body?.disabled !== "boolean") return sendError(res, 400, "DASHBOARD_VALIDATION", "disabled must be a boolean.");
    if (body.disabled && u.id === SELF_ID)
      return sendError(res, 400, "DASHBOARD_VALIDATION", "An operator cannot disable their own account.");
    let revokedApps = 0;
    if (body.disabled) {
      revokedApps = u.apps.length;
      u.apps = [];
    }
    u.disabled = body.disabled;
    return sendData(res, { id: u.id, disabled: u.disabled, revokedApps });
  }
  if (sub === "/apps/revoke" && req.method === "POST") {
    const id = typeof body?.id === "string" ? body.id : "";
    const before = u.apps.length;
    u.apps = id ? u.apps.filter((a) => a.id !== id) : [];
    return sendData(res, { revoked: before - u.apps.length });
  }
  return sendError(res, 405, "DASHBOARD_VALIDATION", `${req.method} is not allowed on ${path}`);
}
