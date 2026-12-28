[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAIStreamChunk

# Type Alias: OpenAIStreamChunk

> **OpenAIStreamChunk** = `object`

OpenAI streaming chunk.

## Properties

### id

> **id**: `string`

---

### object

> **object**: `"chat.completion.chunk"`

---

### created

> **created**: `number`

---

### model

> **model**: `string`

---

### choices

> **choices**: `object`[]

#### index

> **index**: `number`

#### delta

> **delta**: `object`

##### delta.role?

> `optional` **role?**: `"assistant"`

##### delta.content?

> `optional` **content?**: `string`

##### delta.tool_calls?

> `optional` **tool_calls?**: `object`[]

#### finish_reason

> **finish_reason**: `string` \| `null`

---

### usage?

> `optional` **usage?**: [`OpenAIUsage`](OpenAIUsage.md) \| `null`

With `stream_options.include_usage`: null on every chunk but the last.

---

### neurolink?

> `optional` **neurolink?**: [`OpenAIReplyNote`](OpenAIReplyNote.md)

On the chunk with the finish reason
