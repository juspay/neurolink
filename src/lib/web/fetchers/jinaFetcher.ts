/**
 * `jina` web fetcher — Jina Reader (`GET https://r.jina.ai/<url>`).
 *
 * Options: `apiKey` (else `JINA_API_KEY`; optional — the reader works
 * unauthenticated at a lower rate limit), `baseUrl` (default
 * `https://r.jina.ai`).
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

const DEFAULT_BASE_URL = "https://r.jina.ai";

/** Jina returns links as `{ text: url }` or as `[{ text, url }]`. */
function toLinks(value: unknown): WebPageLink[] | undefined {
  if (Array.isArray(value)) {
    return value
      .map((entry) => ({
        url: str(obj(entry).url) ?? str(obj(entry).href) ?? "",
        text: str(obj(entry).text) ?? "",
      }))
      .filter((link) => link.url);
  }
  const map = obj(value);
  const entries = Object.entries(map);
  if (!entries.length) {
    return undefined;
  }
  return entries
    .filter(([, url]) => typeof url === "string")
    .map(([text, url]) => ({ url: String(url), text }));
}

export function createJinaFetcher(options: WebFetcherOptions): WebFetcher {
  const baseUrl = trimSlash(options.baseUrl ?? DEFAULT_BASE_URL);
  const apiKey = options.apiKey ?? credentialEnv("JINA_API_KEY");
  return {
    name: "jina",
    async fetch(request: WebFetcherRequest): Promise<WebFetcherResponse> {
      const returnFormat = request.format === "html" ? "html" : "markdown";
      const { json } = await vendorRequest(
        "jina",
        `${baseUrl}/${request.url}`,
        {
          method: "GET",
          headers: {
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            "X-Return-Format": returnFormat,
            "X-With-Links-Summary": "true",
            "X-Timeout": String(
              Math.max(1, Math.round(request.timeoutMs / 1000)),
            ),
            ...options.headers,
          },
          timeoutMs: request.timeoutMs,
          maxBytes: request.maxBytes,
          signal: request.signal,
        },
      );
      const envelope = obj(json);
      const data = obj(envelope.data);
      const content = str(data.content) ?? str(data.html);
      if (!content) {
        throw new Error(
          `jina: ${str(envelope.message) ?? "response carried no content"}`,
        );
      }
      const meta = obj(data.metadata);
      const code = typeof envelope.code === "number" ? envelope.code : 200;
      return {
        finalUrl: str(data.url) ?? request.url,
        status: code,
        contentType: "text/html",
        ...(returnFormat === "html"
          ? { html: content }
          : { markdown: content }),
        title: str(data.title) ?? null,
        description: str(data.description) ?? null,
        links: toLinks(data.links),
        metadata: {
          lang: str(meta.lang) ?? null,
          ogTitle: str(meta["og:title"]) ?? null,
          ogImage: str(meta["og:image"]) ?? null,
          ogDescription: str(meta["og:description"]) ?? null,
        },
      };
    },
  };
}
