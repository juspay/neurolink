import type { DashboardApiError, DashboardApiErrorCode } from "@nl-types";

/** The server's envelope: `{ data }` on success, `{ error: { code, message, details } }` on failure. */
type Envelope<T> = {
  data?: T;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: DashboardApiErrorCode | string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, body: DashboardApiError | { code: string; message: string }) {
    super(body.message);
    this.name = "ApiError";
    this.status = status;
    this.code = body.code;
    this.details = "details" in body ? body.details : undefined;
  }

  get unauthenticated(): boolean {
    return this.status === 401;
  }
}

type Listener = () => void;
const unauthenticatedListeners = new Set<Listener>();

/** Fires once per 401 so the shell can send the person to /login without every caller handling it. */
export function onUnauthenticated(listener: Listener): () => void {
  unauthenticatedListeners.add(listener);
  return () => unauthenticatedListeners.delete(listener);
}

export type RequestOptions = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  /** Multipart uploads pass a FormData body; JSON is the default. */
  formData?: FormData;
};

/**
 * Same-origin fetch with the session cookie. Unwraps the server envelope, throws `ApiError`
 * on any non-2xx, and never swallows a network failure.
 */
export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const init: RequestInit = {
    method: options.method ?? "GET",
    credentials: "same-origin",
    signal: options.signal,
    headers: { Accept: "application/json" },
  };
  if (options.formData) {
    init.body = options.formData;
  } else if (options.body !== undefined) {
    init.headers = { ...init.headers, "Content-Type": "application/json" };
    init.body = JSON.stringify(options.body);
  }

  const response = await fetch(path, init);
  const text = await response.text();
  const parsed = text ? safeJson<Envelope<T>>(text) : undefined;

  if (!response.ok) {
    const error = new ApiError(
      response.status,
      parsed?.error ?? {
        code: `HTTP_${response.status}`,
        message: response.statusText || "Request failed",
      },
    );
    if (error.unauthenticated) {
      for (const listener of unauthenticatedListeners) listener();
    }
    throw error;
  }
  if (parsed && "data" in parsed && parsed.data !== undefined) {
    return parsed.data;
  }
  return parsed as T;
}

function safeJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** Human-readable message for any thrown value, for toasts and inline errors. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong";
}

/** True when the server has no route for the call: the feature is not served by this server yet. */
export function isRouteMissing(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 404 &&
    /^Route \w+ \S+ not found/.test(error.message)
  );
}

/** `?limit=&cursor=` (plus any filters) as a query string, empty values dropped. */
export function pageQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

/**
 * Every item of a cursor-paginated list, walking pages of `pageSize` up to `max` items — for the few
 * pickers that need the whole list (a skill's "add to agent" menu). Pages render with `PagedList`.
 */
export async function collectPages<T>(
  fetchPage: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string }>,
  max = 1000,
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await fetchPage(cursor);
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor && out.length < max);
  return out.slice(0, max);
}
