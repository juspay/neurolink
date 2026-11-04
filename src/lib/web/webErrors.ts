/**
 * Errors the web toolkit distinguishes when deciding whether to fall back.
 */

import type { WebFetchAttempt } from "../types/index.js";
import { isSsrfRefusal } from "../utils/ssrfGuard.js";

/**
 * The target was refused by the SSRF guard (private / loopback / metadata
 * address, a disallowed scheme, or a redirect to one). Never retried on
 * another backend, which would bypass the guard.
 */
export class WebFetchSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebFetchSafetyError";
  }
}

/** Wrap a guard refusal as a `WebFetchSafetyError`; pass the rest through. */
export function asSafetyError(error: unknown): unknown {
  if (error instanceof WebFetchSafetyError) {
    return error;
  }
  if (isSsrfRefusal(error)) {
    return new WebFetchSafetyError(error.message);
  }
  return error;
}

/**
 * robots.txt disallows `url` (the requested page or a redirect target).
 * Ends the fallback chain: another backend would fetch the same page.
 */
export class WebRobotsBlockedError extends Error {
  constructor(
    readonly url: string,
    message: string,
  ) {
    super(message);
    this.name = "WebRobotsBlockedError";
  }
}

/** The caller's abort signal fired; nothing further is attempted. */
export class WebFetchAbortedError extends Error {
  constructor() {
    super("Aborted");
    this.name = "WebFetchAbortedError";
  }
}

/** Throw `WebFetchAbortedError` when `signal` has already fired. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new WebFetchAbortedError();
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Every backend in the fallback chain failed. */
export class WebFetchChainError extends Error {
  constructor(readonly attempts: WebFetchAttempt[]) {
    super(
      `All web fetchers failed: ${attempts.map((a) => `${a.fetcher}: ${a.error}`).join("; ")}`,
    );
    this.name = "WebFetchChainError";
  }
}
