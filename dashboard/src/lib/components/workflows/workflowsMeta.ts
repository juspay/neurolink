import type {
  DashboardProviderInfo,
  DashboardProviderModels,
  DashboardWorkflowCandidate,
  DashboardWorkflowJudge,
  DashboardWorkflowKind,
  DashboardWorkflowKindInfo,
  DashboardWorkflowRunRequest,
} from "@nl-types";

/**
 * The Workflows form as the person edits it, and its translation to the wire. Candidates and judges
 * are `provider/model` keys chosen from the catalog's configured `generate` providers; the kind decides
 * how many of each the request needs (`DashboardWorkflowKindInfo.minModels` / `judges`).
 */
export const KIND_IDS: DashboardWorkflowKind[] = [
  "ensemble",
  "consensus",
  "fallback",
  "judge",
  "adaptive",
];

export const DEFAULT_CRITERIA = ["accuracy", "clarity", "completeness"];

/** One pickable model: a configured generate provider and one of its models. */
export type ModelChoice = {
  key: string;
  provider: string;
  providerName: string;
  model: string;
  label: string;
};

export const choiceKey = (provider: string, model: string): string => `${provider}/${model}`;

/**
 * Every model the ACTIVE providers report, for the candidate and judge pickers: only providers whose
 * live check passed, and only the models they listed (or, for a provider that cannot list, the package's
 * known ones). A custom endpoint is left out: the workflow route resolves package providers only.
 */
export function activeModelChoices(
  active: { info: DashboardProviderInfo; models: DashboardProviderModels }[],
): ModelChoice[] {
  const out: ModelChoice[] = [];
  for (const { info, models: listing } of active) {
    if (info.custom || !listing.available) continue;
    const models = [
      ...(listing.defaultModel ? [listing.defaultModel] : []),
      ...listing.models.filter((m) => m !== listing.defaultModel),
    ];
    for (const model of models) {
      out.push({
        key: choiceKey(info.id, model),
        provider: info.id,
        providerName: info.name,
        model,
        label: `${info.name} · ${model}`,
      });
    }
  }
  return out;
}

export type WorkflowDraft = {
  kind: DashboardWorkflowKind;
  prompt: string;
  systemPrompt: string;
  /** Candidate keys in order (order is the tier order for fallback / adaptive). */
  candidates: string[];
  /** The single judge's key, for single-judge kinds. */
  judge: string;
  /** Judge keys for the multi-judge kind. */
  judges: string[];
  criteria: string;
  blindEvaluation: boolean;
  timeoutMs: number;
};

export function newDraft(): WorkflowDraft {
  return {
    kind: "consensus",
    prompt: "",
    systemPrompt: "",
    candidates: [],
    judge: "",
    judges: [],
    criteria: DEFAULT_CRITERIA.join(", "),
    blindEvaluation: false,
    timeoutMs: 30000,
  };
}

export function parseCriteria(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export type DraftBuild = {
  request: DashboardWorkflowRunRequest | null;
  problems: string[];
};

export function buildRequest(
  draft: WorkflowDraft,
  info: DashboardWorkflowKindInfo | undefined,
  choices: ModelChoice[],
): DraftBuild {
  const problems: string[] = [];
  const byKey = new Map(choices.map((c) => [c.key, c]));
  const toCandidate = (key: string): DashboardWorkflowCandidate | null => {
    const c = byKey.get(key);
    return c ? { provider: c.provider, model: c.model, label: c.label } : null;
  };
  const criteria = parseCriteria(draft.criteria);
  const toJudge = (key: string): DashboardWorkflowJudge | null => {
    const c = byKey.get(key);
    return c
      ? {
          provider: c.provider,
          model: c.model,
          ...(criteria.length ? { criteria } : {}),
          ...(draft.blindEvaluation ? { blindEvaluation: true } : {}),
        }
      : null;
  };

  if (!draft.prompt.trim()) problems.push("Write the prompt every candidate answers.");
  const candidates = draft.candidates
    .map(toCandidate)
    .filter((c): c is DashboardWorkflowCandidate => c !== null);
  const minModels = info?.minModels ?? 2;
  if (candidates.length < minModels)
    problems.push(`${info?.name ?? "This kind"} needs at least ${minModels} candidate models.`);

  let judges: DashboardWorkflowJudge[] = [];
  if (info?.judges === "single") {
    const j = toJudge(draft.judge);
    if (!j) problems.push("Pick the judge model.");
    else judges = [j];
  } else if (info?.judges === "multi") {
    judges = draft.judges.map(toJudge).filter((j): j is DashboardWorkflowJudge => j !== null);
    if (judges.length < 2) problems.push("Multi-judge needs two or more judges.");
  }

  if (problems.length) return { request: null, problems };
  return {
    request: {
      kind: draft.kind,
      prompt: draft.prompt.trim(),
      ...(draft.systemPrompt.trim() ? { systemPrompt: draft.systemPrompt.trim() } : {}),
      candidates,
      ...(judges.length ? { judges } : {}),
      ...(draft.timeoutMs !== 30000 ? { timeout: draft.timeoutMs } : {}),
    },
    problems,
  };
}

export const EXAMPLE_PROMPT =
  "We run a payments API for 40 merchants. Should refund retries live in the gateway or in each merchant's integration? Give a recommendation and the main trade-off.";
