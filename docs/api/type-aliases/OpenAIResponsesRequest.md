[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAIResponsesRequest

# Type Alias: OpenAIResponsesRequest

> **OpenAIResponsesRequest** = `object`

## Properties

### model

> **model**: `string`

---

### input

> **input**: [`OpenAIResponsesInputItem`](OpenAIResponsesInputItem.md)[]

---

### store

> **store**: `false`

---

### include

> **include**: \[`"reasoning.encrypted_content"`\]

---

### stream?

> `optional` **stream?**: `true`

---

### tools?

> `optional` **tools?**: [`OpenAIResponsesTool`](OpenAIResponsesTool.md)[]

---

### tool_choice?

> `optional` **tool_choice?**: `"auto"` \| `"none"` \| `"required"` \| \{ `type`: `"function"`; `name`: `string`; \}

---

### parallel_tool_calls?

> `optional` **parallel_tool_calls?**: `boolean`

---

### max_output_tokens?

> `optional` **max_output_tokens?**: `number`

---

### temperature?

> `optional` **temperature?**: `number`

---

### top_p?

> `optional` **top_p?**: `number`

---

### text?

> `optional` **text?**: `object`

#### format

> **format**: [`OpenAIResponsesTextFormat`](OpenAIResponsesTextFormat.md)

---

### reasoning?

> `optional` **reasoning?**: `object`

#### effort

> **effort**: `string`

---

### user?

> `optional` **user?**: `string`
