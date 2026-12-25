[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ParsedOpenAIRequest

# Type Alias: ParsedOpenAIRequest

> **ParsedOpenAIRequest** = `object`

## Properties

### model

> **model**: `string`

---

### maxTokens?

> `optional` **maxTokens?**: `number`

---

### temperature?

> `optional` **temperature?**: `number`

---

### topP?

> `optional` **topP?**: `number`

---

### systemPrompt?

> `optional` **systemPrompt?**: `string`

---

### stream

> **stream**: `boolean`

---

### prompt

> **prompt**: `string`

---

### images

> **images**: `string`[]

---

### conversationMessages

> **conversationMessages**: `object`[]

#### role

> **role**: `string`

#### content

> **content**: `string`

---

### tools

> **tools**: `Record`\<`string`, \{ `description?`: `string`; `inputSchema`: `unknown`; `execute?`: (...`args`) => `unknown`; \}\>

---

### toolChoice?

> `optional` **toolChoice?**: `"auto"` \| `"required"` \| `"none"`

---

### toolChoiceName?

> `optional` **toolChoiceName?**: `string`

---

### stopSequences?

> `optional` **stopSequences?**: `string`[]

---

### responseFormat?

> `optional` **responseFormat?**: `object`

#### type

> **type**: `string`

#### jsonSchema?

> `optional` **jsonSchema?**: `unknown`

---

### toolHistory?

> `optional` **toolHistory?**: [`ChatMessage`](ChatMessage.md)[]

The history as SDK rows, tool calls and results included. Set only when
the request carries a tool turn; it then replaces `conversationMessages`
in the SDK call, and `prompt` is empty when a tool result ends the request.

---

### wireFields?

> `optional` **wireFields?**: `Record`\<`string`, `unknown`\>

Fields with no SDK option, added to a Chat Completions body as written.

---

### includeUsage?

> `optional` **includeUsage?**: `boolean`

`stream_options.include_usage`: the caller asked for usage in the stream.
