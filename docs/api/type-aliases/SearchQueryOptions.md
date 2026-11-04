[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchQueryOptions

# Type Alias: SearchQueryOptions

> **SearchQueryOptions** = `object`

A normalized search query.

Every field a provider cannot honour is rejected with a `SearchProviderError`
whose code is `UNSUPPORTED` — never silently dropped.

## Properties

### query

> **query**: `string`

---

### type?

> `optional` **type?**: [`SearchType`](SearchType.md)

Defaults to `"web"`.

---

### region?

> `optional` **region?**: `string`

ISO 3166-1 alpha-2 country code, e.g. `"us"` or `"de"`.

---

### language?

> `optional` **language?**: `string`

ISO 639-1 language code, optionally with a region suffix, e.g. `"en"` or `"pt-br"`.

---

### num?

> `optional` **num?**: `number`

Number of results wanted. Each provider documents its own maximum.

---

### page?

> `optional` **page?**: `number`

1-based page number. Defaults to 1.

---

### timeRange?

> `optional` **timeRange?**: [`SearchTimeRange`](SearchTimeRange.md)

---

### includeRaw?

> `optional` **includeRaw?**: `boolean`

Attach the vendor's raw response body as `raw`, up to `maxRawBytes`. Off by default.

---

### signal?

> `optional` **signal?**: `AbortSignal`

Cancels the request.
