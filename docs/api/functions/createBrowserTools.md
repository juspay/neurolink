[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / createBrowserTools

# Function: createBrowserTools()

> **createBrowserTools**(`config?`): [`BrowserToolsMap`](../type-aliases/BrowserToolsMap.md)

The browser tools map, for `neurolink.registerTools(createBrowserTools())`.
Sessions close on browserClose and after the idle timeout. Use
`createBrowserToolkit` for an explicit `close()`, or call
`closeAllBrowserSessions()`.

## Parameters

### config?

[`BrowserToolsConfig`](../type-aliases/BrowserToolsConfig.md) = `{}`

## Returns

[`BrowserToolsMap`](../type-aliases/BrowserToolsMap.md)
