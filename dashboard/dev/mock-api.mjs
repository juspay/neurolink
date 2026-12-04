#!/usr/bin/env node
// A stand-in for the NeuroLink server's dashboard routes, for front-end work and screenshots without the
// real server. Shapes follow src/lib/types/dashboard.ts. Every number here is synthetic.
//   node dev/mock-api.mjs            # :8788, what vite.config.ts proxies to by default
//   MOCK_SIGNED_OUT=1 node dev/mock-api.mjs   # every /api call answers 401, to see the sign-in gate
//   MOCK_BUDGET_LIMIT=2 node dev/mock-api.mjs  # a $2/day default limit (budgets are opt-in: no limit otherwise)
//   MOCK_NOT_OPERATOR=1 node dev/mock-api.mjs  # signed in as a member: no Admin nav, admin routes answer 403
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 8788);
const SIGNED_OUT = process.env.MOCK_SIGNED_OUT === "1";
const now = () => new Date().toISOString();
const midnight = () => {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.toISOString();
};

// Budgets are opt-in on the server: `dailyLimitUsd: null` means no limit applies (the default).
const LIMIT = process.env.MOCK_BUDGET_LIMIT ? Number(process.env.MOCK_BUDGET_LIMIT) : null;
const budget = {
  dailyLimitUsd: LIMIT,
  limitSource: LIMIT === null ? "none" : "default",
  spentUsd: 0.84,
  remainingUsd: LIMIT === null ? null : Math.max(0, Math.round((LIMIT - 0.84) * 100) / 100),
  resetsAt: midnight(),
  ownKeyProviders: [],
};
const user = { id: "g-1", email: "alex.rivera@example.com", name: "Alex Rivera", operator: process.env.MOCK_NOT_OPERATOR !== "1" };
const me = { user, budget, server: { version: "12.58.0", ownKeysEnabled: true, stdioMcpAllowed: true } };

const P = (id, name, kinds, configured, health, extra = {}) => ({
  id, name, kinds, configured, health, models: [], ownKey: false, ...extra,
});
const providers = [
  P("anthropic", "Anthropic", ["generate", "stream"], true, "live", { origin: "server", defaultModel: "claude-sonnet-5-5", models: ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"] }),
  P("litellm", "LiteLLM", ["generate", "stream", "embed"], true, "live", { origin: "server", acceptsBaseURL: true, defaultModel: "gateway", models: ["gpt-5.1", "gemini-3-pro"] }),
  P("vertex", "Vertex", ["generate", "stream", "embed"], true, "degraded", { origin: "server", note: "429 RESOURCE_EXHAUSTED · 3 min ago", models: ["gemini-3-pro"] }),
  P("ollama", "Ollama", ["generate", "stream", "embed"], true, "unknown", { origin: "server", acceptsBaseURL: true, models: ["llama3.2:latest"] }),
  ...["openai", "google-ai", "bedrock", "azure", "mistral", "openrouter", "cerebras", "deepseek", "openai-compatible"].map((id) =>
    P(id, id.replace(/(^|-)(\w)/g, (_, s, c) => (s ? " " : "") + c.toUpperCase()), ["generate", "stream"], false, "unconfigured"),
  ),
  P("xor", "XOR", ["decide"], true, "live", { defaultModel: "xor-latest" }),
  ...["typesafe", "laya", "subq", "perplexity-decider", "cloudflare-clef", "openai-decisions", "scaledown"].map((id) =>
    P(id, id, ["decide"], false, "unconfigured"),
  ),
  P("whistle", "Whistle", ["transcribe"], true, "live", { note: "built-in, local" }),
  ...["whisper", "deepgram", "elevenlabs-stt", "google-stt"].map((id) => P(id, id, ["transcribe"], false, "unconfigured")),
  P("voyage", "Voyage", ["embed"], false, "unconfigured"),
  P("jina", "Jina", ["embed"], false, "unconfigured"),
];
const catalog = {
  providers,
  decisionProviders: [{ id: "xor", name: "XOR", configured: true, isDefault: true, model: "xor-latest", limits: { maxStateTokens: 120000, maxQuestions: 128 } }],
  sttProviders: [{ id: "whistle", name: "Whistle", configured: true, isDefault: true, streaming: true }],
  defaultsNotice: [
    "Deepgram, Whisper and Google STT have no key — Whistle (built-in, local) is the default engine.",
    "Decide runs on XOR; TypeSafe and Laya are not configured.",
  ],
  generatedAt: now(),
};

const agents = [
  { id: "a1", userId: user.id, name: "Refund triage", description: "Reads a refund ticket, checks the order in Jira and drafts the reply.", systemPrompt: "You are the refund triage assistant for the merchant support desk. For each ticket: identify the order, check its payment and shipping state with the tools you have, decide whether the refund policy applies, and draft a short reply to the customer. Never promise a refund you could not verify; when unsure, say what is missing and ask.", provider: "anthropic", model: "claude-sonnet-5-5", tools: ["a", "b", "c", "d"], mcpServers: ["jira"], skills: [], collections: [], hitl: true, runs: 23, createdAt: now(), updatedAt: now() },
  { id: "a2", userId: user.id, name: "Docs QA", description: "Answers questions from the product docs with citations.", systemPrompt: "Answer only from the docs collection attached to you. Quote the page you used. If the docs do not cover the question, say so in one sentence instead of guessing.", provider: "litellm", model: "gpt-5.1", tools: ["a", "b"], mcpServers: [], skills: [], collections: ["docs"], hitl: false, runs: 61, createdAt: now(), updatedAt: now() },
  { id: "a3", userId: user.id, name: "Dispute summariser", description: "Turns a dispute thread into a one-paragraph summary for the ops channel.", systemPrompt: "Summarise the dispute thread in one paragraph: who raised it, the amount, the current state, the next action and its owner. Plain language, no bullet points, no speculation.", provider: "anthropic", model: "claude-haiku-5-5", tools: ["a", "b", "c"], mcpServers: ["jira", "slack"], skills: [], collections: [], hitl: false, runs: 8, createdAt: now(), updatedAt: now() },
];
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const sessions = [
  { id: "s1", title: "Refund policy Q&A over docs", messageCount: 14, updatedAt: ago(12) },
  { id: "s2", title: "UPI dispute summariser — test run", messageCount: 6, updatedAt: ago(61) },
  { id: "s3", title: "Live captions · hi-IN", messageCount: 1, updatedAt: ago(130) },
  { id: "s4", title: "Merchant onboarding checklist", messageCount: 9, updatedAt: ago(1500) },
];
const today = new Date().toISOString().slice(0, 10);
const usage = {
  from: today, to: today,
  totals: { requests: 37, tokensIn: 151_000, tokensOut: 31_400, costUsd: 0.84 },
  byDay: [{ day: today, requests: 37, costUsd: 0.84, tokensIn: 151_000, tokensOut: 31_400 }],
  byProvider: [
    { provider: "anthropic", model: "claude-sonnet-5-5", requests: 19, tokensIn: 98_000, tokensOut: 21_000, costUsd: 0.61, ownKey: false },
    { provider: "litellm", model: "gpt-5.1", requests: 6, tokensIn: 53_000, tokensOut: 10_400, costUsd: 0.23, ownKey: false },
    { provider: "xor", model: "xor-latest", requests: 12, tokensIn: 0, tokensOut: 0, costUsd: 0, ownKey: false },
  ],
  budget,
};
// Usage over the requested range: today's fixture is day 0; earlier days are a deterministic
// weekday-shaped scale of it, and the totals and per-provider rows follow the same sum.
const usageForDays = (days) => {
  const n = Math.max(1, Math.min(90, Number(days) || 1));
  const byDay = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000);
    const weekend = d.getUTCDay() === 0 || d.getUTCDay() === 6;
    const scale = i === 0 ? 1 : (weekend ? 0.25 : 0.6 + ((i * 7) % 5) * 0.15);
    const base = usage.byDay[0];
    byDay.push({
      day: d.toISOString().slice(0, 10),
      requests: Math.round(base.requests * scale),
      costUsd: Math.round(base.costUsd * scale * 100) / 100,
      tokensIn: Math.round(base.tokensIn * scale),
      tokensOut: Math.round(base.tokensOut * scale),
    });
  }
  const sum = (k) => byDay.reduce((a, r) => a + r[k], 0);
  const factor = sum("costUsd") / usage.totals.costUsd;
  return {
    ...usage,
    from: byDay[0].day,
    to: byDay[byDay.length - 1].day,
    totals: { requests: sum("requests"), tokensIn: sum("tokensIn"), tokensOut: sum("tokensOut"), costUsd: Math.round(sum("costUsd") * 100) / 100 },
    byDay,
    byProvider: usage.byProvider.map((r) => ({
      ...r,
      requests: Math.round(r.requests * factor),
      tokensIn: Math.round(r.tokensIn * factor),
      tokensOut: Math.round(r.tokensOut * factor),
      costUsd: Math.round(r.costUsd * factor * 100) / 100,
    })),
  };
};
let keys = [];

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const ok = (res, data) => json(res, 200, { data, metadata: { requestId: "mock", timestamp: now() } });
const err = (res, status, code, message) => json(res, status, { error: { code, message } });


// Every dev/mock-<name>.mjs that exports `handle(req, res, url, body)` (or legacy `handlePlatform`) is
// consulted in name order before the built-in routes, so a surface can stub its routes in its own file.
import { readdirSync } from "node:fs";
import { pageOf } from "./paging.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const modules = [];
for (const f of readdirSync(here).filter((n) => /^mock-.+\.mjs$/.test(n) && n !== "mock-api.mjs" && n !== "paging.mjs").sort()) {
  const m = await import(join(here, f)).catch((e) => (console.error(`mock: could not load ${f}: ${e.message}`), null));
  const fn = m?.handle ?? m?.handlePlatform;
  if (fn) modules.push({ name: f, fn });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// What GET /api/dashboard/providers/:id/models answers (server: providerModels.ts). LiteLLM plays the
// live situation: the gateway lists models but the key's budget is spent, so it is unavailable; Ollama's
// listing fails; Vertex cannot list and is offered unverified; a custom endpoint lists live.
const MODEL_LISTS = {
  anthropic: { models: ["claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5"], source: "live", defaultModel: "claude-sonnet-5-5", available: true, verified: true },
  litellm: { models: [], source: "none", available: false, verified: true, reason: "the gateway lists models, but this key has no budget left, so every call would be refused" },
  ollama: { models: [], source: "none", available: false, verified: false, reason: "the provider could not be reached to list its models" },
  vertex: { models: ["gemini-3-pro", "gemini-2.5-flash"], source: "catalog", defaultModel: "gemini-3-pro", available: true, verified: false, detail: "This provider has no model list to ask, so it is offered on its configuration alone; these are the package's known models, or type another id." },
};
function modelsFor(id) {
  if (id.startsWith("custom:")) {
    const endpoint = keys.find((k) => k.provider === id);
    if (!endpoint) return null;
    return /refuse|private/i.test(endpoint.baseURL)
      ? { models: [], source: "none", available: false, verified: false, reason: "the provider refused this key (HTTP 401)" }
      : { models: ["my-model-large", "my-model-small"], source: "live", defaultModel: "my-model-large", available: true, verified: true };
  }
  const own = keys.find((k) => k.provider === id);
  if (own) return { models: [`${id}-own-model`], source: "live", defaultModel: `${id}-own-model`, available: true, verified: true };
  return MODEL_LISTS[id] ?? { models: [], source: "none", available: false, verified: false, reason: `${id} is not set up on this server; add your own key for it in Settings` };
}
const customProviders = () =>
  keys.filter((k) => k.provider.startsWith("custom:")).map((k) => ({
    id: k.provider, name: k.name, kinds: ["generate", "stream"], configured: true, health: "unknown", note: "your endpoint",
    models: [], ownKey: true, origin: "yours", custom: true, acceptsBaseURL: true, baseURL: k.baseURL,
  }));
const catalogNow = () => ({
  ...catalog,
  providers: [
    ...providers.map((p) => {
      const own = keys.some((k) => k.provider === p.id);
      const known = MODEL_LISTS[p.id];
      return {
        ...p,
        ...(own ? { configured: true, ownKey: true, origin: "yours", health: p.health === "unconfigured" ? "unknown" : p.health } : {}),
        ...(known && !own ? { available: known.available, ...(known.reason ? { unavailableReason: known.reason } : {}) } : {}),
      };
    }),
    ...customProviders(),
  ],
  generatedAt: now(),
});

async function streamAgent(req, res, body) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const send = (obj) => res.write("data: " + (typeof obj === "string" ? obj : JSON.stringify({ ...obj, timestamp: Date.now() })) + "\n\n");
  const text = typeof body?.input === "string" ? body.input : (body?.input?.text ?? "");
  const provider = body?.provider || "anthropic";
  const model = body?.model || (provider === "litellm" ? "gpt-5.1" : "claude-sonnet-5-5");
  // The server reports a provider refusal as an SSE `error` event on a 200 stream, never as HTTP 500.
  const refusal =
    provider === "litellm" && !keys.some((k) => k.provider === "litellm")
      ? { code: "PROVIDER_QUOTA_EXCEEDED", status: 402, message: "litellm refused the request: this key has no budget or quota left. Pick another provider or add your own key in Settings." }
      : /refused|missing/i.test(model)
        ? { code: "PROVIDER_MODEL_UNAVAILABLE", status: 400, message: `The model "${model}" is not available on ${provider} for this key; pick another model.` }
        : null;
  if (refusal) {
    send({ type: "error", error: refusal });
    send("[DONE]");
    return res.end();
  }
  let closed = false;
  req.on("close", () => (closed = true));
  // A tool-using turn when the message mentions a document; otherwise a plain streamed reply.
  if (/refund|policy|doc/i.test(text)) {
    send({ type: "tool-call", toolName: "search_knowledge_base", toolCallId: "tc1", args: { query: text.slice(0, 60), topK: 3 } });
    await sleep(500);
    send({ type: "tool-result", toolName: "search_knowledge_base", toolCallId: "tc1", result: { hits: 3, top: "refund-policy.md#eligibility" } });
    await sleep(200);
  }
  const reply = 'Here is what I found for **"' + text.slice(0, 80) + '"** (mock reply from `' + provider + " · " + model + '`):\n\n- Refunds are eligible within **14 days** of capture for cards and **7 days** for UPI.\n- Partial refunds are allowed once per transaction; the remainder must be a full refund.\n- A 429 from an upstream provider is retried on the fallback chain, never silently dropped.\n\nWant me to draft the merchant-facing wording?';
  for (const word of reply.split(/(?<=\s)/)) {
    if (closed) return;
    send({ type: "text", content: word });
    await sleep(18);
  }
  send({ type: "finish", reason: "stop", usage: { input: 412 + text.length, output: reply.length / 4 | 0, total: 412 + text.length + (reply.length / 4 | 0) } });
  send("[DONE]");
  res.end();
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const path = url.pathname;
  const body = req.method === "GET" ? null : await new Promise((r) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => r(s ? JSON.parse(s) : {})); });
  if (SIGNED_OUT && path.startsWith("/api/") && !path.startsWith("/api/health")) return err(res, 401, "DASHBOARD_UNAUTHENTICATED", "Sign in to continue");
  // Tools, MCP, memory detail and skills live in dev/mock-platform.mjs (shapes mirror the real route files).
  for (const m of modules) if (await m.fn(req, res, url, body)) return;
  // Chat: the real `/api/agent/stream` is SSE — one `data: <StreamEvent JSON>` frame per chunk, then `data: [DONE]`.
  if (path === "/api/agent/stream" && req.method === "POST") return streamAgent(req, res, body);
  if (path === "/api/health") return ok(res, { status: "ok" });
  if (path === "/api/auth/me") return ok(res, me);
  if (path === "/api/auth/logout") return ok(res, null);
  if (path === "/api/auth/google") { res.writeHead(302, { location: "/" }); return res.end(); }
  if (path === "/api/dashboard/catalog") return ok(res, catalogNow());
  { const m = /^\/api\/dashboard\/providers\/([^/]+)\/models$/.exec(path); if (m) { await sleep(250); const listing = modelsFor(decodeURIComponent(m[1])); return listing ? ok(res, listing) : err(res, 404, "DASHBOARD_NOT_FOUND", "No such endpoint"); } }
  if (path === "/api/dashboard/endpoints" && req.method === "GET") return ok(res, keys.filter((k) => k.provider.startsWith("custom:")).map((k) => ({ id: k.provider, slug: k.provider.slice(7), name: k.name, baseURL: k.baseURL, last4: k.last4, createdAt: k.createdAt })));
  if (path === "/api/dashboard/endpoints" && req.method === "POST") {
    const slug = String(body.name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (!slug) return err(res, 400, "DASHBOARD_VALIDATION", "The name needs at least one letter or digit.");
    if (!/^https?:\/\//.test(body.baseURL ?? "")) return err(res, 400, "DASHBOARD_ENDPOINT_REFUSED", "That base URL cannot be used: the base URL must use http or https.");
    if (/\/\/(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(body.baseURL)) return err(res, 400, "DASHBOARD_ENDPOINT_REFUSED", "That base URL cannot be used: the base URL points at a private, loopback or link-local address, which only an operator may use.");
    const k = { provider: `custom:${slug}`, name: body.name, baseURL: String(body.baseURL).replace(/\/+$/, ""), last4: String(body.apiKey ?? "").slice(-4), createdAt: now() };
    keys = [...keys.filter((x) => x.provider !== k.provider), k];
    return ok(res, { id: k.provider, slug, name: k.name, baseURL: k.baseURL, last4: k.last4, createdAt: k.createdAt });
  }
  if (path.startsWith("/api/dashboard/endpoints/") && req.method === "DELETE") { const id = `custom:${decodeURIComponent(path.split("/").pop())}`; keys = keys.filter((k) => k.provider !== id); return ok(res, { id, deleted: true }); }
  if (path === "/api/dashboard/budget") return ok(res, budget);
  if (path === "/api/dashboard/usage") return ok(res, usageForDays(url.searchParams.get("days")));
  if (path === "/api/dashboard/agents" && req.method === "GET") {
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const list = [...agents].filter((a) => !q || a.name.toLowerCase().includes(q)).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return ok(res, pageOf(list, url));
  }
  if (path === "/api/dashboard/agents" && req.method === "POST") { const a = { ...body, id: `a${agents.length + 1}`, userId: user.id, runs: 0, createdAt: now(), updatedAt: now() }; agents.push(a); return ok(res, a); }
  if (path.startsWith("/api/dashboard/agents/")) { const id = path.split("/").pop(); const a = agents.find((x) => x.id === id); if (!a) return err(res, 404, "DASHBOARD_NOT_FOUND", "No such agent"); if (req.method === "DELETE") { agents.splice(agents.indexOf(a), 1); return ok(res, null); } if (req.method === "PUT") Object.assign(a, body, { updatedAt: now() }); return ok(res, a); }
  if (path === "/api/dashboard/keys" && req.method === "GET") return ok(res, keys);
  if (path.startsWith("/api/dashboard/keys/")) { const provider = decodeURIComponent(path.split("/").pop()); if (req.method === "DELETE") { keys = keys.filter((k) => k.provider !== provider); return ok(res, null); } const k = { provider, last4: String(body.apiKey ?? "").slice(-4), createdAt: now(), ...(body.extra?.baseURL ? { baseURL: body.extra.baseURL } : {}) }; keys = [...keys.filter((x) => x.provider !== provider), k]; return ok(res, k); }
  if (path === "/api/memory/sessions") {
    const page = pageOf(sessions, url);
    return ok(res, { sessions: page.items, total: sessions.length, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) });
  }
  return err(res, 404, "DASHBOARD_NOT_FOUND", `No mock for ${req.method} ${path}`);
}).listen(PORT, "127.0.0.1", () => console.log(`mock NeuroLink API on http://127.0.0.1:${PORT} ${SIGNED_OUT ? "(signed out)" : ""}`));
