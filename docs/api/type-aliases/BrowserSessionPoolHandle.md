[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserSessionPoolHandle

# Type Alias: BrowserSessionPoolHandle

> **BrowserSessionPoolHandle** = `object`

What the tool builders need from a session pool.

## Properties

### provider

> `readonly` **provider**: [`BrowserProvider`](BrowserProvider.md)

## Methods

### open()

> **open**(): `Promise`\<[`BrowserPooledSession`](BrowserPooledSession.md)\>

#### Returns

`Promise`\<[`BrowserPooledSession`](BrowserPooledSession.md)\>

---

### get()

> **get**(`id`): [`BrowserPooledSession`](BrowserPooledSession.md) \| `undefined`

#### Parameters

##### id

`string`

#### Returns

[`BrowserPooledSession`](BrowserPooledSession.md) \| `undefined`

---

### release()

> **release**(`id`): `Promise`\<`boolean`\>

#### Parameters

##### id

`string`

#### Returns

`Promise`\<`boolean`\>
