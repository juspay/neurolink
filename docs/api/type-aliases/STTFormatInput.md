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
