/**
 * Shared plumbing for search providers: key resolution, input validation,
 * one HTTP JSON request with timeout + retry, and small readers for untyped
 * vendor JSON.
 */

import type {
  SearchFindSimilarOptions,
  SearchProvider,
  SearchProviderOptions,
  SearchQueryOptions,
  SearchResponse,
  SearchType,
} from "../types/index.js";
import { fetchProxyAware } from "../proxy/proxyFetch.js";
import { logger } from "../utils/logger.js";
import { parseRetryAfterHeaderValue } from "../utils/retryAfter.js";
import { TimeoutError, withTimeout } from "../utils/async/withTimeout.js";
import { SearchProviderError } from "./searchErrors.js";
import { credentialEnv } from "../utils/credentialPolicy.js";

export const DEFAULT_SEARCH_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_RETRY_AFTER_MS = 10_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_RAW_BYTES = 256 * 1024;
/** Hosts a plain-http `baseUrl` may point at. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_ERROR_TEXT = 300;
/** Bytes read off the wire for each parsed response body. */
const BODY_BYTES = new WeakMap<object, number>();

const REGION_PATTERN = /^[a-z]{2}$/i;
const LANGUAGE_PATTERN = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;

/** Read a string field from untyped JSON. */
export function readString(value: unknown, key: string): string | undefined {
  if (value && typeof value === "object" && key in value) {
    const field = (value as Record<string, unknown>)[key];
    if (typeof field === "string") {
      return field;
    }
  }
  return undefined;
}

/** Read a number field from untyped JSON. */
export function readNumber(value: unknown, key: string): number | undefined {
  if (value && typeof value === "object" && key in value) {
    const field = (value as Record<string, unknown>)[key];
    if (typeof field === "number" && Number.isFinite(field)) {
      return field;
    }
  }
  return undefined;
}

/** Read an object field from untyped JSON. */
export function readObject(value: unknown, key: string): unknown {
  if (value && typeof value === "object" && key in value) {
    const field = (value as Record<string, unknown>)[key];
    if (field && typeof field === "object" && !Array.isArray(field)) {
      return field;
    }
  }
  return undefined;
}

/** Read an array field from untyped JSON (missing → empty). */
export function readArray(value: unknown, key: string): unknown[] {
  if (value && typeof value === "object" && key in value) {
    const field = (value as Record<string, unknown>)[key];
    if (Array.isArray(field)) {
      return field;
    }
  }
  return [];
}

const SNIPPET_ENTITIES: Record<string, string> = {
  "&quot;": '"',
  "&#39;": "'",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
};

/** Strip the HTML highlighting some vendors put in snippets. */
export function stripTags(text: string): string {
  // One linear pass: drop each "<" through its next ">".
  let stripped = "";
  let from = 0;
  for (;;) {
    const open = text.indexOf("<", from);
    const close = open < 0 ? -1 : text.indexOf(">", open + 1);
    if (close < 0) {
      stripped += text.slice(from);
      break;
    }
    stripped += text.slice(from, open);
    from = close + 1;
  }
  // One pass, so "&amp;lt;" decodes to "&lt;" and no further.
  return stripped
    .replace(/&(?:quot|#39|amp|lt|gt);/g, (entity) => SNIPPET_ENTITIES[entity])
    .trim();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Operation aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Operation aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Read at most `maxBytes` of a response body; `truncated` when there was more. */
async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) {
    return { text: "", bytes: 0, truncated: false };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - total));
      total = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  return {
    text: Buffer.concat(chunks).toString("utf8"),
    bytes: total,
    truncated,
  };
}

/** The vendor's error message, whole: redact it before shortening it. */
function vendorMessage(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    const nested = readObject(parsed, "error");
    const message =
      readString(parsed, "error") ??
      readString(parsed, "message") ??
      readString(parsed, "detail") ??
      readString(nested, "message") ??
      readString(readObject(parsed, "detail"), "error");
    if (message) {
      return message;
    }
  } catch {
    // Not JSON — fall through to the raw text.
  }
  return text;
}

/** Vendor text cut to a length fit for an error message. */
export function shortErrorText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_TEXT);
}

export abstract class BaseSearchProvider implements SearchProvider {
  abstract readonly name: string;
  abstract readonly supportedTypes: readonly SearchType[];
  readonly supportsFindSimilar: boolean = false;

  protected readonly options: SearchProviderOptions;
  private readonly envVar: string;
  private readonly defaultBaseUrl: string;

  constructor(
    options: SearchProviderOptions,
    envVar: string,
    defaultBaseUrl: string,
  ) {
    this.options = options;
    this.envVar = envVar;
    this.defaultBaseUrl = defaultBaseUrl;
  }

  /**
   * The explicit key, else the environment variable read at call time. A
   * blank explicit key counts as absent, as it does in the registry.
   */
  protected get apiKey(): string | undefined {
    const key =
      this.options.apiKey?.trim() || credentialEnv(this.envVar)?.trim();
    return key || undefined;
  }

  /**
   * The URL of `path` under the endpoint root, which keeps its own query
   * string. Plain http is refused except for loopback hosts.
   */
  private endpoint(path: string): URL {
    const baseUrl = this.options.baseUrl?.trim() || this.defaultBaseUrl;
    let parsed: URL | undefined;
    try {
      parsed = new URL(baseUrl);
    } catch {
      parsed = undefined;
    }
    const allowed =
      parsed !== undefined &&
      (parsed.protocol === "https:" ||
        (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname)));
    if (!parsed || !allowed) {
      // The URL itself is not echoed: it may carry credentials.
      throw new SearchProviderError(
        "NOT_CONFIGURED",
        "baseUrl must be an absolute https URL (http is allowed only for localhost, 127.0.0.1 and [::1]), so the API key is never sent in clear text",
        { provider: this.name },
      );
    }
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}${path}`;
    parsed.hash = "";
    return parsed;
  }

  /**
   * Replace `key` wherever it appears in `text`: raw, percent-encoded or
   * form-encoded (the query-string spelling, where `!` is `%21`).
   */
  protected redact(text: string, key: string): string {
    const forms = new Set([
      key,
      encodeURIComponent(key),
      new URLSearchParams({ k: key }).toString().slice(2),
    ]);
    let redacted = text;
    for (const form of forms) {
      redacted = redacted.split(form).join("[REDACTED]");
    }
    return redacted;
  }

  isConfigured(): boolean {
    return this.apiKey !== undefined;
  }

  abstract maxResults(type: SearchType): number;

  abstract search(options: SearchQueryOptions): Promise<SearchResponse>;

  findSimilar?(options: SearchFindSimilarOptions): Promise<SearchResponse>;

  protected requireKey(): string {
    const key = this.apiKey;
    if (!key) {
      throw new SearchProviderError(
        "NOT_CONFIGURED",
        `no API key: pass providers.${this.name}.apiKey or set ${this.envVar}`,
        { provider: this.name },
      );
    }
    return key;
  }

  protected unsupported(message: string): never {
    throw new SearchProviderError("UNSUPPORTED", message, {
      provider: this.name,
    });
  }

  /** Validate the parts of a query every provider shares; returns its type. */
  protected validateQuery(options: SearchQueryOptions): SearchType {
    const type = options.type ?? "web";
    if (typeof options.query !== "string" || !options.query.trim()) {
      throw new SearchProviderError(
        "INVALID_INPUT",
        "query must be a non-empty string",
        {
          provider: this.name,
        },
      );
    }
    if (!["web", "news", "images"].includes(type)) {
      throw new SearchProviderError(
        "INVALID_INPUT",
        `unknown search type "${type}"`,
        {
          provider: this.name,
        },
      );
    }
    if (!this.supportedTypes.includes(type)) {
      this.unsupported(
        `does not support type "${type}" (supported: ${this.supportedTypes.join(", ")})`,
      );
    }
    if (options.region !== undefined && !REGION_PATTERN.test(options.region)) {
      throw new SearchProviderError(
        "INVALID_INPUT",
        `region must be an ISO 3166-1 alpha-2 country code such as "us", got "${options.region}"`,
        { provider: this.name },
      );
    }
    if (
      options.language !== undefined &&
      !LANGUAGE_PATTERN.test(options.language)
    ) {
      throw new SearchProviderError(
        "INVALID_INPUT",
        `language must be an ISO 639-1 code such as "en", got "${options.language}"`,
        { provider: this.name },
      );
    }
    this.validatePositiveInt(options.num, "num");
    this.validatePositiveInt(options.page, "page");
    this.maxNum(options.num, this.maxResults(type));
    return type;
  }

  protected validatePositiveInt(
    value: number | undefined,
    field: string,
  ): void {
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
      throw new SearchProviderError(
        "INVALID_INPUT",
        `${field} must be a positive integer`,
        { provider: this.name },
      );
    }
  }

  protected validateUrl(url: string): void {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("not http(s)");
      }
    } catch {
      throw new SearchProviderError(
        "INVALID_INPUT",
        "url must be an absolute http(s) URL",
        {
          provider: this.name,
        },
      );
    }
  }

  protected maxNum(num: number | undefined, max: number): void {
    if (num !== undefined && num > max) {
      this.unsupported(`num must be at most ${max}, got ${num}`);
    }
  }

  protected noPaging(page: number | undefined, what: string): void {
    if (page !== undefined && page > 1) {
      this.unsupported(`does not support pagination for ${what}`);
    }
  }

  /**
   * One JSON request with a timeout and a body size cap. Retries 429, and 5xx
   * on GET (on POST only with `retryPostOn5xx`). Errors never echo `apiKey`,
   * the key this request carries.
   */
  protected async requestJson(request: {
    method: "GET" | "POST";
    path: string;
    apiKey: string;
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<unknown> {
    const url = this.endpoint(request.path);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
    const maxRetries = this.options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const retryDelayMs = this.options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const maxBytes =
      this.options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    // A POST may have been billed before the 5xx; a GET is safe to repeat.
    const retry5xx =
      request.method === "GET" || this.options.retryPostOn5xx === true;

    for (let attempt = 0; ; attempt++) {
      const { status, text, bytes, truncated, retryAfter } =
        await this.sendOnce(url, request, timeoutMs, maxBytes);
      if (status >= 200 && status < 300) {
        if (truncated) {
          throw new SearchProviderError(
            "BAD_RESPONSE",
            `response body exceeds ${maxBytes} bytes (maxResponseBytes)`,
            { provider: this.name, status },
          );
        }
        try {
          const parsed: unknown = JSON.parse(text);
          if (parsed && typeof parsed === "object") {
            BODY_BYTES.set(parsed, bytes);
          }
          return parsed;
        } catch {
          throw new SearchProviderError(
            "BAD_RESPONSE",
            "response body is not valid JSON",
            { provider: this.name, status },
          );
        }
      }
      if (status >= 300 && status < 400) {
        // Following it could hand the key (header or query) to another origin.
        throw new SearchProviderError(
          "HTTP_ERROR",
          `HTTP ${status}: redirect refused; set baseUrl to the final endpoint`,
          { provider: this.name, status },
        );
      }
      const retryable = status === 429 || (status >= 500 && retry5xx);
      if (retryable && attempt < maxRetries) {
        const backoff =
          retryAfter !== undefined
            ? Math.min(retryAfter, MAX_RETRY_AFTER_MS)
            : retryDelayMs * 2 ** attempt;
        logger.debug(
          `[search:${this.name}] HTTP ${status}, retrying in ${backoff}ms`,
        );
        await sleep(backoff, request.signal);
        continue;
      }
      throw new SearchProviderError(
        status === 429 ? "RATE_LIMITED" : "HTTP_ERROR",
        `HTTP ${status}: ${shortErrorText(this.redact(vendorMessage(text), request.apiKey)) || "no body"}`,
        { provider: this.name, status },
      );
    }
  }

  private async sendOnce(
    url: URL,
    request: {
      method: "GET" | "POST";
      apiKey: string;
      body?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    },
    timeoutMs: number,
    maxBytes: number,
  ): Promise<{
    status: number;
    text: string;
    bytes: number;
    truncated: boolean;
    retryAfter?: number;
  }> {
    const controller = new AbortController();
    const onAbort = () => controller.abort(request.signal?.reason);
    if (request.signal?.aborted) {
      onAbort();
    } else {
      request.signal?.addEventListener("abort", onAbort, { once: true });
    }
    try {
      return await withTimeout(
        (async () => {
          // Proxy-aware fetch (honours HTTPS_PROXY / NO_PROXY). It logs no URL,
          // which matters because SerpApi carries its key in the query string.
          // A loopback endpoint is always reached directly: through a proxy it
          // would be the proxy's own loopback, and the key would leave this host.
          const send = LOOPBACK_HOSTS.has(url.hostname)
            ? fetch
            : fetchProxyAware;
          const response = await send(url, {
            method: request.method,
            headers: {
              Accept: "application/json",
              ...(request.body !== undefined
                ? { "Content-Type": "application/json" }
                : {}),
              ...request.headers,
            },
            body:
              request.body !== undefined
                ? JSON.stringify(request.body)
                : undefined,
            signal: controller.signal,
            // Never followed: see the 3xx branch in requestJson.
            redirect: "manual",
          });
          if (response.status >= 300 && response.status < 400) {
            // Refused on its status alone; its body may never finish.
            await response.body?.cancel().catch(() => undefined);
            return {
              status: response.status,
              text: "",
              bytes: 0,
              truncated: false,
            };
          }
          const body = await readCapped(response, maxBytes);
          return {
            status: response.status,
            ...body,
            // Delay seconds or an HTTP-date, in milliseconds.
            retryAfter: parseRetryAfterHeaderValue(
              response.headers.get("retry-after"),
            ),
          };
        })(),
        timeoutMs,
        `[${this.name}] search request timed out after ${timeoutMs}ms`,
      );
    } catch (error) {
      if (error instanceof TimeoutError) {
        controller.abort();
        throw new SearchProviderError(
          "TIMEOUT",
          `request timed out after ${timeoutMs}ms`,
          { provider: this.name },
        );
      }
      if (request.signal?.aborted) {
        throw error;
      }
      throw new SearchProviderError(
        "NETWORK",
        `request failed: ${this.redact(error instanceof Error ? error.message : String(error), request.apiKey)}`,
        { provider: this.name },
      );
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
    }
  }

  protected finish(
    params: {
      query: string;
      type: SearchType;
      includeRaw?: boolean;
      raw: unknown;
    } & Pick<SearchResponse, "results" | "costUnits" | "costUnit">,
  ): SearchResponse {
    const response: SearchResponse = {
      provider: this.name,
      query: params.query,
      type: params.type,
      results: params.results.map((result, index) => ({
        ...result,
        position: index + 1,
      })),
    };
    if (params.costUnits !== undefined) {
      response.costUnits = params.costUnits;
      response.costUnit = params.costUnit;
    }
    if (params.includeRaw) {
      const maxRawBytes = this.options.maxRawBytes ?? DEFAULT_MAX_RAW_BYTES;
      // The size the vendor sent, which re-serialising would understate.
      const bytes =
        (params.raw && typeof params.raw === "object"
          ? BODY_BYTES.get(params.raw)
          : undefined) ?? Buffer.byteLength(JSON.stringify(params.raw) ?? "");
      // An oversized body is replaced by a marker, not cut mid-structure.
      response.raw =
        bytes <= maxRawBytes
          ? params.raw
          : { omitted: true, bytes, maxRawBytes };
    }
    return response;
  }
}
