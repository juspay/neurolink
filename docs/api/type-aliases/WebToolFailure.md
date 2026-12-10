[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebToolFailure

# Type Alias: WebToolFailure

> **WebToolFailure** = `object`

Failure shape shared by every web tool. Tools never throw.

## Properties

### success

> **success**: `false`

---

### error

> **error**: `string`

---

### code?

> `optional` **code?**: `"URL_REFUSED"` \| `"ROBOTS_BLOCKED"`

Set when the SSRF guard or robots.txt refused the URL or a redirect.

---

### url?

> `optional` **url?**: `string`

---

### attempts?

> `optional` **attempts?**: [`WebFetchAttempt`](WebFetchAttempt.md)[]
