[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAppRelease

# Type Alias: DashboardAppRelease

> **DashboardAppRelease** = `object`

`GET /api/dashboard/downloads/vaani`: the Mac app release the server can hand out, read from its `latest.json`.

## Properties

### available

> **available**: `boolean`

---

### reason?

> `optional` **reason?**: `string`

Why it is not available (no build yet, or the file does not match its manifest).

---

### name?

> `optional` **name?**: `string`

---

### version?

> `optional` **version?**: `string`

---

### build?

> `optional` **build?**: `string`

---

### size?

> `optional` **size?**: `number`

Bytes.

---

### sha256?

> `optional` **sha256?**: `string`

---

### minimumSystemVersion?

> `optional` **minimumSystemVersion?**: `string`

---

### architectures?

> `optional` **architectures?**: `string`[]

---

### notarized?

> `optional` **notarized?**: `boolean`

---

### builtAt?

> `optional` **builtAt?**: `string`

---

### downloadUrl?

> `optional` **downloadUrl?**: `string`

Same-origin URL that streams the file to a signed-in person.
