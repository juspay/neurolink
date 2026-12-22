[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAICompatMiddlewareStep

# Type Alias: OpenAICompatMiddlewareStep

> **OpenAICompatMiddlewareStep** = (`step`) => `Promise`\<[`OpenAICompatSSEResult`](OpenAICompatSSEResult.md)\>

Runs one step of the stream loop through the caller's model middleware
(transformParams, wrapStream, and the built-ins such as lifecycle and
analytics), the way generate() applies them once per step. The step's
deltas reach the turn through `pushChunk` after the middleware saw them.

## Parameters

### step

#### conversation

[`OpenAICompatChatMessage`](OpenAICompatChatMessage.md)[]

#### tools

[`OpenAICompatChatTool`](OpenAICompatChatTool.md)[] \| `undefined`

The tools this step's request declares, including any hydrated mid-turn.

#### toolNameFromWire

`Map`\<`string`, `string`\>

Wire tool name → registry name for every name the turn has sent. The
step adds the names it sends.

#### pushChunk

(`chunk`) => `void`

#### run

[`OpenAICompatStepRun`](OpenAICompatStepRun.md)

#### responseFormat?

[`OpenAICompatResponseFormat`](OpenAICompatResponseFormat.md)

The response format this step sends, before any middleware.

#### toolChoice?

[`OpenAICompatToolChoiceWire`](OpenAICompatToolChoiceWire.md)

The tool choice this step sends, before any middleware.

#### toolFree?

`boolean`

True when this request declares no tools, whatever a middleware adds.

#### onFailedUsage?

(`usage`) => `void`

Usage the step spent before it failed (inspections a middleware completed),
billed by the loop when the step settles. Called at most once per step.

#### replay?

`ReadonlyMap`\<`string`, [`MiddlewareReplayRecord`](MiddlewareReplayRecord.md)\>

The schema resend only: the records, by layer id, of the request
whose rejection escaped the previous attempt of this step. An opted-in
layer with a record applies it instead of running `transformParams`.

#### fit?

(`conversation`, `tools`, `format`, `maxTokens`) => [`OpenAICompatChatMessage`](OpenAICompatChatMessage.md)[]

Fits a request made around the step (a wrapStream inspecting the reply)
to the window, by what it sends. Returns the given list itself when it
fits.

## Returns

`Promise`\<[`OpenAICompatSSEResult`](OpenAICompatSSEResult.md)\>
