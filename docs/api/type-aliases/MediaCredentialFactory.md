[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / MediaCredentialFactory

# Type Alias: MediaCredentialFactory\<THandler\>

> **MediaCredentialFactory**\<`THandler`\> = `object`

How one media provider is built from the caller's credentials: which slice
it reads, which of its fields strict mode requires, and the constructor.

## Type Parameters

### THandler

`THandler`

## Properties

### sliceKey

> **sliceKey**: `string`

Key under `credentials.<kind>`.

---

### required?

> `optional` **required?**: readonly readonly `string`[][]

Field sets that satisfy strict mode; any one fully present is enough.
Defaults to `[["apiKey"]]`.

---

### create

> **create**: (`slice`) => `THandler`

#### Parameters

##### slice

`Record`\<`string`, `unknown`\> \| `undefined`

#### Returns

`THandler`
