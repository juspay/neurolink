[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAICompatStepRun

# Type Alias: OpenAICompatStepRun

> **OpenAICompatStepRun** = (`overrides`) => `Promise`\<[`OpenAICompatSSEResult`](OpenAICompatSSEResult.md)\>

One step's wire call, run with the prompt and sampling a middleware chose
for that step. `conversation` is absent when the middleware left the prompt
untouched, so the loop's own conversation is sent byte for byte.

## Parameters

### overrides

#### conversation?

[`OpenAICompatChatMessage`](OpenAICompatChatMessage.md)[]

#### options?

[`StreamOptions`](StreamOptions.md)

#### responseFormat?

[`OpenAICompatResponseFormat`](OpenAICompatResponseFormat.md) \| `null`

The response format a generate() middleware chose for this step: null
when it cleared the format, omitted when it left it unchanged.

#### tools?

[`OpenAICompatChatTool`](OpenAICompatChatTool.md)[] \| `null`

The tools a generate() middleware declared for this step: null when it
removed them all, omitted when it left them unchanged.

#### toolChoice?

[`OpenAICompatToolChoiceWire`](OpenAICompatToolChoiceWire.md) \| `null`

The tool choice a generate() middleware set for this step: null when it
cleared the choice, omitted when it left it unchanged.

#### abortSignal?

`AbortSignal`

The abort signal a generate() middleware handed the step's model call,
composed with the turn's own: either one cancels the request.

#### stepTimeoutMs?

`number` \| `null`

generate() only: the per-request budget a middleware set through
`providerOptions.neurolink.timeoutMs`, replacing the step's own; `null`
when it removed the field, which means the provider's default budget.

#### replayRecords?

`ReadonlyMap`\<`string`, [`MiddlewareReplayRecord`](MiddlewareReplayRecord.md)\>

The replay records of the middleware invocation sending this request,
kept with the request so a rejection carries its own.

#### pushChunk

(`chunk`) => `void`

## Returns

`Promise`\<[`OpenAICompatSSEResult`](OpenAICompatSSEResult.md)\>
