[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAICompatSSEResult

# Type Alias: OpenAICompatSSEResult

> **OpenAICompatSSEResult** = `object`

## Properties

### text

> **text**: `string`

---

### reasoning

> **reasoning**: `string`

Accumulated reasoner-model output (`reasoning_content` / `reasoning` deltas).

---

### toolCalls

> **toolCalls**: `Map`\<`number`, \{ `id`: `string`; `name`: `string`; `argsBuffered`: `string`; \}\>

---

### finishReason

> **finishReason**: `"stop"` \| `"length"` \| `"tool_calls"` \| `"function_call"` \| `"content_filter"` \| `null`

---

### usage?

> `optional` **usage?**: [`OpenAICompatUsage`](OpenAICompatUsage.md)

---

### id?

> `optional` **id?**: `string`

Response id from the first stream chunk that carried one.

---

### model?

> `optional` **model?**: `string`

Served model from the first stream chunk that carried one.

---

### deliveredText?

> `optional` **deliveredText?**: `string`

The step's text as the caller received it, when model middleware
forwarded something other than the provider's `text` (a redaction in
`wrapStream`). The turn's answer is this text; the loop's own decisions
still read the provider's `text`.

---

### deliveredReasoning?

> `optional` **deliveredReasoning?**: `string`

The step's reasoning as a generate() middleware returned it, when that
differs from the provider's `reasoning`. An empty string is a removal.
The next request replays this reasoning, not the provider's.

---

### auxiliaryUsage?

> `optional` **auxiliaryUsage?**: [`OpenAICompatUsage`](OpenAICompatUsage.md)

Usage of requests a middleware made on the way (a `doGenerate` awaited in
`wrapStream`), already inside `usage`; the loop adds it to the provider
requests it counted itself.

---

### requestBody?

> `optional` **requestBody?**: `Record`\<`string`, `unknown`\>

The request body the step sent, for generate() middleware; never streamed.

---

### wireRequestBody?

> `optional` **wireRequestBody?**: `Record`\<`string`, `unknown`\>

The body as it went out when the wire form differs from `requestBody` (a
/responses request); generate() middleware is shown this one.

---

### responseBody?

> `optional` **responseBody?**: `unknown`

The JSON-wire response body, for generate() middleware; never streamed.

---

### requestFormat?

> `optional` **requestFormat?**: [`OpenAICompatResponseFormat`](OpenAICompatResponseFormat.md)

The `response_format` the request that produced this reply carried.

---

### requestHadTools?

> `optional` **requestHadTools?**: `boolean`

Whether the request that produced this reply declared any tool.

---

### responsesTurn?

> `optional` **responsesTurn?**: [`OpenAIResponsesTurn`](OpenAIResponsesTurn.md)

Responses API only: what the next request must send back for this turn.

---

### sentOverrides?

> `optional` **sentOverrides?**: [`OpenAICompatSentOverrides`](OpenAICompatSentOverrides.md)

With model middleware: what the request that produced this reply sent in
place of the loop's own, for the next step's context guard.
