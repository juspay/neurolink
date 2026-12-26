[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / getAllModels

# Function: getAllModels()

> **getAllModels**(`provider`): `string`[]

Get all available models for a provider
Returns all values from the provider's model enum

For a JSON-catalog provider, excludes retired ids. The `catalog` map keeps
retired entries as raw table keys (they still resolve for a caller who
pins that id explicitly — see `isValidModel`'s dedicated retired-id
allowance below), but a listing/selection surface should not offer them.
Mirrors the `selectableModels` filter in catalog/schema.ts.

## Parameters

### provider

[`AIProviderName`](../enumerations/AIProviderName.md)

The AI provider to get models for

## Returns

`string`[]

Array of model identifier strings
