[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserProviderFactory

# Type Alias: BrowserProviderFactory

> **BrowserProviderFactory** = (`config`) => `Promise`\<[`BrowserProvider`](BrowserProvider.md)\> \| [`BrowserProvider`](BrowserProvider.md)

A registry factory. The built-in ones load their provider with a dynamic
import; a registered one should do the same for anything heavy.

## Parameters

### config

[`BrowserProviderConfig`](BrowserProviderConfig.md)

## Returns

`Promise`\<[`BrowserProvider`](BrowserProvider.md)\> \| [`BrowserProvider`](BrowserProvider.md)
