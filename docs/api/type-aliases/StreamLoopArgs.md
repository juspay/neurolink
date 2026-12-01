[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / StreamLoopArgs

# Type Alias: StreamLoopArgs

> **StreamLoopArgs** = `object`

## Properties

### maxSteps

> **maxSteps**: `number`

---

### modelId

> **modelId**: `string`

---

### url

> **url**: `string`

---

### fetchImpl

> **fetchImpl**: _typeof_ `fetch`

---

### abortSignal

> **abortSignal**: `AbortSignal` \| `undefined`

---

### onStreamActivity?

> `optional` **onStreamActivity?**: () => `void`

Re-arm the idle timeout when any upstream wire bytes arrive.

#### Returns

`void`

---

### stepWire?

> `optional` **stepWire?**: [`StepWire`](StepWire.md)

generate()'s wire and per-step budget; absent on stream().

---

### options

> **options**: [`StreamOptions`](StreamOptions.md)

---

### conversation

> **conversation**: [`OpenAICompatChatMessage`](OpenAICompatChatMessage.md)[]

---

### openAITools

> **openAITools**: [`OpenAICompatChatTool`](OpenAICompatChatTool.md)[] \| `undefined`

---

### stepToolChoice

> **stepToolChoice**: (`step`, `steps`) => `Promise`\<[`OpenAICompatToolChoiceWire`](OpenAICompatToolChoiceWire.md) \| `undefined`\>

The wire `tool_choice` for one step. A function rather than a value
because a forced choice applies only to the first `toolChoiceSteps`
steps, and a caller's `prepareStep` hook may override it per step;
`steps` is the record of the steps completed so far, handed to that hook.

#### Parameters

##### step

`number`

##### steps

[`StepResult`](StepResult.md)\<`Record`\<`string`, [`Tool`](Tool.md)\>\>[]

#### Returns

`Promise`\<[`OpenAICompatToolChoiceWire`](OpenAICompatToolChoiceWire.md) \| `undefined`\>

---

### toolsRecord

> **toolsRecord**: `Record`\<`string`, [`Tool`](Tool.md)\>

---

### toolNameFromWire?

> `optional` **toolNameFromWire?**: `Map`\<`string`, `string`\>

Wire → registered tool-name map when sanitization was needed (see buildWireToolNameMaps).

---

### toolsUsed

> **toolsUsed**: `string`[]

---

### toolExecutionSummaries

> **toolExecutionSummaries**: [`ToolExecutionSummaryInternal`](ToolExecutionSummaryInternal.md)[]

---

### pushChunk

> **pushChunk**: (`chunk`) => `void`

#### Parameters

##### chunk

[`OpenAICompatStreamChunk`](OpenAICompatStreamChunk.md)

#### Returns

`void`

---

### closeChannel

> **closeChannel**: () => `void`

Signals the channel that no further chunks will arrive (success or error path alike).

#### Returns

`void`

---

### resolveUsage

> **resolveUsage**: (`u`) => `void`

#### Parameters

##### u

[`DeferredUsage`](DeferredUsage.md)

#### Returns

`void`

---

### resolveFinish

> **resolveFinish**: (`reason`) => `void`

#### Parameters

##### reason

`string`

#### Returns

`void`

---

### responseFormat?

> `optional` **responseFormat?**: [`OpenAICompatResponseFormat`](OpenAICompatResponseFormat.md)

`response_format` for this turn's requests, computed once up front from
`options.schema` (see `suppressResponseFormatWithTools`). Absent when no
schema was requested, or when tools suppress it.

---

### responseFormatSchema?

> `optional` **responseFormatSchema?**: `Record`\<`string`, `unknown`\>

The JSON Schema behind `responseFormat`, kept so the turn can fall back to
spelling it into the system prompt when the vendor rejects
`response_format` outright — the recovery generate() already applies.

---

### schemaResponseFormat?

> `optional` **schemaResponseFormat?**: [`OpenAICompatResponseFormat`](OpenAICompatResponseFormat.md)

The wire format for the caller's schema, which a step can send even when
`responseFormat` is absent (a generate() middleware that removed every
tool restores it). A rejection of it is recovered like one of
`responseFormat`.

---

### onModelObserved?

> `optional` **onModelObserved?**: (`model`) => `void`

Fired once per step that echoes a `model` field on the wire (SSE
`chunk.model`, captured by `parseSSEStream` into `OpenAICompatSSEResult.model`).
Lets the caller learn what the SERVER actually served, distinct from the
pre-call resolved/requested `modelId` — a gateway or router can rewrite
an alias to a concrete model id. Not called when a step's response omits
`model` (some backends don't echo it), so the caller must keep its own
fallback.

#### Parameters

##### model

`string`

#### Returns

`void`

---

### middlewareStep?

> `optional` **middlewareStep?**: [`OpenAICompatMiddlewareStep`](OpenAICompatMiddlewareStep.md)

Present when model middleware is configured: each step runs through it.

---

### pushStepFinish?

> `optional` **pushStepFinish?**: (`pushChunk`) => `void`

Pushes a step's finish marker after a step that ran without middleware
(the middleware path pushes its own), so the stream counts as committed
once any step has finished, even one that only called tools.

#### Parameters

##### pushChunk

(`chunk`) => `void`

#### Returns

`void`

---

### dispatchTools?

> `optional` **dispatchTools?**: `boolean`

False on a run that declares no tools (generate()'s tool-free schema
re-ask): a tool call the backend returns anyway is not run, and the
step's text is the answer. Omitted means tool calls are run.

---

### onReaskRolledBack?

> `optional` **onReaskRolledBack?**: () => `void`

Called when a tools-off re-ask is discarded and the turn goes back to the
step before it, so state kept per step outside the loop can go back too.

#### Returns

`void`

---

### onResponseFormatDropped?

> `optional` **onResponseFormatDropped?**: () => `void`

Called when the vendor rejected `response_format` and the loop resent
the step with the schema in the system prompt, so a caller that also
falls back that way knows the loop already did.

#### Returns

`void`
