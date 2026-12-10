/**
 * Shared HTTP for the vendor fetcher backends (Firecrawl, Crawl4AI, Jina).
 *
 * The endpoint is caller configuration, never the page URL, so it uses the
 * proxy-aware fetch rather than the SSRF-pinned downloader. The page URL is
 * vetted before any backend sees it. Responses are read under a byte cap.
 */

import { createProxyFetch } from "../../proxy/proxyFetch.js";
import { logger } from "../../utils/logger.js";
import { readBoundedBuffer } from "../../utils/sizeGuard.js";
import { withTimeout } from "../../utils/async/withTimeout.js";

/** Vendor JSON envelopes are bigger than the page they carry; allow headroom. */
const VENDOR_BODY_FACTOR = 4;

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export async function vendorRequest(
  label: string,
  url: string,
  init: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: unknown;
    timeoutMs: number;
    maxBytes: number;
    signal?: AbortSignal;
  },
): Promise<{ status: number; json: unknown }> {
  const fetchImpl = createProxyFetch();
  const timeoutSignal = AbortSignal.timeout(init.timeoutMs);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;
  if (logger.shouldLog("debug")) {
    logger.debug(`[webTools] ${label} request`, { method: init.method });
  }
  const response = await withTimeout(
    fetchImpl(url, {
      method: init.method,
      headers: {
        Accept: "application/json",
        ...(init.body !== undefined
          ? { "Content-Type": "application/json" }
          : {}),
        ...init.headers,
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal,
    }),
    init.timeoutMs + 1000,
    `${label} request timed out after ${init.timeoutMs}ms`,
  );
  const buffer = await readBoundedBuffer(
    response,
    init.maxBytes * VENDOR_BODY_FACTOR,
    label,
  );
  const raw = buffer.toString("utf-8");
  let json: unknown;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = null;
  }
  if (!response.ok) {
    const detail =
      json && typeof json === "object" && "error" in json
        ? String((json as { error: unknown }).error).slice(0, 300)
        : `HTTP ${response.status}`;
    throw new Error(`${label} returned HTTP ${response.status}: ${detail}`);
  }
  if (json === null) {
    throw new Error(`${label} returned a non-JSON body`);
  }
  return { status: response.status, json };
}

export function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
