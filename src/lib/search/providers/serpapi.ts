/**
 * SerpApi (serpapi.com) — GET {baseUrl}/search.json?engine=…&api_key=….
 * Engines: web → google, news → google_news, images → google_images.
 * google pages are offset by `num`, so `page > 1` needs `num` ≤ 10: Google may
 * return 10 results whatever `num` asks for. google_news has no `num`, `start`
 * or `tbs`: `num` trims the list, `page > 1` is rejected and `timeRange` becomes
 * a `when:` operator in `q`. google_images returns batches of 100: `num` trims
 * the list and `page` (at most 100) maps to `ijn`.
 * `rawEngine(engine, params)` reaches any other engine unnormalized.
 */

import type {
  SearchProviderOptions,
  SearchQueryOptions,
  SearchResponse,
  SearchResultItem,
  SearchSerpApiParams,
  SearchSerpApiProvider,
  SearchType,
} from "../../types/index.js";
import {
  BaseSearchProvider,
  readArray,
  readObject,
  readString,
  shortErrorText,
} from "../baseSearchProvider.js";
import { SearchProviderError } from "../searchErrors.js";

const TBS = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };
const WHEN = { day: "1d", week: "7d", month: "30d", year: "1y" };
const ENGINE: Record<SearchType, string> = {
  web: "google",
  news: "google_news",
  images: "google_images",
};
/** The page size `start` can rely on: Google may ignore a larger `num`. */
const WEB_PAGE_SIZE = 10;
/** google_images accepts `ijn` 0 through 99. */
const MAX_IMAGE_PAGE = 100;
/** SerpApi reports "no results" as an error string on an otherwise-200 body. */
const NO_RESULTS = /hasn't returned any results/i;

export class SerpApiSearchProvider
  extends BaseSearchProvider
  implements SearchSerpApiProvider
{
  readonly name = "serpapi";
  readonly supportedTypes: readonly SearchType[] = ["web", "news", "images"];

  constructor(options: SearchProviderOptions = {}) {
    super(options, "SERPAPI_API_KEY", "https://serpapi.com");
  }

  async rawEngine(
    engine: string,
    params: SearchSerpApiParams = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<unknown> {
    if (typeof engine !== "string" || !/^[a-z0-9_]+$/i.test(engine)) {
      throw new SearchProviderError(
        "INVALID_INPUT",
        "engine must be a SerpApi engine name such as google_trends",
        { provider: this.name },
      );
    }
    return this.engineRequest(
      engine,
      params,
      this.requireKey(),
      options.signal,
    );
  }

  private engineRequest(
    engine: string,
    params: SearchSerpApiParams,
    key: string,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    return this.requestJson({
      method: "GET",
      path: "/search.json",
      apiKey: key,
      query: { ...params, engine, api_key: key },
      signal,
    });
  }

  maxResults(): number {
    return 100;
  }

  async search(options: SearchQueryOptions): Promise<SearchResponse> {
    const type = this.validateQuery(options);
    const params: SearchSerpApiParams = {
      q: options.query,
      gl: options.region?.toLowerCase(),
      hl: options.language?.toLowerCase(),
    };
    if (type === "web") {
      params.num = options.num;
      if (options.page && options.page > 1) {
        const pageSize = options.num ?? WEB_PAGE_SIZE;
        if (pageSize > WEB_PAGE_SIZE) {
          // A short page would leave a gap before the next page's offset.
          this.unsupported(
            `page > 1 needs num at most ${WEB_PAGE_SIZE} for web, got ${pageSize}`,
          );
        }
        params.start = (options.page - 1) * pageSize;
      }
      params.tbs = options.timeRange ? TBS[options.timeRange] : undefined;
    } else if (type === "news") {
      this.noPaging(options.page, "news (google_news has no offset parameter)");
      if (options.timeRange) {
        params.q = `${options.query} when:${WHEN[options.timeRange]}`;
      }
    } else {
      if (options.page && options.page > MAX_IMAGE_PAGE) {
        this.unsupported(`page must be at most ${MAX_IMAGE_PAGE} for images`);
      }
      if (options.page && options.page > 1) {
        params.ijn = options.page - 1;
      }
      params.tbs = options.timeRange ? TBS[options.timeRange] : undefined;
    }

    const key = this.requireKey();
    const raw = await this.engineRequest(
      ENGINE[type],
      params,
      key,
      options.signal,
    );
    const vendorError = readString(raw, "error");
    if (vendorError && !NO_RESULTS.test(vendorError)) {
      throw new SearchProviderError(
        "BAD_RESPONSE",
        shortErrorText(this.redact(vendorError, key)),
        { provider: this.name },
      );
    }

    const results =
      type === "web"
        ? this.organic(raw)
        : type === "news"
          ? this.news(raw)
          : this.images(raw);
    return this.finish({
      query: options.query,
      type,
      raw,
      includeRaw: options.includeRaw,
      results: options.num ? results.slice(0, options.num) : results,
      costUnits: 1,
      costUnit: "searches",
    });
  }

  private organic(raw: unknown): SearchResultItem[] {
    const results: SearchResultItem[] = [];
    for (const item of readArray(raw, "organic_results")) {
      const url = readString(item, "link");
      if (url) {
        results.push({
          title: readString(item, "title") ?? "",
          url,
          snippet: readString(item, "snippet") ?? "",
          position: 0,
          source: readString(item, "source"),
          publishedAt: readString(item, "date"),
          imageUrl: readString(item, "thumbnail"),
        });
      }
    }
    return results;
  }

  private news(raw: unknown): SearchResultItem[] {
    const results: SearchResultItem[] = [];
    const seen = new Set<string>();
    for (const item of readArray(raw, "news_results")) {
      // An article, or a cluster: a `highlight` article and/or `stories`.
      const entries = [
        item,
        readObject(item, "highlight"),
        ...readArray(item, "stories"),
      ];
      for (const entry of entries) {
        const url = readString(entry, "link");
        if (!url || seen.has(url)) {
          continue;
        }
        seen.add(url);
        const source = readObject(entry, "source");
        results.push({
          title: readString(entry, "title") ?? "",
          url,
          snippet: readString(entry, "snippet") ?? "",
          position: 0,
          source: readString(source, "name") ?? readString(entry, "source"),
          publishedAt:
            readString(entry, "iso_date") ?? readString(entry, "date"),
          imageUrl: readString(entry, "thumbnail"),
        });
      }
    }
    return results;
  }

  private images(raw: unknown): SearchResultItem[] {
    const results: SearchResultItem[] = [];
    for (const item of readArray(raw, "images_results")) {
      const url = readString(item, "link") ?? readString(item, "original");
      if (url) {
        results.push({
          title: readString(item, "title") ?? "",
          url,
          snippet: readString(item, "snippet") ?? "",
          position: 0,
          source: readString(item, "source"),
          imageUrl:
            readString(item, "original") ?? readString(item, "thumbnail"),
        });
      }
    }
    return results;
  }
}
