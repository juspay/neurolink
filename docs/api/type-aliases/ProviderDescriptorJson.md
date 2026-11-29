[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ProviderDescriptorJson

# Type Alias: ProviderDescriptorJson

> **ProviderDescriptorJson** = `Omit`\<[`ProviderDescriptor`](ProviderDescriptor.md), `"name"` \| `"defaultModel"` \| `"apiKeyFormatPattern"`\> & `object`

A provider descriptor as written in descriptors.json: the runtime
descriptor's fields, with the API key pattern named by its key in
credentials.json and the default model optionally taken from another rules
file.

## Type Declaration

### name

> **name**: `string`

### defaultModel?

> `optional` **defaultModel?**: `string`

### defaultModelFrom?

> `optional` **defaultModelFrom?**: `string`

Take the default model from this rules file's `defaultModel`.

### apiKeyFormat?

> `optional` **apiKeyFormat?**: `string`

A key into credentials.json `apiKeyFormats`.

### notes?

> `optional` **notes?**: `Record`\<`string`, `string`\>

Why a field has its value, by field path.
