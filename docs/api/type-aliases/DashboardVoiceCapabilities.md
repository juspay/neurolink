[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardVoiceCapabilities

# Type Alias: DashboardVoiceCapabilities

> **DashboardVoiceCapabilities** = `object`

Mirrors `ServerTranscribeCapabilities` — what the server can transcribe with and which models correct.

## Properties

### default

> **default**: `string`

---

### providers

> **providers**: [`DashboardVoiceEngineInfo`](DashboardVoiceEngineInfo.md)[]

---

### correction

> **correction**: `object`

#### decision

> **decision**: \{ `provider`: `string`; `model`: `string`; \} \| `null`

The decision model guarding dictionary candidates; `null` means the dictionary is applied as is.

#### rewrite

> **rewrite**: `object`

##### rewrite.provider

> **provider**: `string` \| `null`

##### rewrite.model

> **model**: `string` \| `null`
