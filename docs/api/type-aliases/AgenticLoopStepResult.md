[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / AgenticLoopStepResult

# Type Alias: AgenticLoopStepResult\<TRaw\>

> **AgenticLoopStepResult**\<`TRaw`\> = `object`

## Type Parameters

### TRaw

`TRaw` = `unknown`

## Properties

### text

> **text**: `string`

---

### reasoning?

> `optional` **reasoning?**: `string`

---

### toolCalls

> **toolCalls**: [`AgenticLoopToolCall`](AgenticLoopToolCall.md)[]

---

### usage

> **usage**: [`AgenticLoopUsage`](AgenticLoopUsage.md)

---

### rawStopReason

> **rawStopReason**: `string` \| `undefined`

Provider's own raw stop/finish-reason string, e.g. "tool_use", "MAX_TOKENS"

---

### model?

> `optional` **model?**: `string`

Model the response says served it, when the API reports one.

---

### observedToolCalls?

> `optional` **observedToolCalls?**: [`AssistantToolCall`](AssistantToolCall.md)[]

The step's tool calls as the provider sent them, for the generation span
only. Set by an adapter whose `toolCalls` differ from the wire: parsed
arguments in place of a raw string that was not valid JSON, or calls it
chose not to run. Left out, the span records `toolCalls`.

---

### raw

> **raw**: `TRaw`

Adapter-private accumulated response data needed by buildToolResultMessages
(e.g. Anthropic's ordered content blocks, Gemini's rawResponseParts).
