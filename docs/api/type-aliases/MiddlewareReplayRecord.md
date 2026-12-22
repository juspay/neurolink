[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / MiddlewareReplayRecord

# Type Alias: MiddlewareReplayRecord

> **MiddlewareReplayRecord** = `object`

What one opted-in layer's `transformParams` changed, compared with that
layer's own input. Tools are keyed by registry name; a reorder is not a
change, and equal values are no change.

## Properties

### layerId

> `readonly` **layerId**: `string`

---

### tools

> `readonly` **tools**: `object`

#### added

> `readonly` **added**: readonly [`MiddlewareReplayTool`](MiddlewareReplayTool.md)[]

#### removed

> `readonly` **removed**: readonly `string`[]

#### replaced

> `readonly` **replaced**: readonly [`MiddlewareReplayTool`](MiddlewareReplayTool.md)[]

#### cleared?

> `readonly` `optional` **cleared?**: `true`

Set when the layer returned no tool list at all where its input had
one, so a replay hands inner layers no list rather than an empty one.

---

### toolChoice?

> `readonly` `optional` **toolChoice?**: [`MiddlewareReplayChange`](MiddlewareReplayChange.md)\<[`LanguageModelV3ToolChoice`](LanguageModelV3ToolChoice.md)\>

---

### promptChanged?

> `readonly` `optional` **promptChanged?**: `true`

Set when the layer changed the prompt, or the prompt could not be copied or
read to tell: one holding a class instance, a function or a getter cannot
be. The change itself is not recorded:
a resend that must keep it starts from the prompt the request carried.

---

### sampling

> `readonly` **sampling**: `object`

#### maxOutputTokens?

> `readonly` `optional` **maxOutputTokens?**: [`MiddlewareReplayChange`](MiddlewareReplayChange.md)\<`number`\>

#### temperature?

> `readonly` `optional` **temperature?**: [`MiddlewareReplayChange`](MiddlewareReplayChange.md)\<`number`\>

#### topP?

> `readonly` `optional` **topP?**: [`MiddlewareReplayChange`](MiddlewareReplayChange.md)\<`number`\>

#### seed?

> `readonly` `optional` **seed?**: [`MiddlewareReplayChange`](MiddlewareReplayChange.md)\<`number`\>

#### presencePenalty?

> `readonly` `optional` **presencePenalty?**: [`MiddlewareReplayChange`](MiddlewareReplayChange.md)\<`number`\>

#### frequencyPenalty?

> `readonly` `optional` **frequencyPenalty?**: [`MiddlewareReplayChange`](MiddlewareReplayChange.md)\<`number`\>

#### stopSequences?

> `readonly` `optional` **stopSequences?**: [`MiddlewareReplayChange`](MiddlewareReplayChange.md)\<readonly `string`[]\>
