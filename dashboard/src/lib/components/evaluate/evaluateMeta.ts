import type {
  DashboardEvaluateInputField,
  DashboardEvaluatePresetInfo,
  DashboardEvaluateRequest,
  DashboardEvaluateScorerInfo,
} from "@nl-types";

/**
 * The Evaluate form as the person edits it, and its translation to a `ScorerInput` plus
 * `evaluate()` options. Context is typed as one passage per blank-line-separated block, which is how
 * `ScorerInput.context: string[]` reads it.
 */
export type EvaluateDraft = {
  query: string;
  response: string;
  context: string;
  groundTruth: string;
  /** A preset id, or "" for a hand-picked scorer list. */
  preset: string;
  scorers: string[];
  /** 0–1; "" keeps the preset's / SDK default. */
  passThreshold: number | null;
};

export const DEFAULT_PRESET = "quality";
export const DEFAULT_PASS_THRESHOLD = 0.7;

export function newDraft(): EvaluateDraft {
  return {
    query: "",
    response: "",
    context: "",
    groundTruth: "",
    preset: DEFAULT_PRESET,
    scorers: [],
    passThreshold: null,
  };
}

export const CATEGORY_ORDER: DashboardEvaluateScorerInfo["category"][] = [
  "accuracy",
  "faithfulness",
  "relevancy",
  "safety",
  "quality",
  "custom",
];

export const CATEGORY_LABEL: Record<DashboardEvaluateScorerInfo["category"], string> = {
  accuracy: "Accuracy",
  faithfulness: "Faithfulness",
  relevancy: "Relevancy",
  safety: "Safety",
  quality: "Quality",
  custom: "Custom",
};

export const FIELD_LABEL: Record<DashboardEvaluateInputField, string> = {
  query: "prompt",
  response: "response",
  context: "context",
  groundTruth: "reference",
  custom: "custom",
};

/** Blank-line-separated passages → `ScorerInput.context`. */
export function parseContext(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The fields the draft has filled in. */
export function presentFields(draft: EvaluateDraft): Set<DashboardEvaluateInputField> {
  const out = new Set<DashboardEvaluateInputField>();
  if (draft.query.trim()) out.add("query");
  if (draft.response.trim()) out.add("response");
  if (parseContext(draft.context).length) out.add("context");
  if (draft.groundTruth.trim()) out.add("groundTruth");
  return out;
}

/** Required inputs of a scorer that the draft does not provide. */
export function missingFor(
  scorer: DashboardEvaluateScorerInfo,
  present: Set<DashboardEvaluateInputField>,
): DashboardEvaluateInputField[] {
  return scorer.requiredInputs.filter((f) => f !== "custom" && !present.has(f));
}

export type DraftBuild = {
  request: DashboardEvaluateRequest | null;
  problems: string[];
  /** Scorers that will run but lack an input — the real pipeline reports them as errors, not silently. */
  warnings: string[];
};

export function buildRequest(
  draft: EvaluateDraft,
  scorers: DashboardEvaluateScorerInfo[],
  presets: DashboardEvaluatePresetInfo[],
): DraftBuild {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!draft.response.trim()) problems.push("Paste the response to score.");
  const preset = draft.preset ? presets.find((p) => p.id === draft.preset) : undefined;
  if (draft.preset && !preset && presets.length) problems.push("Pick a preset or choose scorers.");
  if (!draft.preset && draft.scorers.length === 0) problems.push("Tick at least one scorer.");

  const ids = preset ? preset.scorers.map((s) => s.id) : draft.scorers;
  const present = presentFields(draft);
  for (const id of ids) {
    const s = scorers.find((x) => x.id === id);
    if (!s) continue;
    const missing = missingFor(s, present);
    if (missing.length)
      warnings.push(`${s.name} needs ${missing.map((m) => FIELD_LABEL[m]).join(" and ")}.`);
  }

  if (problems.length) return { request: null, problems, warnings };
  const context = parseContext(draft.context);
  return {
    request: {
      query: draft.query.trim(),
      response: draft.response.trim(),
      ...(context.length ? { context } : {}),
      ...(draft.groundTruth.trim() ? { groundTruth: draft.groundTruth.trim() } : {}),
      ...(preset ? { preset: preset.id } : { scorers: draft.scorers }),
      ...(draft.passThreshold !== null ? { passThreshold: draft.passThreshold } : {}),
    },
    problems,
    warnings,
  };
}

export const EXAMPLE: Pick<EvaluateDraft, "query" | "response" | "context" | "groundTruth"> = {
  query: "Can a customer get a second partial refund on the same UPI payment?",
  response:
    "No. A partial refund is allowed once per transaction; after that the remainder has to be refunded in full, and a second partial attempt is rejected with REFUND_PARTIAL_LIMIT. UPI refunds settle within 24 hours, so the customer should see the first one by tomorrow.",
  context:
    "A partial refund is allowed once per transaction. The remainder must be refunded in full; a second partial refund is rejected with `REFUND_PARTIAL_LIMIT`.\n\nUPI refunds settle within 24 hours; failures are retried three times before the merchant is notified.",
  groundTruth:
    "No — only one partial refund per transaction; the rest must be a full refund (REFUND_PARTIAL_LIMIT).",
};
