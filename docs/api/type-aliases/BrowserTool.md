[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserTool

# Type Alias: BrowserTool

> **BrowserTool** = `object`

One browser tool, in the shape `neurolink.registerTools()` accepts. A
`context.abortSignal` passed to `execute` cancels the call.

## Properties

### name

> **name**: `string`

---

### description

> **description**: `string`

---

### inputSchema

> **inputSchema**: `ZodType`

---

### execute

> **execute**: (`params`, `context?`) => `Promise`\<[`BrowserToolResult`](BrowserToolResult.md)\>

#### Parameters

##### params

`unknown`

##### context?

`unknown`

#### Returns

`Promise`\<[`BrowserToolResult`](BrowserToolResult.md)\>
