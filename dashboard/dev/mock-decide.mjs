// Development mock for the dashboard's Decide routes, auto-loaded by dev/mock-api.mjs:
//   GET  /api/dashboard/decide/providers  → DashboardDecisionProviderInfo[]  (src/lib/types/dashboard.ts)
//   POST /api/dashboard/decide            → DashboardDecideResponse
// Answers mirror the SDK's DecisionAnswer shapes (types/decision.ts): boolean → probability,
// choice → winner + distribution + confidence, score → weighted level + legend + distribution,
// value → extracted value + confidence. Every number here is synthetic and deterministic for a given
// request (seeded on the question text), so a screenshot or a repeated run is stable. Provider names,
// models and limits are the real roster's; the limits are the figures the descriptors declare.

const now = () => new Date().toISOString();
const JSON_TYPE = { "content-type": "application/json; charset=utf-8" };
const QUESTION_TYPES = new Set(["boolean", "choice", "score", "value"]);
const VALUE_TYPES = new Set(["string", "int", "float"]);

function sendData(res, data) {
  res.writeHead(200, JSON_TYPE);
  res.end(JSON.stringify({ data, metadata: { requestId: "mock-decide", timestamp: now() } }));
  return true;
}
function sendError(res, status, code, message, details) {
  res.writeHead(status, JSON_TYPE);
  res.end(
    JSON.stringify({
      error: details === undefined ? { code, message } : { code, message, details },
      metadata: { requestId: "mock-decide", timestamp: now() },
    }),
  );
  return true;
}

// ---------------------------------------------------------------------------------------------
// Roster — descriptor order is precedence; XOR is the one with a key on this stand-in server.
// ---------------------------------------------------------------------------------------------
const PROVIDERS = [
  {
    id: "typesafe",
    name: "TypeSafe",
    configured: false,
    isDefault: false,
    limits: { maxStateTokens: 33000, advisory: true },
  },
  {
    id: "laya",
    name: "Laya",
    configured: false,
    isDefault: false,
    limits: { maxStateTokens: 768, maxQuestions: 64, advisory: false },
  },
  {
    id: "xor",
    name: "XOR",
    configured: true,
    isDefault: true,
    model: "xor-latest",
    limits: {
      maxStateTokens: 120000,
      maxQuestions: 128,
      advisory: false,
      media: { maxImages: 1, video: false, audio: true },
    },
  },
  {
    id: "subq",
    name: "SubQ",
    configured: false,
    isDefault: false,
    limits: { maxStateTokens: 376000, advisory: true },
  },
  {
    id: "perplexity-decider",
    name: "Perplexity",
    configured: false,
    isDefault: false,
    limits: {
      maxStateTokens: 100000,
      maxQuestions: 128,
      advisory: false,
      media: { maxImages: 8, video: false, audio: false },
    },
  },
  {
    id: "cloudflare-clef",
    name: "Cloudflare Clef",
    configured: false,
    isDefault: false,
    limits: {
      maxStateTokens: 16000,
      maxQuestions: 128,
      advisory: false,
      media: { maxImages: 4, video: false, audio: false },
    },
  },
  {
    id: "openai-decisions",
    name: "OpenAI Decisions",
    configured: false,
    isDefault: false,
    limits: {
      maxStateTokens: 922000,
      maxQuestions: 200,
      advisory: true,
      media: { maxImages: 8, video: false, audio: false },
    },
  },
  { id: "scaledown", name: "ScaleDown", configured: false, isDefault: false },
];

const KEY_HINT = {
  typesafe: "TYPESAFE_API_KEY (or AI_GATEWAY_API_KEY)",
  laya: "LAYA_API_KEY and LAYA_BASE_URL",
  subq: "SUBQ_API_KEY",
  "perplexity-decider": "PERPLEXITY_API_KEY",
  "cloudflare-clef": "CLOUDFLARE_API_KEY and CLOUDFLARE_ACCOUNT_ID",
  "openai-decisions": "OPENAI_API_KEY",
  scaledown: "SCALEDOWN_API_KEY",
};

/** The `decisionLimits()` reading for XOR on `xor-latest` — the figures CLAUDE.md pins for the live suite. */
const XOR_LIMITS = {
  provider: "xor",
  model: "xor-latest",
  maxStateTokens: 120000,
  maxQuestions: 128,
  questionTypes: ["boolean", "choice", "score", "value", "choice-unknown"],
  maxScoreLevels: 10,
  maxChoiceOptions: 64,
  media: { maxImages: 1, video: false, maxRequestBytes: 25_000_000, audio: { maxSeconds: 30 } },
  enforcedLocally: true,
};

// ---------------------------------------------------------------------------------------------
// Validation — the shape DashboardDecideRequest demands; anything else is a 400, never a guess.
// ---------------------------------------------------------------------------------------------
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isStringList = (v, min) =>
  Array.isArray(v) && v.length >= min && v.every((s) => typeof s === "string" && s.trim());

function validate(body) {
  const issues = [];
  if (!isRecord(body)) return ["body must be a JSON object"];
  if (body.state === undefined || body.state === null) issues.push("state is required");
  if (!isRecord(body.questions) || Object.keys(body.questions).length === 0) {
    issues.push("questions must be a non-empty object");
    return issues;
  }
  for (const [name, q] of Object.entries(body.questions)) {
    if (!isRecord(q) || !QUESTION_TYPES.has(q.type)) {
      issues.push(`${name}: type must be boolean, choice, score or value`);
      continue;
    }
    if (typeof q.question !== "string" || !q.question.trim())
      issues.push(`${name}: question is required`);
    if (q.type === "choice") {
      if (!isStringList(q.options, 2)) issues.push(`${name}: a choice needs at least two options`);
      else if (q.unknown && q.options.includes("unknown"))
        issues.push(`${name}: no option may be named "unknown" when unknown is set`);
    }
    if (q.type === "score" && !isStringList(q.levels, 2))
      issues.push(`${name}: a score needs at least two levels`);
    if (q.type === "value" && q.valueType !== undefined && !VALUE_TYPES.has(q.valueType))
      issues.push(`${name}: valueType must be string, int or float`);
  }
  if (body.provider !== undefined && typeof body.provider !== "string")
    issues.push("provider must be a string");
  if (body.model !== undefined && typeof body.model !== "string")
    issues.push("model must be a string");
  return issues;
}

// ---------------------------------------------------------------------------------------------
// Answers — a seeded generator so the same question on the same state answers the same way.
// ---------------------------------------------------------------------------------------------
function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}
function rng(seed) {
  let s = seed || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}
const round = (n) => Math.round(n * 1000) / 1000;

/** A peaked distribution over `keys`: one clear winner, the rest sharing the remainder. */
function distribution(keys, random) {
  const winner = Math.floor(random() * keys.length);
  const lead = 0.45 + random() * 0.4;
  const weights = keys.map((_, i) => (i === winner ? 0 : 0.2 + random()));
  const rest = weights.reduce((a, b) => a + b, 0);
  const out = {};
  keys.forEach((k, i) => (out[k] = i === winner ? lead : ((1 - lead) * weights[i]) / rest));
  // Normalise rounding drift back onto the winner so the probabilities sum to 1.
  const sum = Object.values(out).reduce((a, b) => a + b, 0);
  out[keys[winner]] += 1 - sum;
  for (const k of keys) out[k] = round(out[k]);
  return { winner: keys[winner], probabilities: out };
}

function confidenceOf(probabilities) {
  const sorted = Object.values(probabilities).sort((a, b) => b - a);
  return round(Math.max(0, Math.min(1, (sorted[0] ?? 0) - (sorted[1] ?? 0) + 0.15)));
}

/** An amount-like field first (`"amount": 2499`), else the first number that is not part of an id like T-48213. */
function firstNumber(stateText) {
  const keyed =
    /"(?:amount|total|price|value|sum|cost|balance)"\s*:\s*"?(-?\d[\d,]*(?:\.\d+)?)/i.exec(
      stateText,
    );
  const m = keyed ?? /(?<![\w-])\d[\d,]*(?:\.\d+)?(?![\w-])/.exec(stateText);
  return m ? Number((keyed ? m[1] : m[0]).replace(/,/g, "")) : null;
}

function answer(name, q, stateText) {
  const random = rng(hash(`${name}|${q.question}|${stateText.length}`));
  switch (q.type) {
    case "boolean": {
      const p = 0.06 + random() * 0.88;
      return { type: "boolean", probability: round(p) };
    }
    case "choice": {
      const keys = q.unknown ? [...q.options, "unknown"] : q.options;
      const { winner, probabilities } = distribution(keys, random);
      return {
        type: "choice",
        choice: winner,
        probabilities,
        confidence: confidenceOf(probabilities),
        ...(q.unknown ? { unknown: winner === "unknown" } : {}),
      };
    }
    case "score": {
      const keys = q.levels.map((_, i) => String(i));
      const { probabilities } = distribution(keys, random);
      const score = keys.reduce((acc, k) => acc + Number(k) * probabilities[k], 0);
      const legend = Object.fromEntries(q.levels.map((label, i) => [String(i), label]));
      return {
        type: "score",
        score: round(score),
        legend,
        probabilities,
        confidence: confidenceOf(probabilities),
      };
    }
    case "value": {
      const numeric = q.valueType === "int" || q.valueType === "float";
      const found = numeric ? firstNumber(stateText) : null;
      if (numeric) {
        const value = found === null ? null : q.valueType === "int" ? Math.trunc(found) : found;
        return {
          type: "value",
          value,
          confidence: round(found === null ? 0.3 : 0.7 + random() * 0.28),
          ...(value === null ? { unknown: true } : {}),
        };
      }
      const words = stateText
        .replace(/[{}"[\]:,]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 3);
      const pick = words.length ? words[Math.floor(random() * words.length)] : null;
      return {
        type: "value",
        value: pick,
        confidence: round(pick ? 0.55 + random() * 0.4 : 0.3),
        ...(pick ? {} : { unknown: true }),
      };
    }
    default:
      return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------------------------
export async function handle(req, res, url, body) {
  const pathname =
    url instanceof URL ? url.pathname : new URL(url ?? req.url ?? "/", "http://127.0.0.1").pathname;

  if (pathname === "/api/dashboard/decide/providers" && req.method === "GET") {
    return sendData(res, PROVIDERS);
  }

  if (pathname === "/api/dashboard/decide" && req.method === "POST") {
    const issues = validate(body);
    if (issues.length)
      return sendError(res, 400, "VALIDATION_ERROR", "Invalid decide request", issues);

    const providerId = body.provider ?? PROVIDERS.find((p) => p.isDefault)?.id;
    const provider = PROVIDERS.find((p) => p.id === providerId);
    if (!provider)
      return sendError(
        res,
        400,
        "DECISION_PROVIDER_UNKNOWN",
        `No decision provider named "${providerId}"`,
      );
    if (!provider.configured) {
      return sendError(
        res,
        400,
        "DECISION_PROVIDER_UNCONFIGURED",
        `${provider.name} is not configured on this server — set ${KEY_HINT[provider.id] ?? "its API key"} and restart.`,
      );
    }

    const stateText = typeof body.state === "string" ? body.state : JSON.stringify(body.state);
    const estimatedTokens = Math.ceil(stateText.length / 4);
    if (
      provider.limits?.maxStateTokens &&
      !provider.limits.advisory &&
      estimatedTokens > provider.limits.maxStateTokens
    ) {
      return sendError(
        res,
        400,
        "DECISION_MAX_TOKENS_EXCEEDED",
        `The state is about ${estimatedTokens.toLocaleString()} tokens; ${provider.name} reads at most ${provider.limits.maxStateTokens.toLocaleString()} on ${body.model ?? provider.model}. Refused before any request.`,
      );
    }

    const names = Object.keys(body.questions);
    const answers = {};
    for (const name of names) answers[name] = answer(name, body.questions[name], stateText);

    const questionChars = names.reduce((n, k) => n + JSON.stringify(body.questions[k]).length, 0);
    const latencyMs = 160 + (hash(stateText) % 260) + names.length * 12;
    await sleep(Math.min(latencyMs, 600));

    const model = body.model ?? provider.model ?? "xor-latest";
    return sendData(res, {
      answers,
      provider: provider.id,
      model,
      latencyMs,
      upstreamMs: Math.round(latencyMs * 0.72),
      usage: {
        inputTokens: estimatedTokens + Math.ceil(questionChars / 4),
        outputTokens: names.length,
      },
      requestId: `req_${hash(stateText + names.join()).toString(16)}`,
      limits: provider.id === "xor" ? { ...XOR_LIMITS, model } : undefined,
    });
  }

  return false;
}
