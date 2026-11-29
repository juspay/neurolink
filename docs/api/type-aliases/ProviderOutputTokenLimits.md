[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ProviderOutputTokenLimits

# Type Alias: ProviderOutputTokenLimits

> **ProviderOutputTokenLimits** = `object`

Safe output token limits, read by `TokenUtils.getProviderTokenLimit`.

## Properties

### tables

> **tables**: `Record`\<`string`, [`ProviderOutputTokenLimitTable`](ProviderOutputTokenLimitTable.md)\>

---

### default

> **default**: `number`

The limit for a provider with no table.

---

### providerTables

> **providerTables**: `Record`\<`string`, `string`\>

Normalized provider name to its table.

---

### inferenceProfileTables?

> `optional` **inferenceProfileTables?**: `string`[]

Tables whose model ids may be Bedrock inference-profile ARNs or aliases.
