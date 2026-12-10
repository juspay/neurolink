[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebToolDefinition

# Type Alias: WebToolDefinition\<TResult\>

> **WebToolDefinition**\<`TResult`\> = `object`

One tool in the map `createWebTools()` returns, shaped for
`neurolink.registerTools()`. `execute` validates the raw arguments itself;
an `abortSignal` on its optional context cancels in-flight requests.

## Type Parameters

### TResult

`TResult`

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

> **execute**: (`params`, `context?`) => `Promise`\<`TResult`\>

#### Parameters

##### params

`unknown`

##### context?

`unknown`

#### Returns

`Promise`\<`TResult`\>
