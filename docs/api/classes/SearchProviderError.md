[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchProviderError

# Class: SearchProviderError

Error thrown by search providers and the search registry. The `webSearch` /
`findSimilar` tools catch it and return `{ success: false, error, code }`.

## Extends

- `Error`

## Constructors

### Constructor

> **new SearchProviderError**(`code`, `message`, `details?`): `SearchProviderError`

#### Parameters

##### code

[`SearchErrorCode`](../type-aliases/SearchErrorCode.md)

##### message

`string`

##### details?

###### provider?

`string`

###### status?

`number`

#### Returns

`SearchProviderError`

#### Overrides

`Error.constructor`

## Properties

### code

> `readonly` **code**: [`SearchErrorCode`](../type-aliases/SearchErrorCode.md)

---

### provider?

> `readonly` `optional` **provider?**: `string`

---

### status?

> `readonly` `optional` **status?**: `number`
