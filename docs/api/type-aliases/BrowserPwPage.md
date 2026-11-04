[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserPwPage

# Type Alias: BrowserPwPage

> **BrowserPwPage** = `object`

The subset of a Playwright `Page` the tools use.

## Methods

### goto()

> **goto**(`url`, `options?`): `Promise`\<[`BrowserPwResponse`](BrowserPwResponse.md) \| `null`\>

#### Parameters

##### url

`string`

##### options?

###### timeout?

`number`

###### waitUntil?

`string`

#### Returns

`Promise`\<[`BrowserPwResponse`](BrowserPwResponse.md) \| `null`\>

---

### url()

> **url**(): `string`

#### Returns

`string`

---

### title()

> **title**(): `Promise`\<`string`\>

#### Returns

`Promise`\<`string`\>

---

### evaluate()

> **evaluate**\<`R`, `A`\>(`fn`, `arg?`): `Promise`\<`R`\>

#### Type Parameters

##### R

`R`

##### A

`A`

#### Parameters

##### fn

`string` \| ((`arg`) => `R`)

##### arg?

`A`

#### Returns

`Promise`\<`R`\>

---

### click()

> **click**(`selector`, `options?`): `Promise`\<`void`\>

#### Parameters

##### selector

`string`

##### options?

###### timeout?

`number`

#### Returns

`Promise`\<`void`\>

---

### fill()

> **fill**(`selector`, `value`, `options?`): `Promise`\<`void`\>

#### Parameters

##### selector

`string`

##### value

`string`

##### options?

###### timeout?

`number`

#### Returns

`Promise`\<`void`\>

---

### press()

> **press**(`selector`, `key`, `options?`): `Promise`\<`void`\>

#### Parameters

##### selector

`string`

##### key

`string`

##### options?

###### timeout?

`number`

#### Returns

`Promise`\<`void`\>

---

### screenshot()

> **screenshot**(`options?`): `Promise`\<`Buffer`\<`ArrayBufferLike`\>\>

#### Parameters

##### options?

###### fullPage?

`boolean`

###### type?

`"png"`

###### timeout?

`number`

#### Returns

`Promise`\<`Buffer`\<`ArrayBufferLike`\>\>

---

### waitForLoadState()

> **waitForLoadState**(`state?`, `options?`): `Promise`\<`void`\>

#### Parameters

##### state?

`string`

##### options?

###### timeout?

`number`

#### Returns

`Promise`\<`void`\>

---

### close()

> **close**(): `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>
