[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTFormatInput

# Type Alias: STTFormatInput

> **STTFormatInput** = `object`

Input to the formatting pass: a corrected text and where it is going.

## Properties

### text

> **text**: `string`

The transcript after the ordinary correction.

---

### format

> **format**: [`STTFormatOptions`](STTFormatOptions.md)

---

### dictionary?

> `optional` **dictionary?**: [`STTDictionaryEntry`](STTDictionaryEntry.md)[]

---

### options?

> `optional` **options?**: [`STTCorrectionOptions`](STTCorrectionOptions.md)

The call's correction settings: `context`, `guard`, `decideTimeoutMs` and `cleanup` apply here too.

---

### state?

> `optional` **state?**: [`STTFormatStreamState`](STTFormatStreamState.md)

Streaming: whether anything was typed before this utterance. Omitted: this is the first text.

---

### turn?

> `optional` **turn?**: `Promise`\<`void`\>

Streaming: resolves once every earlier utterance has been formatted, so `state` is read in order.

---

### rewriteInstead?

> `optional` **rewriteInstead?**: (`text`, `whole`) => `Promise`\<[`STTCorrectionOutput`](STTCorrectionOutput.md)\>

The ordinary correction with its rewrite, when that was left to this
pass (`format.replacesRewrite`): run only if the meaning pass is not
kept, on each block of text between spoken breaks. `whole` is true when
the text is the only block.

#### Parameters

##### text

`string`

##### whole

`boolean`

#### Returns

`Promise`\<[`STTCorrectionOutput`](STTCorrectionOutput.md)\>

---

### correctBlock?

> `optional` **correctBlock?**: (`text`, `how`) => `Promise`\<[`STTCorrectionOutput`](STTCorrectionOutput.md)\>

The ordinary correction, when `text` has not been through it
(`profile: "dictation"` with `format.replacesRewrite`): run on each block
between spoken breaks once the commands are applied. `rewrite: false`
asks for the dictionary alone, the rewrite being the meaning pass's.

#### Parameters

##### text

`string`

##### how

###### whole

`boolean`

###### rewrite

`boolean`

###### secondOpinion?

`string`

#### Returns

`Promise`\<[`STTCorrectionOutput`](STTCorrectionOutput.md)\>

---

### secondOpinion?

> `optional` **secondOpinion?**: `string`

With `correctBlock`: the other reading of the same audio, given to the correction when `text` is one block.
