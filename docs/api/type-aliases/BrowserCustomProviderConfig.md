[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserCustomProviderConfig

# Type Alias: BrowserCustomProviderConfig

> **BrowserCustomProviderConfig** = [`BrowserProviderCommonConfig`](BrowserProviderCommonConfig.md) & `object`

Configuration of a provider added with `registerBrowserProvider`. `options`
is handed to the registered factory untouched.

## Type Declaration

### name

> **name**: `string`

The name the provider was registered under.

### options?

> `optional` **options?**: `Record`\<`string`, `unknown`\>

Provider-specific options, interpreted by the registered factory.
