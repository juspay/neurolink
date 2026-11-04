/**
 * Brave Search API — GET {baseUrl}/web/search and /news/search, header
 * `X-Subscription-Token`. No image search. `region` → `country`, `num` →
 * `count` (max 20 web, 50 news), `page` → `offset` (page ≤ 10), `timeRange`
 * → `freshness`. `language` → `search_lang`, a closed list: sent as listed,
 * through `SEARCH_LANG_ALIASES`, or as its base language when that is listed
 * (`en-us` → `en`); anything else is rejected with UNSUPPORTED, as is a news
 * `region` outside `NEWS_COUNTRIES`.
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
  readObject,
  readString,
  stripTags,
} from "../baseSearchProvider.js";

const FRESHNESS = { day: "pd", week: "pw", month: "pm", year: "py" };

/** Brave's documented `search_lang` values. */
const SEARCH_LANGS: ReadonlySet<string> = new Set([
  "ar",
  "eu",
  "bn",
  "bg",
  "ca",
  "zh-hans",
  "zh-hant",
  "hr",
  "cs",
  "da",
  "nl",
  "en",
  "en-gb",
  "et",
  "fi",
  "fr",
  "gl",
  "de",
  "el",
  "gu",
  "he",
  "hi",
  "hu",
  "is",
  "it",
  "ja",
  "jp",
  "kn",
  "ko",
  "lv",
  "lt",
  "ms",
  "ml",
  "mr",
  "nb",
  "pl",
  "pt-br",
  "pt-pt",
  "pa",
  "ro",
  "ru",
  "sr",
  "sk",
  "sl",
  "es",
  "sv",
  "ta",
  "te",
  "th",
  "tr",
  "uk",
  "vi",
]);

/** Brave's documented `country` values for news search. */
const NEWS_COUNTRIES: ReadonlySet<string> = new Set([
  "AR",
  "AU",
  "AT",
  "BE",
  "BR",
  "CA",
  "CL",
  "DK",
  "FI",
  "FR",
  "DE",
  "GR",
  "HK",
  "IN",
  "ID",
  "IT",
  "JP",
  "KR",
  "MY",
  "MX",
  "NL",
  "NZ",
  "NO",
  "CN",
  "PL",
  "PT",
  "PH",
  "RU",
  "SA",
  "ZA",
  "ES",
  "SE",
  "CH",
  "TW",
  "TR",
  "GB",
  "US",
]);

/** Common codes Brave spells differently. */
const SEARCH_LANG_ALIASES: Readonly<Record<string, string>> = {
  zh: "zh-hans",
  "zh-cn": "zh-hans",
  "zh-sg": "zh-hans",
  "zh-tw": "zh-hant",
  "zh-hk": "zh-hant",
  pt: "pt-br",
  no: "nb",
};

function braveSearchLang(language: string): string | undefined {
  const code = language.toLowerCase();
  if (SEARCH_LANGS.has(code)) {
    return code;
  }
  const alias = SEARCH_LANG_ALIASES[code];
  if (alias) {
    return alias;
  }
  // A base language widens the request; an alias of it would pick another
  // region's variant (`pt-ao` is not `pt-br`), so that is left unsupported.
  const base = code.split("-")[0];
  return SEARCH_LANGS.has(base) ? base : undefined;
}

export class BraveSearchProvider extends BaseSearchProvider {
  readonly name = "brave";
  readonly supportedTypes: readonly SearchType[] = ["web", "news"];

  constructor(options: SearchProviderOptions = {}) {
    super(
      options,
      "BRAVE_SEARCH_API_KEY",
      "https://api.search.brave.com/res/v1",
    );
  }

  maxResults(type: SearchType): number {
    return type === "news" ? 50 : 20;
  }

  async search(options: SearchQueryOptions): Promise<SearchResponse> {
    const type = this.validateQuery(options);
    let searchLang: string | undefined;
    if (options.language) {
      searchLang = braveSearchLang(options.language);
      if (!searchLang) {
        this.unsupported(
          `has no search_lang value for language "${options.language}"`,
        );
      }
    }
    const country = options.region?.toUpperCase();
    if (type === "news" && country && !NEWS_COUNTRIES.has(country)) {
      this.unsupported(`has no news results for region "${options.region}"`);
    }
    if (options.page !== undefined && options.page > 10) {
      this.unsupported("page must be at most 10 (Brave offset max is 9)");
    }
    const key = this.requireKey();
    const raw = await this.requestJson({
      apiKey: key,
      method: "GET",
      path: type === "news" ? "/news/search" : "/web/search",
      headers: { "X-Subscription-Token": key },
      query: {
        q: options.query,
        country,
        search_lang: searchLang,
        count: options.num,
        offset: options.page && options.page > 1 ? options.page - 1 : undefined,
        freshness: options.timeRange ? FRESHNESS[options.timeRange] : undefined,
      },
      signal: options.signal,
    });
    const list =
      type === "news"
        ? readArray(raw, "results")
        : readArray(readObject(raw, "web"), "results");
    const results: SearchResultItem[] = [];
    for (const item of list) {
      const url = readString(item, "url");
      if (!url) {
        continue;
      }
      results.push({
        title: stripTags(readString(item, "title") ?? ""),
        url,
        snippet: stripTags(readString(item, "description") ?? ""),
        position: 0,
        source:
          readString(readObject(item, "profile"), "name") ??
          readString(readObject(item, "meta_url"), "hostname"),
        publishedAt: readString(item, "page_age") ?? readString(item, "age"),
        imageUrl: readString(readObject(item, "thumbnail"), "src"),
      });
    }
    return this.finish({
      query: options.query,
      type,
      raw,
      includeRaw: options.includeRaw,
      results,
      costUnits: 1,
      costUnit: "requests",
    });
  }
}
