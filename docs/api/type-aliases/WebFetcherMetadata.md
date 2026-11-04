[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebFetcherMetadata

# Type Alias: WebFetcherMetadata

> **WebFetcherMetadata** = `object`

Descriptive metadata for a registered fetcher.

## Properties

### description

> **description**: `string`

---

### envVars?

> `optional` **envVars?**: `string`[]

Environment variables the backend reads.

---

### remote?

> `optional` **remote?**: `boolean`

True when another service or server fetches the page. It follows
redirects and resolves DNS itself, so the SSRF guard checks only the URL
it is handed.
