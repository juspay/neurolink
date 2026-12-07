[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OmniInteractionContent

# Type Alias: OmniInteractionContent

> **OmniInteractionContent** = `object`

One content item of a Gemini Omni interaction (request `input`, or a step's
`content` in the response). Field names are the API's snake_case.

## See

https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/models/interactions-api

## Properties

### type

> **type**: `"text"` \| `"image"` \| `"video"` \| `string` & `object`

---

### text?

> `optional` **text?**: `string`

---

### data?

> `optional` **data?**: `string`

Base64 bytes (inline).

---

### uri?

> `optional` **uri?**: `string`

`gs://` (Vertex) or Files API URI.

---

### mime_type?

> `optional` **mime_type?**: `string`
