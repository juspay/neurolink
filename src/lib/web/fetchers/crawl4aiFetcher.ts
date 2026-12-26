/**
 * `crawl4ai` web fetcher — a self-hosted Crawl4AI REST server (`POST /crawl`).
 *
 * Options: `baseUrl` (else `CRAWL4AI_URL`; required), `apiKey` (else
 * `CRAWL4AI_API_TOKEN`; optional bearer token).
 *
 * The server follows redirects and resolves DNS itself, so the SSRF guard
 * checks only the URL it is handed; the server needs its own egress policy.
 */

import { credentialEnv } from "../../utils/credentialPolicy.js";
import type {
  WebFetcher,
  WebFetcherOptions,
  WebFetcherRequest,
  WebFetcherResponse,
  WebPageLink,
} from "../../types/index.js";
import { obj, str, trimSlash, vendorRequest } from "./vendorHttp.js";

function toLinks(value: unknown): WebPageLink[] | undefined {
  const groups = obj(value);
  const all = [
    ...(Array.isArray(groups.internal) ? groups.internal : []),
    ...(Array.isArray(groups.external) ? groups.external : []),
  ];
  if (!all.length) {
    return undefined;
  }
  return all
    .map((entry) => ({
      url: str(obj(entry).href) ?? "",
      text: str(obj(entry).text) ?? "",
    }))
    .filter((link) => link.url);
}

function toMarkdown(value: unknown): string | undefined {
  if (typeof value === "string") {
    return str(value);
  }
  const md = obj(value);
  return str(md.fit_markdown) ?? str(md.raw_markdown);
}

export function createCrawl4aiFetcher(options: WebFetcherOptions): WebFetcher {
  const configured = options.baseUrl ?? credentialEnv("CRAWL4AI_URL");
  const token = options.apiKey ?? credentialEnv("CRAWL4AI_API_TOKEN");
  return {
    name: "crawl4ai",
    async fetch(request: WebFetcherRequest): Promise<WebFetcherResponse> {
      if (!configured) {
        throw new Error("crawl4ai: CRAWL4AI_URL is not set");
      }
      const { json } = await vendorRequest(
        "crawl4ai",
        `${trimSlash(configured)}/crawl`,
        {
          method: "POST",
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...options.headers,
          },
          body: {
            urls: [request.url],
            browser_config: {
              type: "BrowserConfig",
              params: { headless: true, user_agent: request.userAgent },
            },
            crawler_config: {
              type: "CrawlerRunConfig",
              params: { cache_mode: "bypass", page_timeout: request.timeoutMs },
            },
          },
          timeoutMs: request.timeoutMs,
          maxBytes: request.maxBytes,
          signal: request.signal,
        },
      );
      const envelope = obj(json);
      const results = Array.isArray(envelope.results) ? envelope.results : [];
      const page = obj(results[0]);
      if (
        envelope.success === false ||
        page.success === false ||
        !results.length
      ) {
        throw new Error(
          `crawl4ai: ${str(page.error_message) ?? str(envelope.error) ?? "crawl failed"}`,
        );
      }
      const meta = obj(page.metadata);
      const html = str(page.html) ?? str(page.cleaned_html);
      const markdown = toMarkdown(page.markdown);
      if (!html && !markdown) {
        throw new Error("crawl4ai: response carried no content");
      }
      return {
        finalUrl: str(page.redirected_url) ?? str(page.url) ?? request.url,
        status: typeof page.status_code === "number" ? page.status_code : 200,
        contentType: "text/html",
        html,
        markdown,
        title: str(meta.title) ?? null,
        description: str(meta.description) ?? null,
        links: toLinks(page.links),
        metadata: {
          ogTitle: str(meta["og:title"]) ?? null,
          ogImage: str(meta["og:image"]) ?? null,
          ogDescription: str(meta["og:description"]) ?? null,
        },
      };
    },
  };
}
