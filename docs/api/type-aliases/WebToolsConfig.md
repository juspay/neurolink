[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebToolsConfig

# Type Alias: WebToolsConfig

> **WebToolsConfig** = `object`

`createWebTools()` configuration. Every field is optional.

## Properties

### fetcher?

> `optional` **fetcher?**: `string`

Primary fetcher backend. Default `"builtin"`.

---

### fetchers?

> `optional` **fetchers?**: `Record`\<`string`, [`WebFetcherOptions`](WebFetcherOptions.md)\>

Per-backend options keyed by fetcher name.

---

### fallback?

> `optional` **fallback?**: `string`[]

Backends tried in order when the primary fails or is blocked. Default none.

---

### timeoutMs?

> `optional` **timeoutMs?**: `number`

Per-request timeout in ms. Default 30000.

---

### maxChars?

> `optional` **maxChars?**: `number`

Max characters of page content returned per page. Default 100000.
`webCrawl` pages default to the smaller of this and 20000.

---

### maxBytes?

> `optional` **maxBytes?**: `number`

Max response body in bytes. Default 10 MiB, at most 50 MiB. HTML beyond
the first 2 MiB is not parsed (`parseTruncated`).

---

### userAgent?

> `optional` **userAgent?**: `string`

User-Agent for requests the toolkit makes itself.

---

### respectRobotsTxt?

> `optional` **respectRobotsTxt?**: `boolean`

Honour robots.txt (per-origin, cached). A robots.txt that answers 5xx or
cannot be reached disallows the whole origin. Default true.

---

### maxCrawlChars?

> `optional` **maxCrawlChars?**: `number`

Max total characters of page content one `webCrawl` call returns across
all its pages. The crawl stops (`truncated: true`) when it is reached.
Default 300000.

---

### crawlTimeoutMs?

> `optional` **crawlTimeoutMs?**: `number`

Wall-clock budget for one `webCrawl` call, in ms. The crawl returns what
it has (`truncated: true`) when it runs out. Default 300000.

---

### perOriginConcurrency?

> `optional` **perOriginConcurrency?**: `number`

Concurrent requests per origin. Default 2.

---

### perOriginDelayMs?

> `optional` **perOriginDelayMs?**: `number`

Minimum delay between request starts to one origin, in ms. Default 0.

---

### allowPrivateNetwork?

> `optional` **allowPrivateNetwork?**: `boolean`

Allow loopback / private / link-local targets. Default false.

---

### allowedPrivateHosts?

> `optional` **allowedPrivateHosts?**: `string`[]

Hosts allowed despite resolving to a private address, as `host` (any
port) or `host:port`, e.g. `["wiki.corp.example", "10.0.0.5:8080"]`.
Everything else private stays refused. Default none.

---

### allowHttp?

> `optional` **allowHttp?**: `boolean`

Allow plain `http:` targets. Default true (the SSRF guard still applies).

---

### neurolink?

> `optional` **neurolink?**: [`WebExtractGenerator`](WebExtractGenerator.md)

NeuroLink instance used by `webExtract`.

---

### extract?

> `optional` **extract?**: `object`

Provider / model `webExtract` generates with.

#### provider?

> `optional` **provider?**: `string`

#### model?

> `optional` **model?**: `string`

#### maxTokens?

> `optional` **maxTokens?**: `number`

#### maxInputChars?

> `optional` **maxInputChars?**: `number`

Max characters of page markdown sent to the model. Default 60000.
