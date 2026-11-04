[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchToolDefinition

# Type Alias: SearchToolDefinition

> **SearchToolDefinition** = `object`

A search tool: the `tool()` shape plus a `name`, so the map can go to
`neurolink.registerTools(...)` or `generate({ tools })`. `execute`
validates its own input and never throws.

## Properties

### name

> **name**: `string`

---

### description

> **description**: `string`

---

### inputSchema

> **inputSchema**: [`FlexibleSchema`](FlexibleSchema.md)

---

### execute

> **execute**: (`input`, `options?`) => `Promise`\<[`SearchToolResult`](SearchToolResult.md)\>

#### Parameters

##### input

`unknown`

##### options?

`unknown`

#### Returns

`Promise`\<[`SearchToolResult`](SearchToolResult.md)\>
