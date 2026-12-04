/**
 * What a failed request may tell the client.
 *
 * An exception's text names environment variables, provider wiring, file
 * paths and upstream response bodies; none of that belongs in a response to
 * an unknown caller. A route therefore answers with one of a few fixed
 * messages plus the request id, and the detail goes to the server log under
 * that id, where the operator can find it. The pattern is the one the OpenAI
 * proxy route already followed.
 *
 * What is passed through: a `ServerAdapterError` below 500, whose message
 * this server composed (a validation failure, a missing route), and the
 * category of a provider that is missing credentials, without saying which
 * credential.
 *
 * Two provider refusals get their own code, so a caller can act on them: a
 * model the key may not use (`PROVIDER_MODEL_UNAVAILABLE`: 403 when access is
 * denied, 404 when there is no such model, as OpenAI-compatible APIs answer)
 * and a key whose budget or quota is spent (`PROVIDER_QUOTA_EXCEEDED`, 402
 * Payment Required, which clients do not retry the way they retry a 429). Their messages are
 * fixed wording that names only the provider and model the server sent the
 * call to (see `ServerProviderCallError`), never the upstream text.
 *
 * @module server/utils/clientError
 */

import type { ServerClientFacingError } from "../../types/index.js";
import {
  AuthenticationError as ProviderAuthenticationError,
  InvalidModelError,
  ModelAccessDeniedError,
  RateLimitError as ProviderRateLimitError,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { ServerAdapterError } from "../errors.js";

export const GENERIC_ERROR_MESSAGE = "An internal error occurred";
export const PROVIDER_NOT_CONFIGURED_MESSAGE =
  "The requested provider is not configured on this server";
export const UPSTREAM_RATE_LIMITED_MESSAGE =
  "The upstream provider is rate limiting this server; retry later";
export const REQUEST_TIMEOUT_MESSAGE = "The request timed out";
export const MODEL_UNAVAILABLE_CODE = "PROVIDER_MODEL_UNAVAILABLE";

/**
 * A provider refusing the requested model: access denied for this key or
 * team, or no such model. Checked before the configuration patterns, because
 * a gateway words a model-access refusal as an authentication error.
 */
const MODEL_UNAVAILABLE_PATTERN =
  /not allowed to access (?:this )?model|team can only access|model[_ ]?not[_ ]?found|no such model|invalid model|unknown model|unsupported model/i;

/** Wordier refusals, trusted only on an upstream 400, 403 or 404. */
const MODEL_UNAVAILABLE_LOOSE_PATTERN =
  /\bmodel\b.{0,120}\b(?:does not exist|not found|is not available|not available|unavailable|not supported)\b|\b(?:does not exist|not found)\b.{0,120}\bmodel\b/i;

/** Access refused for this key or team, as opposed to no such model. */
const MODEL_ACCESS_DENIED_PATTERN =
  /not allowed to access|team can only access|access denied|permission/i;

export const QUOTA_EXCEEDED_CODE = "PROVIDER_QUOTA_EXCEEDED";

/**
 * A provider refusing the key because its budget or quota is spent: a
 * LiteLLM `ExceededBudget`, an OpenAI `insufficient_quota`, a 402. Not the
 * dashboard's own house budget, which is refused before any call.
 */
const QUOTA_EXCEEDED_PATTERN =
  /exceeded ?budget|over budget|budget (?:has been )?exceeded|insufficient[_ ]quota|exceeded your current quota|quota (?:has been )?exceeded|out of credits|insufficient (?:credits|balance|funds)|payment required/i;

/** Model names and provider ids are echoed only in this shape; anything else is left out of the message. */
const SAFE_NAME = /^[\w .:@/+()-]{1,128}$/;

/**
 * A provider call's failure together with the provider and model the server
 * sent it to, so the response can name them. The agent routes wrap what
 * `generate()` / `stream()` throw in it; {@link clientFacingError} classifies
 * the original and uses these names only in its own fixed wording.
 */
export class ServerProviderCallError extends Error {
  constructor(
    readonly original: unknown,
    readonly target: { provider?: string; model?: string },
  ) {
    super(original instanceof Error ? original.message : String(original));
    this.name = "ServerProviderCallError";
    if (original instanceof Error && original.stack) {
      this.stack = original.stack;
    }
  }
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as { statusCode?: unknown; status?: unknown };
  const status = record.statusCode ?? record.status;
  return typeof status === "number" ? status : undefined;
}

/** The error and its `cause` chain, at most four deep. */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 4) {
    chain.push(current);
    current =
      typeof current === "object"
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return chain;
}

/** Whether `error` (or a cause of it) is a provider refusing the requested model. */
export function isModelUnavailableError(error: unknown): boolean {
  return causeChain(error).some((link) => {
    if (
      link instanceof ModelAccessDeniedError ||
      link instanceof InvalidModelError ||
      codeOf(link) === "MODEL_ACCESS_DENIED" ||
      codeOf(link) === "model_not_found"
    ) {
      return true;
    }
    const message =
      link instanceof Error
        ? link.message
        : typeof link === "string"
          ? link
          : "";
    if (MODEL_UNAVAILABLE_PATTERN.test(message)) {
      return true;
    }
    const status = statusOf(link);
    if (
      (status === 400 || status === 403 || status === 404) &&
      MODEL_UNAVAILABLE_LOOSE_PATTERN.test(message)
    ) {
      return true;
    }
    return status === 404 && /\bmodel\b/i.test(message);
  });
}

/** 403 when the provider denied this key the model, 404 when it has no such model. */
function modelUnavailableStatus(error: unknown): 403 | 404 {
  const denied = causeChain(error).some(
    (link) =>
      link instanceof ModelAccessDeniedError ||
      codeOf(link) === "MODEL_ACCESS_DENIED" ||
      statusOf(link) === 403 ||
      (link instanceof Error && MODEL_ACCESS_DENIED_PATTERN.test(link.message)),
  );
  return denied ? 403 : 404;
}

/**
 * A limit over a time window ("Quota exceeded for quota metric … per
 * minute", "rate limit reached for requests"): it resets on its own, so it
 * is a rate limit to retry, not a spent budget, whatever word it uses.
 */
const WINDOWED_LIMIT_PATTERN =
  /\bper[ _-]?(?:second|minute|hour|day)\b|\brate[ _-]?limit|too many requests|requests? per\b/i;

/**
 * Whether `error` (or a cause of it) is a provider refusing a key whose
 * budget or quota is spent. An explicit signal (`insufficient_quota`, HTTP
 * 402) always counts; a message alone counts only when it names no time
 * window, so a per-minute quota stays a rate limit.
 */
export function isQuotaExceededError(error: unknown): boolean {
  return causeChain(error).some((link) => {
    if (codeOf(link) === "insufficient_quota" || statusOf(link) === 402) {
      return true;
    }
    const message =
      link instanceof Error
        ? link.message
        : typeof link === "string"
          ? link
          : "";
    return (
      QUOTA_EXCEEDED_PATTERN.test(message) &&
      !WINDOWED_LIMIT_PATTERN.test(message)
    );
  });
}

function safeName(name: string | undefined): string | undefined {
  return name && SAFE_NAME.test(name) ? name : undefined;
}

/** The fixed message for a spent budget or quota; names only the provider the server sent the call to. */
export function quotaExceededMessage(target: { provider?: string }): string {
  const provider = safeName(target.provider) ?? "The provider";
  return `${provider} refused the request: this key has no budget or quota left. Pick another provider or use a key with quota left.`;
}

/** The fixed message for a model refusal; names only what the server sent, and only when it is name-shaped. */
export function modelUnavailableMessage(target: {
  provider?: string;
  model?: string;
}): string {
  const provider = safeName(target.provider);
  const model = safeName(target.model);
  const subject = model ? `The model "${model}"` : "The requested model";
  const where = provider ? ` on ${provider}` : "";
  return `${subject} is not available${where} for this key; pick another model.`;
}

/** Signs that a provider refused the server's own credentials, or has none. */
const PROVIDER_CONFIGURATION_PATTERN =
  /api[ _-]?key|credential|not configured|no (?:ai )?provider|authenticat|unauthori[sz]ed|forbidden|permission denied|invalid[ _-]?(?:key|token)|missing (?:required )?(?:environment|env|key|token)|environment variable/i;

/** Names the SDK's own error classes and codes use for the same thing. */
const PROVIDER_CONFIGURATION_CODES = new Set([
  "AUTHENTICATION_ERROR",
  "AUTHENTICATION_FAILED",
  "AUTH_ERROR",
  "INVALID_API_KEY",
  "MISSING_API_KEY",
  "PROVIDER_NOT_CONFIGURED",
  "CONFIGURATION_ERROR",
  "NO_PROVIDER",
  "STT_PROVIDER_NOT_CONFIGURED",
]);

function codeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

/**
 * The response for `error`. Never the exception's own text unless this
 * server wrote it (a `ServerAdapterError` below 500).
 */
export function clientFacingError(
  error: unknown,
  target?: { provider?: string; model?: string },
): ServerClientFacingError {
  if (error instanceof ServerProviderCallError) {
    return clientFacingError(error.original, { ...error.target, ...target });
  }
  if (error instanceof ServerAdapterError) {
    // The request timeout is the server's deadline, not the client's slowness
    // (the TIMEOUT code maps to 408 for the latter), so it answers 504.
    if (error.name === "ServerTimeoutError") {
      return {
        code: "REQUEST_TIMEOUT",
        message: REQUEST_TIMEOUT_MESSAGE,
        status: 504,
      };
    }
    const status = error.getHttpStatus();
    if (status < 500) {
      return { code: error.code, message: error.message, status };
    }
    return { code: "INTERNAL_ERROR", message: GENERIC_ERROR_MESSAGE, status };
  }
  if (isAbortError(error)) {
    return {
      code: "REQUEST_TIMEOUT",
      message: REQUEST_TIMEOUT_MESSAGE,
      status: 504,
    };
  }
  // Quota before model: a budget refusal names the model it was asked for.
  if (isQuotaExceededError(error)) {
    return {
      code: QUOTA_EXCEEDED_CODE,
      message: quotaExceededMessage(target ?? {}),
      status: 402,
    };
  }
  if (isModelUnavailableError(error)) {
    return {
      code: MODEL_UNAVAILABLE_CODE,
      message: modelUnavailableMessage(target ?? {}),
      status: modelUnavailableStatus(error),
    };
  }
  if (error instanceof ProviderRateLimitError) {
    return {
      code: "UPSTREAM_RATE_LIMITED",
      message: UPSTREAM_RATE_LIMITED_MESSAGE,
      status: 503,
    };
  }
  const code = codeOf(error);
  const message = error instanceof Error ? error.message : String(error);
  if (
    error instanceof ProviderAuthenticationError ||
    (code !== undefined && PROVIDER_CONFIGURATION_CODES.has(code)) ||
    PROVIDER_CONFIGURATION_PATTERN.test(message)
  ) {
    return {
      code: "PROVIDER_NOT_CONFIGURED",
      message: PROVIDER_NOT_CONFIGURED_MESSAGE,
      status: 503,
    };
  }
  return {
    code: "INTERNAL_ERROR",
    message: GENERIC_ERROR_MESSAGE,
    status: 500,
  };
}

/**
 * Log the detail the client does not get, under the request id the client
 * does get. A client error is routine traffic and logs as one line; anything
 * else keeps its stack.
 */
export function logClientFacingError(
  source: string,
  requestId: string | undefined,
  error: unknown,
  shaped: ServerClientFacingError,
): void {
  const detail = error instanceof Error ? error.message : String(error);
  if (shaped.status < 500) {
    logger.warn(`[${source}] Request rejected`, {
      requestId,
      code: shaped.code,
      error: detail,
    });
    return;
  }
  logger.error(`[${source}] Request failed`, {
    requestId,
    code: shaped.code,
    error: detail,
    stack: error instanceof Error ? error.stack : undefined,
  });
}

/** {@link clientFacingError} and {@link logClientFacingError} in one step. */
export function shapeRouteError(
  source: string,
  requestId: string | undefined,
  error: unknown,
): ServerClientFacingError {
  const shaped = clientFacingError(error);
  logClientFacingError(source, requestId, error, shaped);
  return shaped;
}
