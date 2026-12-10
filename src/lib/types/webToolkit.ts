/**
 * Web toolkit types — `createWebTools()` and its pluggable fetcher backends.
 *
 * The toolkit is opt-in: nothing here is part of the default tool set, so a
 * caller that never calls `createWebTools()` gets no new network egress.
 */

import type { ZodType } from "zod";
import type { GenerateOptions, GenerateResult } from "./generate.js";

/** Output format a page is returned in. */
export type WebFetchFormat = "markdown" | "html" | "text";

/** A link found on a page, resolved to an absolute URL. */
export type WebPageLink = {
  url: string;
  text: string;
};

/** Page-level metadata read from `<head>`. Absent values are `null`. */
export type WebPageMetadata = {
  canonical: string | null;
  lang: string | null;
  ogTitle: string | null;
  ogImage: string | null;
  ogDescription: string | null;
};

/**
 * Every representation the toolkit derives from one HTML document.
 */
export type WebExtractedPage = {
  title: string | null;
  description: string | null;
  markdown: string;
  html: string;
  text: string;
  links: WebPageLink[];
  metadata: WebPageMetadata;
};

/** What a fetcher backend is asked to do for one URL. */
export type WebFetcherRequest = {
  url: string;
  /** The format the caller ultimately wants; a backend may return more. */
  format: WebFetchFormat;
  timeoutMs: number;
  /** Hard cap on the response body, in bytes. */
  maxBytes: number;
  userAgent: string;
  allowPrivateNetwork: boolean;
  /** Hosts exempt from the private-range check (`host` or `host:port`). */
  allowedPrivateHosts: string[];
  /** Accept `http:` targets as well as `https:`. */
  allowHttp: boolean;
  signal?: AbortSignal;
  /**
   * Rejects when a redirect target may not be fetched (SSRF guard,
   * robots.txt). A backend that follows redirects itself awaits it per hop.
   */
  onRedirect?: (target: string) => Promise<void>;
};

/**
 * What a fetcher backend hands back. A backend returns `html` (the toolkit
 * then derives markdown, text, links and metadata itself) and/or anything it
 * already produced; fields it supplies win over derived ones.
 */
export type WebFetcherResponse = {
  finalUrl: string;
  status: number;
  contentType: string;
  html?: string;
  markdown?: string;
  text?: string;
  title?: string | null;
  description?: string | null;
  links?: WebPageLink[];
  metadata?: Partial<WebPageMetadata>;
};

/** A fetcher backend. */
export type WebFetcher = {
  readonly name: string;
  fetch(request: WebFetcherRequest): Promise<WebFetcherResponse>;
};

/** Per-backend options (`WebToolsConfig.fetchers[name]`). */
export type WebFetcherOptions = {
  /** Service endpoint; each vendor backend has a default or an env var. */
  baseUrl?: string;
  /** API key / bearer token; each vendor backend also reads its env var. */
  apiKey?: string;
  /** Extra headers sent to the backend's own endpoint. */
  headers?: Record<string, string>;
  /** Anything a custom backend wants. */
  [key: string]: unknown;
};

/** Creates a fetcher from its options. Registered with `WebFetcherRegistry`. */
export type WebFetcherFactory = (
  options: WebFetcherOptions,
) => WebFetcher | Promise<WebFetcher>;

/** Descriptive metadata for a registered fetcher. */
export type WebFetcherMetadata = {
  description: string;
  /** Environment variables the backend reads. */
  envVars?: string[];
  /**
   * True when another service or server fetches the page. It follows
   * redirects and resolves DNS itself, so the SSRF guard checks only the URL
   * it is handed.
   */
  remote?: boolean;
};

/** The minimal `NeuroLink` surface `webExtract` uses. */
export type WebExtractGenerator = {
  generate(options: GenerateOptions): Promise<GenerateResult>;
};

/** `createWebTools()` configuration. Every field is optional. */
export type WebToolsConfig = {
  /** Primary fetcher backend. Default `"builtin"`. */
  fetcher?: string;
  /** Per-backend options keyed by fetcher name. */
  fetchers?: Record<string, WebFetcherOptions>;
  /** Backends tried in order when the primary fails or is blocked. Default none. */
  fallback?: string[];
  /** Per-request timeout in ms. Default 30000. */
  timeoutMs?: number;
  /**
   * Max characters of page content returned per page. Default 100000.
   * `webCrawl` pages default to the smaller of this and 20000.
   */
  maxChars?: number;
  /**
   * Max response body in bytes. Default 10 MiB, at most 50 MiB. HTML beyond
   * the first 2 MiB is not parsed (`parseTruncated`).
   */
  maxBytes?: number;
  /** User-Agent for requests the toolkit makes itself. */
  userAgent?: string;
  /**
   * Honour robots.txt (per-origin, cached). A robots.txt that answers 5xx or
   * cannot be reached disallows the whole origin. Default true.
   */
  respectRobotsTxt?: boolean;
  /**
   * Max total characters of page content one `webCrawl` call returns across
   * all its pages. The crawl stops (`truncated: true`) when it is reached.
   * Default 300000.
   */
  maxCrawlChars?: number;
  /**
   * Wall-clock budget for one `webCrawl` call, in ms. The crawl returns what
   * it has (`truncated: true`) when it runs out. Default 300000.
   */
  crawlTimeoutMs?: number;
  /** Concurrent requests per origin. Default 2. */
  perOriginConcurrency?: number;
  /** Minimum delay between request starts to one origin, in ms. Default 0. */
  perOriginDelayMs?: number;
  /** Allow loopback / private / link-local targets. Default false. */
  allowPrivateNetwork?: boolean;
  /**
   * Hosts allowed despite resolving to a private address, as `host` (any
   * port) or `host:port`, e.g. `["wiki.corp.example", "10.0.0.5:8080"]`.
   * Everything else private stays refused. Default none.
   */
  allowedPrivateHosts?: string[];
  /** Allow plain `http:` targets. Default true (the SSRF guard still applies). */
  allowHttp?: boolean;
  /** NeuroLink instance used by `webExtract`. */
  neurolink?: WebExtractGenerator;
  /** Provider / model `webExtract` generates with. */
  extract?: {
    provider?: string;
    model?: string;
    maxTokens?: number;
    /** Max characters of page markdown sent to the model. Default 60000. */
    maxInputChars?: number;
  };
};

/** One fetcher attempt, reported when a request had to fall back. */
export type WebFetchAttempt = {
  fetcher: string;
  error: string;
};

/** A fetched, normalised page. */
export type WebPageResult = {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title: string | null;
  description: string | null;
  markdown?: string;
  html?: string;
  text?: string;
  links: WebPageLink[];
  metadata: WebPageMetadata;
  /** Name of the fetcher backend that produced the page. */
  fetchedWith: string;
  /** True when the content was cut at `maxChars` or `parseTruncated` is set. */
  truncated: boolean;
  /** True when the HTML exceeded the parse cap and only its start was read. */
  parseTruncated?: boolean;
  /** Earlier backends that failed before `fetchedWith` succeeded. */
  attempts?: WebFetchAttempt[];
};

/** Failure shape shared by every web tool. Tools never throw. */
export type WebToolFailure = {
  success: false;
  error: string;
  /** Set when the SSRF guard or robots.txt refused the URL or a redirect. */
  code?: "URL_REFUSED" | "ROBOTS_BLOCKED";
  url?: string;
  attempts?: WebFetchAttempt[];
};

export type WebFetchToolResult =
  | ({ success: true } & WebPageResult)
  | WebToolFailure;

export type WebMapToolResult =
  | {
      success: true;
      url: string;
      urls: string[];
      /** How many URLs each source contributed before dedupe. */
      sources: { sitemap: number; links: number };
      sitemapsRead: string[];
      truncated: boolean;
    }
  | WebToolFailure;

/** One crawled page: markdown only, and without the page's link list. */
export type WebCrawlPage = Omit<WebPageResult, "html" | "text" | "links"> & {
  depth: number;
};

export type WebCrawlToolResult =
  | {
      success: true;
      url: string;
      pages: WebCrawlPage[];
      errors: Array<{ url: string; error: string }>;
      /** URLs skipped because robots.txt disallows them. */
      skippedByRobots: string[];
      /**
       * True when `limit`, the character budget or the time budget stopped
       * the crawl with URLs still queued.
       */
      truncated: boolean;
    }
  | WebToolFailure;

export type WebExtractToolResult =
  | {
      success: true;
      url: string;
      finalUrl: string;
      structuredData: unknown;
      /** The model output hit its cap; `structuredData` may be partial. */
      jsonTruncated: boolean;
      /** The JSON had to be repaired before it parsed. */
      jsonRepaired: boolean;
      fetchedWith: string;
      provider?: string;
      model?: string;
    }
  | WebToolFailure;

/**
 * One tool in the map `createWebTools()` returns, shaped for
 * `neurolink.registerTools()`. `execute` validates the raw arguments itself;
 * an `abortSignal` on its optional context cancels in-flight requests.
 */
export type WebToolDefinition<TResult> = {
  name: string;
  description: string;
  inputSchema: ZodType;
  execute: (params: unknown, context?: unknown) => Promise<TResult>;
};

/** The map `createWebTools()` returns. */
export type WebToolsMap = {
  webFetch: WebToolDefinition<WebFetchToolResult>;
  webMap: WebToolDefinition<WebMapToolResult>;
  webCrawl: WebToolDefinition<WebCrawlToolResult>;
  webExtract: WebToolDefinition<WebExtractToolResult>;
};

/**
 * One Allow/Disallow line of the robots.txt group that applies to us.
 */
export type WebRobotsRule = {
  allow: boolean;
  pattern: string;
};

/**
 * A parsed robots.txt, reduced to what applies to the toolkit's user agent.
 */
export type WebRobotsRules = {
  rules: WebRobotsRule[];
  sitemaps: string[];
  /** The file answered 5xx or could not be fetched: everything is disallowed. */
  unreadable?: boolean;
};

/**
 * A registered fetcher backend.
 */
export type WebFetcherRegistration = {
  factory: WebFetcherFactory;
  metadata: WebFetcherMetadata;
};

/**
 * `WebToolsConfig` with every default applied.
 */
export type WebToolsResolvedConfig = {
  fetcher: string;
  fetchers: Record<string, WebFetcherOptions>;
  fallback: string[];
  timeoutMs: number;
  maxChars: number;
  maxBytes: number;
  userAgent: string;
  respectRobotsTxt: boolean;
  maxCrawlChars: number;
  crawlTimeoutMs: number;
  perOriginConcurrency: number;
  perOriginDelayMs: number;
  allowPrivateNetwork: boolean;
  allowedPrivateHosts: string[];
  allowHttp: boolean;
  neurolink?: WebExtractGenerator;
  extract: NonNullable<WebToolsConfig["extract"]>;
};

/**
 * A raw body fetched by the toolkit itself (robots.txt, sitemaps).
 */
export type WebRawBody = {
  status: number;
  contentType: string;
  finalUrl: string;
  body: Buffer;
};
