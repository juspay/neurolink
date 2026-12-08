[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTranscribeFileResult

# Type Alias: DashboardTranscribeFileResult

> **DashboardTranscribeFileResult** = `object`

Mirrors `TranscribeResult` as `POST /api/agent/transcribe` returns it in the
`{ data }` envelope — a whole recording, with what the layers did to it.

## Properties

### text

> **text**: `string`

---

### raw

> **raw**: `string`

Engine text before any correction.

---

### corrected?

> `optional` **corrected?**: `string`

Present when the correction changed the text; `text` then holds the corrected version.

---

### language?

> `optional` **language?**: `string`

---

### languageDetected?

> `optional` **languageDetected?**: `boolean`

---

### duration?

> `optional` **duration?**: `number`

---

### segments?

> `optional` **segments?**: [`DashboardTranscribeSegment`](DashboardTranscribeSegment.md)[]

---

### decisions?

> `optional` **decisions?**: [`DashboardTranscribeDecision`](DashboardTranscribeDecision.md)[]

---

### engine

> **engine**: `object`

#### provider

> **provider**: `string`

#### model?

> `optional` **model?**: `string`

#### fallbackUsed?

> `optional` **fallbackUsed?**: `boolean`

#### secondOpinion?

> `optional` **secondOpinion?**: `string`

---

### timings

> **timings**: [`DashboardTranscribeTimings`](DashboardTranscribeTimings.md)

---

### steps

> **steps**: `string`[]

Human-readable trail ("dictionary 2/2", "rewrite timed out · kept text").

---

### outputs?

> `optional` **outputs?**: `Record`\<`string`, [`DashboardTranscribeOutput`](DashboardTranscribeOutput.md)\>
