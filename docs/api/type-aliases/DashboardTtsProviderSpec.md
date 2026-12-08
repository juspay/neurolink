[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTtsProviderSpec

# Type Alias: DashboardTtsProviderSpec

> **DashboardTtsProviderSpec** = `object`

One shipped TTS handler, as the server knows it: its catalog id, label and the variables that configure it.

## Properties

### id

> **id**: `string`

---

### label

> **label**: `string`

---

### aliases

> **aliases**: readonly `string`[]

Other names the catalog accepts for it (`elevenlabs-tts`, `vertex`).

---

### envVars

> **envVars**: readonly `string`[]

Environment variables the handler reads for its credentials, in the order a message names them.

---

### ownKeyCapable

> **ownKeyCapable**: `boolean`

Whether a stored own key can drive it. Google's handler takes a
service-account file (`GOOGLE_APPLICATION_CREDENTIALS`), not an API key,
so it cannot.

---

### ownKeyExtraField?

> `optional` **ownKeyExtraField?**: `string`

The `extra` field of a stored own key a handler needs besides the key (`region` for Azure).
