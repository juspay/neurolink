[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserCdpConfig

# Type Alias: BrowserCdpConfig

> **BrowserCdpConfig** = [`BrowserProviderCommonConfig`](BrowserProviderCommonConfig.md) & `object`

Attach to an already running browser over the Chrome DevTools Protocol.

## Type Declaration

### name

> **name**: `"cdp"`

### wsEndpoint

> **wsEndpoint**: `string`

`ws://…` (or `http://host:port`) endpoint of the browser.

### headers?

> `optional` **headers?**: `Record`\<`string`, `string`\>

Headers sent with the websocket upgrade.
