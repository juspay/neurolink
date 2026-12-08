[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / XlsxXmlHandlers

# Type Alias: XlsxXmlHandlers

> **XlsxXmlHandlers** = `object`

Element handlers for one streamed XML part; names arrive without a namespace prefix.

## Properties

### open?

> `optional` **open?**: (`name`, `attributes`) => `void`

#### Parameters

##### name

`string`

##### attributes

`Readonly`\<`Record`\<`string`, `string`\>\>

#### Returns

`void`

---

### close?

> `optional` **close?**: (`name`) => `void`

#### Parameters

##### name

`string`

#### Returns

`void`

---

### text?

> `optional` **text?**: (`text`) => `void`

#### Parameters

##### text

`string`

#### Returns

`void`
