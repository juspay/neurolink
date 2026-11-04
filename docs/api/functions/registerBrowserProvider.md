[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / registerBrowserProvider

# Function: registerBrowserProvider()

> **registerBrowserProvider**(`name`, `factory`): `void`

Register a browser provider under `name` for
`createBrowserTools({ provider: name })`. Throws on a built-in name;
registering a custom name again replaces its factory.

## Parameters

### name

`string`

### factory

[`BrowserProviderFactory`](../type-aliases/BrowserProviderFactory.md)

## Returns

`void`
