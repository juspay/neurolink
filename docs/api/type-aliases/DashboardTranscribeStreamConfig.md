[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTranscribeStreamConfig

# Type Alias: DashboardTranscribeStreamConfig

> **DashboardTranscribeStreamConfig** = `object`

Mirrors `ServerTranscribeStreamConfig` plus the stream's `mode`: the JSON a
client sends as the WebSocket's first text frame, and the body of
`POST /api/agent/transcribe` minus the audio.

## Properties

### mode?

> `optional` **mode?**: `"live"` \| `"file"`

---

### provider?

> `optional` **provider?**: `string`

---

### model?

> `optional` **model?**: `string`

---

### language?

> `optional` **language?**: `string`

---

### prompt?

> `optional` **prompt?**: `string`

---

### dictionary?

> `optional` **dictionary?**: [`DashboardTranscribeDictionaryEntry`](DashboardTranscribeDictionaryEntry.md)[]

---

### correction?

> `optional` **correction?**: [`DashboardTranscribeCorrectionOptions`](DashboardTranscribeCorrectionOptions.md)

---

### fallback?

> `optional` **fallback?**: [`DashboardTranscribeFallback`](DashboardTranscribeFallback.md)

---

### routing?

> `optional` **routing?**: `object`

#### probe?

> `optional` **probe?**: `boolean`

---

### chunking?

> `optional` **chunking?**: `"engine"` \| `"utterances"`

---

### output?

> `optional` **output?**: `object`

#### languages

> **languages**: `string`[]

---

### diarization?

> `optional` **diarization?**: `boolean`

---

### wordTimestamps?

> `optional` **wordTimestamps?**: `boolean`

---

### streaming?

> `optional` **streaming?**: `object`

Live tuning: the PCM rate, and the silence that ends an utterance.

#### sampleRate?

> `optional` **sampleRate?**: `number`

#### endSilenceMs?

> `optional` **endSilenceMs?**: `number`
