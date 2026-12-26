[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTHandler

# Type Alias: STTHandler

> **STTHandler** = `object`

## Properties

### maxAudioDuration?

> `optional` **maxAudioDuration?**: `number`

---

### supportsStreaming?

> `optional` **supportsStreaming?**: `boolean`

## Methods

### transcribe()

> **transcribe**(`audio`, `options`, `context?`): `Promise`\<[`STTResult`](STTResult.md)\>

#### Parameters

##### audio

`ArrayBuffer` \| `Buffer`\<`ArrayBufferLike`\>

##### options

[`STTOptions`](STTOptions.md)

##### context?

[`STTCallContext`](STTCallContext.md)

#### Returns

`Promise`\<[`STTResult`](STTResult.md)\>

---

### transcribeStream()?

> `optional` **transcribeStream**(`audioStream`, `options`, `context?`): `AsyncIterable`\<[`TranscriptionSegment`](TranscriptionSegment.md)\>

#### Parameters

##### audioStream

`AsyncIterable`\<`Buffer`\<`ArrayBufferLike`\>\>

##### options

[`STTOptions`](STTOptions.md)

##### context?

[`STTStreamContext`](STTStreamContext.md)

#### Returns

`AsyncIterable`\<[`TranscriptionSegment`](TranscriptionSegment.md)\>

---

### getSupportedLanguages()?

> `optional` **getSupportedLanguages**(): `Promise`\<[`STTLanguage`](STTLanguage.md)[]\>

#### Returns

`Promise`\<[`STTLanguage`](STTLanguage.md)[]\>

---

### getSupportedFormats()

> **getSupportedFormats**(): [`TTSAudioFormat`](TTSAudioFormat.md)[]

#### Returns

[`TTSAudioFormat`](TTSAudioFormat.md)[]

---

### isConfigured()

> **isConfigured**(): `boolean`

#### Returns

`boolean`

---

### describeConfiguration()?

> `optional` **describeConfiguration**(): `string`

What would make `isConfigured()` true, in the handler's own words — the
env var or key for a hosted engine, the files and their download URLs for
a local one. Appended to the "not configured" error so the caller is told
what to do rather than "set the required API keys".

#### Returns

`string`

---

### languageProbeModel()?

> `optional` **languageProbeModel**(): `string` \| `undefined`

The model name that runs this engine in language-identification-only
mode (no transcript, just the language verdict and scores, in a fraction
of the time), when the server has one. The batch path probes with it
before deciding which engine transcribes.

#### Returns

`string` \| `undefined`

---

### dispose()?

> `optional` **dispose**(): `void` \| `Promise`\<`void`\>

Releases what the handler holds (a worker thread, a loaded model). The
SDK calls it on handlers it builds for a single call; handlers registered
with `STTProcessor.registerHandler` are shared and never disposed by it.

#### Returns

`void` \| `Promise`\<`void`\>
