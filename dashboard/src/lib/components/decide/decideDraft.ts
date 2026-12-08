import type {
  DashboardDecideQuestion,
  DashboardDecideQuestionType,
  DashboardDecideRequest,
  DashboardDecideValueType,
  DashboardDecisionProviderInfo,
} from "@nl-types";

/**
 * The Decide form as the person edits it, and its translation to the wire. A draft row keeps every
 * per-type field so switching a question's type and back loses nothing; `toRequest` sends only what
 * the chosen type uses.
 */

export const QUESTION_TYPES: Array<{ id: DashboardDecideQuestionType; label: string }> = [
  { id: "boolean", label: "Yes / no" },
  { id: "choice", label: "Choice" },
  { id: "score", label: "Score" },
  { id: "value", label: "Value" },
];

export const VALUE_TYPES: Array<{ id: DashboardDecideValueType; label: string }> = [
  { id: "string", label: "Text" },
  { id: "int", label: "Integer" },
  { id: "float", label: "Decimal" },
];

export const MIN_LEVELS = 2;
export const MAX_LEVELS = 10;

export type QuestionDraft = {
  /** Local identity for keyed rendering; never sent. */
  key: string;
  /** The id answers come back under. */
  name: string;
  type: DashboardDecideQuestionType;
  question: string;
  options: string[];
  unknown: boolean;
  levels: string[];
  valueType: DashboardDecideValueType;
};

export type StateMode = "text" | "json";

export type StateDraft = { mode: StateMode; text: string };

let counter = 0;
export function newQuestion(partial: Partial<QuestionDraft> = {}): QuestionDraft {
  counter += 1;
  return {
    key: `q${Date.now().toString(36)}${counter}`,
    name: "",
    type: "boolean",
    question: "",
    options: [],
    unknown: false,
    levels: ["1", "2", "3"],
    valueType: "string",
    ...partial,
  };
}

/** Resize the level list to `count`, keeping the labels already written and numbering the new ones. */
export function resizeLevels(levels: string[], count: number): string[] {
  const n = Math.max(MIN_LEVELS, Math.min(MAX_LEVELS, Math.round(count)));
  const next = levels.slice(0, n);
  while (next.length < n) next.push(String(next.length + 1));
  return next;
}

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export type StateParse =
  { ok: true; value: unknown; text: string } | { ok: false; message: string; text: string };

/** The state as it will be sent: the text itself, or its parsed JSON when the JSON tab is active. */
export function parseState(draft: StateDraft): StateParse {
  const text = draft.text;
  if (draft.mode === "text") {
    return text.trim()
      ? { ok: true, value: text, text }
      : { ok: false, message: "Write or paste the content to judge.", text };
  }
  if (!text.trim()) return { ok: false, message: "Paste a JSON object or array.", text };
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) {
      return {
        ok: false,
        message: "The JSON must be an object or an array; switch to Text for a plain string.",
        text,
      };
    }
    return { ok: true, value, text: JSON.stringify(value) };
  } catch (error) {
    const detail = error instanceof SyntaxError ? error.message.replace(/^JSON\.parse: /, "") : "";
    return { ok: false, message: detail ? `Not valid JSON: ${detail}` : "Not valid JSON.", text };
  }
}

/** The ~4-characters-per-token estimate the pre-flight check uses for ASCII text. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export type DraftBuild = {
  request: DashboardDecideRequest | null;
  /** Everything that still stops the request from being sent, in row order. */
  problems: string[];
  /** Problems keyed by question `key`, for inline display. */
  rowProblems: Record<string, string>;
};

export function toWireQuestion(draft: QuestionDraft): DashboardDecideQuestion {
  const question = draft.question.trim();
  switch (draft.type) {
    case "boolean":
      return { type: "boolean", question };
    case "choice":
      return {
        type: "choice",
        question,
        options: draft.options,
        ...(draft.unknown ? { unknown: true } : {}),
      };
    case "score":
      return { type: "score", question, levels: draft.levels };
    case "value":
      return {
        type: "value",
        question,
        ...(draft.valueType !== "string" ? { valueType: draft.valueType } : {}),
      };
  }
}

export function buildRequest(
  state: StateDraft,
  questions: QuestionDraft[],
  provider: DashboardDecisionProviderInfo | undefined,
  model?: string,
): DraftBuild {
  const problems: string[] = [];
  const rowProblems: Record<string, string> = {};
  const parsed = parseState(state);
  if (!parsed.ok) problems.push(parsed.message);

  if (questions.length === 0) problems.push("Add at least one question.");
  const seen = new Set<string>();
  const wire: Record<string, DashboardDecideQuestion> = {};
  for (const q of questions) {
    const name = q.name.trim();
    let problem: string | null = null;
    if (!name) problem = "Give the question a name; the answer comes back under it.";
    else if (!NAME_PATTERN.test(name))
      problem = "Names are letters, digits, _ or -, and start with a letter.";
    else if (seen.has(name)) problem = `Another question is already named ${name}.`;
    else if (!q.question.trim()) problem = "Write the question.";
    else if (q.type === "choice" && q.options.length < 2)
      problem = "A choice needs at least two options.";
    else if (q.type === "choice" && q.unknown && q.options.includes("unknown"))
      problem = 'No option may be named "unknown" while "allow unknown" is on.';
    else if (q.type === "score" && q.levels.length < MIN_LEVELS)
      problem = `A score needs at least ${MIN_LEVELS} levels.`;
    if (problem) {
      rowProblems[q.key] = problem;
      problems.push(problem);
      continue;
    }
    seen.add(name);
    wire[name] = toWireQuestion(q);
  }

  if (provider && !provider.configured) {
    problems.push(`${provider.name} is not configured on this server.`);
  }
  const maxQuestions = provider?.limits?.maxQuestions;
  if (
    maxQuestions !== undefined &&
    questions.length > maxQuestions &&
    !provider?.limits?.advisory
  ) {
    problems.push(`${provider?.name} answers at most ${maxQuestions} questions in one request.`);
  }

  if (problems.length > 0 || !parsed.ok) return { request: null, problems, rowProblems };
  return {
    request: {
      state: parsed.value,
      questions: wire,
      ...(provider ? { provider: provider.id } : {}),
      ...(model ? { model } : {}),
    },
    problems,
    rowProblems,
  };
}

/** A support ticket as it reaches a decision model: structured record, free text, and history. */
export const EXAMPLE_STATE: StateDraft = {
  mode: "json",
  text: JSON.stringify(
    {
      ticket: "T-48213",
      channel: "email",
      customer: { name: "Riya Sharma", plan: "Pro", since: "2024-03" },
      order: {
        id: "ORD-77102",
        item: "ANC headphones",
        amount: 2499,
        currency: "INR",
        paid: "2026-10-28",
        method: "UPI",
      },
      message:
        "Hi, I ordered the noise-cancelling headphones but the left earcup crackles at any volume. I tried the reset your help page describes. I'd like a refund rather than a replacement — I need working headphones for a flight on the 6th, so please sort this quickly.",
      history: [
        "2026-10-29 bot offered a replacement",
        "2026-10-30 customer declined the replacement",
      ],
    },
    null,
    2,
  ),
};

export function exampleQuestions(): QuestionDraft[] {
  return [
    newQuestion({
      name: "eligible",
      type: "boolean",
      question: "Is this order eligible for a refund under a 14-day defect policy?",
    }),
    newQuestion({
      name: "urgent",
      type: "boolean",
      question: "Does the customer need a resolution within a week?",
    }),
    newQuestion({
      name: "next_action",
      type: "choice",
      question: "What should the support agent do next?",
      options: ["refund", "replace", "escalate", "ask_for_more_info"],
    }),
    newQuestion({
      name: "severity",
      type: "score",
      question: "How severe is the reported defect?",
      levels: ["cosmetic", "degraded", "unusable", "safety_risk"],
    }),
    newQuestion({
      name: "amount",
      type: "value",
      question: "What amount, in INR, is being disputed?",
      valueType: "int",
    }),
  ];
}
