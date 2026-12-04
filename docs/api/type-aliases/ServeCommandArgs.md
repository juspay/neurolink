[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServeCommandArgs

# Type Alias: ServeCommandArgs

> **ServeCommandArgs** = `object`

Serve command arguments

## Properties

### port?

> `optional` **port?**: `number`

---

### host?

> `optional` **host?**: `string`

---

### framework?

> `optional` **framework?**: [`ServerFramework`](ServerFramework.md)

---

### basePath?

> `optional` **basePath?**: `string`

---

### cors?

> `optional` **cors?**: `boolean`

---

### corsOrigin?

> `optional` **corsOrigin?**: `string`[]

Browser origins allowed by CORS (`--cors-origin`, repeatable or comma-separated).

---

### maxUpload?

> `optional` **maxUpload?**: `string`

Largest raw upload (multipart / audio bodies) the server accepts, e.g. "64mb" (`--max-upload`).

---

### rateLimit?

> `optional` **rateLimit?**: `number`

---

### swagger?

> `optional` **swagger?**: `boolean`

---

### config?

> `optional` **config?**: `string`

---

### watch?

> `optional` **watch?**: `boolean`

---

### quiet?

> `optional` **quiet?**: `boolean`

---

### debug?

> `optional` **debug?**: `boolean`

---

### format?

> `optional` **format?**: `"text"` \| `"json"`

---

### dashboard?

> `optional` **dashboard?**: `boolean`

`--dashboard`: serve the dashboard SPA and its API (also `NEUROLINK_DASHBOARD=1`).

---

### dashboardDir?

> `optional` **dashboardDir?**: `string`

`--dashboard-dir`: the built SPA to serve (default `dist/dashboard` in the package).
