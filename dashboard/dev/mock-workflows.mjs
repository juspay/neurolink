// Development mock for the dashboard's Workflow routes, auto-loaded by dev/mock-api.mjs:
//   GET  /api/dashboard/workflows/kinds       → DashboardWorkflowKindInfo[]
//   POST /api/dashboard/workflows/:kind/run   → DashboardWorkflowRunResponse
// Shapes are the `DashboardWorkflow*` block of src/lib/types/dashboard.ts. Every candidate answer and
// every judge score here is synthetic and seeded on the prompt and model, so a repeated run is stable.
// The kinds, their SDK types and the prebuilt ids mirror src/lib/workflow/workflows/*.ts; the
// descriptions are docs/features/workflow-engine.md's. The config echoed back is the WorkflowConfig the
// real route would hand runWorkflow().

const now = () => new Date().toISOString();
const JSON_TYPE = { "content-type": "application/json; charset=utf-8" };

function sendData(res, data) {
  res.writeHead(200, JSON_TYPE);
  res.end(JSON.stringify({ data, metadata: { requestId: "mock-workflows", timestamp: now() } }));
  return true;
}
function sendError(res, status, code, message, details) {
  res.writeHead(status, JSON_TYPE);
  res.end(
    JSON.stringify({
      error: details === undefined ? { code, message } : { code, message, details },
      metadata: { requestId: "mock-workflows", timestamp: now() },
    }),
  );
  return true;
}

const KINDS = [
  {
    id: "ensemble",
    name: "Ensemble",
    sdkType: "ensemble",
    description:
      'Every candidate model answers the prompt in parallel; one judge reads all the answers and picks the best (outputFormat "best"). The result is that answer, with the judge\'s score and one line of reasoning. Best for general-purpose quality improvement and cross-validation.',
    minModels: 2,
    judges: "single",
    prebuilt: ["consensus-3-fast"],
  },
  {
    id: "consensus",
    name: "Consensus",
    sdkType: "ensemble",
    description:
      'Like Ensemble, but the judge scores every answer in detail (outputFormat "detailed", 0–100 per candidate on accuracy, clarity and completeness) and the result reports how far the candidates agree (consensus 0–1) next to the chosen one. Best for critical answers where you want to see the spread, not just the winner.',
    minModels: 3,
    judges: "single",
    prebuilt: ["consensus-3"],
  },
  {
    id: "fallback",
    name: "Fallback",
    sdkType: "chain",
    description:
      'Candidates run as sequential tiers (one model per tier, modelGroups with executionStrategy "sequential"): the first tier answers, and the next tier runs only if the previous one failed or timed out. No judge; the first successful answer is the result. Best for cost: a fast cheap model first, premium models as a safety net.',
    minModels: 2,
    judges: "none",
    prebuilt: ["fast-fallback", "aggressive-fallback"],
  },
  {
    id: "judge",
    name: "Multi-judge",
    sdkType: "ensemble",
    description:
      "Candidates answer in parallel and two or more independent judges each score every answer; scores are averaged, the agreement between judges is reported as consensus, and the best averaged answer wins. Best for decisions that need high confidence rather than one model's opinion.",
    minModels: 2,
    judges: "multi",
    prebuilt: ["multi-judge-3", "multi-judge-5"],
  },
  {
    id: "adaptive",
    name: "Adaptive",
    sdkType: "adaptive",
    description:
      "Candidates run as escalating tiers (standard → premium → expert) and every tier executes; all answers are collected and the judge selects the best across tiers. Best for quality-critical tasks where a cheap first answer may be good enough but a premium one is worth comparing against.",
    minModels: 2,
    judges: "single",
    prebuilt: ["balanced-adaptive", "quality-max", "speed-first"],
  },
];

const DEFAULT_CRITERIA = ["accuracy", "clarity", "completeness"];

// ---------------------------------------------------------------------------------------------
// Seeded synthesis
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
const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

const OPENERS = [
  "Short answer: it depends on the failure you most want to avoid.",
  "There are three things to weigh here.",
  "The honest answer has a trade-off in it.",
  "Start from the constraint, not the tool.",
  "Two options are defensible; one is usually wrong.",
];
const POINTS = [
  "the cost of being wrong is asymmetric, so bias toward the reversible choice",
  "measure the current baseline before changing anything — most teams skip this",
  "keep the first version boring; the interesting part is what you learn in week two",
  "write down the decision and the date so the next person knows why",
  "the premium option earns its price only when the cheap one actually fails",
  "latency matters more than throughput for anything a person is waiting on",
  "treat retries as a budget, not a reflex",
];

function answer(prompt, candidate, random) {
  const opener = OPENERS[Math.floor(random() * OPENERS.length)];
  const picks = [...POINTS].sort(() => random() - 0.5).slice(0, 2 + Math.floor(random() * 2));
  const topic = prompt.replace(/\s+/g, " ").trim().slice(0, 70);
  const bullets = picks.map((p) => `- ${p[0].toUpperCase()}${p.slice(1)}.`).join("\n");
  const close =
    random() > 0.5
      ? `\n\nFor "${topic}" I would start with the cheapest option that is reversible and revisit in a month.`
      : `\n\nNet: for "${topic}", the second point decides it.`;
  return `${opener}\n\n${bullets}${close}\n\n_(${candidate.provider} · ${candidate.model}, mock answer)_`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function validate(kind, body) {
  const info = KINDS.find((k) => k.id === kind);
  if (!info) return [`unknown kind "${kind}"`];
  const issues = [];
  if (!isRecord(body)) return ["body must be a JSON object"];
  if (body.kind !== kind) issues.push(`kind must be "${kind}"`);
  if (typeof body.prompt !== "string" || !body.prompt.trim()) issues.push("prompt is required");
  if (!Array.isArray(body.candidates) || body.candidates.length < info.minModels)
    issues.push(`${info.name} needs at least ${info.minModels} candidate models`);
  else
    body.candidates.forEach((c, i) => {
      if (!isRecord(c) || typeof c.provider !== "string" || typeof c.model !== "string")
        issues.push(`candidates[${i}] needs provider and model`);
    });
  const judges = Array.isArray(body.judges) ? body.judges : [];
  if (info.judges === "single" && judges.length !== 1)
    issues.push(`${info.name} needs exactly one judge`);
  if (info.judges === "multi" && judges.length < 2)
    issues.push(`${info.name} needs two or more judges`);
  if (info.judges === "none" && judges.length > 0) issues.push(`${info.name} takes no judge`);
  judges.forEach((j, i) => {
    if (!isRecord(j) || typeof j.provider !== "string" || typeof j.model !== "string")
      issues.push(`judges[${i}] needs provider and model`);
  });
  return issues;
}

function buildConfig(kind, body) {
  const info = KINDS.find((k) => k.id === kind);
  const models = body.candidates.map((c) => ({
    provider: c.provider,
    model: c.model,
    ...(c.label ? { label: c.label } : {}),
    ...(c.temperature !== undefined ? { temperature: c.temperature } : {}),
    ...(c.weight !== undefined ? { weight: c.weight } : {}),
    ...(c.timeout !== undefined ? { timeout: c.timeout } : {}),
  }));
  const judge = (j) => ({
    provider: j.provider,
    model: j.model,
    criteria: j.criteria?.length ? j.criteria : DEFAULT_CRITERIA,
    outputFormat: j.outputFormat ?? (kind === "ensemble" ? "best" : "detailed"),
    includeReasoning: true,
    temperature: 0.1,
    ...(j.blindEvaluation ? { blindEvaluation: true } : {}),
    scoreScale: { min: 0, max: 100 },
  });
  const judges = (body.judges ?? []).map(judge);
  const config = {
    id: `dashboard-${kind}-${Date.now().toString(36)}`,
    name: `${info.name} (dashboard)`,
    type: info.sdkType,
    version: "1.0.0",
    models,
    ...(body.systemPrompt ? { defaultSystemPrompt: body.systemPrompt } : {}),
    execution: {
      timeout: body.timeout ?? 30000,
      parallelism: Math.max(1, models.length),
      minResponses: kind === "fallback" ? 1 : Math.min(2, models.length),
    },
    tags: [kind, "dashboard"],
  };
  if (kind === "fallback" || kind === "adaptive") {
    const tierNames =
      kind === "fallback"
        ? ["fast-tier", "mid-tier", "premium-tier"]
        : ["standard-tier", "premium-tier", "expert-tier"];
    config.modelGroups = models.map((m, i) => ({
      id: tierNames[i] ?? `tier-${i + 1}`,
      models: [m],
      executionStrategy: "sequential",
      continueOnFailure: true,
      minSuccessful: 1,
    }));
  }
  if (judges.length === 1) config.judge = judges[0];
  if (judges.length > 1) config.judges = judges;
  return config;
}

export async function handle(req, res, url, body) {
  const pathname =
    url instanceof URL ? url.pathname : new URL(url ?? req.url ?? "/", "http://127.0.0.1").pathname;
  if (!pathname.startsWith("/api/dashboard/workflows")) return false;
  const rest = pathname.slice("/api/dashboard/workflows".length).split("/").filter(Boolean);

  if (rest[0] === "kinds" && rest.length === 1 && req.method === "GET") return sendData(res, KINDS);

  if (rest.length === 2 && rest[1] === "run" && req.method === "POST") {
    const kind = rest[0];
    const issues = validate(kind, body);
    if (issues.length)
      return sendError(res, 400, "VALIDATION_ERROR", "Invalid workflow run", issues);
    const info = KINDS.find((k) => k.id === kind);
    const prompt = body.prompt.trim();
    const config = buildConfig(kind, body);
    const random = rng(hash(`${kind}|${prompt}`));
    const wantsFailure = /\bfail\b/i.test(prompt);

    // Ensemble phase — every candidate for ensemble / consensus / judge / adaptive; tiers until success for fallback.
    const candidates = [];
    let ensembleTime = 0;
    for (let i = 0; i < body.candidates.length; i++) {
      const c = body.candidates[i];
      const r = rng(hash(`${prompt}|${c.provider}|${c.model}`));
      const premium = /opus|pro|gpt-5|sonnet/i.test(c.model);
      const responseTime = Math.round((premium ? 1800 : 700) + r() * (premium ? 2600 : 900));
      const tier = config.modelGroups ? config.modelGroups[i]?.id : undefined;
      const fails =
        (kind === "fallback" &&
          i === 0 &&
          (wantsFailure || (body.candidates.length > 1 && r() < 0.35))) ||
        (kind !== "fallback" && wantsFailure && i === body.candidates.length - 1);
      const inTok = 180 + Math.ceil(prompt.length / 4);
      const outTok = fails ? 0 : 140 + Math.floor(r() * 220);
      candidates.push({
        id: `response-${i}`,
        provider: c.provider,
        model: c.model,
        ...(c.label ? { label: c.label } : {}),
        ...(tier ? { tier } : {}),
        content: fails ? "" : answer(prompt, c, r),
        responseTime,
        status: fails ? (i === 0 && kind === "fallback" ? "timeout" : "failure") : "success",
        ...(fails
          ? {
              error:
                i === 0 && kind === "fallback"
                  ? `Timed out after ${config.execution.timeout} ms`
                  : "429 RESOURCE_EXHAUSTED from the provider",
            }
          : {}),
        usage: { inputTokens: inTok, outputTokens: outTok, totalTokens: inTok + outTok },
        selected: false,
      });
      if (kind === "fallback") {
        ensembleTime += responseTime;
        if (!fails) break;
      } else ensembleTime = Math.max(ensembleTime, responseTime);
    }

    // Judge phase.
    const judges = [];
    const scored = candidates.filter((c) => c.status === "success");
    if (scored.length === 0) {
      return sendError(
        res,
        502,
        "WORKFLOW_NO_RESPONSES",
        "Every candidate failed; the workflow has nothing to judge.",
      );
    }
    const judgeConfigs = config.judges ?? (config.judge ? [config.judge] : []);
    let judgeTime = 0;
    for (const j of judgeConfigs) {
      const jr = rng(hash(`${prompt}|judge|${j.model}`));
      const scores = {};
      for (const c of scored) {
        const base = 58 + (hash(`${c.model}|${j.model}`) % 30);
        scores[c.id] = Math.max(0, Math.min(100, Math.round(base + (jr() - 0.5) * 14)));
      }
      const ranking = Object.keys(scores).sort((a, b) => scores[b] - scores[a]);
      const time = Math.round(900 + jr() * 1500);
      judgeTime = Math.max(judgeTime, time);
      judges.push({
        judgeProvider: j.provider,
        judgeModel: j.model,
        scores,
        ranking,
        bestResponse: ranking[0],
        criteria: j.criteria,
        reasoning: `${ranking[0]} was the most ${j.criteria[0] ?? "accurate"} and complete; ${ranking[1] ? `${ranking[1]} covered the same points with less structure` : "no other answer to compare"}.`,
        confidenceInJudgment: round(0.6 + jr() * 0.35),
        judgeTime: time,
      });
    }

    let selectedId;
    let consensus;
    if (judges.length === 0) {
      selectedId = scored[0].id;
    } else {
      const avg = {};
      for (const c of scored)
        avg[c.id] = round(judges.reduce((n, j) => n + j.scores[c.id], 0) / judges.length, 1);
      for (const c of scored) c.score = avg[c.id];
      selectedId = Object.keys(avg).sort((a, b) => avg[b] - avg[a])[0];
      if (judges.length > 1) {
        const agree = judges.filter((j) => j.bestResponse === selectedId).length / judges.length;
        consensus = round(agree);
      } else if (kind === "consensus") {
        const values = Object.values(avg);
        const spread = Math.max(...values) - Math.min(...values);
        consensus = round(Math.max(0, 1 - spread / 60));
      }
    }
    const selected = candidates.find((c) => c.id === selectedId);
    selected.selected = true;
    const score = selected.score ?? (judges.length ? 0 : 0);
    const usage = candidates.reduce(
      (acc, c) => ({
        totalInputTokens: acc.totalInputTokens + (c.usage?.inputTokens ?? 0),
        totalOutputTokens: acc.totalOutputTokens + (c.usage?.outputTokens ?? 0),
        totalTokens: acc.totalTokens + (c.usage?.totalTokens ?? 0),
      }),
      { totalInputTokens: 0, totalOutputTokens: 0, totalTokens: 0 },
    );

    await sleep(Math.min(1400, 300 + candidates.length * 150));
    return sendData(res, {
      workflowId: config.id,
      workflowName: config.name,
      kind,
      sdkType: info.sdkType,
      content: selected.content,
      selected: selectedId,
      score: judges.length ? score : 100,
      reasoning: judges.length
        ? judges[0].reasoning
        : `${selected.model} answered at ${selected.tier ?? "the first tier"}; no later tier ran.`,
      confidence: round(judges.length ? 0.55 + score / 250 : 0.7 + random() * 0.2),
      ...(consensus !== undefined ? { consensus } : {}),
      candidates,
      judges,
      timings: {
        totalTime: ensembleTime + judgeTime + 40,
        ensembleTime,
        ...(judges.length ? { judgeTime } : {}),
      },
      usage,
      cost: round(usage.totalTokens * 0.0000064 + judges.length * 0.0021, 4),
      config,
      timestamp: now(),
    });
  }

  return false;
}
