[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebFetcherOptions

# Type Alias: WebFetcherOptions

> **WebFetcherOptions** = `object`

Per-backend options (`WebToolsConfig.fetchers[name]`).

## Indexable

> \[`key`: `string`\]: `unknown`

Anything a custom backend wants.

## Properties

### baseUrl?

> `optional` **baseUrl?**: `string`

Service endpoint; each vendor backend has a default or an env var.

---

### apiKey?

> `optional` **apiKey?**: `string`

API key / bearer token; each vendor backend also reads its env var.

---

### headers?

> `optional` **headers?**: `Record`\<`string`, `string`\>

Extra headers sent to the backend's own endpoint.
