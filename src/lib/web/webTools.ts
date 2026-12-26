/**
 * Web toolkit — `createWebTools(config)`.
 *
 * Opt-in tools for reading the web: `webFetch`, `webMap`, `webCrawl` and
 * `webExtract`, registered with `neurolink.registerTools(...)`. Every tool
 * validates its own arguments, returns `{ success: false, error }` instead
 * of throwing, and honours `context.abortSignal`.
 */

import { z } from "zod";
import type {
  JSONSchema7,
  WebCrawlPage,
  WebCrawlToolResult,
  WebExtractToolResult,
  WebFetchToolResult,
  WebMapToolResult,
  WebToolFailure,
  WebToolsConfig,
  WebToolsMap,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { jsonSchema } from "../utils/tool.js";
import { readSitemaps } from "./sitemap.js";
import {
  WebFetchAbortedError,
  WebFetchChainError,
  WebFetchSafetyError,
  WebRobotsBlockedError,
  errorMessage,
  throwIfAborted,
} from "./webErrors.js";
import { WebToolkitRuntime } from "./webRuntime.js";
import { compileUrlPatterns, isSameOrigin, normalizeWebUrl } from "./webUrl.js";
import { ownedPrefix } from "../utils/ownedString.js";

const MAP_MAX_LIMIT = 5000;
const CRAWL_MAX_LIMIT = 200;
const CRAWL_MAX_DEPTH = 6;
/** Default content cap for one crawled page (the config's `maxChars` if lower). */
const CRAWL_PAGE_CHARS = 20_000;
/** Links returned by `webFetch`; a page's full list can run to thousands. */
const FETCH_MAX_LINKS = 200;

const webFetchSchema = z.object({
  url: z.string().min(1).describe("Absolute http(s) URL of the page to fetch."),
  format: z
    .enum(["markdown", "html", "text"])
    .optional()
    .describe(
      "Content format to return. Default markdown (main content only).",
    ),
  maxChars: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum characters of content to return."),
});

const webMapSchema = z.object({
  url: z.string().min(1).describe("Site URL to map (any page on the site)."),
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum URLs to return. Default 100."),
  sameOrigin: z
    .boolean()
    .optional()
    .describe("Only return URLs on the start URL's origin. Default true."),
});

const webCrawlSchema = z.object({
  url: z.string().min(1).describe("Start URL. The crawl stays on its origin."),
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum pages to fetch. Default 10."),
  maxDepth: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Maximum link depth from the start page. Default 2."),
  maxCharsPerPage: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum characters of markdown per page. Default 20000."),
  include: z
    .array(z.string())
    .optional()
    .describe(
      "Only follow URLs whose path matches one of these globs, e.g. /blog/** or /docs/*. ** spans path segments, * stays within one, ? is one character.",
    ),
  exclude: z
    .array(z.string())
    .optional()
    .describe(
      "Never follow URLs matching one of these patterns (same syntax as include).",
    ),
});

const webExtractSchema = z.object({
  url: z.string().min(1).describe("URL of the page to extract from."),
  schema: z
    .record(z.string(), z.unknown())
    .describe("JSON Schema (an object schema) describing the data to extract."),
  instructions: z
    .string()
    .optional()
    .describe("Extra guidance for the extraction."),
});

function failure(error: unknown, url?: string): WebToolFailure {
  return {
    success: false,
    error: errorMessage(error),
    ...(error instanceof WebFetchSafetyError
      ? { code: "URL_REFUSED" as const }
      : {}),
    ...(error instanceof WebRobotsBlockedError
      ? { code: "ROBOTS_BLOCKED" as const }
      : {}),
    ...(url ? { url } : {}),
    ...(error instanceof WebFetchChainError
      ? { attempts: error.attempts }
      : {}),
  };
}

function invalidArgs(error: z.ZodError): WebToolFailure {
  const detail = error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
  return { success: false, error: `Invalid arguments — ${detail}` };
}

/** Failure for a URL its robots.txt refuses; `error` says why. */
function robotsBlocked(error: string, url: string): WebToolFailure {
  return { success: false, error, code: "ROBOTS_BLOCKED", url };
}

const ROBOTS_BLOCKED = "Blocked by robots.txt for this user agent";

/** The abort signal a tool execution context carries, if it carries one. */
function signalOf(context: unknown): AbortSignal | undefined {
  if (context && typeof context === "object" && "abortSignal" in context) {
    const signal = context.abortSignal;
    return signal instanceof AbortSignal ? signal : undefined;
  }
  return undefined;
}

/**
 * Where a start page really lives. When the start URL redirects to another
 * origin the crawl or map follows it: the landing URL is vetted like a
 * caller-supplied one and its own robots.txt is consulted.
 */
async function landedScope(
  runtime: WebToolkitRuntime,
  start: string,
  finalUrl: string,
): Promise<{ scope: string; allowed: boolean }> {
  if (isSameOrigin(start, finalUrl)) {
    return { scope: start, allowed: true };
  }
  const scope = await runtime.vetUrl(finalUrl);
  return { scope, allowed: await runtime.isAllowedByRobots(scope) };
}

async function runWebFetch(
  runtime: WebToolkitRuntime,
  params: unknown,
  signal: AbortSignal | undefined,
): Promise<WebFetchToolResult> {
  const parsed = webFetchSchema.safeParse(params);
  if (!parsed.success) {
    return invalidArgs(parsed.error);
  }
  const { format = "markdown", maxChars } = parsed.data;
  try {
    const url = await runtime.vetUrl(parsed.data.url);
    const refusal = await runtime.robotsRefusal(url);
    if (refusal) {
      return robotsBlocked(refusal, url);
    }
    const page = await runtime.fetchPage(
      url,
      format,
      Math.min(maxChars ?? runtime.config.maxChars, runtime.config.maxChars),
      signal,
    );
    if (!(await runtime.isFinalUrlAllowed(url, page.finalUrl))) {
      return robotsBlocked(ROBOTS_BLOCKED, url);
    }
    return {
      success: true,
      ...page,
      links: page.links.slice(0, FETCH_MAX_LINKS),
    };
  } catch (error) {
    return failure(error, parsed.data.url);
  }
}

async function runWebMap(
  runtime: WebToolkitRuntime,
  params: unknown,
  signal: AbortSignal | undefined,
): Promise<WebMapToolResult> {
  const parsed = webMapSchema.safeParse(params);
  if (!parsed.success) {
    return invalidArgs(parsed.error);
  }
  const limit = Math.min(parsed.data.limit ?? 100, MAP_MAX_LIMIT);
  const sameOrigin = parsed.data.sameOrigin !== false;
  try {
    const start = await runtime.vetUrl(parsed.data.url);

    // The start page is read first: where it lands decides which origin the
    // sitemaps and the same-origin filter belong to.
    let scope = start;
    let pageLinks: string[] = [];
    if (await runtime.isAllowedByRobots(start)) {
      try {
        const page = await runtime.fetchPage(start, "markdown", 1, signal);
        const landed = await landedScope(runtime, start, page.finalUrl);
        scope = landed.scope;
        if (landed.allowed) {
          pageLinks = page.links.map((link) => link.url);
        }
      } catch (error) {
        if (error instanceof WebFetchAbortedError) {
          throw error;
        }
        // A start page that redirects to a disallowed landing still moves
        // the scope there; its links are not read.
        if (
          error instanceof WebRobotsBlockedError &&
          !isSameOrigin(start, error.url)
        ) {
          scope = error.url;
        }
        if (logger.shouldLog("debug")) {
          logger.debug("[webTools] webMap start page unreadable", {
            error: errorMessage(error),
          });
        }
      }
    }
    const origin = new URL(scope).origin;

    const robotsSitemaps = await runtime
      .sitemapsFromRobots(origin)
      .catch(() => []);
    throwIfAborted(signal);
    const seeds = [...robotsSitemaps, `${origin}/sitemap.xml`];
    const fromSitemaps = await readSitemaps(
      seeds,
      limit * 4,
      async (sitemapUrl, maxBytes) => {
        throwIfAborted(signal);
        // A sitemap may name any host; each one is vetted like a page URL.
        const vetted = await runtime.vetUrl(sitemapUrl);
        return runtime.fetchRaw(vetted, maxBytes, signal);
      },
    );
    throwIfAborted(signal);

    const seen = new Set<string>();
    const urls: string[] = [];
    let truncated = false;
    for (const candidate of [scope, ...fromSitemaps.urls, ...pageLinks]) {
      const normalized = normalizeWebUrl(candidate);
      if (!normalized || seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      if (sameOrigin && !isSameOrigin(normalized, scope)) {
        continue;
      }
      if (
        isSameOrigin(normalized, scope) &&
        !(await runtime.isAllowedByRobots(normalized))
      ) {
        continue;
      }
      if (urls.length >= limit) {
        truncated = true;
        break;
      }
      urls.push(normalized);
    }
    return {
      success: true,
      url: start,
      urls,
      sources: { sitemap: fromSitemaps.urls.length, links: pageLinks.length },
      sitemapsRead: fromSitemaps.sitemapsRead,
      truncated,
    };
  } catch (error) {
    return failure(error, parsed.data.url);
  }
}

async function runWebCrawl(
  runtime: WebToolkitRuntime,
  params: unknown,
  signal: AbortSignal | undefined,
): Promise<WebCrawlToolResult> {
  const parsed = webCrawlSchema.safeParse(params);
  if (!parsed.success) {
    return invalidArgs(parsed.error);
  }
  const config = runtime.config;
  const limit = Math.min(parsed.data.limit ?? 10, CRAWL_MAX_LIMIT);
  const maxDepth = Math.min(parsed.data.maxDepth ?? 2, CRAWL_MAX_DEPTH);
  const pageChars = Math.min(
    parsed.data.maxCharsPerPage ?? CRAWL_PAGE_CHARS,
    config.maxChars,
  );
  let include: Array<(url: string) => boolean>;
  let exclude: Array<(url: string) => boolean>;
  try {
    include = compileUrlPatterns(parsed.data.include);
    exclude = compileUrlPatterns(parsed.data.exclude);
  } catch (error) {
    return {
      success: false,
      error: `Invalid include/exclude pattern — ${errorMessage(error)}`,
    };
  }
  const wanted = (url: string): boolean =>
    (include.length === 0 || include.some((match) => match(url))) &&
    !exclude.some((match) => match(url));

  try {
    const start = await runtime.vetUrl(parsed.data.url);
    // One signal for the whole crawl: the caller's, or the time budget.
    const budget = AbortSignal.timeout(config.crawlTimeoutMs);
    const crawlSignal = signal ? AbortSignal.any([signal, budget]) : budget;

    const pages: WebCrawlPage[] = [];
    const errors: Array<{ url: string; error: string }> = [];
    const skippedByRobots: string[] = [];
    const seen = new Set<string>([start]);
    let frontier: string[] = [start];
    let scope = start;
    let totalChars = 0;
    let truncated = false;

    for (let depth = 0; depth <= maxDepth && frontier.length; depth++) {
      const next: string[] = [];
      const room = limit - pages.length;
      if (room <= 0) {
        truncated = true;
        break;
      }
      const batch = frontier.slice(0, room);
      if (frontier.length > room) {
        truncated = true;
      }
      const results = await Promise.all(
        batch.map(async (url) => {
          try {
            if (!(await runtime.isAllowedByRobots(url))) {
              skippedByRobots.push(url);
              return null;
            }
            const page = await runtime.fetchPage(
              url,
              "markdown",
              pageChars,
              crawlSignal,
            );
            if (!isSameOrigin(page.finalUrl, scope)) {
              if (depth > 0) {
                errors.push({ url, error: "Redirected to another origin" });
                return null;
              }
              const landed = await landedScope(runtime, start, page.finalUrl);
              if (!landed.allowed) {
                skippedByRobots.push(landed.scope);
                return null;
              }
              scope = landed.scope;
              seen.add(normalizeWebUrl(scope) ?? scope);
            }
            if (page.status >= 400) {
              errors.push({ url, error: `HTTP ${page.status}` });
              return null;
            }
            return page;
          } catch (error) {
            if (error instanceof WebRobotsBlockedError) {
              skippedByRobots.push(error.url);
            } else if (!(error instanceof WebFetchAbortedError)) {
              // An aborted request is the crawl stopping, not a page failing.
              errors.push({ url, error: errorMessage(error) });
            }
            return null;
          }
        }),
      );
      // The caller's abort ends the tool; the time budget ends the crawl
      // and returns what was read.
      throwIfAborted(signal);
      let budgetSpent = false;
      for (const fetched of results) {
        if (!fetched) {
          continue;
        }
        if (budgetSpent) {
          truncated = true;
          continue;
        }
        const { links, ...page } = fetched;
        const markdown = page.markdown ?? "";
        const remaining = config.maxCrawlChars - totalChars;
        if (markdown.length > remaining) {
          pages.push({
            ...page,
            markdown: ownedPrefix(markdown, remaining),
            truncated: true,
            depth,
          });
          totalChars = config.maxCrawlChars;
          truncated = true;
        } else {
          pages.push({ ...page, depth });
          totalChars += markdown.length;
        }
        if (totalChars >= config.maxCrawlChars) {
          budgetSpent = true;
        }
        if (depth === maxDepth) {
          continue;
        }
        for (const link of links) {
          const normalized = normalizeWebUrl(link.url);
          if (
            normalized &&
            !seen.has(normalized) &&
            isSameOrigin(normalized, scope) &&
            wanted(normalized)
          ) {
            seen.add(normalized);
            next.push(normalized);
          }
        }
      }
      if (budgetSpent || crawlSignal.aborted) {
        if (next.length || crawlSignal.aborted) {
          truncated = true;
        }
        break;
      }
      frontier = next;
    }
    if (frontier.length && pages.length >= limit) {
      truncated = true;
    }
    return {
      success: true,
      url: start,
      pages,
      errors,
      skippedByRobots,
      truncated,
    };
  } catch (error) {
    return failure(error, parsed.data.url);
  }
}

function buildExtractPrompt(
  markdown: string,
  url: string,
  instructions?: string,
): string {
  return [
    "Extract structured data from the web page below. Use only information present on the page;",
    "leave a field out (or null) when the page does not state it. Do not invent values.",
    instructions ? `\nAdditional instructions: ${instructions}` : "",
    `\nPage URL: ${url}`,
    "\n--- PAGE CONTENT (markdown) ---\n",
    markdown,
    "\n--- END PAGE CONTENT ---",
  ].join("\n");
}

async function runWebExtract(
  runtime: WebToolkitRuntime,
  params: unknown,
  signal: AbortSignal | undefined,
): Promise<WebExtractToolResult> {
  const parsed = webExtractSchema.safeParse(params);
  if (!parsed.success) {
    return invalidArgs(parsed.error);
  }
  const generator = runtime.config.neurolink;
  if (!generator || typeof generator.generate !== "function") {
    return {
      success: false,
      error:
        "webExtract needs a NeuroLink instance: pass createWebTools({ neurolink, extract: { provider, model } }).",
      url: parsed.data.url,
    };
  }
  const extract = runtime.config.extract;
  try {
    const url = await runtime.vetUrl(parsed.data.url);
    const refusal = await runtime.robotsRefusal(url);
    if (refusal) {
      return robotsBlocked(refusal, url);
    }
    const page = await runtime.fetchPage(
      url,
      "markdown",
      extract.maxInputChars ?? 60_000,
      signal,
    );
    if (!(await runtime.isFinalUrlAllowed(url, page.finalUrl))) {
      return robotsBlocked(ROBOTS_BLOCKED, url);
    }
    // Extracting from an error page would return data that describes nothing.
    if (page.status >= 400) {
      return {
        success: false,
        error: `The page returned HTTP ${page.status}; nothing was extracted`,
        url,
      };
    }
    const result = await generator.generate({
      input: {
        text: buildExtractPrompt(
          // The model reads this and nothing renders it, so it gets the tags
          // without the word joiner that the converter adds.
          (page.markdown ?? "").replaceAll(
            `<${String.fromCharCode(0x2060)}`,
            "<",
          ),
          page.finalUrl,
          parsed.data.instructions,
        ),
      },
      schema: jsonSchema(parsed.data.schema as JSONSchema7),
      ...(extract.provider ? { provider: extract.provider } : {}),
      ...(extract.model ? { model: extract.model } : {}),
      ...(extract.maxTokens ? { maxTokens: extract.maxTokens } : {}),
      temperature: 0,
      disableTools: true,
      ...(signal ? { abortSignal: signal } : {}),
    });
    if (result.structuredData === undefined) {
      return {
        success: false,
        error: "The model returned no structured data for the schema",
        url,
      };
    }
    return {
      success: true,
      url,
      finalUrl: page.finalUrl,
      structuredData: result.structuredData,
      jsonTruncated: result.jsonTruncated === true,
      jsonRepaired: result.jsonRepaired === true,
      fetchedWith: page.fetchedWith,
      ...(result.provider ? { provider: result.provider } : {}),
      ...(result.model ? { model: result.model } : {}),
    };
  } catch (error) {
    return failure(error, parsed.data.url);
  }
}

/** Run a tool body with the context's abort signal; a throw becomes a failure. */
function neverThrow<T>(
  run: (
    params: unknown,
    signal: AbortSignal | undefined,
  ) => Promise<T | WebToolFailure>,
): (params: unknown, context?: unknown) => Promise<T | WebToolFailure> {
  return async (params: unknown, context?: unknown) => {
    try {
      return await run(params, signalOf(context));
    } catch (error) {
      return failure(error);
    }
  };
}

/**
 * Create the web toolkit. Returns a map for `neurolink.registerTools(...)`;
 * each tool's `execute` can also be called directly.
 *
 * @example
 * ```typescript
 * const neurolink = new NeuroLink();
 * neurolink.registerTools(createWebTools({ fallback: ["jina"] }));
 * ```
 */
export function createWebTools(config: WebToolsConfig = {}): WebToolsMap {
  const runtime = new WebToolkitRuntime(config);
  return {
    webFetch: {
      name: "webFetch",
      description:
        "Fetch one web page and return its main content as markdown (or html / text), plus title, description, up to 200 links and page metadata. Respects robots.txt.",
      inputSchema: webFetchSchema,
      execute: neverThrow((params, signal) =>
        runWebFetch(runtime, params, signal),
      ),
    },
    webMap: {
      name: "webMap",
      description:
        "List the URLs of a website from its robots.txt sitemaps, /sitemap.xml (including sitemap indexes) and the links on the start page. Deduplicated and capped. Use before webCrawl to see what a site contains.",
      inputSchema: webMapSchema,
      execute: neverThrow((params, signal) =>
        runWebMap(runtime, params, signal),
      ),
    },
    webCrawl: {
      name: "webCrawl",
      description:
        "Crawl a website breadth-first from a start URL, staying on its origin, and return each page's markdown content. Bounded by limit, maxDepth and a total size budget; include/exclude path globs narrow which links are followed.",
      inputSchema: webCrawlSchema,
      execute: neverThrow((params, signal) =>
        runWebCrawl(runtime, params, signal),
      ),
    },
    webExtract: {
      name: "webExtract",
      description:
        "Fetch a web page and extract structured data from it that matches a JSON Schema. Returns the extracted object.",
      inputSchema: webExtractSchema,
      execute: neverThrow((params, signal) =>
        runWebExtract(runtime, params, signal),
      ),
    },
  };
}
