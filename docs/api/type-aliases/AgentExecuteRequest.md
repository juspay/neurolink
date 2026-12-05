[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / AgentExecuteRequest

# Type Alias: AgentExecuteRequest

> **AgentExecuteRequest** = `object`

Agent execution request

## Properties

### input

> **input**: `string` \| \{ `text`: `string`; `images?`: `string`[]; `files?`: `string`[]; \}

Input prompt or message

---

### provider?

> `optional` **provider?**: `string`

Provider to use (optional)

---

### model?

> `optional` **model?**: `string`

Model to use (optional)

---

### systemPrompt?

> `optional` **systemPrompt?**: `string`

System prompt (optional)

---

### temperature?

> `optional` **temperature?**: `number`

Temperature (0-1)

---

### maxTokens?

> `optional` **maxTokens?**: `number`

Maximum tokens

---

### tools?

> `optional` **tools?**: `string`[]

Tools to enable

---

### stream?

> `optional` **stream?**: `boolean`

Enable streaming

---

### sessionId?

> `optional` **sessionId?**: `string`

Session ID for conversation memory

---

### userId?

> `optional` **userId?**: `string`

User ID for context

---

### thinkingConfig?

> `optional` **thinkingConfig?**: `object`

Reasoning depth for models that support it (Claude, Gemini 2.5+).

#### thinkingLevel?

> `optional` **thinkingLevel?**: `"minimal"` \| `"low"` \| `"medium"` \| `"high"`

---

### schema?

> `optional` **schema?**: `Record`\<`string`, `unknown`\>

A JSON Schema the reply must follow (structured output).

---

### maxSteps?

> `optional` **maxSteps?**: `number`

Most tool-execution steps in the loop.

---

### toolChoice?

> `optional` **toolChoice?**: `"auto"` \| `"none"` \| `"required"` \| \{ `type`: `"tool"`; `toolName`: `string`; \}

Whether and which tool the model must call.

---

### fallback?

> `optional` **fallback?**: `object`[]

Providers to try in order when the first one fails to start the reply.

#### provider

> **provider**: `string`

#### model?

> `optional` **model?**: `string`

---

### timeout?

> `optional` **timeout?**: `number`

Whole-call timeout in milliseconds.

---

### skills?

> `optional` **skills?**: `object`

Skills to load into context before the first turn.

#### preload?

> `optional` **preload?**: `string`[]
