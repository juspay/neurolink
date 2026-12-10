[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / createSearchProvider

# Function: createSearchProvider()

## Call Signature

> **createSearchProvider**(`name`, `options?`): `Promise`\<[`SearchSerpApiProvider`](../type-aliases/SearchSerpApiProvider.md)\>

Create a search provider for programmatic (non-tool) use. `"serpapi"`
rejects with `UNSUPPORTED` when re-registered without `rawEngine`.

### Parameters

#### name

`"serpapi"`

#### options?

[`SearchProviderOptions`](../type-aliases/SearchProviderOptions.md)

### Returns

`Promise`\<[`SearchSerpApiProvider`](../type-aliases/SearchSerpApiProvider.md)\>

### Example

```ts
const serpapi = await createSearchProvider("serpapi");
const trends = await serpapi.rawEngine("google_trends", { q: "coffee" });
```

## Call Signature

> **createSearchProvider**(`name`, `options?`): `Promise`\<[`SearchProvider`](../type-aliases/SearchProvider.md)\>

Create a search provider for programmatic (non-tool) use. `"serpapi"`
rejects with `UNSUPPORTED` when re-registered without `rawEngine`.

### Parameters

#### name

`string`

#### options?

[`SearchProviderOptions`](../type-aliases/SearchProviderOptions.md)

### Returns

`Promise`\<[`SearchProvider`](../type-aliases/SearchProvider.md)\>

### Example

```ts
const serpapi = await createSearchProvider("serpapi");
const trends = await serpapi.rawEngine("google_trends", { q: "coffee" });
```
