/**
 * `POST /api/dashboard/decide` and `GET /api/dashboard/decide/providers`: the
 * dashboard's view of `NeuroLink.decide()` and `decisionLimits()`.
 *
 * The wire shape (`DashboardDecideRequest` / `DashboardDecideResponse` in
 * `types/dashboard.ts`) is flatter than the SDK's: a question carries
 * `question`, `options`, `levels` or `valueType`, and the route maps those onto
 * `instructions`, `criteria` and `dtype`. Answers and the limits reading
 * mirror `DecisionAnswer` / `DecisionLimitsReading` field for field, so the
 * mapping here is a projection, never a reinterpretation.
 *
 * Everything in this file is pure: provider resolution reads the descriptor
 * tables, the mappers take values and return values, and the failure
 * classifier reads the `cause` every decision provider attaches to its errors.
 * The route in `routes/dashboardRoutes.ts` owns the session, the budget and the
 * call itself.
 */

import type {
  DashboardDecideAnswer,
  DashboardDecideFailure,
  DashboardDecideLimits,
  DashboardDecideQuestion,
  DashboardDecideRequest,
  DashboardDecideResponse,
  DashboardDecisionProviderInfo,
  DecisionAnswerMap,
  DecisionError,
  DecisionErrorKind,
  DecisionLimitsReading,
  DecisionQuestion,
  DecisionResult,
  NeurolinkCredentials,
  ProviderDescriptor,
} from "../../types/index.js";
import type { AIProviderName } from "../../constants/enums.js";
import {
  DECISION_PROVIDERS,
  PROVIDER_ALIAS_INDEX,
  PROVIDER_DESCRIPTORS_BY_NAME,
  resolveDefaultDecisionProvider,
} from "../../factories/providerDescriptors.js";
import { decisionProviderInfo } from "./catalog.js";

const DECISION_ERROR_KINDS: ReadonlySet<string> = new Set<DecisionErrorKind>([
  "authentication",
  "invalid_request",
  "max_tokens_exceeded",
  "rate_limit",
  "overloaded",
  "server",
  "timeout",
  "network",
]);

/** Kinds that describe the request rather than the provider's availability. */
const REQUEST_FAULT_KINDS: ReadonlySet<DecisionErrorKind> =
  new Set<DecisionErrorKind>(["invalid_request", "max_tokens_exceeded"]);

/** Longest message the route repeats to the browser; a provider body can be pages long. */
const MAX_MESSAGE_LENGTH = 600;

/**
 * The descriptor of a decision provider named by id or alias, or undefined for
 * an unknown name and for a text provider: the route must never send a
 * `decide` request to a provider that does not serve it.
 */
export function resolveDecisionDescriptor(
  name: string,
): ProviderDescriptor | undefined {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const canonical = PROVIDER_ALIAS_INDEX.get(trimmed.toLowerCase()) ?? trimmed;
  const descriptor = PROVIDER_DESCRIPTORS_BY_NAME.get(
    canonical as AIProviderName,
  );
  return descriptor !== undefined && DECISION_PROVIDERS.includes(descriptor)
    ? descriptor
    : undefined;
}

/**
 * The variables that configure one decision provider, for the message a person
 * acts on: "LAYA_API_KEY and LAYA_BASE_URL", "TYPESAFE_API_KEY (or
 * AI_GATEWAY_API_KEY)".
 */
export function describeProviderConfiguration(
  descriptor: ProviderDescriptor,
): string {
  const { apiKey, fallbacks = [], extraRequired = [] } = descriptor.envVars;
  const key = apiKey
    ? fallbacks.length > 0
      ? `${apiKey} (or ${fallbacks.join(" or ")})`
      : apiKey
    : undefined;
  const parts = [...(key ? [key] : []), ...extraRequired];
  return parts.length > 0 ? parts.join(" and ") : "its credentials";
}

/**
 * The decision providers in descriptor order, as the Decide surface lists
 * them: configured when the environment or the user's own keys configure
 * them, and the default resolved with the same credentials.
 */
export function listDecisionProviders(
  credentials: NeurolinkCredentials | undefined,
): DashboardDecisionProviderInfo[] {
  const defaultName = resolveDefaultDecisionProvider(credentials);
  return DECISION_PROVIDERS.map((descriptor) =>
    decisionProviderInfo(descriptor, defaultName, credentials),
  );
}

/** The dashboard's flat question shape onto the SDK's `DecisionQuestion`. */
export function toDecisionQuestion(
  question: DashboardDecideQuestion,
): DecisionQuestion {
  switch (question.type) {
    case "boolean":
      return { type: "boolean", instructions: question.question };
    case "choice": {
      const criteria: Record<string, null> = {};
      for (const option of question.options) {
        criteria[option] = null;
      }
      return {
        type: "choice",
        instructions: question.question,
        criteria,
        ...(question.unknown === true ? { unknown: true } : {}),
      };
    }
    case "score":
      return {
        type: "score",
        instructions: question.question,
        criteria: [...question.levels],
      };
    case "value":
      return {
        type: "value",
        instructions: question.question,
        ...(question.valueType ? { dtype: question.valueType } : {}),
      };
  }
}

export function toDecisionQuestions(
  questions: DashboardDecideRequest["questions"],
): Record<string, DecisionQuestion> {
  // Null-prototype: a question named `__proto__` or `constructor` must land as
  // an own key, exactly as the SDK keeps a host's ids.
  const mapped: Record<string, DecisionQuestion> = Object.create(null);
  for (const [name, question] of Object.entries(questions)) {
    mapped[name] = toDecisionQuestion(question);
  }
  return mapped;
}

/** `DecisionAnswer` → `DashboardDecideAnswer`: the same fields, in a plain mutable shape. */
export function toDashboardAnswers(
  answers: DecisionAnswerMap,
): Record<string, DashboardDecideAnswer> {
  const mapped: Record<string, DashboardDecideAnswer> = Object.create(null);
  for (const [name, answer] of Object.entries(answers)) {
    switch (answer.type) {
      case "boolean":
        mapped[name] = { type: "boolean", probability: answer.probability };
        break;
      case "choice":
        mapped[name] = {
          type: "choice",
          choice: answer.choice,
          probabilities: { ...answer.probabilities },
          confidence: answer.confidence,
          ...(answer.unknown === true ? { unknown: true } : {}),
        };
        break;
      case "score":
        mapped[name] = {
          type: "score",
          score: answer.score,
          legend: { ...answer.legend },
          probabilities: { ...answer.probabilities },
          confidence: answer.confidence,
        };
        break;
      case "value":
        mapped[name] = {
          type: "value",
          value: answer.value,
          confidence: answer.confidence,
          ...(answer.unknown === true ? { unknown: true } : {}),
        };
        break;
    }
  }
  return mapped;
}

/** `DecisionLimitsReading` → `DashboardDecideLimits`, field for field. */
export function toDashboardLimits(
  reading: DecisionLimitsReading,
): DashboardDecideLimits {
  return {
    provider: reading.provider,
    model: reading.model,
    maxStateTokens: reading.maxStateTokens,
    ...(reading.maxQuestions !== undefined
      ? { maxQuestions: reading.maxQuestions }
      : {}),
    ...(reading.questionTypes !== undefined
      ? { questionTypes: [...reading.questionTypes] }
      : {}),
    ...(reading.maxScoreLevels !== undefined
      ? { maxScoreLevels: reading.maxScoreLevels }
      : {}),
    ...(reading.maxChoiceOptions !== undefined
      ? { maxChoiceOptions: reading.maxChoiceOptions }
      : {}),
    ...(reading.media !== undefined
      ? {
          media: {
            maxImages: reading.media.maxImages,
            video: reading.media.video,
            maxRequestBytes: reading.media.maxRequestBytes,
            ...(reading.media.audio !== undefined
              ? { audio: { maxSeconds: reading.media.audio.maxSeconds } }
              : {}),
          },
        }
      : {}),
    enforcedLocally: reading.enforcedLocally,
  };
}

/** The response body: the result plus the limits reading for the model that answered. */
export function toDashboardDecideResponse(
  result: DecisionResult,
  provider: string,
  limits: DecisionLimitsReading | null,
): DashboardDecideResponse {
  return {
    answers: toDashboardAnswers(result.answers),
    provider,
    model: result.model,
    latencyMs: result.latencyMs,
    usage: {
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    },
    ...(result.requestId ? { requestId: result.requestId } : {}),
    ...(result.upstreamMs !== undefined
      ? { upstreamMs: result.upstreamMs }
      : {}),
    ...(limits ? { limits: toDashboardLimits(limits) } : {}),
  };
}

function isDecisionError(value: unknown): value is DecisionError {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.kind === "string" &&
    DECISION_ERROR_KINDS.has(candidate.kind) &&
    typeof candidate.message === "string" &&
    typeof candidate.retryable === "boolean"
  );
}

/** The first line of a message, bounded: never a stack, never a page of provider body. */
function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length > MAX_MESSAGE_LENGTH
    ? `${line.slice(0, MAX_MESSAGE_LENGTH - 1)}…`
    : line;
}

/**
 * Classify what `decide()` threw. Every decision provider attaches a
 * `DecisionError` as the error's `cause`; a request fault (an over-limit state,
 * a question the server rejected) is the caller's to fix, everything else is
 * the provider being unavailable to this server right now.
 */
export function classifyDecisionFailure(
  error: unknown,
): DashboardDecideFailure {
  const cause =
    error instanceof Error
      ? (error as Error & { cause?: unknown }).cause
      : undefined;
  const detail = isDecisionError(cause) ? cause : undefined;
  const raw =
    detail?.message ??
    (error instanceof Error ? error.message : String(error ?? ""));
  const message = firstLine(raw) || "The decision provider did not answer.";
  if (!detail) {
    return { code: "DASHBOARD_PROVIDER_UNAVAILABLE", message };
  }
  const details: Record<string, unknown> = {
    kind: detail.kind,
    retryable: detail.retryable,
    ...(detail.status !== undefined ? { status: detail.status } : {}),
    ...(detail.requestId ? { requestId: detail.requestId } : {}),
  };
  return {
    code: REQUEST_FAULT_KINDS.has(detail.kind)
      ? "DASHBOARD_VALIDATION"
      : "DASHBOARD_PROVIDER_UNAVAILABLE",
    message,
    details,
  };
}
