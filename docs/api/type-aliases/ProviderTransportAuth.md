[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ProviderTransportAuth

# Type Alias: ProviderTransportAuth

> **ProviderTransportAuth** = `object`

How a provider presents its API key (rules file transport.json).

## Properties

### scheme

> **scheme**: `"bearer"` \| `"header"`

`bearer` sends `Authorization: Bearer <key>`; `header` sends the key in `header`.

---

### header?

> `optional` **header?**: `string`

---

### clear?

> `optional` **clear?**: `string`[]

Headers sent as null so an SDK default is dropped.
