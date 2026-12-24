[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTCorrectionDeps

# Type Alias: STTCorrectionDeps

> **STTCorrectionDeps** = `object`

What the correction layer needs from the SDK, injected by `NeuroLink` so the
layer itself stays free of provider plumbing and can be exercised with
stand-ins. `decide` is `tryDecide` (returns `null` on any failure);
`rewrite` streams the text so far (cumulative, not deltas) through `onPartial`
when the caller wants it.

## Properties

### decide

> **decide**: (`opts`) => `Promise`\<\{ `answers`: `Record`\<`string`, `unknown`\>; \} \| `null`\>

#### Parameters

##### opts

###### state

`Record`\<`string`, `unknown`\>

###### questions

`Record`\<`string`, `unknown`\>

###### timeoutMs?

`number`

###### signal?

`AbortSignal`

###### provider?

`string`

`correction.decideWith`.

###### model?

`string`

#### Returns

`Promise`\<\{ `answers`: `Record`\<`string`, `unknown`\>; \} \| `null`\>

---

### rewrite

> **rewrite**: (`opts`) => `Promise`\<`string`\>

#### Parameters

##### opts

###### system

`string`

###### user

`string`

###### provider?

`string`

###### model?

`string`

###### maxTokens

`number`

###### timeoutMs

`number`

###### onPartial?

(`text`) => `void`

###### pass?

[`STTModelPass`](STTModelPass.md)

Which pass is calling; a missing credential is reported under it. Default `"rewrite"`.

###### onUsage?

(`call`) => `void`

Called once when the call answered, with what it used.

###### signal?

`AbortSignal`

Cancels the call in flight (a stream torn down), as well as its timeout.

#### Returns

`Promise`\<`string`\>

---

### render?

> `optional` **render?**: (`opts`) => `Promise`\<`unknown`\>

A structured text call for output rendering: the parsed object the
schema describes. Absent, renderings report `"error"`.

#### Parameters

##### opts

###### system

`string`

###### user

`string`

###### schema

[`ZodUnknownSchema`](ZodUnknownSchema.md)

###### provider?

`string`

###### model?

`string`

###### maxTokens

`number`

###### timeoutMs

`number`

###### signal?

`AbortSignal`

#### Returns

`Promise`\<`unknown`\>
