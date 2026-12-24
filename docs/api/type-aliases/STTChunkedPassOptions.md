[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTChunkedPassOptions

# Type Alias: STTChunkedPassOptions

> **STTChunkedPassOptions** = `object`

What the adapter tells `run` about a pass.

## Properties

### utterance

> **utterance**: `number`

---

### final

> **final**: `boolean`

---

### engine

> **engine**: [`STTStreamEngineRole`](STTStreamEngineRole.md)

---

### seconds

> **seconds**: `number`

Audio length of the utterance so far.

---

### languagePrior?

> `optional` **languagePrior?**: `string`

The last confidently detected language of this stream, for engines that take a prior.

---

### languageHistory?

> `optional` **languageHistory?**: `string`

The stream's settled language of late (`streaming.languageHistory`), for the primary.

---

### languageHint?

> `optional` **languageHint?**: `string`

Transcribe in this language rather than detecting one: set on the
fallback role once the utterance (or the stream) is settled as that
language, so a short pass cannot drift into another script, and on the
primary for a `reread`.

---

### reread?

> `optional` **reread?**: `Extract`\<[`STTReread`](STTReread.md)\[`"pass"`\], `"revision"` \| `"short"`\>

Audio already read once: `revision` is an earlier utterance read again
in the stream's language (`streaming.reviseLanguages`), `short` a very
short one read again pinned (`streaming.rereadShort`).
