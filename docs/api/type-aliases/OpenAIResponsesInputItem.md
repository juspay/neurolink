[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAIResponsesInputItem

# Type Alias: OpenAIResponsesInputItem

> **OpenAIResponsesInputItem** = \{ `role`: `"system"` \| `"user"` \| `"assistant"`; `content`: `string` \| [`OpenAIResponsesInputContent`](OpenAIResponsesInputContent.md)[]; `phase?`: [`OpenAIResponsesPhase`](OpenAIResponsesPhase.md); \} \| \{ `type`: `"function_call"`; `call_id`: `string`; `name`: `string`; `arguments`: `string`; \} \| \{ `type`: `"function_call_output"`; `call_id`: `string`; `output`: `string`; \} \| [`OpenAIResponsesReasoningItem`](OpenAIResponsesReasoningItem.md)
