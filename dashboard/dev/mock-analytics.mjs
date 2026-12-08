// Development mock for the operator analytics routes (/analytics), loaded by dev/mock-api.mjs:
//   GET /api/dashboard/admin/analytics/overview|usage|voice|quality|errors?range=24h|7d|30d
//   GET /api/dashboard/admin/analytics/users|quality/calls|errors/groups?range=&limit=&cursor=
//   GET /api/dashboard/admin/analytics/users/:id?range=
// Shapes are the `// ── Analytics ──` block of src/lib/types/dashboard.ts. Every number is synthetic and
// seeded, so screenshots are stable. Env: MOCK_NOT_OPERATOR=1 (403), MOCK_OPENOBSERVE_DOWN=1 (partial
// answers with `unavailable: ["openobserve"]`).
import { pageOf } from "./paging.mjs";

const NOT_OPERATOR = process.env.MOCK_NOT_OPERATOR === "1";
const OO_DOWN = process.env.MOCK_OPENOBSERVE_DOWN === "1";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OO = "http://127.0.0.1:8799/openobserve/web";
const LANGFUSE = "https://langfuse.example.com/project/demo-project";

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function windowOf(range) {
  const now = Date.now();
  if (range === "24h") {
    const start = Math.floor(now / HOUR) * HOUR - 23 * HOUR;
    return { range, bucket: "hour", step: HOUR, start, end: now, previousStart: start - 24 * HOUR };
  }
  const days = range === "30d" ? 30 : 7;
  const start = Math.floor(now / DAY) * DAY - (days - 1) * DAY;
  return { range, bucket: "day", step: DAY, start, end: now, previousStart: start - days * DAY };
}

function meta(w) {
  return {
    window: {
      range: w.range,
      bucket: w.bucket,
      start: new Date(w.start).toISOString(),
      end: new Date(w.end).toISOString(),
      previousStart: new Date(w.previousStart).toISOString(),
    },
    generatedAt: new Date().toISOString(),
    unavailable: OO_DOWN ? ["openobserve"] : [],
  };
}

const scale = (range) => (range === "24h" ? 1 : range === "7d" ? 6 : 24);
const metric = (value, previous) => ({
  value,
  previous,
  change: value === null || previous === null || previous === 0 ? null : Math.round((value / previous - 1) * 1e4) / 1e4,
});
const oo = (v) => (OO_DOWN ? null : v);

function series(w, seed, base, wave = 0.5) {
  const r = rng(seed);
  const out = [];
  for (let t = w.start, i = 0; t < w.end; t += w.step, i++) {
    const hour = new Date(t).getUTCHours();
    const daily = w.bucket === "hour" ? 0.35 + 0.65 * Math.max(0, Math.sin(((hour - 3) / 24) * Math.PI * 2)) : 1;
    out.push({ t: new Date(t).toISOString(), value: OO_DOWN ? 0 : Math.round(base * daily * (1 - wave / 2 + wave * r())) });
  }
  return out;
}

const link = (label, query, stream = "default") => ({
  label,
  href: `${OO}/logs?stream_type=logs&stream=${stream}&period=7d&sql_mode=true&query=${Buffer.from(query).toString("base64url")}&org_identifier=default`,
  target: "openobserve",
});
const tracesLink = (label) => ({ label, href: `${OO}/traces?stream=default&period=7d&org_identifier=default`, target: "openobserve" });

function breakdown(pairs, withLinks = false) {
  const total = pairs.reduce((n, [, , c]) => n + c, 0);
  return pairs
    .filter(([, , c]) => c > 0)
    .sort((a, b) => b[2] - a[2])
    .map(([key, label, count]) => ({
      key,
      label,
      count,
      share: total ? Math.round((count / total) * 1e4) / 1e4 : 0,
      ...(withLinks ? { link: link(`${label} in OpenObserve`, `SELECT * FROM "default" WHERE surface = '${key}'`) } : {}),
    }));
}

const PEOPLE = [
  ["g-1", "alex.rivera@example.com", "Alex Rivera"],
  ["g-2", "ananya.rao@example.com", "Ananya Rao"],
  ["g-3", "rohit.menon@example.com", "Rohit Menon"],
  ["g-4", "meera.iyer@example.com", "Meera Iyer"],
  ["g-5", "kabir.shah@example.com", "Kabir Shah"],
  ["g-7", "sanjay.kulkarni@example.com", "Sanjay Kulkarni"],
  ...Array.from({ length: 18 }, (_, i) => [`g-${10 + i}`, `person${i + 1}@example.com`, `Person ${i + 1}`]),
];

function overview(range) {
  const w = windowOf(range);
  const k = scale(range);
  return {
    ...meta(w),
    users: {
      total: PEOPLE.length,
      new: metric(range === "24h" ? 1 : range === "7d" ? 4 : 11, range === "24h" ? 0 : range === "7d" ? 3 : 9),
      dau: metric(9, 7),
      wau: metric(17, 15),
      mau: metric(22, 18),
    },
    apps: { signedIn: 14, devices: 12 },
    requests: metric(oo(1840 * k), oo(1610 * k)),
    dictations: metric(oo(212 * k), oo(240 * k)),
    transcriptions: metric(oo(236 * k), oo(251 * k)),
    errors: metric(oo(23 * k), oo(31 * k)),
    errorRate: metric(oo(0.0071), oo(0.0112)),
    costUsd: metric(Math.round(4.82 * k * 100) / 100, Math.round(4.1 * k * 100) / 100),
    links: OO_DOWN
      ? []
      : [
          link("Requests in OpenObserve", "SELECT * FROM \"default\""),
          link("Errors in OpenObserve", "SELECT * FROM \"default\" WHERE http_response_status_code >= 500"),
          link("Dictations in OpenObserve", "SELECT * FROM \"vaani_events\" WHERE event_type = 'dictation.started'", "vaani_events"),
          tracesLink("Transcriptions in OpenObserve"),
        ],
  };
}

function usage(range) {
  const w = windowOf(range);
  const k = scale(range);
  const per = w.bucket === "hour" ? 1 : 24;
  return {
    ...meta(w),
    series: {
      requests: series(w, 11, 76 * per),
      dictations: series(w, 12, 9 * per),
      activeUsers: series(w, 13, w.bucket === "hour" ? 5 : 12, 0.4),
    },
    bySurface: OO_DOWN
      ? []
      : breakdown(
          [
            ["voice", "Voice", 690 * k],
            ["chat", "Chat", 420 * k],
            ["signin", "Sign-in", 280 * k],
            ["dashboard", "Dashboard", 240 * k],
            ["decide", "Decide", 110 * k],
            ["agents", "Agents", 60 * k],
            ["memory", "Memory", 25 * k],
            ["admin", "Admin", 15 * k],
          ],
          true,
        ),
    byProvider: [
      { provider: "anthropic", model: "claude-sonnet-5-5", requests: 310 * k, tokensIn: 812000 * k, tokensOut: 96000 * k, costUsd: 3.62 * k },
      { provider: "stt:indic", model: "indic-latin", requests: 236 * k, tokensIn: 0, tokensOut: 0, costUsd: 0 },
      { provider: "anthropic", model: "claude-haiku-5-5", requests: 140 * k, tokensIn: 210000 * k, tokensOut: 31000 * k, costUsd: 0.71 * k },
      { provider: "litellm", model: "gpt-5.1", requests: 42 * k, tokensIn: 90000 * k, tokensOut: 12000 * k, costUsd: 0.49 * k },
      { provider: "xor", model: "xor-latest", requests: 110 * k, tokensIn: 44000 * k, tokensOut: 0, costUsd: 0 },
    ],
    byApp: OO_DOWN ? [] : breakdown([["Vaani@0.9.0", "Vaani 0.9.0", 9], ["Vaani@0.8.2", "Vaani 0.8.2", 4], ["Vaani@0.1.0", "Vaani 0.1.0", 1]]),
    byOs: OO_DOWN ? [] : breakdown([["macOS Version 26.6", "macOS Version 26.6", 8], ["macOS Version 26.5", "macOS Version 26.5", 5], ["macOS Version 15.7", "macOS Version 15.7", 1]]),
    links: OO_DOWN ? [] : [link("Access log in OpenObserve", "SELECT * FROM \"default\"")],
  };
}

function topUsers(range) {
  const k = scale(range);
  const r = rng(21);
  return PEOPLE.map(([userId, email, name], i) => {
    const requests = OO_DOWN ? 0 : Math.round((380 / (i + 1)) * k * (0.8 + 0.4 * r()));
    const dictations = OO_DOWN ? 0 : Math.round((60 / (i + 1)) * k * (0.6 + 0.8 * r()));
    return {
      userId,
      email,
      name,
      requests,
      dictations,
      audioMinutes: OO_DOWN ? null : Math.round(dictations * 0.11 * 100) / 100,
      costUsd: Math.round((1.9 / (i + 1)) * k * 1000) / 1000,
      errors: Math.round(r() * 4),
      lastActive: new Date(Date.now() - i * 47 * 60_000).toISOString(),
      appVersion: i % 5 === 4 ? null : i % 3 === 0 ? "0.9.0" : "0.8.2",
      links: OO_DOWN
        ? [{ label: "Langfuse", href: `${LANGFUSE}/users/${userId}`, target: "langfuse" }]
        : [
            link("Requests in OpenObserve", `SELECT * FROM "default" WHERE enduser_id = '${userId}'`),
            { label: "Langfuse", href: `${LANGFUSE}/users/${userId}`, target: "langfuse" },
          ],
    };
  }).sort((a, b) => b.requests + b.dictations - (a.requests + a.dictations) || b.costUsd - a.costUsd);
}

function voice(range) {
  const w = windowOf(range);
  const k = scale(range);
  const per = w.bucket === "hour" ? 1 : 24;
  return {
    ...meta(w),
    dictations: metric(oo(212 * k), oo(240 * k)),
    transcriptions: metric(oo(236 * k), oo(251 * k)),
    audioMinutes: metric(oo(Math.round(26.4 * k * 10) / 10), oo(Math.round(28.9 * k * 10) / 10)),
    latencyMs: OO_DOWN ? { p50: null, p90: null, p99: null } : { p50: 640, p90: 1180, p99: 2410 },
    series: {
      dictations: series(w, 31, 9 * per),
      transcriptions: series(w, 32, 10 * per),
      latencyP90: series(w, 33, 1150, 0.3),
    },
    byEngine: OO_DOWN
      ? []
      : [
          { engine: "indic", transcriptions: 171 * k, audioMinutes: 19.2 * k, errors: 2 * k, latencyMs: { p50: 610, p90: 1090, p99: 2200 }, link: tracesLink("indic in OpenObserve") },
          { engine: "whisper", transcriptions: 48 * k, audioMinutes: 5.4 * k, errors: 1 * k, latencyMs: { p50: 820, p90: 1520, p99: 2900 }, link: tracesLink("whisper in OpenObserve") },
          { engine: "whistle", transcriptions: 17 * k, audioMinutes: 1.8 * k, errors: 0, latencyMs: { p50: 930, p90: 1710, p99: 2600 }, link: tracesLink("whistle in OpenObserve") },
        ],
    byLanguage: OO_DOWN ? [] : breakdown([["en", "en", 150 * k], ["hi", "hi", 61 * k], ["unknown", "unknown", 14 * k], ["ta", "ta", 11 * k]]),
    outcomes: OO_DOWN ? [] : breakdown([["ok", "ok", 219 * k], ["empty", "empty", 11 * k], ["fallback", "fallback", 4 * k], ["error", "error", 3 * k]]),
    fallbackRate: oo(0.017),
    streamFallbackRate: oo(0.024),
    inserts: OO_DOWN ? { landed: 0, notLanded: 0, unknown: 0 } : { landed: 190 * k, notLanded: 6 * k, unknown: 12 * k },
    cancellations: OO_DOWN ? 0 : 9 * k,
    links: OO_DOWN ? [] : [tracesLink("Transcriptions in OpenObserve"), link("Dictation events in OpenObserve", "SELECT * FROM \"vaani_events\" WHERE event_type LIKE 'dictation.%'", "vaani_events")],
  };
}

const ENGINES = [
  ["vaani/indic-latin", "whisper"],
  ["vaani/indic-latin", "deepgram"],
  ["whisper", "indic"],
];
const EVAL_CALLS = (() => {
  const r = rng(41);
  return Array.from({ length: 64 }, (_, i) => {
    const [primary, shadow] = ENGINES[i % ENGINES.length];
    const d = Math.round(Math.min(1.2, Math.pow(r(), 2.2) * 0.9) * 1000) / 1000;
    return {
      callId: `C${(0x1f00 + i * 37).toString(16).toUpperCase()}-${(i * 7919).toString(16).toUpperCase().padStart(6, "0")}`,
      primary,
      shadow,
      language: i % 4 === 1 ? "hi" : "en",
      disagreement: d,
      phoneticDisagreement: Math.round(d * 0.8 * 1000) / 1000,
      updatedAt: new Date(Date.now() - i * 3.1 * HOUR).toISOString(),
    };
  });
})();

function evalCallsIn(range) {
  const w = windowOf(range);
  return EVAL_CALLS.filter((c) => Date.parse(c.updatedAt) >= w.start)
    .map((c) => ({
      ...c,
      links: [
        { label: "Langfuse trace", href: `${LANGFUSE}/traces/${c.callId.toLowerCase()}`, target: "langfuse" },
        ...(OO_DOWN ? [] : [link("App events in OpenObserve", `SELECT * FROM "vaani_events" WHERE call_id = '${c.callId}'`, "vaani_events")]),
      ],
    }))
    .sort((a, b) => b.disagreement - a.disagreement || (a.updatedAt < b.updatedAt ? 1 : -1));
}

function quality(range) {
  const w = windowOf(range);
  const calls = evalCallsIn(range);
  const values = calls.map((c) => c.disagreement).sort((a, b) => a - b);
  const pct = (p) => (values.length ? values[Math.min(values.length - 1, Math.ceil(p * values.length) - 1)] : null);
  const mean = (list) => (list.length ? Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 1e4) / 1e4 : null);
  const histogram = Array.from({ length: 10 }, (_, i) => ({ from: i / 10, to: (i + 1) / 10, count: 0 }));
  for (const v of values) histogram[Math.min(9, Math.floor(v * 10))].count += 1;
  const pairs = new Map();
  const langs = new Map();
  for (const c of calls) {
    const key = `${c.primary} ${c.shadow}`;
    const p = pairs.get(key) ?? { primary: c.primary, shadow: c.shadow, values: [] };
    p.values.push(c.disagreement);
    pairs.set(key, p);
    const l = langs.get(c.language) ?? [];
    l.push(c.disagreement);
    langs.set(c.language, l);
  }
  const collected = calls.length + Math.round(calls.length * 0.6) + 2;
  return {
    ...meta(w),
    callsCollected: collected,
    callsEvaluated: calls.length,
    callsWithoutShadow: Math.round(calls.length * 0.6),
    disagreement: { mean: mean(values), p50: pct(0.5), p90: pct(0.9), histogram },
    shadowMissingRate: calls.length ? 0.031 : null,
    tailLossVsWispr: { calls: Math.round(calls.length * 0.4), shareLosing2Plus: calls.length ? 0.057 : null, meanWordsLost: calls.length ? 0.4 : null },
    byEnginePair: [...pairs.values()].map((p) => ({ primary: p.primary, shadow: p.shadow, calls: p.values.length, meanDisagreement: mean(p.values) })).sort((a, b) => b.calls - a.calls),
    byLanguage: [...langs.entries()].map(([language, list]) => ({ language, calls: list.length, meanDisagreement: mean(list) })).sort((a, b) => b.calls - a.calls),
    evalTraces: { configured: true, projectUrl: `${LANGFUSE}/traces` },
    links: [{ label: "Langfuse", href: `${LANGFUSE}/traces`, target: "langfuse" }],
  };
}

function errorGroups(range) {
  if (OO_DOWN) return [];
  const k = scale(range);
  const at = (h) => new Date(Date.now() - h * HOUR).toISOString();
  const g = (id, kind, title, count, affectedUsers, first, last, extra = []) => ({
    id, kind, title, count: count * k, affectedUsers, firstSeen: at(first * k), lastSeen: at(last), links: [link("Open in OpenObserve", `SELECT * FROM "default" WHERE ${kind} = '${title}'`), ...extra],
  });
  return [
    g("http:POST /v1/audio/transcriptions 502", "http", "POST /v1/audio/transcriptions → 502", 7, 4, 20, 0.4),
    g("app_event:stream.error", "app_event", "stream.error", 5, 3, 22, 1.2),
    g("http:POST /opentelemetry/v1/traces 502", "http", "POST /opentelemetry/v1/traces → 502", 4, 2, 23, 3),
    g("app_log:eval", "app_log", "eval (app log)", 3, 2, 18, 2.5, [{ label: "Open in Langfuse", href: `${LANGFUSE}/traces`, target: "langfuse" }]),
    g("http:POST /api/agent/stream 429", "http", "POST /api/agent/stream → 429", 2, 1, 12, 5),
    g("app_event:auth.sign_in_failed", "app_event", "auth.sign_in_failed", 1, 1, 9, 9),
    g("app_event:fallback.failed", "app_event", "fallback.failed", 1, 1, 6, 6),
  ];
}

function errors(range) {
  const w = windowOf(range);
  const k = scale(range);
  const per = w.bucket === "hour" ? 1 : 24;
  const groups = errorGroups(range);
  return {
    ...meta(w),
    total: metric(oo(23 * k), oo(31 * k)),
    affectedUsers: OO_DOWN ? null : 7,
    series: { http: series(w, 51, 0.6 * per, 1.6), app: series(w, 52, 0.4 * per, 1.6) },
    byKind: OO_DOWN
      ? []
      : breakdown([
          ["http", "Server responses (5xx, 429)", groups.filter((x) => x.kind === "http").reduce((n, x) => n + x.count, 0)],
          ["app_event", "App error events", groups.filter((x) => x.kind === "app_event").reduce((n, x) => n + x.count, 0)],
          ["app_log", "App error logs", groups.filter((x) => x.kind === "app_log").reduce((n, x) => n + x.count, 0)],
        ]),
    links: OO_DOWN ? [] : [link("Server errors in OpenObserve", "SELECT * FROM \"default\" WHERE http_response_status_code >= 500"), link("App errors in OpenObserve", "SELECT * FROM \"vaani\" WHERE severity = 'ERROR'", "vaani")],
  };
}

function userActivity(id, range) {
  const w = windowOf(range);
  const person = topUsers(range).find((u) => u.userId === id);
  const requests = person?.requests ?? 0;
  return {
    ...meta(w),
    userId: id,
    requests: oo(requests),
    dictations: oo(person?.dictations ?? 0),
    transcriptions: oo(Math.round((person?.dictations ?? 0) * 1.1)),
    audioMinutes: person?.audioMinutes ?? null,
    errors: oo(person?.errors ?? 0),
    latencyMs: OO_DOWN ? { p50: null, p90: null, p99: null } : { p50: 655, p90: 1240, p99: 2390 },
    bySurface: OO_DOWN ? [] : breakdown([["voice", "Voice", Math.round(requests * 0.5)], ["chat", "Chat", Math.round(requests * 0.3)], ["signin", "Sign-in", Math.round(requests * 0.12)], ["decide", "Decide", Math.round(requests * 0.08)]], true),
    byApp: OO_DOWN ? [] : breakdown([["Vaani@0.9.0", "Vaani 0.9.0", 1]]),
    byOs: OO_DOWN ? [] : breakdown([["macOS Version 26.6", "macOS Version 26.6", 1]]),
    eventsByType: OO_DOWN ? [] : breakdown([["dictation.started", "dictation.started", person?.dictations ?? 0], ["dictation.finished", "dictation.finished", Math.round((person?.dictations ?? 0) * 0.96)], ["dictation.inserted", "dictation.inserted", Math.round((person?.dictations ?? 0) * 0.9)], ["app.launched", "app.launched", 6], ["stream.error", "stream.error", 1]]),
    errorGroups: errorGroups(range).slice(0, 3).map((g) => ({ ...g, count: Math.max(1, Math.round(g.count / 4)), affectedUsers: 1 })),
    links: OO_DOWN
      ? [{ label: "Langfuse", href: `${LANGFUSE}/users/${id}`, target: "langfuse" }]
      : [
          link("Requests in OpenObserve", `SELECT * FROM "default" WHERE enduser_id = '${id}'`),
          link("App events in OpenObserve", `SELECT * FROM "vaani_events" WHERE enduser_id = '${id}'`, "vaani_events"),
          link("App logs in OpenObserve", `SELECT * FROM "vaani" WHERE enduser_id = '${id}'`, "vaani"),
          tracesLink("Traces in OpenObserve"),
          { label: "Langfuse", href: `${LANGFUSE}/users/${id}`, target: "langfuse" },
        ],
  };
}

function send(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
  return true;
}
const sendData = (res, data) => send(res, 200, { data });
const sendError = (res, status, code, message) => send(res, status, { error: { code, message } });

export async function handle(req, res, url) {
  const path = url.pathname;
  const prefix = "/api/dashboard/admin/analytics";
  if (!path.startsWith(prefix) || req.method !== "GET") return false;
  if (NOT_OPERATOR)
    return sendError(res, 403, "DASHBOARD_FORBIDDEN", "Only an operator of this server may read the analytics.");
  const range = url.searchParams.get("range") || "7d";
  if (!["24h", "7d", "30d"].includes(range))
    return sendError(res, 400, "DASHBOARD_VALIDATION", "range must be one of 24h, 7d, 30d.");
  await new Promise((r) => setTimeout(r, 180));
  const sub = path.slice(prefix.length);
  const w = windowOf(range);
  if (sub === "/overview") return sendData(res, overview(range));
  if (sub === "/usage") return sendData(res, usage(range));
  if (sub === "/voice") return sendData(res, voice(range));
  if (sub === "/quality") return sendData(res, quality(range));
  if (sub === "/errors") return sendData(res, errors(range));
  if (sub === "/users") return sendData(res, { ...meta(w), ...pageOf(topUsers(range), url) });
  if (sub === "/quality/calls") return sendData(res, { ...meta(w), ...pageOf(evalCallsIn(range), url) });
  if (sub === "/errors/groups") return sendData(res, { ...meta(w), ...pageOf(errorGroups(range), url) });
  const m = /^\/users\/([^/]+)$/.exec(sub);
  if (m) return sendData(res, userActivity(decodeURIComponent(m[1]), range));
  return sendError(res, 404, "DASHBOARD_NOT_FOUND", `No analytics route ${path}`);
}
