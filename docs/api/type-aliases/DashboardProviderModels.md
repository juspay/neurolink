[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardProviderModels

# Type Alias: DashboardProviderModels

> **DashboardProviderModels** = `object`

`GET /api/dashboard/providers/:id/models`.

## Properties

### models

> **models**: `string`[]

---

### source

> **source**: [`DashboardModelListSource`](DashboardModelListSource.md)

`live`: the provider listed them itself; `catalog`: the package's static list; `none`: nothing, type the id.

---

### defaultModel?

> `optional` **defaultModel?**: `string`

---

### detail?

> `optional` **detail?**: `string`

One line on why the list is not live, never upstream text.

---

### available

> **available**: `boolean`

Whether a picker may offer the provider now: the credentials are present
and its live check passed (the listing answered, or for a provider that
cannot list, nothing has refused it), and no call refused it in the last
ten minutes. `reason` says why not.

---

### verified

> **verified**: `boolean`

`true` when the provider itself answered with this key; `false` for a provider with no check, offered on configuration alone.

---

### reason?

> `optional` **reason?**: `string`
