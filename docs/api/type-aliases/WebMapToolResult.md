[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebMapToolResult

# Type Alias: WebMapToolResult

> **WebMapToolResult** = \{ `success`: `true`; `url`: `string`; `urls`: `string`[]; `sources`: \{ `sitemap`: `number`; `links`: `number`; \}; `sitemapsRead`: `string`[]; `truncated`: `boolean`; \} \| [`WebToolFailure`](WebToolFailure.md)

## Union Members

### Type Literal

\{ `success`: `true`; `url`: `string`; `urls`: `string`[]; `sources`: \{ `sitemap`: `number`; `links`: `number`; \}; `sitemapsRead`: `string`[]; `truncated`: `boolean`; \}

#### success

> **success**: `true`

#### url

> **url**: `string`

#### urls

> **urls**: `string`[]

#### sources

> **sources**: `object`

How many URLs each source contributed before dedupe.

##### sources.sitemap

> **sitemap**: `number`

##### sources.links

> **links**: `number`

#### sitemapsRead

> **sitemapsRead**: `string`[]

#### truncated

> **truncated**: `boolean`

---

[`WebToolFailure`](WebToolFailure.md)
