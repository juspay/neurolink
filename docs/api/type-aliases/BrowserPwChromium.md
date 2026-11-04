[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserPwChromium

# Type Alias: BrowserPwChromium

> **BrowserPwChromium** = `object`

The subset of Playwright's `chromium` launcher the providers use.

## Methods

### launch()

> **launch**(`options?`): `Promise`\<[`BrowserPwBrowser`](BrowserPwBrowser.md)\>

#### Parameters

##### options?

###### headless?

`boolean`

###### executablePath?

`string`

###### channel?

`string`

###### args?

`string`[]

#### Returns

`Promise`\<[`BrowserPwBrowser`](BrowserPwBrowser.md)\>

---

### connectOverCDP()

> **connectOverCDP**(`endpoint`, `options?`): `Promise`\<[`BrowserPwBrowser`](BrowserPwBrowser.md)\>

#### Parameters

##### endpoint

`string`

##### options?

###### headers?

`Record`\<`string`, `string`\>

###### timeout?

`number`

#### Returns

`Promise`\<[`BrowserPwBrowser`](BrowserPwBrowser.md)\>
