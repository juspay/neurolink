[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserPwContext

# Type Alias: BrowserPwContext

> **BrowserPwContext** = `object`

The subset of a Playwright `BrowserContext` the providers use.

## Methods

### newPage()

> **newPage**(): `Promise`\<[`BrowserPwPage`](BrowserPwPage.md)\>

#### Returns

`Promise`\<[`BrowserPwPage`](BrowserPwPage.md)\>

---

### route()

> **route**(`url`, `handler`): `Promise`\<`void`\>

#### Parameters

##### url

`string`

##### handler

(`route`) => `void` \| `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

---

### routeWebSocket()?

> `optional` **routeWebSocket**(`url`, `handler`): `Promise`\<`void`\>

Route the page's WebSockets (Playwright 1.48+).

#### Parameters

##### url

`RegExp`

##### handler

(`socket`) => `void` \| `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

---

### on()?

> `optional` **on**(`event`, `listener`): `unknown`

Subscribe to every request the context issues, redirect hops included.

#### Parameters

##### event

`"request"`

##### listener

(`request`) => `void`

#### Returns

`unknown`

---

### close()

> **close**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>
