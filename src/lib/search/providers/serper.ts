/**
 * Serper (google.serper.dev) — Google results as JSON.
 *
 * POST {baseUrl}/search | /news | /images, header `X-API-KEY`, body
 * `{ q, gl, hl, num, page, tbs }`. Response lists: `organic`, `news`,
 * `images`; `credits` is the credit cost of the call.
 */

import type {
  SearchProviderOptions,
  SearchQueryOptions,
  SearchResponse,
  SearchResultItem,
  SearchType,
} from "../../types/index.js";
import {
  BaseSearchProvider,
  readArray,
  readNumber,
  readString,
} from "../baseSearchProvider.js";

const TBS = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };
const LIST_KEY: Record<SearchType, string> = {
  web: "organic",
  news: "news",
  images: "images",
};
const PATH: Record<SearchType, string> = {
  web: "/search",
  news: "/news",
  images: "/images",
};

export class SerperSearchProvider extends BaseSearchProvider {
  readonly name = "serper";
  readonly supportedTypes: readonly SearchType[] = ["web", "news", "images"];

  constructor(options: SearchProviderOptions = {}) {
    super(options, "SERPER_API_KEY", "https://google.serper.dev");
  }

  maxResults(): number {
    return 100;
  }

  async search(options: SearchQueryOptions): Promise<SearchResponse> {
    const type = this.validateQuery(options);
    const key = this.requireKey();
    const raw = await this.requestJson({
      apiKey: key,
      method: "POST",
      path: PATH[type],
      headers: { "X-API-KEY": key },
      body: {
        q: options.query,
        ...(options.region ? { gl: options.region.toLowerCase() } : {}),
        ...(options.language ? { hl: options.language.toLowerCase() } : {}),
        ...(options.num ? { num: options.num } : {}),
        ...(options.page ? { page: options.page } : {}),
        ...(options.timeRange ? { tbs: TBS[options.timeRange] } : {}),
      },
      signal: options.signal,
    });
    const results: SearchResultItem[] = [];
    for (const item of readArray(raw, LIST_KEY[type])) {
      const url = readString(item, "link");
      if (!url) {
        continue;
      }
      results.push({
        title: readString(item, "title") ?? "",
        url,
        snippet: readString(item, "snippet") ?? "",
        position: 0,
        source: readString(item, "source") ?? readString(item, "domain"),
        publishedAt: readString(item, "date"),
        imageUrl: readString(item, "imageUrl"),
      });
    }
    const credits = readNumber(raw, "credits");
    return this.finish({
      query: options.query,
      type,
      raw,
      includeRaw: options.includeRaw,
      results: options.num ? results.slice(0, options.num) : results,
      costUnits: credits,
      costUnit: credits !== undefined ? "credits" : undefined,
    });
  }
}
