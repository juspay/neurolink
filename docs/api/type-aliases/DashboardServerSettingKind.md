[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardServerSettingKind

# Type Alias: DashboardServerSettingKind

> **DashboardServerSettingKind** = `"writer"` \| `"model"` \| `"engine"` \| `"boolean"` \| `"enum"` \| `"integer"` \| `"usd"` \| `"json"` \| `"secret"`

How a value is checked and edited. `writer`: a text provider id (or `none`
where `allowed` lists it); `model`: a model id the provider named by
`providerKey` serves; `engine`: an STT provider, alias or named endpoint;
`usd`: a non-negative daily amount, or an empty string for no limit.
