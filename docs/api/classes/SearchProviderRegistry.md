[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchProviderRegistry

# Class: SearchProviderRegistry

## Constructors

### Constructor

> **new SearchProviderRegistry**(): `SearchProviderRegistry`

#### Returns

`SearchProviderRegistry`

## Methods

### register()

> `static` **register**(`name`, `factory`, `meta?`): `void`

Register a provider, or replace one (built-ins included). Built-ins are
registered first, so they never overwrite an earlier replacement.

#### Parameters

##### name

`string`

##### factory

[`SearchProviderFactoryFn`](../type-aliases/SearchProviderFactoryFn.md)

##### meta?

###### envVar?

`string`

###### supportsFindSimilar?

`boolean`

#### Returns

`void`

---

### registerDefaults()

> `static` **registerDefaults**(): `void`

Register the built-in providers. Idempotent.

#### Returns

`void`

---

### create()

> `static` **create**(`name`, `options?`): `Promise`\<[`SearchProvider`](../type-aliases/SearchProvider.md)\>

#### Parameters

##### name

`string`

##### options?

[`SearchProviderOptions`](../type-aliases/SearchProviderOptions.md) = `{}`

#### Returns

`Promise`\<[`SearchProvider`](../type-aliases/SearchProvider.md)\>

---

### get()

> `static` **get**(`name`): [`SearchProviderDescriptor`](../type-aliases/SearchProviderDescriptor.md) \| `undefined`

#### Parameters

##### name

`string`

#### Returns

[`SearchProviderDescriptor`](../type-aliases/SearchProviderDescriptor.md) \| `undefined`

---

### has()

> `static` **has**(`name`): `boolean`

#### Parameters

##### name

`string`

#### Returns

`boolean`

---

### getAvailable()

> `static` **getAvailable**(): `string`[]

#### Returns

`string`[]

---

### isConfigured()

> `static` **isConfigured**(`name`, `options?`): `boolean`

Whether a provider has a key, without loading its module: the explicit
`apiKey`, else its environment variable. A provider registered without an
`envVar` counts as configured.

#### Parameters

##### name

`string`

##### options?

[`SearchProviderOptions`](../type-aliases/SearchProviderOptions.md) = `{}`

#### Returns

`boolean`
