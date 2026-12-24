[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTStreamingOptions

# Type Alias: STTStreamingOptions

> **STTStreamingOptions** = `object`

Client-side streaming for engines without a native stream (and tuning for the adapter).

## Properties

### sentencePass?

> `optional` **sentencePass?**: [`STTSentencePassOptions`](STTSentencePassOptions.md)

Chunked dictation with formatting: see `STTSentencePassOptions`. Off unless given.

---

### languageHistory?

> `optional` **languageHistory?**: `boolean`

Chunked adapter: work out the language this stream has been confidently
heard in lately and give it to the primary engine with each utterance
(`STTOptions.languageHistory`), so a short unsure one follows the
speaker instead of a guess. Default false.

---

### reviseLanguages?

> `optional` **reviseLanguages?**: `boolean`

With `languageHistory`: once the stream's language is clear, read again
the recent unsure utterances that went another way and send each as a
second `corrected` event with `revision: true` and its `language`. Meant
for calls and files; a dictation's `corrected` events drive typing.
Each is announced as a `reread` event. Default false.

---

### rereadShort?

> `optional` **rereadShort?**: `boolean`

Chunked adapter: an utterance with under a second of speech and at most
three words, labelled with an Indian language the stream has not spoken,
is read again pinned to Hindi and, when that reads nothing, to each
language the stream has spoken (the shortest reading wins). Detection on
a fraction of a second of "haan" or "okay" lands on an unrelated
language, and decoding in it writes nonsense. The `final` waits for it;
each reading is announced as a `reread` event. Default false.

---

### reportRereads?

> `optional` **reportRereads?**: `boolean`

Also send a `reread` event when an utterance the engine failed or looped
on is sent again as two halves. The passes asked for by
`sentencePass` and `reviseLanguages` are always announced. Default false.

---

### mode?

> `optional` **mode?**: `"auto"` \| `"native"` \| `"chunked"`

`"auto"` uses the handler's native stream when it has one, else the chunked adapter.

---

### sampleRate?

> `optional` **sampleRate?**: `number`

Sample rate of the incoming PCM16LE frames. Default 16000.

---

### endSilenceMs?

> `optional` **endSilenceMs?**: `number`

Silence that ends an utterance. Default 750.

---

### intervalMs?

> `optional` **intervalMs?**: `number`

Cadence of interim passes on the current utterance. Default 900.

---

### softCutSeconds?

> `optional` **softCutSeconds?**: `number`

After this many seconds a turn ends at the next short pause. Default 16.

---

### maxUtteranceSeconds?

> `optional` **maxUtteranceSeconds?**: `number`

Hard cut at the quietest recent block, remainder carried over. Default 28.

---

### onsetRms?

> `optional` **onsetRms?**: `number`

Absolute RMS floor for speech onset. Default 0.006.

---

### prerollMs?

> `optional` **prerollMs?**: `number`

Audio kept before the detected onset. Default 350.

---

### minSpeechMs?

> `optional` **minSpeechMs?**: `number`

Shortest utterance worth a pass. Default 250.

---

### concurrency?

> `optional` **concurrency?**: `number`

Engine passes allowed in flight at once. Live streaming keeps 1 (the
default), so a caption never shows a stale pass; the file path
(`chunking: "utterances"`) raises it so utterances are transcribed and
corrected in parallel.

---

### finalRetries?

> `optional` **finalRetries?**: `number`

Times a failed final pass is tried again before the utterance is
reported as silence. Live streaming keeps 0 (a stale retry would delay
the next utterance); the file path uses 1.

---

### vad?

> `optional` **vad?**: [`STTVadOptions`](STTVadOptions.md)

Which speech detector finds utterances, and its thresholds. Default: Silero when it loads, else the energy gate.

---

### normalize?

> `optional` **normalize?**: `boolean`

Raise quiet utterances to a speech level before an engine hears them
(gain only goes up, capped at 8×, peaks limited). Far-field and
low-gain microphones are the usual case. Default true.
