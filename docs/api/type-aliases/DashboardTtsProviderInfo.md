[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTtsProviderInfo

# Type Alias: DashboardTtsProviderInfo

> **DashboardTtsProviderInfo** = `object`

`GET /v1/audio/voices` → `providers[]`: every shipped TTS handler, in catalog order.

## Properties

### id

> **id**: `string`

---

### label

> **label**: `string`

---

### configured

> **configured**: `boolean`

The server's environment, or the user's own stored key, configures it.

---

### default

> **default**: `boolean`

The provider a speech request without `provider` runs on: the first configured one.

---

### ownKey

> **ownKey**: `boolean`

The signed-in user stored their own key for it.

---

### envVars

> **envVars**: `string`[]
