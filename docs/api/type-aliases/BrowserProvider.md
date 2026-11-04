[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserProvider

# Type Alias: BrowserProvider

> **BrowserProvider** = `object`

A source of browser sessions. Implement it and register a factory with
`registerBrowserProvider` to plug in another backend.

## Properties

### name

> `readonly` **name**: `string`

## Methods

### createSession()

> **createSession**(): `Promise`\<[`BrowserProviderSession`](BrowserProviderSession.md)\>

Open a fresh, isolated session.

#### Returns

`Promise`\<[`BrowserProviderSession`](BrowserProviderSession.md)\>

---

### onIdle()?

> `optional` **onIdle**(): `void` \| `Promise`\<`void`\>

Called when the pool's last session closed: release whatever keeps the
process alive and reacquire it on the next `createSession`.

#### Returns

`void` \| `Promise`\<`void`\>

---

### onActive()?

> `optional` **onActive**(): `void`

Called by the pool before it opens a session.

#### Returns

`void`

---

### close()

> **close**(): `Promise`\<`void`\>

Release everything the provider holds. Never throws.

#### Returns

`Promise`\<`void`\>
