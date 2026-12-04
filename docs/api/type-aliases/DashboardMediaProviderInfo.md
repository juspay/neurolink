[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMediaProviderInfo

# Type Alias: DashboardMediaProviderInfo

> **DashboardMediaProviderInfo** = `object`

One handler of the media catalog, or an image-gen provider, with whether this server can use it.

## Properties

### id

> **id**: `string`

---

### name

> **name**: `string`

---

### kind

> **kind**: [`DashboardMediaMode`](DashboardMediaMode.md)

---

### configured

> **configured**: `boolean`

---

### isDefault

> **isDefault**: `boolean`

The handler `generate()` picks when `provider` is omitted.

---

### models?

> `optional` **models?**: `string`[]
