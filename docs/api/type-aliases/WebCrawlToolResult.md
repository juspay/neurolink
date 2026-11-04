[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebCrawlToolResult

# Type Alias: WebCrawlToolResult

> **WebCrawlToolResult** = \{ `success`: `true`; `url`: `string`; `pages`: [`WebCrawlPage`](WebCrawlPage.md)[]; `errors`: `object`[]; `skippedByRobots`: `string`[]; `truncated`: `boolean`; \} \| [`WebToolFailure`](WebToolFailure.md)

## Union Members

### Type Literal

\{ `success`: `true`; `url`: `string`; `pages`: [`WebCrawlPage`](WebCrawlPage.md)[]; `errors`: `object`[]; `skippedByRobots`: `string`[]; `truncated`: `boolean`; \}

#### success

> **success**: `true`

#### url

> **url**: `string`

#### pages

> **pages**: [`WebCrawlPage`](WebCrawlPage.md)[]

#### errors

> **errors**: `object`[]

#### skippedByRobots

> **skippedByRobots**: `string`[]

URLs skipped because robots.txt disallows them.

#### truncated

> **truncated**: `boolean`

True when `limit`, the character budget or the time budget stopped
the crawl with URLs still queued.

---

[`WebToolFailure`](WebToolFailure.md)
