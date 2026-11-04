[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserPwBrowser

# Type Alias: BrowserPwBrowser

> **BrowserPwBrowser** = `object`

The subset of a Playwright `Browser` the providers use.

## Methods

### newContext()

> **newContext**(`options?`): `Promise`\<[`BrowserPwContext`](BrowserPwContext.md)\>

#### Parameters

##### options?

###### viewport?

[`BrowserViewport`](BrowserViewport.md)

###### userAgent?

`string`

###### serviceWorkers?

`"allow"` \| `"block"`

#### Returns

`Promise`\<[`BrowserPwContext`](BrowserPwContext.md)\>

---

### isConnected()

> **isConnected**(): `boolean`

#### Returns

`boolean`

---

### version()

> **version**(): `string`

#### Returns

`string`

---

### close()

> **close**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>
