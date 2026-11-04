[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / createBrowserToolkit

# Function: createBrowserToolkit()

> **createBrowserToolkit**(`config?`): [`BrowserToolkit`](../type-aliases/BrowserToolkit.md)

Create the browser tools plus a `close()` that releases every session and
the provider. Never throws: a bad provider config fails the first tool call.

## Parameters

### config?

[`BrowserToolsConfig`](../type-aliases/BrowserToolsConfig.md) = `{}`

## Returns

[`BrowserToolkit`](../type-aliases/BrowserToolkit.md)
