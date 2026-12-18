[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / TranscribeStreamOptions

# Type Alias: TranscribeStreamOptions

> **TranscribeStreamOptions** = `Omit`\<[`TranscribeOptions`](TranscribeOptions.md), `"audio"`\> & `object`

`transcribeStream()` takes frames instead of a whole buffer.

## Type Declaration

### audio

> **audio**: `AsyncIterable`\<`Buffer` \| `Uint8Array`\>

### document?

> `optional` **document?**: `boolean` \| [`STTDocumentOptions`](STTDocumentOptions.md)

Read the whole dictation again once the audio has ended and report it
as one `document` event (see `STTDocumentOptions`). `true` uses the
defaults. Off unless given.
