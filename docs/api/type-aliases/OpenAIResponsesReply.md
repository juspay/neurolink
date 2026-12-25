[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAIResponsesReply

# Type Alias: OpenAIResponsesReply

> **OpenAIResponsesReply** = `object`

A `response` object: the JSON reply, and the payload of lifecycle events.

## Properties

### id?

> `optional` **id?**: `string`

---

### model?

> `optional` **model?**: `string`

---

### status?

> `optional` **status?**: `string`

---

### error?

> `optional` **error?**: [`OpenAIResponsesError`](OpenAIResponsesError.md) \| `null`

---

### incomplete_details?

> `optional` **incomplete_details?**: \{ `reason?`: `string`; \} \| `null`

---

### output?

> `optional` **output?**: [`OpenAIResponsesOutputItem`](OpenAIResponsesOutputItem.md)[]

---

### usage?

> `optional` **usage?**: `unknown`
