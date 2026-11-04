[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserToolRuntime

# Type Alias: BrowserToolRuntime

> **BrowserToolRuntime** = `object`

Shared state the individual browser tool builders close over.

## Properties

### allowPrivateNetwork

> **allowPrivateNetwork**: `boolean`

---

### navigationTimeoutMs

> **navigationTimeoutMs**: `number`

---

### actionTimeoutMs

> **actionTimeoutMs**: `number`

---

### snapshotMaxChars

> **snapshotMaxChars**: `number`

## Methods

### screenshotDir()

> **screenshotDir**(): `Promise`\<`string`\>

#### Returns

`Promise`\<`string`\>

---

### getPool()

> **getPool**(): `Promise`\<[`BrowserSessionPoolHandle`](BrowserSessionPoolHandle.md)\>

#### Returns

`Promise`\<[`BrowserSessionPoolHandle`](BrowserSessionPoolHandle.md)\>

---

### session()

> **session**(`id`): `Promise`\<[`BrowserPooledSession`](BrowserPooledSession.md)\>

#### Parameters

##### id

`string`

#### Returns

`Promise`\<[`BrowserPooledSession`](BrowserPooledSession.md)\>

---

### target()

> **target**(`input`): `string`

#### Parameters

##### input

###### ref?

`string`

###### selector?

`string`

#### Returns

`string`

---

### describeFailure()

> **describeFailure**(`sessionId`, `error`): `Error`

#### Parameters

##### sessionId

`string`

##### error

`unknown`

#### Returns

`Error`

---

### enforcePolicy()

> **enforcePolicy**(`session`): `Promise`\<`void`\>

Throws (and blanks the page) when a redirect reached a blocked host.

#### Parameters

##### session

[`BrowserPooledSession`](BrowserPooledSession.md)

#### Returns

`Promise`\<`void`\>

---

### rememberGuard()

> **rememberGuard**(`sessionId`, `guard`): `void`

#### Parameters

##### sessionId

`string`

##### guard

[`BrowserRequestGuard`](BrowserRequestGuard.md)

#### Returns

`void`

---

### forgetGuard()

> **forgetGuard**(`sessionId`): `void`

#### Parameters

##### sessionId

`string`

#### Returns

`void`
