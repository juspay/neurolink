[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAIResponsesOutputItem

# Type Alias: OpenAIResponsesOutputItem

> **OpenAIResponsesOutputItem** = \{ `type`: `"message"`; `phase?`: [`OpenAIResponsesPhase`](OpenAIResponsesPhase.md) \| `null`; `content?`: `object`[]; \} \| \{ `type`: `"function_call"`; `call_id`: `string`; `name`: `string`; `arguments`: `string`; \} \| [`OpenAIResponsesReasoningItem`](OpenAIResponsesReasoningItem.md)
