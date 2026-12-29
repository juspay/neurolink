[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTReread

# Type Alias: STTReread

> **STTReread** = `object`

Audio already transcribed once that an engine read again: what a host that
bills by the second adds to the length of the audio it was given. Only
answered requests are reported: one the engine refused, or that timed out
or failed, is not. A reading that came back and was not used is.

## Properties

### pass

> **pass**: `"sentence"` \| `"whole"` \| `"revision"` \| `"short"` \| `"halves"`

`sentence` / `whole`: the sentence pass read a group of utterances as one
clip. `revision`: an earlier utterance read again in the stream's
settled language. `short`: a very short utterance heard in a language
the stream has not spoken, read again pinned. `halves`: an utterance the engine failed or looped on,
sent again as two halves.

---

### utterances

> **utterances**: `number`[]

---

### seconds

> **seconds**: `number`

Seconds of audio the engine answered for. `halves`: of the halves that were answered, one or both.

---

### engine

> **engine**: `string`

The engine that read it.
