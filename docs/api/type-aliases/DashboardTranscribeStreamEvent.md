[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTranscribeStreamEvent

# Type Alias: DashboardTranscribeStreamEvent

> **DashboardTranscribeStreamEvent** = \{ `type`: `"interim"`; `utterance`: `number`; `text`: `string`; `committed`: `string`; `tail`: `string`; `seconds`: `number`; `latencyMs`: `number`; `engine`: `string`; \} \| \{ `type`: `"language"`; `utterance`: `number`; `language`: `string`; `detected`: `boolean`; `scores?`: `object`[]; \} \| \{ `type`: `"final"`; `utterance`: `number`; `text`: `string`; `segment`: [`DashboardTranscribeSegment`](DashboardTranscribeSegment.md); `language?`: `string`; `languageDetected?`: `boolean`; `engine`: `string`; `fallbackUsed?`: `boolean`; `seconds`: `number`; `vad?`: `string`; `speechSeconds?`: `number`; `alternative?`: \{ `engine`: `string`; `text`: `string`; \}; \} \| \{ `type`: `"correcting"`; `utterance`: `number`; `text`: `string`; \} \| \{ `type`: `"corrected"`; `utterance`: `number`; `raw`: `string`; `text`: `string`; `decisions`: [`DashboardTranscribeDecision`](DashboardTranscribeDecision.md)[]; `steps`: `string`[]; `timings`: [`DashboardTranscribeTimings`](DashboardTranscribeTimings.md); \} \| \{ `type`: `"output"`; `utterance`: `number`; `language`: `string`; `text`: `string`; `status`: `string`; `basedOn`: `"final"` \| `"corrected"`; `ms`: `number`; `reason?`: `string`; \} \| \{ `type`: `"silence"`; `utterance`: `number`; `seconds`: `number`; `vad?`: `string`; `speechSeconds?`: `number`; \} \| \{ `type`: `"error"`; `message`: `string`; `recoverable`: `boolean`; \}

Mirrors `TranscribeStreamEvent` (one JSON text frame each on
`/v1/audio/transcriptions/stream`) plus the `error` frame the socket handler
sends before closing with 1008/1011/1013.
