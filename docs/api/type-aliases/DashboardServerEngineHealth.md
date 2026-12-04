[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardServerEngineHealth

# Type Alias: DashboardServerEngineHealth

> **DashboardServerEngineHealth** = `object`

One named STT endpoint (`NEUROLINK_STT_ENDPOINTS`), probed at `<baseURL>/models`.

## Properties

### name

> **name**: `string`

---

### baseURL

> **baseURL**: `string`

---

### model?

> `optional` **model?**: `string`

---

### ok

> **ok**: `boolean`

---

### latencyMs?

> `optional` **latencyMs?**: `number`

---

### status?

> `optional` **status?**: `number`

---

### modelListed?

> `optional` **modelListed?**: `boolean`

Whether the endpoint's `/models` listing names its configured model.

---

### error?

> `optional` **error?**: `string`
