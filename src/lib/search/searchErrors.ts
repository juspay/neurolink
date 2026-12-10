import type { SearchErrorCode } from "../types/index.js";

/**
 * Error thrown by search providers and the search registry. The `webSearch` /
 * `findSimilar` tools catch it and return `{ success: false, error, code }`.
 */
export class SearchProviderError extends Error {
  readonly code: SearchErrorCode;
  readonly provider?: string;
  readonly status?: number;

  constructor(
    code: SearchErrorCode,
    message: string,
    details: { provider?: string; status?: number } = {},
  ) {
    super(details.provider ? `[${details.provider}] ${message}` : message);
    this.name = "SearchProviderError";
    this.code = code;
    this.provider = details.provider;
    this.status = details.status;
  }
}

export function isSearchProviderError(
  error: unknown,
): error is SearchProviderError {
  return error instanceof SearchProviderError;
}
