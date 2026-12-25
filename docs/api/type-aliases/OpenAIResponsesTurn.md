[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAIResponsesTurn

# Type Alias: OpenAIResponsesTurn

> **OpenAIResponsesTurn** = `object`

What one assistant turn has to send back on the next request: the reply's
output items in their order. A call keeps only its id, since its name and
arguments are read from the turn's message.

## Properties

### items

> **items**: (\{ `type`: `"reasoning"`; `item`: [`OpenAIResponsesReasoningItem`](OpenAIResponsesReasoningItem.md); \} \| \{ `type`: `"message"`; `text`: `string`; `phase?`: [`OpenAIResponsesPhase`](OpenAIResponsesPhase.md); \} \| \{ `type`: `"function_call"`; `callId`: `string`; \})[]
