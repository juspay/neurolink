[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / TranscribeResult

# Type Alias: TranscribeResult

> **TranscribeResult** = [`STTResult`](STTResult.md) & `object`

The result of `transcribe()`: an `STTResult` plus what the layers did to it.

## Type Declaration

### raw

> **raw**: `string`

Engine text before any correction.

### corrected?

> `optional` **corrected?**: `string`

Present when the correction changed the text; `text` then holds the corrected version.

### languageDetected?

> `optional` **languageDetected?**: `boolean`

`false` when the engine reported a low language-detection score.

### languageScores?

> `optional` **languageScores?**: [`STTLanguageScore`](STTLanguageScore.md)[]

### decisions?

> `optional` **decisions?**: [`STTDecisionRecord`](STTDecisionRecord.md)[]

### engine

> **engine**: [`STTEngineInfo`](STTEngineInfo.md)

### timings

> **timings**: [`TranscribeTimings`](TranscribeTimings.md)

### steps

> **steps**: `string`[]

Human-readable trail of what happened ("dictionary 2/2", "rewrite timed out · kept text").

### outputs?

> `optional` **outputs?**: `Record`\<`string`, [`STTOutputRendering`](STTOutputRendering.md)\>

One rendering per `output.languages` entry, keyed by the tag as given.

### missingCredentials?

> `optional` **missingCredentials?**: [`STTCredentialSkippedPass`](STTCredentialSkippedPass.md)[]

The correction passes that did not run because the instance is strict
(`strictCredentials`) and the call gave no credentials for their model.
The transcript is still returned (correction fails open); this is how a
host tells "correction skipped for missing credentials" from "nothing
to correct". Absent when every pass that was wanted could run.

### formatted?

> `optional` **formatted?**: [`STTFormattedText`](STTFormattedText.md)

With `correction.format`: the text as it should be typed. `text` is unchanged by it.

### passes?

> `optional` **passes?**: [`STTPassReport`](STTPassReport.md)[]

With `correction.format`: what the formatting pass did and what it cost.

### rereads?

> `optional` **rereads?**: [`STTReread`](STTReread.md)[]

With `chunking: "utterances"`: audio sent to an engine a second time. Absent when there was none.
