[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerStaticDirectoryOptions

# Type Alias: ServerStaticDirectoryOptions

> **ServerStaticDirectoryOptions** = `object`

## Properties

### prefix

> **prefix**: `string`

URL prefix the directory is mounted at; `/` for the whole site.

---

### dir

> **dir**: `string`

Absolute path of the directory.

---

### fallback?

> `optional` **fallback?**: `string`

File served for a `GET` whose path names no file and has no extension
(`/agents/42` → `index.html`), so client-side routing works on reload.
Served with `Cache-Control: no-cache`. Omitted: such a request is a 404.

---

### immutablePathPrefix?

> `optional` **immutablePathPrefix?**: `string`

Files under this path (relative to `dir`, e.g. `_app/immutable`) carry
`Cache-Control: public, max-age=31536000, immutable`; their names embed a
content hash.

---

### excludePrefixes?

> `optional` **excludePrefixes?**: `string`[]

URL prefixes the static handler never answers for, so the API keeps
priority and an unknown API path is a JSON 404 rather than the fallback
page. The CLI passes its base path and `/v1`.
