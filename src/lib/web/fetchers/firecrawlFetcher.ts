/**
 * `firecrawl` web fetcher — Firecrawl v2 scrape API (`POST /v2/scrape`).
 *
 * Options: `apiKey` (else `FIRECRAWL_API_KEY`; optional when self-hosted),
 * `baseUrl` (else `FIRECRAWL_BASE_URL`, else `https://api.firecrawl.dev`).
 *
 * Firecrawl follows redirects and resolves DNS itself, so the SSRF guard
 * checks only the URL it is handed; self-hosted, it needs its own egress policy.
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

const DEFAULT_BASE_URL = "https://api.firecrawl.dev";

function toLinks(value: unknown): WebPageLink[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value
    .map((entry) =>
      typeof entry === "string"
        ? { url: entry, text: "" }
        : { url: str(obj(entry).url) ?? "", text: str(obj(entry).text) ?? "" },
    )
    .filter((link) => link.url);
}

function firstString(value: unknown): string | undefined {
  return Array.isArray(value) ? str(value[0]) : str(value);
}

export function createFirecrawlFetcher(options: WebFetcherOptions): WebFetcher {
  const baseUrl = trimSlash(
    options.baseUrl ?? credentialEnv("FIRECRAWL_BASE_URL") ?? DEFAULT_BASE_URL,
  );
  const apiKey = options.apiKey ?? credentialEnv("FIRECRAWL_API_KEY");
  return {
    name: "firecrawl",
    async fetch(request: WebFetcherRequest): Promise<WebFetcherResponse> {
      if (!apiKey && baseUrl === DEFAULT_BASE_URL) {
        throw new Error("firecrawl: FIRECRAWL_API_KEY is not set");
      }
      const formats =
        request.format === "html"
          ? ["markdown", "html", "links"]
          : ["markdown", "links"];
      const { json } = await vendorRequest(
        "firecrawl",
        `${baseUrl}/v2/scrape`,
        {
          method: "POST",
          headers: {
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            ...options.headers,
          },
          body: {
            url: request.url,
            formats,
            onlyMainContent: true,
            timeout: request.timeoutMs,
            headers: { "User-Agent": request.userAgent },
          },
          timeoutMs: request.timeoutMs,
          maxBytes: request.maxBytes,
          signal: request.signal,
        },
      );
      const envelope = obj(json);
      if (envelope.success === false) {
        throw new Error(`firecrawl: ${str(envelope.error) ?? "scrape failed"}`);
      }
      const data = obj(envelope.data);
      const meta = obj(data.metadata);
      const markdown = str(data.markdown);
      if (!markdown && !str(data.html)) {
        throw new Error("firecrawl: response carried no content");
      }
      return {
        finalUrl: str(meta.url) ?? str(meta.sourceURL) ?? request.url,
        status: typeof meta.statusCode === "number" ? meta.statusCode : 200,
        contentType: str(meta.contentType) ?? "text/html",
        markdown,
        html: str(data.html),
        title: firstString(meta.title) ?? null,
        description: firstString(meta.description) ?? null,
        links: toLinks(data.links),
        metadata: {
          canonical: str(meta.canonical) ?? null,
          lang: firstString(meta.language) ?? null,
          ogTitle: firstString(meta.ogTitle) ?? null,
          ogImage: firstString(meta.ogImage) ?? null,
          ogDescription: firstString(meta.ogDescription) ?? null,
        },
      };
    },
  };
}
