[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchProviderDescriptor

# Type Alias: SearchProviderDescriptor

> **SearchProviderDescriptor** = `object`

Static facts about a registered provider, readable without loading it.

## Properties

### name

> **name**: `string`

---

### envVar?

> `optional` **envVar?**: `string`

Environment variable holding the API key, if any.

---

### supportsFindSimilar

> **supportsFindSimilar**: `boolean`

---

### factory

> **factory**: [`SearchProviderFactoryFn`](SearchProviderFactoryFn.md)
