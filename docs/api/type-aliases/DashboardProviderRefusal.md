[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardProviderRefusal

# Type Alias: DashboardProviderRefusal

> **DashboardProviderRefusal** = `object`

A provider (for one credential identity) a recent call found unusable: a spent budget or a refused key.

## Properties

### code

> **code**: `string`

---

### reason

> **reason**: `string`

---

### until

> **until**: `number`

Epoch ms after which the provider is offered again.
