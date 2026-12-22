[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAICompatSentOverrides

# Type Alias: OpenAICompatSentOverrides

> **OpenAICompatSentOverrides** = `object`

What a step's request sent in place of the loop's own, for the next step's
context guard. An absent field was left alone; `null` was cleared.

## Properties

### special

> **special**: `boolean`

A tool-free continuation or re-ask: says nothing about other steps.

---

### tools?

> `optional` **tools?**: [`OpenAICompatChatTool`](OpenAICompatChatTool.md)[] \| `null`

---

### responseFormat?

> `optional` **responseFormat?**: [`OpenAICompatResponseFormat`](OpenAICompatResponseFormat.md) \| `null`

---

### maxTokens?

> `optional` **maxTokens?**: `number` \| `null`
