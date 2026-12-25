[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAIResponsesStreamEvent

# Type Alias: OpenAIResponsesStreamEvent

> **OpenAIResponsesStreamEvent** = \{ `type`: `"response.created"` \| `"response.completed"` \| `"response.incomplete"` \| `"response.failed"`; `response`: [`OpenAIResponsesReply`](OpenAIResponsesReply.md); \} \| \{ `type`: `"response.output_item.added"` \| `"response.output_item.done"`; `output_index`: `number`; `item`: [`OpenAIResponsesOutputItem`](OpenAIResponsesOutputItem.md); \} \| \{ `type`: `"response.output_text.delta"`; `delta`: `string`; \} \| \{ `type`: `"response.reasoning_summary_text.delta"`; `output_index`: `number`; `summary_index`: `number`; `delta`: `string`; \} \| \{ `type`: `"response.function_call_arguments.delta"`; `output_index`: `number`; `delta`: `string`; \} \| \{ `type`: `"response.function_call_arguments.done"`; `output_index`: `number`; `arguments`: `string`; \} \| `object` & [`OpenAIResponsesError`](OpenAIResponsesError.md)
