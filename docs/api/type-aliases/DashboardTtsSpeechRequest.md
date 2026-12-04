[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTtsSpeechRequest

# Type Alias: DashboardTtsSpeechRequest

> **DashboardTtsSpeechRequest** = `object`

`POST /v1/audio/speech` body. `response_format` is the OpenAI-compatible
spelling the Speak tab sends; `format` is the SDK's. When both are present
`format` wins. `provider` defaults to the first configured TTS provider.

## Properties

### input

> **input**: `string`

---

### voice

> **voice**: `string`

---

### provider?

> `optional` **provider?**: `string`

---

### model?

> `optional` **model?**: `string`

---

### format?

> `optional` **format?**: [`DashboardTtsSpeechFormat`](DashboardTtsSpeechFormat.md)

---

### response_format?

> `optional` **response_format?**: [`DashboardTtsSpeechFormat`](DashboardTtsSpeechFormat.md)

---

### speed?

> `optional` **speed?**: `number`

Speaking rate, 0.25–4.0; a provider that cannot honour it ignores it.
