/**
 * Exa (api.exa.ai) — POST /search and POST /findSimilar, header `x-api-key`.
 * Mapping: `type: "news"` → `category`, `region` → `userLocation`,
 * `timeRange` → `startPublishedDate`, `num` → `numResults` (max 100);
 * snippets come from `contents.highlights`. Image search, `language` and
 * `page > 1` are rejected with UNSUPPORTED.
 */

import type {
  SearchFindSimilarOptions,
  SearchProviderOptions,
  SearchQueryOptions,
  SearchResponse,
  SearchResultItem,
  SearchTimeRange,
  SearchType,
} from "../../types/index.js";
import {
  BaseSearchProvider,
  readArray,
  readNumber,
  readObject,
  readString,
} from "../baseSearchProvider.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const RANGE_MS: Record<SearchTimeRange, number> = {
  day: DAY_MS,
  week: 7 * DAY_MS,
  month: 31 * DAY_MS,
  year: 365 * DAY_MS,
};
const CONTENTS = { highlights: { maxCharacters: 400 } };

export class ExaSearchProvider extends BaseSearchProvider {
  readonly name = "exa";
  readonly supportedTypes: readonly SearchType[] = ["web", "news"];
  override readonly supportsFindSimilar = true;

  constructor(options: SearchProviderOptions = {}) {
    super(options, "EXA_API_KEY", "https://api.exa.ai");
  }

  maxResults(): number {
    return 100;
  }

  async search(options: SearchQueryOptions): Promise<SearchResponse> {
    const type = this.validateQuery(options);
    if (options.language) {
      this.unsupported("has no language parameter; omit language");
    }
    this.noPaging(options.page, "search (no offset parameter)");
    const key = this.requireKey();
    const raw = await this.requestJson({
      apiKey: key,
      method: "POST",
      path: "/search",
      headers: { "x-api-key": key },
      body: {
        query: options.query,
        type: "auto",
        ...(options.num ? { numResults: options.num } : {}),
        ...(type === "news" ? { category: "news" } : {}),
        ...(options.region
          ? { userLocation: options.region.toUpperCase() }
          : {}),
        ...(options.timeRange
          ? {
              startPublishedDate: new Date(
                Date.now() - RANGE_MS[options.timeRange],
              ).toISOString(),
            }
          : {}),
        contents: CONTENTS,
      },
      signal: options.signal,
    });
    return this.normalize(raw, options.query, type, options.includeRaw);
  }

  override async findSimilar(
    options: SearchFindSimilarOptions,
  ): Promise<SearchResponse> {
    this.validateUrl(options.url);
    this.validatePositiveInt(options.num, "num");
    this.maxNum(options.num, this.maxResults());
    const key = this.requireKey();
    const raw = await this.requestJson({
      apiKey: key,
      method: "POST",
      path: "/findSimilar",
      headers: { "x-api-key": key },
      body: {
        url: options.url,
        ...(options.num ? { numResults: options.num } : {}),
        contents: CONTENTS,
      },
      signal: options.signal,
    });
    return this.normalize(raw, options.url, "web", options.includeRaw);
  }

  private normalize(
    raw: unknown,
    query: string,
    type: SearchType,
    includeRaw: boolean | undefined,
  ): SearchResponse {
    const results: SearchResultItem[] = [];
    for (const item of readArray(raw, "results")) {
      const url = readString(item, "url");
      if (!url) {
        continue;
      }
      const highlight = readArray(item, "highlights").find(
        (h): h is string => typeof h === "string",
      );
      let source: string | undefined;
      try {
        source = new URL(url).hostname;
      } catch {
        source = undefined;
      }
      results.push({
        title: readString(item, "title") ?? "",
        url,
        snippet:
          highlight ??
          readString(item, "summary") ??
          (readString(item, "text") ?? "").slice(0, 400),
        position: 0,
        source,
        publishedAt: readString(item, "publishedDate"),
        imageUrl: readString(item, "image"),
      });
    }
    const cost = readNumber(readObject(raw, "costDollars"), "total");
    return this.finish({
      query,
      type,
      raw,
      includeRaw,
      results,
      costUnits: cost,
      costUnit: cost !== undefined ? "usd" : undefined,
    });
  }
}
