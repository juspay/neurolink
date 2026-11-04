/**
 * Sitemap discovery for `webMap`: reads `<urlset>` and `<sitemapindex>`
 * documents (gzip included), following nested indexes breadth-first under a
 * cap on the number of sitemap documents read.
 */

import { gunzipSync } from "node:zlib";
import type { WebRawBody } from "../types/index.js";
import { logger } from "../utils/logger.js";

const MAX_SITEMAP_BYTES = 20 * 1024 * 1024;
const MAX_SITEMAP_DOCUMENTS = 25;

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function locOf(entry: unknown): string | null {
  if (entry && typeof entry === "object" && "loc" in entry) {
    const loc = (entry as { loc: unknown }).loc;
    if (typeof loc === "string" || typeof loc === "number") {
      const trimmed = String(loc).trim();
      return trimmed || null;
    }
  }
  return null;
}

function decodeBody(raw: WebRawBody, url: string): string {
  const gz =
    raw.body.length > 2 && raw.body[0] === 0x1f && raw.body[1] === 0x8b;
  if (gz || /\.gz($|\?)/i.test(url)) {
    try {
      return gunzipSync(raw.body, {
        maxOutputLength: MAX_SITEMAP_BYTES,
      }).toString("utf-8");
    } catch {
      return raw.body.toString("utf-8");
    }
  }
  return raw.body.toString("utf-8");
}

/**
 * Read the given sitemap URLs (and any index children) and return the page
 * URLs they list, stopping once `limit` URLs were collected.
 */
export async function readSitemaps(
  seeds: string[],
  limit: number,
  fetchRaw: (url: string, maxBytes: number) => Promise<WebRawBody>,
): Promise<{ urls: string[]; sitemapsRead: string[] }> {
  const { XMLParser } = await import("fast-xml-parser");
  const parser = new XMLParser({
    ignoreAttributes: true,
    removeNSPrefix: true,
    processEntities: true,
  });
  const queue = [...new Set(seeds)];
  const visited = new Set<string>();
  const urls: string[] = [];
  const sitemapsRead: string[] = [];

  while (
    queue.length &&
    urls.length < limit &&
    visited.size < MAX_SITEMAP_DOCUMENTS
  ) {
    const next = queue.shift() as string;
    if (visited.has(next)) {
      continue;
    }
    visited.add(next);
    let doc: Record<string, unknown>;
    try {
      const raw = await fetchRaw(next, MAX_SITEMAP_BYTES);
      if (raw.status < 200 || raw.status >= 300) {
        continue;
      }
      doc = parser.parse(decodeBody(raw, next)) as Record<string, unknown>;
    } catch (error) {
      if (logger.shouldLog("debug")) {
        logger.debug("[webTools] sitemap unreadable", {
          url: next,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      continue;
    }
    sitemapsRead.push(next);
    const index = doc.sitemapindex as { sitemap?: unknown } | undefined;
    for (const child of asArray(index?.sitemap)) {
      const loc = locOf(child);
      if (loc && !visited.has(loc)) {
        queue.push(loc);
      }
    }
    const urlset = doc.urlset as { url?: unknown } | undefined;
    for (const entry of asArray(urlset?.url)) {
      const loc = locOf(entry);
      if (loc) {
        urls.push(loc);
        if (urls.length >= limit) {
          break;
        }
      }
    }
  }
  return { urls, sitemapsRead };
}
