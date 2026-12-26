---
title: "Web Toolkit"
description: Opt-in webFetch, webMap, webCrawl and webExtract tools with pluggable fetcher backends (built-in, Firecrawl, Crawl4AI, Jina)
keywords:
  [
    web,
    fetch,
    crawl,
    sitemap,
    scrape,
    extract,
    markdown,
    tools,
    firecrawl,
    crawl4ai,
    jina,
  ]
---

# Web Toolkit

> **Status**: New | **Availability**: SDK only (Node)

`createWebTools()` returns four tools for reading the web. They are **opt-in**:
nothing is added to the default tool set, so an application that never calls
`createWebTools()` makes no new network requests.

```typescript
import { NeuroLink, createWebTools } from "@juspay/neurolink";

const neurolink = new NeuroLink();
neurolink.registerTools(
  createWebTools({
    neurolink, // needed only by webExtract
    extract: { provider: "openai", model: "gpt-4o-mini" },
    fallback: ["jina"],
  }),
);

const result = await neurolink.generate({
  input: { text: "Summarise https://example.com/pricing" },
});
```

Each tool's `execute(args, context?)` can also be called directly. Tools never
throw: a failure comes back as `{ success: false, error, code?, url?, attempts? }`.
`code` is `"URL_REFUSED"` when the SSRF guard refused the URL or a redirect, and
`"ROBOTS_BLOCKED"` when robots.txt did.
When `context.abortSignal` is set (NeuroLink passes the turn's signal),
aborting it cancels the tool's in-flight requests and the tool returns a
failure.

## Tools

| Tool         | Arguments                                                                                 | Returns                                                                                                                                                         |
| ------------ | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webFetch`   | `url`, `format?` (`markdown` \| `html` \| `text`), `maxChars?`                            | `url`, `finalUrl`, `status`, `contentType`, `title`, `description`, the requested format, up to 200 `links[{url,text}]`, `metadata`, `fetchedWith`, `truncated` |
| `webMap`     | `url`, `limit?` (100), `sameOrigin?` (true)                                               | `urls[]` from robots.txt sitemaps, `/sitemap.xml` (sitemap indexes and `.gz` included) and the start page's links, normalised and deduplicated; `sitemapsRead`  |
| `webCrawl`   | `url`, `limit?` (10), `maxDepth?` (2), `maxCharsPerPage?` (20000), `include?`, `exclude?` | `pages[]` (each a `webFetch` result in markdown, without `links`, plus `depth`), `errors[]`, `skippedByRobots[]`, `truncated`                                   |
| `webExtract` | `url`, `schema` (JSON Schema), `instructions?`                                            | `structuredData`, `jsonTruncated`, `jsonRepaired`, `fetchedWith`                                                                                                |

`metadata` is `{ canonical, lang, ogTitle, ogImage, ogDescription }` (absolute
URLs; `null` when absent).

`webFetch` returns the page whatever its HTTP status, with the status in
`status`; check it before trusting the content. Only the first 2 MiB of an
HTML document is parsed; a longer one comes back with `parseTruncated: true`
(and `truncated: true`).

Markdown is the page's main content: scripts, styles, navigation, header,
footer and widget forms are removed, `<main>` / `<article>` is preferred, and
Mozilla Readability picks the content when the page marks none. A form that
wraps the page's content is kept. Links and images are made absolute.

In the markdown of a converted page, code or text that looks like an HTML tag
carries an invisible word joiner (U+2060) after its `<`, so that a renderer
shows it as text. This includes code blocks, so copied code holds it too. On
very deeply nested pages, text outside `<pre>` is written as `&lt;` instead.
Where the markdown will not be rendered, for example before running or
searching code from it, remove it with `markdown.replaceAll("<\u2060", "<")`.
`webExtract` gives the model the page without it. The `html` and `text` formats
and markdown returned by a remote backend do not get it.
Quotes and square brackets in image text and titles are kept as text: they are
written as character references such as `&quot;` and `&#91;`. Two code spans
that touch are kept apart with a word joiner, which `webExtract` passes on to
the model.

`include` / `exclude` patterns are globs tested against the URL's path (and
the path plus query string): `/blog/**`, `/docs/*`, `/products/*?page=*`.
`**` spans path segments, `*` stays within one, `?` is one character. At most
20 patterns of up to 100 characters each; regular expressions are not
accepted.

A crawl stays on one origin. When the start URL redirects to another origin
(`http:` to `https:`, a bare domain to `www.`), the crawl and `webMap` follow
it there and apply that origin's robots.txt; a later page that redirects off
the origin is reported in `errors`. Pages that answer with an HTTP error are
reported in `errors` too, not in `pages`. A crawl stops with `truncated: true`
when it reaches `limit`, `maxCrawlChars` of content in total, or
`crawlTimeoutMs`.

`webExtract` fetches the page as markdown and calls
`neurolink.generate({ schema })` with the configured provider and model. When
`jsonTruncated` is true the model hit its output cap and `structuredData` may
be partial. Without a `neurolink` instance it returns a failure saying so, and
a page that answers with an HTTP error is a failure too: nothing is extracted
from an error page.

## Configuration

```typescript
createWebTools({
  fetcher: "builtin", // primary backend
  fallback: ["firecrawl", "jina"], // tried in order on error / 401 / 403 / 407 / 429 / 451 / 5xx / no content
  fetchers: {
    firecrawl: { apiKey: "fc-...", baseUrl: "https://api.firecrawl.dev" },
    crawl4ai: { baseUrl: "http://crawl4ai:11235", apiKey: "token" },
    jina: { apiKey: "jina_..." },
  },
  timeoutMs: 30_000,
  maxChars: 100_000, // per page (webCrawl pages default to 20_000)
  maxCrawlChars: 300_000, // total content one webCrawl call returns
  crawlTimeoutMs: 300_000, // wall-clock budget for one webCrawl call
  maxBytes: 10 * 1024 * 1024, // response body cap (at most 50 MiB)
  userAgent: "MyAgent/1.0 (+https://example.com/bot)",
  respectRobotsTxt: true,
  perOriginConcurrency: 2,
  perOriginDelayMs: 0,
  allowPrivateNetwork: false,
  allowedPrivateHosts: [], // e.g. ["wiki.corp.example", "10.0.0.5:8080"]
  allowHttp: true,
});
```

`allowedPrivateHosts` opens individual private hosts without opening the whole
private network: each entry is `host` (any port) or `host:port` and must equal
the URL's host exactly. Every other private target stays refused, including a
redirect from a listed host to an unlisted one.

| Backend     | Endpoint                             | Credentials                                                              |
| ----------- | ------------------------------------ | ------------------------------------------------------------------------ |
| `builtin`   | direct HTTP                          | none                                                                     |
| `firecrawl` | `POST {baseUrl}/v2/scrape`           | `apiKey` or `FIRECRAWL_API_KEY`; `baseUrl` or `FIRECRAWL_BASE_URL`       |
| `crawl4ai`  | `POST {baseUrl}/crawl` (self-hosted) | `baseUrl` or `CRAWL4AI_URL` (required); `apiKey` or `CRAWL4AI_API_TOKEN` |
| `jina`      | `GET https://r.jina.ai/<url>`        | optional `apiKey` or `JINA_API_KEY`                                      |

**Vendor backends fetch the page themselves.** With `firecrawl`, `crawl4ai`
and `jina` the vendor resolves DNS and follows redirects, so the SSRF guard and
robots.txt are applied only to the URL handed to it (and robots.txt again to
the URL it reports landing on). The per-hop checks described under
[Safety](#safety) hold for `builtin` only.

### Custom backends

```typescript
import { WebFetcherRegistry, createWebTools } from "@juspay/neurolink";

WebFetcherRegistry.getInstance().register(
  "my-browser",
  (options) => ({
    name: "my-browser",
    async fetch(request) {
      const html = await renderWithMyBrowser(request.url, options);
      return {
        finalUrl: request.url,
        status: 200,
        contentType: "text/html",
        html,
      };
    },
  }),
  { description: "Headless browser", remote: false },
);

const tools = createWebTools({ fetcher: "builtin", fallback: ["my-browser"] });
```

A backend returns `html` (the toolkit derives markdown, text, links and
metadata) and/or `markdown`, `text`, `links`, `metadata` it already has.
A backend that follows redirects itself should `await request.onRedirect?.(target)`
before each hop; it rejects when the guard or robots.txt refuses the target.
Fetcher names are case-insensitive. Registering under a built-in name
(`builtin`, `firecrawl`, `crawl4ai`, `jina`) throws unless the fourth argument
is `{ override: true }`.

## Safety

- **SSRF guard.** The URL is checked before any backend sees it. Loopback,
  private, link-local and cloud metadata addresses are refused unless
  `allowPrivateNetwork: true` or the host is in `allowedPrivateHosts`, and a
  refused URL is never handed to a fallback backend.
  - With the `builtin` backend the guard covers every hop: each request,
    redirects included, is resolved and pinned to validated addresses.
  - With `firecrawl`, `crawl4ai` and `jina` the backend fetches the page, so
    it follows redirects and resolves DNS itself. Only the URL it is handed
    is checked here. A self-hosted Crawl4AI or Firecrawl inside a private
    network can therefore be redirected to an internal address by a public
    page; restrict that server's egress if that matters.
- **Bounded.** Bodies are capped at `maxBytes`, HTML is parsed up to 2 MiB
  (parsing is synchronous, so it is bounded by size), every request has a timeout
  (counted from when it is sent, not while it waits behind the per-origin
  cap), content is cut at `maxChars` (`truncated: true`), and a crawl has a
  total size and time budget.
- **Polite.** robots.txt is fetched once per origin and cached for one hour.
  A missing file (4xx) allows everything. One that answers 5xx or cannot be
  reached disallows the whole origin (RFC 9309) and is retried after five
  minutes. Disallowed URLs are refused by `webFetch` / `webExtract`, skipped
  by `webCrawl` and left out of `webMap`. With `builtin`, every redirect
  target is checked against its origin's robots.txt before it is requested.
  A group applies when it names the user agent's product token exactly, else
  the `*` group. Requests are limited per origin.
- Vendor backends send the target URL to a third party; use `builtin` alone
  when that is not acceptable.

## Testing

`pnpm run test:web-toolkit` runs the offline suite (a loopback site plus mocks
of each vendor's response shape) and then the live `webExtract` case, which
skips without provider credentials.
