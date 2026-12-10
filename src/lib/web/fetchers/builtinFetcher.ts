/**
 * `builtin` web fetcher: a direct GET through `safeDownloadWithMeta`, so every
 * hop — redirects included — is SSRF-validated and DNS-pinned, checked
 * against robots.txt before it is requested, and read under a byte cap.
 */

import type {
  WebFetcher,
  WebFetcherOptions,
  WebFetcherRequest,
  WebFetcherResponse,
} from "../../types/index.js";
import { safeDownloadWithMeta } from "../../utils/safeFetch.js";
import { asSafetyError } from "../webErrors.js";

const MAX_REDIRECTS = 5;

/** Content types the builtin fetcher can turn into a page. */
const TEXTUAL =
  /^(text\/|application\/(xhtml\+xml|xml|json|ld\+json|rss\+xml|atom\+xml|javascript))/i;

/** How much of the body is searched for a `<meta charset>` declaration. */
const META_CHARSET_SCAN_BYTES = 2048;

/**
 * Decode a body using the charset named in its Content-Type, else the one an
 * HTML document declares in a `<meta>` near its start, else UTF-8.
 */
export function decodeBody(body: Buffer, contentType: string): string {
  const charset =
    /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]{0,200}charset=["']?\s*([\w-]+)/i.exec(
      body.subarray(0, META_CHARSET_SCAN_BYTES).toString("latin1"),
    )?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

export function createBuiltinFetcher(options: WebFetcherOptions): WebFetcher {
  return {
    name: "builtin",
    async fetch(request: WebFetcherRequest): Promise<WebFetcherResponse> {
      let result: Awaited<ReturnType<typeof safeDownloadWithMeta>>;
      try {
        result = await safeDownloadWithMeta(request.url, {
          label: "web page",
          maxBytes: request.maxBytes,
          timeoutMs: request.timeoutMs,
          signal: request.signal,
          maxRedirects: MAX_REDIRECTS,
          allowInsecure: request.allowHttp,
          allowPrivateNetwork: request.allowPrivateNetwork,
          allowedPrivateHosts: request.allowedPrivateHosts,
          onRedirect: request.onRedirect,
          acceptErrorStatus: true,
          headers: {
            "User-Agent": request.userAgent,
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
            "Accept-Language": "en;q=0.9,*;q=0.5",
            ...options.headers,
          },
        });
      } catch (error) {
        throw asSafetyError(error);
      }
      const contentType = result.contentType || "text/html";
      if (!TEXTUAL.test(contentType)) {
        throw new Error(
          `builtin fetcher cannot read content type "${contentType}"`,
        );
      }
      const body = decodeBody(result.buffer, contentType);
      const isHtml = /html|xml/i.test(contentType) && /<[a-z!]/i.test(body);
      return {
        finalUrl: result.finalUrl,
        status: result.status,
        contentType,
        ...(isHtml ? { html: body } : { text: body, markdown: body }),
      };
    },
  };
}
