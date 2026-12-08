[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardVoiceEngineInfo

# Type Alias: DashboardVoiceEngineInfo

> **DashboardVoiceEngineInfo** = `object`

One engine the Voice surface can offer. Server rows mirror
`ServerTranscribeCapabilities["providers"][number]` (`GET /api/agent/transcribe/providers`);
the one browser row is the in-page Whistle worker and never reaches the server.

## Properties

### id

> **id**: `string`

Provider name as a request's `provider` field takes it (`whistle`, `deepgram`, …); `browser-whistle` for the in-page engine.

---

### name

> **name**: `string`

---

### source

> **source**: [`DashboardVoiceEngineSource`](DashboardVoiceEngineSource.md)

---

### kind

> **kind**: `"builtin"` \| `"endpoint"` \| `"registered"`

`builtin` ships with NeuroLink, `endpoint` comes from `NEUROLINK_STT_ENDPOINTS`, `registered` was added at runtime.

---

### model?

> `optional` **model?**: `string`

---

### isDefault

> **isDefault**: `boolean`

The server sends a request without a provider here.

---

### languagePrior?

> `optional` **languagePrior?**: `boolean`

The endpoint takes a language prior between utterances (`languagePrior`) or answers a batch probe (`languageProbe`).

---

### languageProbe?

> `optional` **languageProbe?**: `boolean`
