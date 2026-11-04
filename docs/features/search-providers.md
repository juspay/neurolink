# Search providers

NeuroLink ships opt-in clients for five web search APIs — **Serper**,
**SerpApi**, **Exa**, **Brave Search** and **Tavily** — behind one normalized
query and result shape, plus two tools built on them: `webSearch` and, when a
provider that supports it is reachable, `findSimilar`.

Nothing here is on by default. The tools are not part of the built-in tool
set, so existing callers make no new network calls. You build the tools and
register them yourself. The existing `websearchGrounding` tool (Vertex AI
grounding) is unrelated and unchanged.

## Quick start

```typescript
import { NeuroLink, createSearchTools } from "@juspay/neurolink";

const neurolink = new NeuroLink();
neurolink.registerTools(
  createSearchTools({
    provider: "serper", // optional: defaults to the first provider with a key
    fallback: ["brave", "exa"], // exa is what makes findSimilar available
    timeoutMs: 15_000,
  }),
);

const result = await neurolink.generate({
  input: { text: "What changed in the latest Node.js release?" },
});
```

`defaultRegion` and `defaultLanguage` are unset by default, so a search is not
tied to any country or language unless you or the model ask for one.

The tools can also be called directly, with no model involved:

```typescript
const tools = createSearchTools({
  providers: { tavily: { apiKey: "tvly-…" } },
});
const out = await tools.webSearch.execute({
  query: "solar eclipse",
  type: "news",
});
if (out.success) {
  for (const r of out.results) console.log(r.position, r.title, r.url);
} else {
  console.error(out.code, out.error);
}
```

## Providers

| Name      | Key env var            | Types             | `findSimilar` | Default base URL                      |
| --------- | ---------------------- | ----------------- | ------------- | ------------------------------------- |
| `serper`  | `SERPER_API_KEY`       | web, news, images | no            | `https://google.serper.dev`           |
| `serpapi` | `SERPAPI_API_KEY`      | web, news, images | no            | `https://serpapi.com`                 |
| `brave`   | `BRAVE_SEARCH_API_KEY` | web, news         | no            | `https://api.search.brave.com/res/v1` |
| `tavily`  | `TAVILY_API_KEY`       | web, news, images | no            | `https://api.tavily.com`              |
| `exa`     | `EXA_API_KEY`          | web, news         | yes           | `https://api.exa.ai`                  |

Each provider accepts `{ apiKey?, baseUrl?, timeoutMs?, maxRetries?, retryDelayMs?, retryPostOn5xx?, maxResponseBytes?, maxRawBytes? }`.
`apiKey` falls back to the env var, read at call time; a blank `apiKey` counts
as absent. `baseUrl` points the provider at a proxy, a regional host or a test
server; the provider's route is appended to its path, and a query string on it
is kept.

`baseUrl` must be an `https://` URL, so the API key is never sent in clear
text. Plain `http://` is accepted only for the loopback hosts `localhost`,
`127.0.0.1` and `[::1]` (a local proxy or a test server). Any other value is
refused before a request is made, with a `NOT_CONFIGURED` error; the tools
record it in `attempts` and move on to the next provider.

With no `provider` named, the tools use the first provider that has a key,
looking first at the names in `providers` (in the order you wrote them), then
at `serper`, `serpapi`, `brave`, `tavily`, `exa`.

## Query and result shape

```typescript
type SearchQueryOptions = {
  query: string;
  type?: "web" | "news" | "images"; // default "web"
  region?: string; // ISO 3166-1 alpha-2, e.g. "us" or "de"
  language?: string; // ISO 639-1, e.g. "en" or "pt-br"
  num?: number;
  page?: number; // 1-based
  timeRange?: "day" | "week" | "month" | "year";
  includeRaw?: boolean; // attach the vendor body as `raw` (up to maxRawBytes)
  signal?: AbortSignal;
};

type SearchResultItem = {
  title: string;
  url: string;
  snippet: string;
  position: number; // 1-based rank within this response
  source?: string;
  publishedAt?: string;
  imageUrl?: string;
};

type SearchResponse = {
  provider: string;
  query: string;
  type: "web" | "news" | "images";
  results: SearchResultItem[];
  raw?: unknown;
  costUnits?: number;
  costUnit?: "credits" | "usd" | "searches" | "requests";
};
```

`costUnits` uses each vendor's own accounting. Serper and Tavily report
credits, Exa reports US dollars (`costDollars.total`), and SerpApi and Brave
count one search or request per call.

For image searches, `imageUrl` is the image itself and `url` is the page the
image is on. Tavily reports no page for an image, so there `url` and
`imageUrl` are the same.

## Parameter mapping

A parameter a provider cannot honour is **rejected** with an `UNSUPPORTED`
error, never silently dropped. With fallbacks configured, the tool moves on
to the next provider.

| Field       | Serper                      | SerpApi                                                                   | Brave                                   | Tavily                                                          | Exa                                  |
| ----------- | --------------------------- | ------------------------------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------- | ------------------------------------ |
| `region`    | `gl`                        | `gl`                                                                      | `country` (upper-case)                  | `country` from Tavily's list (`us` → `united states`), web only | `userLocation` (upper-case)          |
| `language`  | `hl`                        | `hl`                                                                      | `search_lang` (Brave's list)            | `language`                                                      | **unsupported**                      |
| `num`       | `num` (≤ 100)               | `num` on web; trimmed client-side on news and images (≤ 100)              | `count` (≤ 20 web, ≤ 50 news)           | `max_results` (≤ 20)                                            | `numResults` (≤ 100)                 |
| `page`      | `page`                      | web `start` (`num` ≤ 10); images `ijn` (page ≤ 100); news **unsupported** | `offset = page - 1` (page ≤ 10)         | **unsupported**                                                 | **unsupported**                      |
| `timeRange` | `tbs=qdr:d/w/m/y`           | web and images `tbs=qdr:*`; news `when:1d/7d/30d/1y` appended to `q`      | `freshness=pd/pw/pm/py`                 | `time_range`                                                    | `startPublishedDate`                 |
| `type`      | `/search` `/news` `/images` | `engine=google` / `google_news` / `google_images`                         | `/web/search` `/news/search`; no images | `topic` general / news; images from `include_images`            | news → `category: "news"`; no images |

Other limits that are rejected up front:

- **Tavily** applies `country` only when the topic is `general`, so a `region` on a news search is rejected. Its `country` is a closed list of country names; a region that is not on it is rejected.
- **Brave** takes `search_lang` from a closed list that is not plain ISO 639-1. A listed code is sent as-is, a few common codes are translated (`pt` → `pt-br`, `zh-cn` → `zh-hans`, `zh-tw` → `zh-hant`, `no` → `nb`), an unknown region suffix is dropped when the base language is listed (`en-us` → `en`), and anything else is rejected, including a regional variant whose base is not listed (`pt-ao`). On a news search, a `region` outside Brave's news country list is rejected.
- **SerpApi** offsets web pages by `num`, and Google may return 10 results whatever `num` asks for, so `page` above 1 is rejected when `num` is above 10. News clusters are flattened: the highlighted article and each story become results, one per URL.
- **Exa** has no language parameter and no pagination.

`num` above a provider's maximum is rejected by `provider.search()`. The tools
clamp it instead (`provider.maxResults(type)`), so a model asking for 50
results from a provider that allows 20 gets 20 rather than an error.

## Tools

`createSearchTools(config)` returns `{ webSearch }`, plus `findSimilar` when it
can work (see below). Each entry has the `tool()` shape (`description`,
`inputSchema`, `execute`) plus a `name`, so the map can go straight to
`registerTools` or into `generate({ tools })`.

```typescript
type SearchToolsConfig = {
  provider?: string;
  providers?: { [name: string]: SearchProviderOptions };
  fallback?: string[];
  defaultRegion?: string;
  defaultLanguage?: string;
  timeoutMs?: number;
  includeRaw?: boolean;
};
```

- **`webSearch({ query, type?, region?, language?, num?, page?, timeRange? })`**
  returns a `SearchResponse` plus `success: true` and `attempts`. `region`
  must be a two-letter ISO 3166-1 alpha-2 code and `language` an ISO 639-1
  code with an optional region suffix (`en`, `pt-br`); both are trimmed and
  lower-cased. Anything else is rejected by the tool's schema as
  `INVALID_INPUT`, with a message naming the field, before any provider is
  tried.
- **`findSimilar({ url, num? })`** returns pages similar to `url`. Today only
  `exa` supports it (Exa marks its `/findSimilar` endpoint deprecated but
  still serves it). The tool is in the map only when it is reachable: the
  provider you named or one of its fallbacks supports it, or, with no provider
  named, a provider that supports it has a key when `createSearchTools` runs.
  Otherwise the key is absent, so a model is never offered a tool that cannot
  work. A provider in the chain that does not support it is recorded in
  `attempts` as `UNSUPPORTED` and the next one is tried.

The tools **never throw**. A failure returns:

```typescript
{ success: false, error: string, code?: SearchErrorCode, attempts: SearchAttempt[] }
```

`code` is one of `NOT_CONFIGURED`, `UNKNOWN_PROVIDER`, `UNSUPPORTED`,
`INVALID_INPUT`, `RATE_LIMITED`, `HTTP_ERROR`, `TIMEOUT`, `NETWORK`,
`BAD_RESPONSE` or `ABORTED`. `attempts` lists every provider tried, in order.
When several providers fail, `code` is that of the first request that was
actually sent (a rate limit, an HTTP error, a timeout), not of a later
fallback that had no key. An `INVALID_INPUT` failure stops the chain, because
the next provider would reject the same input. A value that is well-formed but
not accepted by one vendor (a language Brave does not list, a country Tavily
does not list) is `UNSUPPORTED` instead, and the chain continues.
`NOT_CONFIGURED` covers both a missing key and a refused `baseUrl`.

The tools honour the abort signal a tool call carries
(`options.abortSignal`, which NeuroLink passes when a `generate()` is
cancelled or a per-tool timeout fires): the request in flight is cancelled,
no fallback is tried, and the result is `ABORTED`.

## Reliability

- Each request is bounded by `timeoutMs` (default 15 s). A timeout aborts the
  underlying fetch and is reported as `TIMEOUT`. It is not retried.
- HTTP 429 is retried once by default (`maxRetries`), after
  `retryDelayMs × 2^attempt`, or after `Retry-After` when the vendor sends it
  (delay seconds or an HTTP-date, capped at 10 s). HTTP 5xx is retried the same way for `GET` requests
  (SerpApi, Brave). A `POST` (Serper, Exa, Tavily) is not retried on 5xx,
  because the failed call may already have been billed; set
  `retryPostOn5xx: true` on a provider to retry it anyway.
- Redirects are never followed, since the key (a header, or SerpApi's query
  string) could reach another origin. A 3xx answer is an `HTTP_ERROR`, reported
  from its status without waiting for a body; set `baseUrl` to the final
  endpoint.
- A response body is read up to `maxResponseBytes` (default 4 MiB); a larger
  one is a `BAD_RESPONSE`. With `includeRaw`, a body larger than `maxRawBytes`
  (default 256 KiB, counted in bytes received) is not attached: `raw` is then
  `{ omitted: true, bytes, maxRawBytes }` and the normalized results are
  unaffected.
- Error messages never contain the API key, in HTTP, transport and vendor
  error text alike. SerpApi takes its key in the query string, so any echo of
  it, raw, percent-encoded or form-encoded, is redacted.
- Requests honour `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` like NeuroLink's
  other outbound calls. When a proxy is configured for the vendor's host the
  request goes through it or fails; it is not retried over a direct
  connection. A loopback `baseUrl` is always reached directly, whatever the
  proxy variables say, so the key stays on this host.
- With `provider.search({ signal })`, an abort rejects with the signal's
  reason, as `fetch` does.

## Programmatic use

```typescript
import {
  createSearchProvider,
  SearchProviderRegistry,
} from "@juspay/neurolink";

const serper = await createSearchProvider("serper", { apiKey: "…" });
const images = await serper.search({
  query: "sourdough bread",
  type: "images",
  num: 10,
});

// SerpApi also exposes any of its engines, unnormalized:
const serpapi = await createSearchProvider("serpapi");
const trends = await serpapi.rawEngine("google_trends", {
  q: "coffee",
  geo: "US",
});

// Register your own provider, or replace a built-in by registering under its
// name. The factory should lazy-load its module.
SearchProviderRegistry.register(
  "my-search",
  async (options) => (await import("./mySearch.js")).create(options),
  { envVar: "MY_SEARCH_API_KEY" },
);
```

A custom provider implements the `SearchProvider` contract: `name`,
`supportedTypes`, `supportsFindSimilar`, `isConfigured()`, `search()` and,
optionally, `findSimilar()` and `maxResults(type)`. Throw a
`SearchProviderError` with a code so the tools can classify the failure.

`createSearchProvider("serpapi")` is typed to return a provider with
`rawEngine`. If you replace `serpapi` with a provider that has none, that call
rejects with `UNSUPPORTED`; `SearchProviderRegistry.create("serpapi")` still
returns it.

## Testing

`pnpm run test:search-providers` runs two suites:

- `test/continuous-test-suite-search-providers.ts` is offline. It points every
  provider at an in-process server that answers in each vendor's documented
  response shape, then checks the outgoing requests.
- `test/continuous-test-suite-search-providers-live.ts` runs one real query
  per vendor whose key is set, and skips the rest.
