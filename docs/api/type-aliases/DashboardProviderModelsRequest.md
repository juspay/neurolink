[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardProviderModelsRequest

# Type Alias: DashboardProviderModelsRequest

> **DashboardProviderModelsRequest** = `object`

What the dashboard's model listing is asked: which provider, with which key.

## Properties

### providerId

> **providerId**: `string`

The provider id the route was asked about (`custom:<slug>` for an endpoint).

---

### descriptor?

> `optional` **descriptor?**: [`ProviderDescriptor`](ProviderDescriptor.md)

The descriptor whose static list is the fallback; absent for a custom endpoint.

---

### own?

> `optional` **own?**: `object`

The user's own key slice (`apiKey`, `baseURL`) or custom endpoint, when a call would use it.

#### apiKey?

> `optional` **apiKey?**: `string`

#### baseURL?

> `optional` **baseURL?**: `string`

---

### operator

> **operator**: `boolean`

Operators may name a base URL on the server's own network.
