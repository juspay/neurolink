import type { AIProviderName } from "../constants/enums.js";
import { BaseProvider } from "../core/baseProvider.js";
import {
  listMediaDecisionProviders,
  PROVIDER_DESCRIPTORS_BY_NAME,
} from "../factories/providerDescriptors.js";
import { isNeuroLink } from "../neurolink.js";
import { createProxyFetch } from "../proxy/proxyFetch.js";
import { ProviderError } from "../types/index.js";
import type {
  DecisionAnswer,
  DecisionDialect,
  DecisionError,
  DecisionQuestion,
  DecisionRequest,
  DecisionResult,
  DecisionPreparedMedia,
  DecisionState,
  LanguageModel,
  StreamOptions,
  StreamResult,
  ValidationSchema,
} from "../types/index.js";
import { prepareDecisionMedia } from "../utils/decisionMedia.js";
import { logger } from "../utils/logger.js";
import { redactUrlSecrets, redactUrlsInText } from "../utils/logSanitize.js";
import {
  composeAbortSignalsScoped,
  readJsonWithSignal,
} from "../utils/timeout.js";
import {
  estimateDecisionStateTokens,
  resolveDecisionLimitsReading,
  unsupportedDecisionQuestion,
} from "../utils/decisionLimits.js";
import { systemOneDialect } from "./decide/dialects/systemOne.js";
import { asNumber, isRecord } from "./decide/guards.js";

const DEFAULT_MAX_RETRIES = 1;

export { asNumber, isRecord } from "./decide/guards.js";

/**
 * FastAPI's request-validation envelope, `{"detail":[{loc, msg, input}]}`,
 * reduced to its field paths and messages. `input` echoes the caller's own
 * request back — possibly the whole state — so it is never surfaced.
 */
export function describeValidationErrors(detail: readonly unknown[]): string {
  const fields = detail
    .filter(isRecord)
    .map((d) => {
      const loc = Array.isArray(d.loc)
        ? d.loc
            .filter((p) => typeof p === "string" || typeof p === "number")
            .join(".")
        : "";
      const msg = typeof d.msg === "string" ? d.msg : "invalid";
      return loc ? `${loc}: ${msg}` : msg;
    })
    .slice(0, 5);
  return fields.join("; ") || "unspecified field";
}

/**
 * A LiteLLM proxy echoes credentials back in its error texts, in more than one
 * wording: a masked key plus its hash on a rejected key, the whole key when it
 * does not look like a LiteLLM key, a key hash on a rate limit. None of it
 * belongs in an error message or a log, whatever the wording, so the
 * configured key, anything shaped like a LiteLLM key, any long hex run and any
 * embedded `data:` URL are all removed.
 *
 * Its request-validation errors also quote the request back (pydantic's
 * `input_value=…`, the start of the state and questions), and its routing
 * errors append the gateway's fallback table, which names every model group it
 * serves. The first is the caller's data and the second is the gateway's, so
 * both are cut.
 */
export function maskCredentials(message: string, apiKey: string): string {
  const withoutKey = apiKey
    ? message.split(apiKey).join("[redacted]")
    : message;
  return (
    withoutKey
      // The part before each marker starts only at the beginning of its run, so
      // that the work stays linear.
      .replace(/(?:\.\s*|(?<![.\s])\s*)Received API Key\s*=[\s\S]*$/, "")
      .replace(/(?:\.\s*|(?<![.\s])\s*)Received Model Group=[\s\S]*$/, "")
      .replace(/(?<!\s)\s*No fallback model group found[\s\S]*$/, "")
      // Greedy: the quoted value may itself contain ", input_type=", so only the
      // last one is a delimiter the server wrote. The empty alternative ends the
      // search at the first "input_value=", so that the work stays linear.
      .replace(
        /input_value=(?:([\s\S]*(?=, input_type=))|)/,
        (match, value?: string) =>
          value === undefined ? match : "input_value=[redacted]",
      )
      // Cut short by the server, a quoted value has no input_type after it, and
      // may run over several lines; everything after it is the value.
      .replace(/input_value=(?!\[redacted\])[\s\S]*/g, "input_value=[redacted]")
      .replace(/\bsk-[A-Za-z0-9._-]+/g, "[redacted]")
      .replace(/\b[0-9a-f]{32,}\b/gi, "[redacted]")
      .replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, "[media]")
      .trim()
  );
}

/**
 * `maskCredentials`, and then the user info, query and fragment of every URL.
 * For what is returned and logged; the rules match the masked text, which still
 * has what a URL's query said. The key goes first, so that cutting a URL cannot
 * leave part of it behind.
 */
export function redactCredentials(message: string, apiKey: string): string {
  return redactUrlSecrets(maskCredentials(message, apiKey));
}

/**
 * Whether a failed `fetch` was one that refused a redirect. undici words every
 * transport failure as `TypeError: fetch failed` and puts the reason on
 * `cause`, so the chain is walked for its "unexpected redirect" text.
 */
function isRedirectRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current.message === "unexpected redirect") {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/**
 * Rejects with the signal's reason when it aborts, so a caller tearing a turn
 * down is not held, nor its process kept alive, for the length of a vendor's
 * Retry-After wait. The transport-error backoff passes the request signal
 * too and turns a rejection into a non-retryable error.
 */
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * The shared half of every "System One" decision provider — a model that takes
 * one `state` plus typed questions and returns one typed answer each, with no
 * text anywhere.
 *
 * Vendors differ in where the request goes, how it is authenticated, what the
 * body carries and what their error envelopes look like. They do not differ in
 * anything else, so everything else lives here: the missing-key check, the
 * auth circuit breaker, the timeout and retry loop, answer parsing and usage.
 * A new decision provider implements the abstract hooks and nothing more.
 */
export abstract class SystemOneDecisionProvider extends BaseProvider {
  protected readonly proxyFetch: typeof fetch;
  private readonly maxRetries: number;

  /**
   * Set once the key has been rejected. A bad key cannot fix itself, and
   * without this every later request would pay a full round trip (~265ms
   * measured on Jev) to be told so again — a permanent tax on the hot path for
   * a misconfiguration.
   */
  private authFailed = false;

  protected constructor(
    modelName: string | undefined,
    providerName: AIProviderName,
    sdk: unknown,
  ) {
    super(modelName, providerName, isNeuroLink(sdk) ? sdk : undefined);
    this.proxyFetch = createProxyFetch();
    this.maxRetries = DEFAULT_MAX_RETRIES;
  }

  // ===== Vendor hooks =====

  /** Short vendor name for messages and logs, e.g. "TypeSafe". */
  protected abstract vendorLabel(): string;
  /** How the model is named when describing it, e.g. "TypeSafe (Jev)". */
  protected abstract vendorDisplayName(): string;
  protected abstract decisionApiKey(): string;
  protected abstract missingKeyMessage(): string;
  /**
   * Why this instance cannot send a request even though it has a key, such as
   * a provider with no built-in endpoint and none configured. Undefined when
   * nothing is missing.
   */
  protected missingConfigMessage(): string | undefined {
    return undefined;
  }
  /**
   * Where the request goes. The model asked for is passed in because one
   * vendor names it in the URL path; every other provider ignores it.
   */
  protected abstract decisionEndpoint(model: string): string;
  protected abstract decisionHeaders(): Record<string, string>;
  protected abstract buildDecisionBody(
    state: DecisionState,
    questions: Record<string, Record<string, unknown>>,
    model: string,
    media?: DecisionPreparedMedia,
  ): Record<string, unknown>;
  /**
   * A refusal the vendor's own gate would make on the request about to be
   * sent, which the descriptor's limits cannot express. Throw the refusal
   * (see `decisionError`); the default has no such gate.
   */
  protected assertWithinVendorLimits(
    _payload: Record<string, unknown>,
    _model: string,
  ): void {}
  protected abstract parseDecisionError(
    status: number,
    payload: unknown,
    requestId: string | undefined,
  ): DecisionError;
  protected abstract readRequestId(headers: Headers): string | undefined;

  /**
   * The System One wire calls the yes/no primitive `noul`; this codebase and
   * every SDK exposing it call it `boolean`.
   */
  protected encodeQuestion(
    question: DecisionQuestion,
  ): Record<string, unknown> {
    return this.dialect().encodeQuestion(question);
  }

  /**
   * The wire family this provider speaks. A provider on another layout
   * overrides it; every one so far speaks System One.
   */
  protected dialect(): DecisionDialect {
    return systemOneDialect;
  }

  /**
   * How long a rate-limited or unavailable response asks the caller to wait.
   * Undefined keeps the default backoff. A wait longer than what is left of the
   * attempt's timeout is not taken: the error is thrown at once, so a fail-open
   * consumer is not held for the length of a vendor's cooldown.
   */
  protected readRetryAfterMs(_headers: Headers): number | undefined {
    return undefined;
  }

  /**
   * The per-attempt timeout when the caller sets none: the descriptor's
   * `decideMs`, plus `decideMsPerKStateTokens` for every full 1,000 estimated
   * state tokens when it declares that, since a long state takes longer to read
   * and a flat budget would cut off a request well inside the model's window. A
   * provider whose latency grows another way overrides this. `stateTokens` is
   * the local estimate, 0 when the descriptor sets no local limits.
   */
  protected defaultTimeoutMs(
    _questionCount: number,
    stateTokens: number,
  ): number | undefined {
    const base = this.getDescriptorDecideMs();
    const perK = PROVIDER_DESCRIPTORS_BY_NAME.get(this.providerName)?.timeouts
      ?.decideMsPerKStateTokens;
    return base === undefined || perK === undefined
      ? base
      : base + Math.floor(stateTokens / 1000) * perK;
  }

  /**
   * The part of a successful response that holds `answers`, `usage` and
   * `model`. The default is the response itself; a vendor that wraps every
   * answer in an envelope returns what is inside it. Errors are not passed
   * through here: they are read from the whole response.
   */
  protected readDecisionPayload(payload: unknown): unknown {
    return payload;
  }

  /** Per-question confidence a transport reports outside the answer objects. */
  protected reportedConfidence(_payload: unknown): Record<string, number> {
    return {};
  }

  protected resolveResponseModel(
    payload: Record<string, unknown>,
    requestedModel: string,
  ): string {
    return typeof payload.model === "string" ? payload.model : requestedModel;
  }

  /**
   * The model this request goes to and is checked against: the call's own, else
   * the instance's. A provider whose default cannot read some requests may pick
   * another for them here.
   */
  protected resolveRequestModel(request: DecisionRequest): string {
    return request.model ?? this.modelName ?? this.getDefaultModel();
  }

  /** Extra fields for the credential-rejected warning. */
  protected diagnosticContext(): Record<string, unknown> {
    return {};
  }

  // ===== BaseProvider obligations a text-less model satisfies identically =====

  protected getProviderName(): AIProviderName {
    return this.providerName;
  }

  protected override getDefaultDecisionModel(): string | undefined {
    return this.getDefaultModel();
  }

  override supportsTools(): boolean {
    return false;
  }

  /**
   * A decision model produces no text, so there is no chat model behind it.
   * Unreachable while the descriptor declares `inferenceKinds: ["decide"]`;
   * kept actionable for the case where something routes here anyway.
   */
  protected getAISDKModel(): LanguageModel {
    throw new ProviderError(
      `${this.vendorDisplayName()} is a decision-only provider; it generates no text, so chat completions are not available. Use \`decide()\` instead, or pick a different provider for \`generate()\` / \`stream()\`.`,
      this.providerName,
    );
  }

  protected async executeStream(
    _options: StreamOptions,
    _analysisSchema?: ValidationSchema,
  ): Promise<StreamResult> {
    throw new ProviderError(
      `${this.vendorDisplayName()} is a decision-only provider; streaming is not available. Use \`decide()\`, or pick another provider for \`stream()\`.`,
      this.providerName,
    );
  }

  /**
   * Must RETURN the error, never throw it (CLAUDE.md rule 6).
   */
  protected formatProviderError(error: unknown): Error {
    if (error instanceof ProviderError) {
      return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return new ProviderError(
      `${this.vendorLabel()} request failed: ${message}`,
      this.providerName,
    );
  }

  // ===== The decide inference type =====

  /**
   * Evaluate a state against a batch of typed questions.
   *
   * Throws a {@link ProviderError} carrying a normalised {@link DecisionError}
   * in `cause`. Internal hot paths should prefer `NeuroLink.tryDecide()`,
   * which returns null instead.
   */
  override async decide(request: DecisionRequest): Promise<DecisionResult> {
    const label = this.vendorLabel();
    if (!this.decisionApiKey()) {
      throw this.decisionError({
        kind: "authentication",
        message: this.missingKeyMessage(),
        retryable: false,
      });
    }
    const missingConfig = this.missingConfigMessage();
    if (missingConfig) {
      throw this.decisionError({
        kind: "invalid_request",
        message: missingConfig,
        retryable: false,
      });
    }
    if (this.authFailed) {
      throw this.decisionError({
        kind: "authentication",
        message: `${label} rejected this API key earlier; not retrying. Fix the key and construct a new provider.`,
        retryable: false,
      });
    }

    const questionEntries = Object.entries(request.questions);
    if (questionEntries.length === 0) {
      throw this.decisionError({
        kind: "invalid_request",
        message: "At least one question is required.",
        retryable: false,
      });
    }

    const resolvedModel = this.resolveRequestModel(request);
    this.assertSupportedQuestions(request, resolvedModel);
    const stateTokens = this.assertWithinDecisionLimits(
      request,
      resolvedModel,
      questionEntries.length,
    );
    const wireQuestions = Object.fromEntries(
      questionEntries.map(([id, question]) => [
        id,
        this.encodeQuestion(question),
      ]),
    );
    const media = await this.prepareMedia(request);
    const payload = this.buildDecisionBody(
      request.state,
      wireQuestions,
      resolvedModel,
      media,
    );
    const body = JSON.stringify(payload);
    this.assertWithinRequestBytes(body);
    this.assertWithinVendorLimits(payload, resolvedModel);

    // An entry that declares no `timeouts.decideMs` gets BaseProvider's 30 s.
    const timeoutMs =
      request.timeoutMs ??
      this.defaultTimeoutMs(questionEntries.length, stateTokens) ??
      this.defaultTimeout;

    let lastError: DecisionError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const startedAt = Date.now();
      const timeout = AbortSignal.timeout(timeoutMs);
      // Scoped, not AbortSignal.any: plain listeners, removed in `finally`,
      // so a long-lived caller signal does not collect one registration per
      // attempt. (The stalled-body hang once blamed on `any` was fetch losing
      // the abort; see readJsonWithSignal below.)
      const { signal: composed, dispose: disposeSignal } =
        composeAbortSignalsScoped(request.signal, timeout);
      const signal = composed ?? timeout;
      try {
        const response = await this.proxyFetch(
          this.decisionEndpoint(resolvedModel),
          {
            method: "POST",
            headers: this.decisionHeaders(),
            body,
            signal,
            // A 307 or 308 would replay the decision body at whatever address
            // the server names.
            redirect: "error",
          },
        );

        const latencyMs = Date.now() - startedAt;
        const requestId = this.readRequestId(response.headers);
        const upstreamMs =
          Number(response.headers.get("x-envoy-upstream-service-time")) ||
          undefined;
        // Not response.json(): on Node 22 a GC during a stalled body read can
        // lose fetch's abort, and the call would never settle.
        const payload: unknown = await readJsonWithSignal(
          response,
          signal,
        ).catch((error: unknown) => {
          // A deadline or abort that cuts the body read short is a timeout,
          // not a response without answers; the catch below classifies it.
          if (signal.aborted) {
            throw error;
          }
          return null;
        });

        if (!response.ok) {
          lastError = this.parseDecisionError(
            response.status,
            payload,
            requestId,
          );
          if (lastError.kind === "authentication") {
            this.authFailed = true;
            // The breaker is right to trip — none of these clear themselves
            // inside one process — but it must not assert WHICH credential
            // problem it was. A gateway 403 with a valid key and no card on
            // file is not a rejected key, and saying so sends the reader off
            // to regenerate the one thing that works.
            logger.warn(
              `${label}: credential not accepted — disabling this provider instance. ${lastError.message}`,
              {
                status: lastError.status,
                ...this.diagnosticContext(),
                requestId,
              },
            );
          }
          if (!lastError.retryable || attempt === this.maxRetries) {
            throw this.decisionError(lastError);
          }
          const retryAfterMs = this.readRetryAfterMs(response.headers);
          // The wait comes out of this attempt's own budget, so a slow answer
          // with a long Retry-After cannot be followed by a second full attempt.
          if (
            retryAfterMs !== undefined &&
            retryAfterMs > timeoutMs - (Date.now() - startedAt)
          ) {
            throw this.decisionError(lastError);
          }
          await sleep(
            retryAfterMs ?? 2 ** attempt * 250 + Math.random() * 250,
            request.signal,
          );
          continue;
        }

        const decoded = this.readDecisionPayload(payload);
        const reading = isRecord(decoded)
          ? this.dialect().readAnswers(
              decoded,
              this.reportedConfidence(decoded),
              request.questions,
            )
          : undefined;
        if (!isRecord(decoded) || !reading) {
          throw this.decisionError({
            kind: "server",
            message: `${label} returned a response without an answers map.`,
            status: response.status,
            requestId,
            retryable: false,
          });
        }

        for (const id of reading.dropped) {
          logger.warn(`${label}: dropped unparseable answer "${id}"`, {
            requestId,
          });
        }
        for (const id of reading.refused ?? []) {
          logger.warn(`${label}: the model declined to answer "${id}"`, {
            requestId,
          });
        }
        const answers: Record<string, DecisionAnswer> = { ...reading.answers };

        const usage = isRecord(decoded.usage) ? decoded.usage : {};
        return {
          // `resolvedModel`, not `this.modelName`: when the caller pinned a
          // model for this one request and the response omits its own, the
          // instance default would be reported instead of the model actually
          // asked for.
          model: this.resolveResponseModel(decoded, resolvedModel),
          provider: this.providerName,
          answers,
          // Two spellings for one field. The System One wire sends
          // `input_tokens`; Vercel's gateway sends `inputTokens`. Reading only
          // the first priced every gateway decision at exactly $0, silently.
          usage: {
            inputTokens:
              asNumber(usage.input_tokens) ?? asNumber(usage.inputTokens) ?? 0,
            outputTokens:
              asNumber(usage.output_tokens) ??
              asNumber(usage.outputTokens) ??
              0,
          },
          requestId,
          latencyMs,
          upstreamMs,
          ...(media ? { mediaBytes: media.bytes } : {}),
        };
      } catch (error) {
        if (error instanceof ProviderError) {
          throw error;
        }
        // An abort from the caller's own signal must not be retried — the
        // turn is already being torn down.
        const aborted = request.signal?.aborted === true;
        const isTimeout =
          error instanceof Error && error.name === "TimeoutError";
        // The caller's deadline is an AbortSignal.timeout, so its reason is a
        // TimeoutError; a cancellation is not, and stays a network failure.
        const reason: unknown = request.signal?.reason;
        const deadlineHit =
          aborted && reason instanceof Error && reason.name === "TimeoutError";
        const redirected = isRedirectRefusal(error);
        lastError = {
          kind: deadlineHit || (!aborted && isTimeout) ? "timeout" : "network",
          // `fetch` words a refused redirect as "fetch failed", which says
          // nothing about why, and asking again meets the same answer. The
          // address it points at is the server's to choose, so it is not quoted.
          message: redirected
            ? `${label} answered with a redirect, which is refused so the decision is not sent anywhere else. Point the base URL at the final address.`
            : redactCredentials(
                redactUrlsInText(
                  error instanceof Error ? error.message : String(error),
                ),
                this.decisionApiKey(),
              ),
          retryable: !aborted && !redirected,
        };
        if (!lastError.retryable || attempt === this.maxRetries) {
          throw this.decisionError(lastError);
        }
        try {
          await sleep(2 ** attempt * 250 + Math.random() * 250, request.signal);
        } catch (sleepError) {
          // The caller's deadline or abort landed during the backoff. Record
          // that, not the earlier network error, so the span matches what the
          // caller sees; a deadline stays a timeout, a cancellation does not.
          const deadlineHit =
            sleepError instanceof Error && sleepError.name === "TimeoutError";
          throw this.decisionError({
            kind: deadlineHit ? "timeout" : "network",
            message: redactCredentials(
              redactUrlsInText(
                sleepError instanceof Error
                  ? sleepError.message
                  : `${label} request was cancelled.`,
              ),
              this.decisionApiKey(),
            ),
            retryable: false,
          });
        }
      } finally {
        disposeSignal();
      }
    }

    throw this.decisionError(
      lastError ?? {
        kind: "network",
        message: `${label} request failed.`,
        retryable: false,
      },
    );
  }

  /**
   * Refuse a question this provider does not read: a type it does not list in
   * `decisionLimits.questionTypes` (absent means boolean, choice and score), or
   * a choice or score past its per-question cap. Checked even when the limits
   * are advisory, since a server that does not know a question type cannot
   * answer it.
   */
  private assertSupportedQuestions(
    request: DecisionRequest,
    model: string,
  ): void {
    const descriptor = PROVIDER_DESCRIPTORS_BY_NAME.get(this.providerName);
    const limits = descriptor
      ? resolveDecisionLimitsReading(descriptor, model)
      : null;
    for (const [id, question] of Object.entries(request.questions)) {
      const problem = unsupportedDecisionQuestion(question, limits);
      if (problem !== undefined) {
        throw this.decisionError({
          kind: "invalid_request",
          message: `${this.vendorLabel()} cannot answer question "${id}": ${problem}.`,
          retryable: false,
        });
      }
    }
  }

  /**
   * Turn the request's images, video and audio into wire form, or refuse it.
   * Refused as a non-retryable `invalid_request`: resending the same media
   * cannot help.
   */
  private async prepareMedia(
    request: DecisionRequest,
  ): Promise<DecisionPreparedMedia | undefined> {
    const limits = PROVIDER_DESCRIPTORS_BY_NAME.get(
      this.providerName,
    )?.decisionLimits;
    const prepared = await prepareDecisionMedia(
      request,
      limits?.media,
      this.vendorLabel(),
      listMediaDecisionProviders({
        video: request.video !== undefined,
        audio: request.audio !== undefined,
      }),
    );
    if (prepared.status === "refused") {
      throw this.decisionError({
        kind: "invalid_request",
        message: prepared.message,
        retryable: false,
      });
    }
    return prepared.media;
  }

  /**
   * The encoded body, not just the media, is what the server's size limit
   * applies to.
   */
  private assertWithinRequestBytes(body: string): void {
    const media = PROVIDER_DESCRIPTORS_BY_NAME.get(this.providerName)
      ?.decisionLimits?.media;
    const limit = media?.maxRequestBytes;
    if (limit === undefined) {
      return;
    }
    const bytes = Buffer.byteLength(body);
    if (bytes > limit) {
      throw this.decisionError({
        kind: "invalid_request",
        message: `The request is ${bytes} bytes; ${this.vendorLabel()} accepts at most ${limit}. Send fewer or smaller images${media?.video ? ", or a shorter video" : ""}${media?.audio ? ", or a shorter audio clip" : ""}.`,
        retryable: false,
      });
    }
  }

  /**
   * Refuse a request the model cannot read in full. An encoder cuts the state
   * off past its window without saying so, so without this a decision would
   * be made on input the model never saw — and reported as if it had.
   *
   * Advisory limits (`decisionLimits.advisory`) are skipped: they publish a
   * server's own ceiling for `NeuroLink.decisionLimits()` to report, and the
   * server enforces them itself. The estimator and the flattening are the
   * same functions that method uses, so a host that sizes a state against the
   * reading measures exactly what is checked here.
   */
  private assertWithinDecisionLimits(
    request: DecisionRequest,
    model: string,
    questionCount: number,
  ): number {
    const descriptor = PROVIDER_DESCRIPTORS_BY_NAME.get(this.providerName);
    const limits = descriptor
      ? resolveDecisionLimitsReading(descriptor, model)
      : null;
    if (!limits || !limits.enforcedLocally) {
      return 0;
    }
    const label = this.vendorLabel();
    if (
      limits.maxQuestions !== undefined &&
      questionCount > limits.maxQuestions
    ) {
      throw this.decisionError({
        kind: "max_tokens_exceeded",
        message: `${label} accepts at most ${limits.maxQuestions} questions per request; this one has ${questionCount}. Ask fewer, or use a decision provider without this cap.`,
        retryable: false,
      });
    }
    const { maxStateTokens } = limits;
    const stateTokens = estimateDecisionStateTokens(request.state, limits);
    if (stateTokens > maxStateTokens) {
      throw this.decisionError({
        kind: "max_tokens_exceeded",
        message: `The state is ~${stateTokens} tokens; ${label}'s "${model}" model reads at most ${maxStateTokens}. Shorten the state, or use a decision provider with a larger window.`,
        retryable: false,
      });
    }
    return stateTokens;
  }

  /**
   * Wrap a normalised decision failure in the provider error type, keeping
   * the structured detail reachable via `cause` for callers that branch on
   * `kind` (authentication vs rate_limit vs max_tokens_exceeded).
   */
  protected decisionError(detail: DecisionError): ProviderError {
    const error = new ProviderError(detail.message, this.providerName);
    Object.defineProperty(error, "cause", {
      value: detail,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    return error;
  }
}
