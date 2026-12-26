[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / MusicProcessor

# Class: MusicProcessor

Static processor managing the music handler registry.

## Constructors

### Constructor

> **new MusicProcessor**(): `MusicProcessor`

#### Returns

`MusicProcessor`

## Methods

### registerHandler()

> `static` **registerHandler**(`providerName`, `handler`): `void`

Register a music handler for a specific provider.

#### Parameters

##### providerName

`string`

##### handler

[`MusicHandler`](../type-aliases/MusicHandler.md)

#### Returns

`void`

---

### supports()

> `static` **supports**(`providerName`): `boolean`

Check if a provider has a registered music handler.

#### Parameters

##### providerName

`string`

#### Returns

`boolean`

---

### listProviders()

> `static` **listProviders**(): `string`[]

List the names of all registered providers.

#### Returns

`string`[]

---

### getHandler()

> `static` **getHandler**(`providerName`): [`MusicHandler`](../type-aliases/MusicHandler.md) \| `undefined`

Get a registered music handler by provider name.

Exposed publicly so module-level auto-registration code can reuse an
already-registered primary handler when backfilling its aliases.

#### Parameters

##### providerName

`string`

#### Returns

[`MusicHandler`](../type-aliases/MusicHandler.md) \| `undefined`

---

### registerCredentialFactory()

> `static` **registerCredentialFactory**(`names`, `factory`): `void`

Register how a provider is built from a `credentials.music` slice.

#### Parameters

##### names

readonly `string`[]

##### factory

[`MediaCredentialFactory`](../type-aliases/MediaCredentialFactory.md)\<[`MusicHandler`](../type-aliases/MusicHandler.md)\>

#### Returns

`void`

---

### clearHandlers()

> `static` **clearHandlers**(): `void`

Clear all registered handlers (for testing).

#### Returns

`void`

---

### generate()

> `static` **generate**(`provider`, `options`, `credentials?`): `Promise`\<[`MusicResult`](../type-aliases/MusicResult.md)\>

Generate a music track via the registered handler.

#### Parameters

##### provider

`string`

##### options

[`MusicOptions`](../type-aliases/MusicOptions.md)

##### credentials?

[`MediaCredentialsCarrier`](../type-aliases/MediaCredentialsCarrier.md)

Per-call credentials; the `music` slice reaches the
handler and beats the environment. Omitted, the credentials of the
NeuroLink call in progress apply (per-call over instance).

#### Returns

`Promise`\<[`MusicResult`](../type-aliases/MusicResult.md)\>

#### Throws

MusicError on registry miss, handler-not-configured, or
generation failure; under `strictCredentials`, the
`MISSING_CREDENTIAL` error when the slice was not supplied.
