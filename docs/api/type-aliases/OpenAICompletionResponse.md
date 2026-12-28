[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAICompletionResponse

# Type Alias: OpenAICompletionResponse

> **OpenAICompletionResponse** = `object`

OpenAI non-streaming response.

## Properties

### id

> **id**: `string`

---

### object

> **object**: `"chat.completion"`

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

#### message

> **message**: `object`

##### message.role

> **role**: `"assistant"`

##### message.content

> **content**: `string` \| `null`

##### message.tool_calls?

> `optional` **tool_calls?**: [`OpenAIToolCall`](OpenAIToolCall.md)[]

#### finish_reason

> **finish_reason**: `"stop"` \| `"tool_calls"` \| `"length"` \| `"content_filter"` \| `null`

---

### usage

> **usage**: [`OpenAIUsage`](OpenAIUsage.md)

---

### neurolink?

> `optional` **neurolink?**: [`OpenAIReplyNote`](OpenAIReplyNote.md)
