[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserPwRequest

# Type Alias: BrowserPwRequest

> **BrowserPwRequest** = `object`

A network request seen by a route handler.

## Methods

### url()

> **url**(): `string`

#### Returns

`string`

---

### isNavigationRequest()

> **isNavigationRequest**(): `boolean`

#### Returns

`boolean`

---

### redirectedFrom()?

> `optional` **redirectedFrom**(): `unknown`

The request this one is a redirect hop of, when it is one.

#### Returns

`unknown`

---

### frame()?

> `optional` **frame**(): `object`

The frame that issued the request (throws for a worker's request).

#### Returns

`object`

##### parentFrame()

> **parentFrame**(): `unknown`

###### Returns

`unknown`
