[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTtsServerVoice

# Type Alias: DashboardTtsServerVoice

> **DashboardTtsServerVoice** = `object`

`GET /v1/audio/voices` → `voices[]`: one voice of one configured provider.

## Properties

### id

> **id**: `string`

The provider's own voice identifier; what `POST /v1/audio/speech` takes as `voice`.

---

### name

> **name**: `string`

---

### provider

> **provider**: `string`

---

### language?

> `optional` **language?**: `string`

Primary BCP-47 language code when the provider reports one.

---

### gender?

> `optional` **gender?**: `"male"` \| `"female"` \| `"neutral"`

---

### preview?

> `optional` **preview?**: `string`

A sample clip URL when the provider offers one.
