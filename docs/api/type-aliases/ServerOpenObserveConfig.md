[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerOpenObserveConfig

# Type Alias: ServerOpenObserveConfig

> **ServerOpenObserveConfig** = `object`

Where the dashboard reads its telemetry store (OpenObserve's search API), with the server's own credentials.

## Properties

### apiBase

> **apiBase**: `string`

Organisation API base, e.g. `http://127.0.0.1:5090/api/default`; `/_search` is appended.

---

### org

> **org**: `string`

The organisation, the last segment of `apiBase`.

---

### headers

> **headers**: `Record`\<`string`, `string`\>

---

### uiBase?

> `optional` **uiBase?**: `string`

Public UI base deep links point at, e.g. `https://host/openobserve/web`; absent: no links.

---

### timeoutMs

> **timeoutMs**: `number`

Per-query timeout, milliseconds.
