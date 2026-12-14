[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / McpCallMetaRequest

# Type Alias: McpCallMetaRequest

> **McpCallMetaRequest** = `object`

One outgoing external MCP `tools/call`, as a call-meta provider sees it:
the server and tool it goes to and the arguments it will carry, after
coercion and validation and a JSON round-trip (exactly what the wire
carries: `undefined` members dropped, dates as strings).

## Properties

### serverId

> **serverId**: `string`

---

### toolName

> **toolName**: `string`

---

### args

> **args**: [`JsonObject`](JsonObject.md)

---

### context?

> `optional` **context?**: [`McpCallContext`](McpCallContext.md)

Whose call this is. Absent when the call was made outside a turn with no ids.
