/**
 * Tavily — POST {baseUrl}/search, header `Authorization: Bearer <key>`.
 * `type` → `topic` (general / news; images via `include_images`), `num` →
 * `max_results` (max 20), `timeRange` → `time_range`. `region` → `country`,
 * a closed list of lower-case English names valid only for general search;
 * a region on news, an unlisted country and `page > 1` are rejected.
 * `usage.credits` is the cost.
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
  readObject,
  readString,
} from "../baseSearchProvider.js";

/**
 * ISO 3166-1 alpha-2 → the name Tavily's `country` enum uses. A code missing
 * here is rejected, not guessed. Tavily lists a single `congo`, mapped from
 * `cg`; `cd` is omitted as ambiguous.
 */
const TAVILY_COUNTRY: Readonly<Record<string, string>> = {
  af: "afghanistan",
  al: "albania",
  dz: "algeria",
  ad: "andorra",
  ao: "angola",
  ar: "argentina",
  am: "armenia",
  au: "australia",
  at: "austria",
  az: "azerbaijan",
  bs: "bahamas",
  bh: "bahrain",
  bd: "bangladesh",
  bb: "barbados",
  by: "belarus",
  be: "belgium",
  bz: "belize",
  bj: "benin",
  bt: "bhutan",
  bo: "bolivia",
  ba: "bosnia and herzegovina",
  bw: "botswana",
  br: "brazil",
  bn: "brunei",
  bg: "bulgaria",
  bf: "burkina faso",
  bi: "burundi",
  kh: "cambodia",
  cm: "cameroon",
  ca: "canada",
  cv: "cape verde",
  cf: "central african republic",
  td: "chad",
  cl: "chile",
  cn: "china",
  co: "colombia",
  km: "comoros",
  cg: "congo",
  cr: "costa rica",
  hr: "croatia",
  cu: "cuba",
  cy: "cyprus",
  cz: "czech republic",
  dk: "denmark",
  dj: "djibouti",
  do: "dominican republic",
  ec: "ecuador",
  eg: "egypt",
  sv: "el salvador",
  gq: "equatorial guinea",
  er: "eritrea",
  ee: "estonia",
  et: "ethiopia",
  fj: "fiji",
  fi: "finland",
  fr: "france",
  ga: "gabon",
  gm: "gambia",
  ge: "georgia",
  de: "germany",
  gh: "ghana",
  gr: "greece",
  gt: "guatemala",
  gn: "guinea",
  ht: "haiti",
  hn: "honduras",
  hu: "hungary",
  is: "iceland",
  in: "india",
  id: "indonesia",
  ir: "iran",
  iq: "iraq",
  ie: "ireland",
  il: "israel",
  it: "italy",
  jm: "jamaica",
  jp: "japan",
  jo: "jordan",
  kz: "kazakhstan",
  ke: "kenya",
  kw: "kuwait",
  kg: "kyrgyzstan",
  lv: "latvia",
  lb: "lebanon",
  ls: "lesotho",
  lr: "liberia",
  ly: "libya",
  li: "liechtenstein",
  lt: "lithuania",
  lu: "luxembourg",
  mg: "madagascar",
  mw: "malawi",
  my: "malaysia",
  mv: "maldives",
  ml: "mali",
  mt: "malta",
  mr: "mauritania",
  mu: "mauritius",
  mx: "mexico",
  md: "moldova",
  mc: "monaco",
  mn: "mongolia",
  me: "montenegro",
  ma: "morocco",
  mz: "mozambique",
  mm: "myanmar",
  na: "namibia",
  np: "nepal",
  nl: "netherlands",
  nz: "new zealand",
  ni: "nicaragua",
  ne: "niger",
  ng: "nigeria",
  kp: "north korea",
  mk: "north macedonia",
  no: "norway",
  om: "oman",
  pk: "pakistan",
  pa: "panama",
  pg: "papua new guinea",
  py: "paraguay",
  pe: "peru",
  ph: "philippines",
  pl: "poland",
  pt: "portugal",
  qa: "qatar",
  ro: "romania",
  ru: "russia",
  rw: "rwanda",
  sa: "saudi arabia",
  sn: "senegal",
  rs: "serbia",
  sg: "singapore",
  sk: "slovakia",
  si: "slovenia",
  so: "somalia",
  za: "south africa",
  kr: "south korea",
  ss: "south sudan",
  es: "spain",
  lk: "sri lanka",
  sd: "sudan",
  se: "sweden",
  ch: "switzerland",
  sy: "syria",
  tw: "taiwan",
  tj: "tajikistan",
  tz: "tanzania",
  th: "thailand",
  tg: "togo",
  tt: "trinidad and tobago",
  tn: "tunisia",
  tr: "turkey",
  tm: "turkmenistan",
  ug: "uganda",
  ua: "ukraine",
  ae: "united arab emirates",
  gb: "united kingdom",
  us: "united states",
  uy: "uruguay",
  uz: "uzbekistan",
  ve: "venezuela",
  vn: "vietnam",
  ye: "yemen",
  zm: "zambia",
  zw: "zimbabwe",
};

function countryName(code: string): string | undefined {
  const key = code.toLowerCase();
  return Object.hasOwn(TAVILY_COUNTRY, key) ? TAVILY_COUNTRY[key] : undefined;
}

export class TavilySearchProvider extends BaseSearchProvider {
  readonly name = "tavily";
  readonly supportedTypes: readonly SearchType[] = ["web", "news", "images"];

  constructor(options: SearchProviderOptions = {}) {
    super(options, "TAVILY_API_KEY", "https://api.tavily.com");
  }

  maxResults(): number {
    return 20;
  }

  async search(options: SearchQueryOptions): Promise<SearchResponse> {
    const type = this.validateQuery(options);
    this.noPaging(options.page, "search");
    let country: string | undefined;
    if (options.region) {
      if (type === "news") {
        this.unsupported(
          "supports region (country) only for web search, not news",
        );
      }
      country = countryName(options.region);
      if (!country) {
        this.unsupported(
          `has no country for region "${options.region}" (not in Tavily's country list)`,
        );
      }
    }
    const key = this.requireKey();
    const raw = await this.requestJson({
      apiKey: key,
      method: "POST",
      path: "/search",
      headers: { Authorization: `Bearer ${key}` },
      body: {
        query: options.query,
        topic: type === "news" ? "news" : "general",
        include_usage: true,
        ...(options.num ? { max_results: options.num } : {}),
        ...(options.timeRange ? { time_range: options.timeRange } : {}),
        ...(options.language
          ? { language: options.language.toLowerCase() }
          : {}),
        ...(country ? { country } : {}),
        ...(type === "images" ? { include_images: true } : {}),
      },
      signal: options.signal,
    });

    const results: SearchResultItem[] = [];
    if (type === "images") {
      for (const image of readArray(raw, "images")) {
        const url =
          typeof image === "string" ? image : readString(image, "url");
        if (url) {
          const description =
            typeof image === "string"
              ? ""
              : (readString(image, "description") ?? "");
          results.push({
            title: description,
            url,
            snippet: description,
            position: 0,
            imageUrl: url,
          });
        }
      }
    } else {
      for (const item of readArray(raw, "results")) {
        const url = readString(item, "url");
        if (!url) {
          continue;
        }
        let source: string | undefined;
        try {
          source = new URL(url).hostname;
        } catch {
          source = undefined;
        }
        results.push({
          title: readString(item, "title") ?? "",
          url,
          snippet: readString(item, "content") ?? "",
          position: 0,
          source,
          publishedAt: readString(item, "published_date"),
        });
      }
    }
    const credits = readNumber(readObject(raw, "usage"), "credits");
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
