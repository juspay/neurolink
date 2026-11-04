[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchSerpApiProvider

# Type Alias: SearchSerpApiProvider

> **SearchSerpApiProvider** = [`SearchProvider`](SearchProvider.md) & `object`

SerpApi additionally exposes any of its engines unnormalized.

## Type Declaration

### rawEngine()

> **rawEngine**(`engine`, `params?`, `options?`): `Promise`\<`unknown`\>

Call any SerpApi engine (`engine=<engine>`) with the given parameters and
return the parsed JSON body as-is. `api_key` is added automatically.

#### Parameters

##### engine

`string`

##### params?

[`SearchSerpApiParams`](SearchSerpApiParams.md)

##### options?

###### signal?

`AbortSignal`

#### Returns

`Promise`\<`unknown`\>
