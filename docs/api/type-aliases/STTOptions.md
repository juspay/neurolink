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
engine with a concurrency limit (`STTEndpointConfig.maxConcurrent`)
serves it before `"batch"` work (whole files), the default.
`transcribeStream()` sets it; a caller rarely needs to.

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
kn: 0.8 }`). They raise a language's odds and never forbid one, and are
ignored when `language` is pinned. Three things use them: the language
an engine's scores point to is chosen with the weights applied (which
also decides `routing.engines`); an engine that takes a prior
(`priorLanguageForm`) is given the heaviest language until the speech
itself has shown one; and an endpoint that declares
`languagePreferences` receives the whole map.

---

### languageHistory?

> `optional` **languageHistory?**: `string`

With `languagePreferences`: the language this stream's speaker has been
confidently heard speaking lately, sent as a `history` form field to an
endpoint that declares `languagePreferences`. The engine uses it only to
settle an utterance it is unsure about; a confident reading of another
language still wins. `streaming.languageHistory` fills it in per
utterance. Ignored when `language` is pinned.

---

### languageCandidates?

> `optional` **languageCandidates?**: readonly `string`[]

With `languagePreferences`: the only languages identification may choose,
sent as a `candidates` form field to an endpoint that declares
`languagePreferences`. For a speaker whose own languages are established,
so a short piece is never read in a language they do not speak. Every
other engine ignores it, as does a call that pins `language`.

---

### abortSignal?

> `optional` **abortSignal?**: `AbortSignal`

Cancels the request, for handlers that honour one: a request still
waiting for a slot on a server with a concurrency limit leaves the queue,
and one already sent is dropped. A live stream passes its own, so a
cancelled stream stops paying for passes nobody will read.

On `transcribe()` and `transcribeStream()` it is a cancel on every engine:
aborting it ends the call with its reason. A timeout signal used as a soft
deadline therefore no longer lets a stream carry on with partial text.
A handler called directly reads it only if it is OpenAI-compatible.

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
