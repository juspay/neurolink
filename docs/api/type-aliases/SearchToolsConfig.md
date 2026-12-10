[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchToolsConfig

# Type Alias: SearchToolsConfig

> **SearchToolsConfig** = `object`

Configuration for `createSearchTools`.

## Properties

### provider?

> `optional` **provider?**: `string`

Provider to use first. Defaults to the first configured provider.

---

### providers?

> `optional` **providers?**: [`SearchProvidersOptionsMap`](SearchProvidersOptionsMap.md)

---

### fallback?

> `optional` **fallback?**: `string`[]

Providers tried, in order, after `provider` fails.

---

### defaultRegion?

> `optional` **defaultRegion?**: `string`

ISO 3166-1 alpha-2 country code used when a call does not pass `region`.

---

### defaultLanguage?

> `optional` **defaultLanguage?**: `string`

Language code used when a call does not pass `language`.

---

### timeoutMs?

> `optional` **timeoutMs?**: `number`

Per-request timeout for every provider. Defaults to 15 000 ms.

---

### includeRaw?

> `optional` **includeRaw?**: `boolean`

Attach the vendor's raw response body to tool results.
