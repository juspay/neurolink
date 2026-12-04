[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTOptions

# Type Alias: STTOptions

> **STTOptions** = `object`

STT configuration options

## Properties

### enabled?

> `optional` **enabled?**: `boolean`

Enable STT processing

---

### priority?

> `optional` **priority?**: `"live"` \| `"batch"`

`"live"`: a pass someone is waiting on (a caption, a dictation); an
engine with a concurrency limit serves it before `"batch"` work (whole
files), the default.

---

### provider?

> `optional` **provider?**: `string`

Override STT provider

---

### language?

> `optional` **language?**: `string`

Language code for transcription (e.g., "en-US")

---

### format?

> `optional` **format?**: [`TTSAudioFormat`](TTSAudioFormat.md)

Audio format of input

---

### sampleRate?

> `optional` **sampleRate?**: `number`

Sample rate in Hz

---

### punctuation?

> `optional` **punctuation?**: `boolean`

Enable punctuation in transcription

---

### punctuate?

> `optional` **punctuate?**: `boolean`

Enable punctuation (alias)

---

### profanityFilter?

> `optional` **profanityFilter?**: `boolean`

Enable profanity filter

---

### speakerDiarization?

> `optional` **speakerDiarization?**: `boolean`

Enable speaker diarization

---

### diarization?

> `optional` **diarization?**: `boolean`

Enable speaker diarization (alias)

---

### speakerCount?

> `optional` **speakerCount?**: `number`

Number of speakers (for diarization)

---

### wordTimestamps?

> `optional` **wordTimestamps?**: `boolean`

Enable word-level timestamps

---

### model?

> `optional` **model?**: `string`

Model variant to use

---

### vocabulary?

> `optional` **vocabulary?**: `string`[]

Custom vocabulary/phrases

---

### prompt?

> `optional` **prompt?**: `string`

Context prompt for engines that bias on one (Whisper and other
OpenAI-compatible servers). Engines without a prompt ignore it;
`vocabulary` terms are appended by the handlers that accept a prompt.

---

### languagePrior?

> `optional` **languagePrior?**: `string`

The language a previous utterance was confidently detected as. Engines
that take a prior (the IndicConformer wrapper, through its
`priorLanguageForm`) keep it unless the audio clearly says otherwise;
every other engine ignores it. Only sent when no `language` is pinned.

---

### languagePreferences?

> `optional` **languagePreferences?**: `Readonly`\<`Record`\<`string`, `number`\>\>

The speaker's likely languages, code → weight in (0, 1] (`{ en: 1, hi: 1,
kn: 0.8 }`). They raise a language's odds and never forbid one. Sent only
to an endpoint that declares `languagePreferences`; every other engine
ignores it. Ignored when `language` is pinned.

---

### languagePreferencesShadow?

> `optional` **languagePreferencesShadow?**: `boolean`

With `languagePreferences`: the engine works out and logs what the
preferences would choose but answers as it would without them.

---

### languageHistory?

> `optional` **languageHistory?**: `string`

With `languagePreferences`: the language this stream's speaker has been
confidently heard speaking lately. The engine uses it only to settle an
utterance it is unsure about, and only when the language is among what
it heard; a confident reading of another language still wins.

---

### timeoutMs?

> `optional` **timeoutMs?**: `number`

Per-request timeout in milliseconds, for handlers that honour one.

---

### confidenceThreshold?

> `optional` **confidenceThreshold?**: `number`

Minimum confidence threshold

---

### maxAudioBytes?

> `optional` **maxAudioBytes?**: `number`

Maximum audio buffer size in bytes. STTProcessor rejects buffers over
this limit before any provider call, preventing OOM on multi-GB inputs.
Default: 25_000_000 (matches Whisper's documented 25MB ceiling).
