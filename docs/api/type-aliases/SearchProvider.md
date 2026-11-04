[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchProvider

# Type Alias: SearchProvider

> **SearchProvider** = `object`

The contract every search provider implements.

## Properties

### name

> `readonly` **name**: `string`

---

### supportedTypes

> `readonly` **supportedTypes**: readonly [`SearchType`](SearchType.md)[]

---

### supportsFindSimilar

> `readonly` **supportsFindSimilar**: `boolean`

## Methods

### isConfigured()

> **isConfigured**(): `boolean`

True when an API key is available (explicit or from the environment).

#### Returns

`boolean`

---

### maxResults()?

> `optional` **maxResults**(`type`): `number`

The largest `num` this provider accepts for a result type. `search`
rejects anything above it; the tools clamp to it instead.

#### Parameters

##### type

[`SearchType`](SearchType.md)

#### Returns

`number`

---

### search()

> **search**(`options`): `Promise`\<[`SearchResponse`](SearchResponse.md)\>

#### Parameters

##### options

[`SearchQueryOptions`](SearchQueryOptions.md)

#### Returns

`Promise`\<[`SearchResponse`](SearchResponse.md)\>

---

### findSimilar()?

> `optional` **findSimilar**(`options`): `Promise`\<[`SearchResponse`](SearchResponse.md)\>

Present only on providers whose `supportsFindSimilar` is true.

#### Parameters

##### options

[`SearchFindSimilarOptions`](SearchFindSimilarOptions.md)

#### Returns

`Promise`\<[`SearchResponse`](SearchResponse.md)\>
