/**
 * Search provider contracts: one normalized request and result shape over
 * each vendor search API. Providers are opt-in and make no network call
 * until asked.
 */

import type { FlexibleSchema } from "./aiCompat.js";

/** The built-in search providers. Custom providers can register any name. */
export type SearchProviderName =
  | "serper"
  | "serpapi"
  | "exa"
  | "brave"
  | "tavily";

/** What kind of results a query asks for. */
export type SearchType = "web" | "news" | "images";

/** Recency window. Mapped to each vendor's own freshness parameter. */
export type SearchTimeRange = "day" | "week" | "month" | "year";

/**
 * A normalized search query.
 *
 * Every field a provider cannot honour is rejected with a `SearchProviderError`
 * whose code is `UNSUPPORTED` — never silently dropped.
 */
export type SearchQueryOptions = {
  query: string;
  /** Defaults to `"web"`. */
  type?: SearchType;
  /** ISO 3166-1 alpha-2 country code, e.g. `"us"` or `"de"`. */
  region?: string;
  /** ISO 639-1 language code, optionally with a region suffix, e.g. `"en"` or `"pt-br"`. */
  language?: string;
  /** Number of results wanted. Each provider documents its own maximum. */
  num?: number;
  /** 1-based page number. Defaults to 1. */
  page?: number;
  timeRange?: SearchTimeRange;
  /** Attach the vendor's raw response body as `raw`, up to `maxRawBytes`. Off by default. */
  includeRaw?: boolean;
  /** Cancels the request. */
  signal?: AbortSignal;
};

/** Options for `findSimilar` — pages similar to a given URL. */
export type SearchFindSimilarOptions = {
  url: string;
  num?: number;
  includeRaw?: boolean;
  signal?: AbortSignal;
};

/** One normalized result. */
export type SearchResultItem = {
  title: string;
  url: string;
  snippet: string;
  /** 1-based rank within this response. */
  position: number;
  /** Publisher or domain, when the vendor reports one. */
  source?: string;
  /** Publication date as the vendor reports it (ISO 8601 when available). */
  publishedAt?: string;
  /** Image URL (the image itself for image searches, a thumbnail otherwise). */
  imageUrl?: string;
};

/**
 * Unit of `costUnits`, in the vendor's own accounting: credits (Serper,
 * Tavily), US dollars (Exa), searches (SerpApi) or requests (Brave).
 */
export type SearchCostUnit = "credits" | "usd" | "searches" | "requests";

/** A normalized search response. */
export type SearchResponse = {
  provider: string;
  query: string;
  type: SearchType;
  results: SearchResultItem[];
  /** The vendor's raw response body, only when `includeRaw` was set. */
  raw?: unknown;
  costUnits?: number;
  costUnit?: SearchCostUnit;
};

/** Machine-readable failure classes for search calls. */
export type SearchErrorCode =
  | "NOT_CONFIGURED"
  | "UNKNOWN_PROVIDER"
  | "UNSUPPORTED"
  | "INVALID_INPUT"
  | "RATE_LIMITED"
  | "HTTP_ERROR"
  | "TIMEOUT"
  | "NETWORK"
  | "BAD_RESPONSE"
  /** Only in tool results: the caller's abort signal fired. */
  | "ABORTED";

/** Per-provider options. Every field is optional. */
export type SearchProviderOptions = {
  /** Falls back to the provider's environment variable (e.g. `SERPER_API_KEY`). */
  apiKey?: string;
  /**
   * Override the vendor endpoint — a proxy, a regional host or a test server.
   * Must be https; plain http is accepted only for localhost, 127.0.0.1 and [::1].
   */
  baseUrl?: string;
  /** Per-request timeout. Defaults to 15 000 ms. */
  timeoutMs?: number;
  /** Retries on HTTP 429, and on 5xx for GET requests. Defaults to 1. */
  maxRetries?: number;
  /** Also retry a POST on 5xx. Off by default: the failed call may have been billed. */
  retryPostOn5xx?: boolean;
  /** Base backoff before a retry; doubled per attempt. Defaults to 500 ms. */
  retryDelayMs?: number;
  /** Largest response body read; a larger one is `BAD_RESPONSE`. Defaults to 4 MiB. */
  maxResponseBytes?: number;
  /** Largest body `includeRaw` attaches; above it `raw` is `{ omitted: true, bytes, maxRawBytes }`. Defaults to 256 KiB. */
  maxRawBytes?: number;
};

/** Parameters passed through verbatim to a SerpApi engine. */
export type SearchSerpApiParams = Record<
  string,
  string | number | boolean | undefined
>;

/** The contract every search provider implements. */
export type SearchProvider = {
  readonly name: string;
  readonly supportedTypes: readonly SearchType[];
  readonly supportsFindSimilar: boolean;
  /** True when an API key is available (explicit or from the environment). */
  isConfigured(): boolean;
  /**
   * The largest `num` this provider accepts for a result type. `search`
   * rejects anything above it; the tools clamp to it instead.
   */
  maxResults?(type: SearchType): number;
  search(options: SearchQueryOptions): Promise<SearchResponse>;
  /** Present only on providers whose `supportsFindSimilar` is true. */
  findSimilar?(options: SearchFindSimilarOptions): Promise<SearchResponse>;
};

/** SerpApi additionally exposes any of its engines unnormalized. */
export type SearchSerpApiProvider = SearchProvider & {
  /**
   * Call any SerpApi engine (`engine=<engine>`) with the given parameters and
   * return the parsed JSON body as-is. `api_key` is added automatically.
   */
  rawEngine(
    engine: string,
    params?: SearchSerpApiParams,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
};

/** Creates a provider instance. Registered factories use dynamic imports. */
export type SearchProviderFactoryFn = (
  options: SearchProviderOptions,
) => Promise<SearchProvider>;

/** Static facts about a registered provider, readable without loading it. */
export type SearchProviderDescriptor = {
  name: string;
  /** Environment variable holding the API key, if any. */
  envVar?: string;
  supportsFindSimilar: boolean;
  factory: SearchProviderFactoryFn;
};

/** Per-provider options keyed by provider name. */
export type SearchProvidersOptionsMap = Partial<
  Record<SearchProviderName, SearchProviderOptions>
> &
  Record<string, SearchProviderOptions | undefined>;

/** Configuration for `createSearchTools`. */
export type SearchToolsConfig = {
  /** Provider to use first. Defaults to the first configured provider. */
  provider?: string;
  providers?: SearchProvidersOptionsMap;
  /** Providers tried, in order, after `provider` fails. */
  fallback?: string[];
  /** ISO 3166-1 alpha-2 country code used when a call does not pass `region`. */
  defaultRegion?: string;
  /** Language code used when a call does not pass `language`. */
  defaultLanguage?: string;
  /** Per-request timeout for every provider. Defaults to 15 000 ms. */
  timeoutMs?: number;
  /** Attach the vendor's raw response body to tool results. */
  includeRaw?: boolean;
};

/** One provider tried while serving a tool call. */
export type SearchAttempt = {
  provider: string;
  ok: boolean;
  code?: SearchErrorCode;
  error?: string;
};

/** What the `webSearch` and `findSimilar` tools return. Never thrown. */
export type SearchToolResult =
  | (SearchResponse & { success: true; attempts: SearchAttempt[] })
  | {
      success: false;
      error: string;
      code?: SearchErrorCode;
      attempts: SearchAttempt[];
    };

/** Input of the `webSearch` tool. */
export type SearchWebToolInput = {
  query: string;
  type?: SearchType;
  region?: string;
  language?: string;
  num?: number;
  page?: number;
  timeRange?: SearchTimeRange;
};

/** Input of the `findSimilar` tool. */
export type SearchFindSimilarToolInput = {
  url: string;
  num?: number;
};

/**
 * A search tool: the `tool()` shape plus a `name`, so the map can go to
 * `neurolink.registerTools(...)` or `generate({ tools })`. `execute`
 * validates its own input and never throws.
 */
export type SearchToolDefinition = {
  name: string;
  description: string;
  inputSchema: FlexibleSchema;
  execute: (input: unknown, options?: unknown) => Promise<SearchToolResult>;
};

/**
 * The map `createSearchTools` returns. `findSimilar` is present only when a
 * reachable provider supports it.
 */
export type SearchToolsMap = {
  webSearch: SearchToolDefinition;
  findSimilar?: SearchToolDefinition;
};
