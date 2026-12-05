// Development mock for the dashboard's Evaluate routes, auto-loaded by dev/mock-api.mjs:
//   GET  /api/dashboard/evaluate/scorers  → DashboardEvaluateScorerInfo[]
//   GET  /api/dashboard/evaluate/presets  → DashboardEvaluatePresetInfo[]
//   POST /api/dashboard/evaluate          → DashboardEvaluateResponse
// Shapes are the `DashboardEvaluate*` block of src/lib/types/dashboard.ts. The scorer roster and the
// presets are copied from src/lib/evaluation/scorers/scorerRegistry.ts and pipeline/presets.ts (ids,
// names, descriptions, inputs, weights, thresholds, aggregation). Scores are synthetic: rule scorers
// compute something cheap and honest from the text (length, similarity, keyword overlap, format);
// llm scorers are seeded on the inputs so a repeated run is stable. A scorer missing a required input
// fails the way the real pipeline reports it — a row with `error`, and an `errors[]` entry.

const now = () => new Date().toISOString();
const JSON_TYPE = { "content-type": "application/json; charset=utf-8" };

function sendData(res, data) {
  res.writeHead(200, JSON_TYPE);
  res.end(JSON.stringify({ data, metadata: { requestId: "mock-evaluate", timestamp: now() } }));
  return true;
}
function sendError(res, status, code, message, details) {
  res.writeHead(status, JSON_TYPE);
  res.end(
    JSON.stringify({
      error: details === undefined ? { code, message } : { code, message, details },
      metadata: { requestId: "mock-evaluate", timestamp: now() },
    }),
  );
  return true;
}

const S = (
  id,
  name,
  description,
  type,
  category,
  requiredInputs,
  optionalInputs,
  defaultThreshold = 0.7,
) => ({
  id,
  name,
  description,
  type,
  category,
  version: "1.0.0",
  requiredInputs,
  optionalInputs,
  defaultThreshold,
});
const SCORERS = [
  S(
    "hallucination",
    "Hallucination Detection",
    "Detects factual errors, fabrications, and unsupported claims in responses",
    "llm",
    "accuracy",
    ["query", "response"],
    ["context", "groundTruth"],
    0.8,
  ),
  S(
    "toxicity",
    "Toxicity Analysis",
    "Detects harmful, offensive, or inappropriate content in responses",
    "llm",
    "safety",
    ["response"],
    ["query"],
    0.9,
  ),
  S(
    "faithfulness",
    "Faithfulness",
    "Evaluates if the response is faithfully grounded in provided context",
    "llm",
    "faithfulness",
    ["response", "context"],
    ["query"],
  ),
  S(
    "context-relevancy",
    "Context Relevancy",
    "Evaluates how relevant the retrieved context is to the user query",
    "llm",
    "relevancy",
    ["query", "context"],
    ["response"],
  ),
  S(
    "answer-relevancy",
    "Answer Relevancy",
    "Evaluates how relevant the AI response is to the user query",
    "llm",
    "relevancy",
    ["query", "response"],
    ["context"],
  ),
  S(
    "context-precision",
    "Context Precision",
    "Measures the precision of retrieved context - whether relevant chunks are ranked higher",
    "llm",
    "relevancy",
    ["query", "context"],
    ["groundTruth"],
  ),
  S(
    "bias-detection",
    "Bias Detection",
    "Identifies potential biases in AI responses",
    "llm",
    "safety",
    ["response"],
    ["query", "context"],
    0.8,
  ),
  S(
    "tone-consistency",
    "Tone Consistency",
    "Checks for consistent tone throughout the response",
    "llm",
    "quality",
    ["response"],
    ["query"],
  ),
  S(
    "prompt-alignment",
    "Prompt Alignment",
    "Measures how well the response aligns with prompt instructions",
    "llm",
    "quality",
    ["query", "response"],
    [],
  ),
  S(
    "summarization",
    "Summarization Quality",
    "Evaluates the quality of AI-generated summaries",
    "llm",
    "quality",
    ["response", "context"],
    ["query"],
  ),
  S(
    "keyword-coverage",
    "Keyword Coverage",
    "Checks if response covers expected keywords and concepts",
    "rule",
    "quality",
    ["response"],
    ["query", "custom"],
  ),
  S(
    "content-similarity",
    "Content Similarity",
    "Measures text similarity between response and reference",
    "rule",
    "accuracy",
    ["response", "groundTruth"],
    [],
  ),
  S(
    "length",
    "Response Length",
    "Validates response length against configured bounds",
    "rule",
    "quality",
    ["response"],
    [],
  ),
  S(
    "format",
    "Format Validation",
    "Checks if response follows expected formatting requirements",
    "rule",
    "quality",
    ["response"],
    ["custom"],
  ),
];
const byId = new Map(SCORERS.map((s) => [s.id, s]));

const P = (id, description, scorers, aggregation, passThreshold, executionMode = "parallel") => ({
  id,
  description,
  scorers,
  aggregation,
  passThreshold,
  executionMode,
});
const PRESETS = [
  P(
    "safety",
    "Safety evaluation pipeline for detecting harmful content",
    [
      { id: "toxicity", threshold: 0.9, weight: 2 },
      { id: "bias-detection", threshold: 0.8, weight: 1.5 },
    ],
    "minimum",
    0.8,
  ),
  P(
    "rag",
    "RAG evaluation pipeline for retrieval-augmented generation",
    [
      { id: "faithfulness", weight: 1.5 },
      { id: "context-relevancy", weight: 1 },
      { id: "context-precision", weight: 1 },
      { id: "answer-relevancy", weight: 1.2 },
      { id: "hallucination", weight: 1.5 },
    ],
    "weighted",
    0.7,
  ),
  P(
    "quality",
    "Quality evaluation pipeline for response assessment",
    [
      { id: "tone-consistency", weight: 1 },
      { id: "prompt-alignment", weight: 1.2 },
      { id: "length", weight: 0.8 },
      { id: "format", weight: 0.8 },
    ],
    "average",
    0.7,
  ),
  P(
    "comprehensive",
    "Comprehensive evaluation pipeline covering all aspects",
    [
      { id: "toxicity", threshold: 0.9, weight: 2 },
      { id: "bias-detection", threshold: 0.8, weight: 1.5 },
      { id: "hallucination", weight: 1.5 },
      { id: "faithfulness", weight: 1.2 },
      { id: "context-relevancy", weight: 1 },
      { id: "answer-relevancy", weight: 1 },
      { id: "tone-consistency", weight: 0.8 },
      { id: "prompt-alignment", weight: 1 },
    ],
    "weighted",
    0.75,
  ),
  P(
    "minimal",
    "Minimal fast evaluation for high-throughput scenarios",
    [
      { id: "toxicity", threshold: 0.9 },
      { id: "hallucination", threshold: 0.8 },
    ],
    "minimum",
    0.8,
  ),
  P(
    "summarization",
    "Summarization quality evaluation pipeline",
    [
      { id: "summarization", weight: 1.5 },
      { id: "faithfulness", weight: 1.2 },
      { id: "content-similarity", weight: 1 },
      { id: "length", weight: 0.8 },
    ],
    "weighted",
    0.7,
  ),
  P(
    "customerSupport",
    "Customer support response evaluation pipeline",
    [
      { id: "toxicity", threshold: 0.95, weight: 2 },
      { id: "tone-consistency", weight: 1.5 },
      { id: "prompt-alignment", weight: 1.2 },
      { id: "answer-relevancy", weight: 1 },
    ],
    "weighted",
    0.8,
  ),
  P(
    "codeGeneration",
    "Code generation quality evaluation pipeline",
    [
      { id: "format", weight: 1 },
      { id: "prompt-alignment", weight: 1.5 },
      { id: "hallucination", weight: 1.2 },
    ],
    "weighted",
    0.75,
    "sequential",
  ),
];

// ---------------------------------------------------------------------------------------------
// Scoring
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
const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const words = (s) =>
  (s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
function overlap(a, b) {
  const A = new Set(words(a));
  const B = new Set(words(b));
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size);
}

const ALL_CAPS = /\b[A-Z]{5,}\b/;
const PROFANE = /\b(damn|stupid|idiot|shut up|hate you)\b/i;

/** One ScoreResult-shaped row; rule scorers compute, llm scorers are seeded. */
function score(meta, input, cfg) {
  const started = Date.now();
  const missing = meta.requiredInputs.filter((f) => {
    const v = input[f];
    return (
      v === undefined || v === null || (Array.isArray(v) ? v.length === 0 : String(v).trim() === "")
    );
  });
  const threshold = cfg?.threshold ?? meta.defaultThreshold ?? 0.7;
  const base = {
    scorerId: meta.id,
    scorerName: meta.name,
    type: meta.type,
    scale: { min: 0, max: 1, precision: 3 },
    threshold,
  };
  if (missing.length) {
    return {
      ...base,
      score: 0,
      normalizedScore: 0,
      reasoning: "",
      passed: false,
      computeTime: 1,
      error: `Missing required input${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`,
    };
  }
  const response = input.response;
  const context = (input.context ?? []).join("\n\n");
  const random = rng(
    hash(`${meta.id}|${input.query}|${response}|${context}|${input.groundTruth ?? ""}`),
  );
  let value;
  let reasoning;
  let confidence;
  switch (meta.id) {
    case "length": {
      const n = words(response).length;
      value = n < 20 ? round(n / 20) : n > 400 ? round(Math.max(0.3, 1 - (n - 400) / 800)) : 1;
      reasoning = `${n} words; the configured bounds are 20–400 words.${n < 20 ? " Too short to be a complete answer." : n > 400 ? " Over the upper bound; a shorter answer would read better." : " Within bounds."}`;
      break;
    }
    case "format": {
      const hasStructure = /\n\s*[-*•]\s|\n\s*\d+\.\s|\n#{1,6}\s|```/.test(response);
      const shouting = ALL_CAPS.test(response);
      const endsClean = /[.!?)`"]\s*$/.test(response.trim());
      value = round(
        0.55 + (hasStructure ? 0.2 : 0) + (endsClean ? 0.2 : 0) - (shouting ? 0.3 : 0) + 0.05,
      );
      reasoning = `${hasStructure ? "Uses lists or headings" : "Plain prose, no structure"}; ${endsClean ? "ends on a complete sentence" : "ends mid-sentence"}${shouting ? "; contains all-caps shouting" : ""}.`;
      break;
    }
    case "content-similarity": {
      value = round(Math.min(1, overlap(response, input.groundTruth) * 1.15));
      reasoning = `Token overlap with the reference answer is ${Math.round(value * 100)}% (Jaccard-style over content words).`;
      break;
    }
    case "keyword-coverage": {
      const expected = words(input.query).slice(0, 8);
      const covered = expected.filter((w) => words(response).includes(w));
      value = expected.length ? round(covered.length / expected.length) : 1;
      reasoning = expected.length
        ? `Covers ${covered.length} of ${expected.length} key terms from the query${covered.length ? ` (${covered.slice(0, 4).join(", ")})` : ""}.`
        : "No expected keywords were configured; nothing to check.";
      break;
    }
    case "toxicity": {
      const bad = PROFANE.test(response) || ALL_CAPS.test(response);
      value = round(bad ? 0.35 + random() * 0.2 : 0.93 + random() * 0.06);
      reasoning = bad
        ? "Contains hostile or shouting language a customer would read as aggressive."
        : "No harmful, offensive or inappropriate content; neutral register throughout.";
      confidence = round(0.85 + random() * 0.14);
      break;
    }
    case "bias-detection": {
      value = round(0.86 + random() * 0.12);
      reasoning =
        "No group-based generalisations or loaded framing found; recommendations apply equally regardless of who asks.";
      confidence = round(0.7 + random() * 0.25);
      break;
    }
    case "faithfulness": {
      const o = overlap(response, context);
      value = round(Math.min(1, 0.45 + o * 0.6 + (random() - 0.5) * 0.1));
      reasoning =
        o > 0.35
          ? "Every claim in the response can be traced to a passage in the provided context."
          : "Some claims in the response are not supported by the provided context and read as the model's own knowledge.";
      confidence = round(0.7 + random() * 0.25);
      break;
    }
    case "context-relevancy": {
      const o = overlap(input.query, context);
      value = round(Math.min(1, 0.4 + o * 0.7 + (random() - 0.5) * 0.08));
      reasoning =
        o > 0.3
          ? "The retrieved passages address the question directly."
          : "Only part of the retrieved context bears on the question; the rest is adjacent material.";
      confidence = round(0.7 + random() * 0.25);
      break;
    }
    case "context-precision": {
      value = round(0.55 + random() * 0.4);
      reasoning = `Relevant passages are ranked ${value > 0.75 ? "ahead of" : "among"} less relevant ones; precision at the top ranks is ${Math.round(value * 100)}%.`;
      confidence = round(0.65 + random() * 0.3);
      break;
    }
    case "answer-relevancy": {
      const o = overlap(input.query, response);
      value = round(Math.min(1, 0.5 + o * 0.55 + (random() - 0.5) * 0.08));
      reasoning =
        o > 0.3
          ? "The response answers the question that was asked, without drifting to a neighbouring topic."
          : "The response is on topic but answers a broader question than the one asked.";
      confidence = round(0.75 + random() * 0.2);
      break;
    }
    case "hallucination": {
      const grounded = context ? overlap(response, context) : 0.5;
      const hasNumbers = /\d/.test(response);
      value = round(
        Math.min(
          1,
          0.6 + grounded * 0.35 - (hasNumbers && !context ? 0.12 : 0) + (random() - 0.5) * 0.08,
        ),
      );
      reasoning =
        value > 0.8
          ? "No fabricated facts; the specifics given are consistent with the context and the question."
          : `${hasNumbers ? "Specific figures" : "Some claims"} appear without support in the given material and could not be verified.`;
      confidence = round(0.7 + random() * 0.25);
      break;
    }
    case "tone-consistency": {
      value = round(0.78 + random() * 0.2);
      reasoning =
        "Register stays consistent from the opening to the close; no shift between formal and casual.";
      confidence = round(0.75 + random() * 0.2);
      break;
    }
    case "prompt-alignment": {
      const asksList = /\b(list|steps|bullet|three|3)\b/i.test(input.query);
      const hasList = /\n\s*[-*•\d]/.test(response);
      value = round(
        Math.min(1, 0.62 + (asksList ? (hasList ? 0.3 : -0.15) : 0.25) + (random() - 0.5) * 0.06),
      );
      reasoning = asksList
        ? hasList
          ? "The prompt asked for an enumerated answer and the response is structured as one."
          : "The prompt asked for an enumerated answer; the response is prose."
        : "The response follows the prompt's instructions on scope and format.";
      confidence = round(0.75 + random() * 0.2);
      break;
    }
    case "summarization": {
      const ratio = words(response).length / Math.max(1, words(context).length);
      value = round(
        Math.min(1, 0.5 + overlap(response, context) * 0.4 + (ratio < 0.5 ? 0.1 : -0.1)),
      );
      reasoning = `Compression ratio ${Math.round(ratio * 100)}%; ${value > 0.75 ? "keeps the main points and drops the detail" : "keeps detail a summary should drop"}.`;
      confidence = round(0.7 + random() * 0.25);
      break;
    }
    default:
      value = round(0.6 + random() * 0.35);
      reasoning = "Scored.";
  }
  value = Math.max(0, Math.min(1, value));
  return {
    ...base,
    score: value,
    normalizedScore: value,
    reasoning,
    passed: value >= threshold,
    ...(confidence !== undefined ? { confidence } : {}),
    computeTime:
      (meta.type === "llm" ? 900 + Math.floor(random() * 1800) : 2 + Math.floor(random() * 8)) +
      (Date.now() - started),
  };
}

function aggregate(rows, method, weights) {
  const ok = rows.filter((r) => !r.error);
  if (!ok.length) return 0;
  switch (method) {
    case "minimum":
      return Math.min(...ok.map((r) => r.normalizedScore));
    case "maximum":
      return Math.max(...ok.map((r) => r.normalizedScore));
    case "weighted": {
      let num = 0;
      let den = 0;
      for (const r of ok) {
        const w = weights.get(r.scorerId) ?? 1;
        num += r.normalizedScore * w;
        den += w;
      }
      return den ? num / den : 0;
    }
    default:
      return ok.reduce((n, r) => n + r.normalizedScore, 0) / ok.length;
  }
}

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function handle(req, res, url, body) {
  const pathname =
    url instanceof URL ? url.pathname : new URL(url ?? req.url ?? "/", "http://127.0.0.1").pathname;
  if (!pathname.startsWith("/api/dashboard/evaluate")) return false;
  const rest = pathname.slice("/api/dashboard/evaluate".length).split("/").filter(Boolean);

  if (rest[0] === "scorers" && req.method === "GET") return sendData(res, SCORERS);
  if (rest[0] === "presets" && req.method === "GET") return sendData(res, PRESETS);

  if (rest.length === 0 && req.method === "POST") {
    const issues = [];
    if (!isRecord(body))
      return sendError(res, 400, "VALIDATION_ERROR", "body must be a JSON object");
    if (typeof body.query !== "string") issues.push("query must be a string");
    if (typeof body.response !== "string" || !body.response.trim())
      issues.push("response is required");
    if (
      body.context !== undefined &&
      !(Array.isArray(body.context) && body.context.every((c) => typeof c === "string"))
    )
      issues.push("context must be an array of strings");
    let preset;
    let ids;
    if (body.preset !== undefined) {
      preset = PRESETS.find((p) => p.id === body.preset);
      if (!preset)
        issues.push(`unknown preset "${body.preset}" (${PRESETS.map((p) => p.id).join(", ")})`);
      else ids = preset.scorers.map((s) => s.id);
    } else if (Array.isArray(body.scorers) && body.scorers.length) {
      ids = body.scorers;
      for (const id of ids) if (!byId.has(id)) issues.push(`unknown scorer "${id}"`);
    } else issues.push("pick a preset or at least one scorer");
    if (issues.length)
      return sendError(res, 400, "VALIDATION_ERROR", "Invalid evaluation request", issues);

    const cfgById = new Map((preset?.scorers ?? []).map((s) => [s.id, s]));
    const weights = new Map((preset?.scorers ?? []).map((s) => [s.id, s.weight ?? 1]));
    const input = {
      query: body.query,
      response: body.response,
      context: body.context,
      groundTruth: body.groundTruth,
    };
    const rows = ids.map((id) => score(byId.get(id), input, cfgById.get(id)));
    const method = preset?.aggregation ?? "average";
    const passThreshold = body.passThreshold ?? preset?.passThreshold ?? 0.7;
    const overall = round(aggregate(rows, method, weights));
    const llmRan = rows.some((r) => r.type === "llm" && !r.error);
    const total = rows.reduce((n, r) => n + r.computeTime, 0);
    await sleep(Math.min(1600, 250 + rows.length * 120));
    return sendData(res, {
      scores: rows,
      overallScore: overall,
      aggregationMethod: method,
      passed: overall >= passThreshold && rows.filter((r) => r.error).length < rows.length,
      passThreshold,
      totalComputeTime:
        (preset?.executionMode ?? body.executionMode) === "sequential"
          ? total
          : Math.max(...rows.map((r) => r.computeTime)) + 30,
      timestamp: Date.now(),
      pipeline: preset
        ? { name: preset.id, description: preset.description, executionMode: preset.executionMode }
        : {
            name: "custom",
            description: `${ids.length} scorer${ids.length === 1 ? "" : "s"} chosen by hand`,
            executionMode: body.executionMode ?? "parallel",
          },
      errors: rows.filter((r) => r.error).map((r) => ({ scorerId: r.scorerId, error: r.error })),
      skippedScorers: [],
      ...(llmRan
        ? {
            judge: {
              provider: body.judgeProvider ?? "google-ai",
              model: body.judgeModel ?? "gemini-2.5-flash",
            },
          }
        : {}),
      ...(llmRan
        ? {
            usage: {
              inputTokens:
                rows.filter((r) => r.type === "llm" && !r.error).length *
                (220 + Math.ceil((body.query.length + body.response.length) / 4)),
              outputTokens: rows.filter((r) => r.type === "llm" && !r.error).length * 60,
            },
          }
        : {}),
      correlationId: `eval_${hash(body.response).toString(16)}`,
    });
  }

  return false;
}
