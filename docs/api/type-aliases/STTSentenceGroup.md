[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTSentenceGroup

# Type Alias: STTSentenceGroup

> **STTSentenceGroup** = `object`

One sentence of a dictation's sentence pass, as `runTranscribeStream` tracks it.

## Properties

### index

> **index**: `number`

---

### utterances

> **utterances**: `number`[]

The pieces (utterance numbers) the sentence is made of, in order.

---

### steps

> **steps**: `string`[]

What the sentence pass did, for the document's steps.

---

### text?

> `optional` **text?**: `string`

Set once corrected: the sentence as typed.

---

### formatted?

> `optional` **formatted?**: [`STTFormattedText`](STTFormattedText.md)

---

### report?

> `optional` **report?**: [`STTPassReport`](STTPassReport.md)

---

### reread?

> `optional` **reread?**: `boolean`

The sentence was transcribed again as one clip, and that reading was used.

---

### revised?

> `optional` **revised?**: `boolean`

One of its pieces was read again later, in the stream's settled language.

---

### failed?

> `optional` **failed?**: `boolean`
