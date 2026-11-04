[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebFetcherRegistry

# Class: WebFetcherRegistry

## Methods

### getInstance()

> `static` **getInstance**(): `WebFetcherRegistry`

#### Returns

`WebFetcherRegistry`

---

### resetInstance()

> `static` **resetInstance**(): `void`

Drop every custom registration and restore the built-ins.

#### Returns

`void`

---

### register()

> **register**(`name`, `factory`, `metadata?`, `options?`): `void`

Register a fetcher backend under `name`, replacing a custom one of the
same name. Replacing a built-in needs `{ override: true }`, because
`builtin` is the SSRF-guarded downloader.

#### Parameters

##### name

`string`

##### factory

[`WebFetcherFactory`](../type-aliases/WebFetcherFactory.md)

##### metadata?

[`WebFetcherMetadata`](../type-aliases/WebFetcherMetadata.md) = `...`

##### options?

###### override?

`boolean`

#### Returns

`void`

---

### unregister()

> **unregister**(`name`): `boolean`

#### Parameters

##### name

`string`

#### Returns

`boolean`

---

### has()

> **has**(`name`): `boolean`

#### Parameters

##### name

`string`

#### Returns

`boolean`

---

### list()

> **list**(): `object`[]

#### Returns

`object`[]

---

### create()

> **create**(`name`, `options?`): `Promise`\<[`WebFetcher`](../type-aliases/WebFetcher.md)\>

Build a fetcher instance from its registered factory.

#### Parameters

##### name

`string`

##### options?

[`WebFetcherOptions`](../type-aliases/WebFetcherOptions.md) = `{}`

#### Returns

`Promise`\<[`WebFetcher`](../type-aliases/WebFetcher.md)\>
