[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / McpCallContext

# Type Alias: McpCallContext

> **McpCallContext** = `object`

Whose external MCP call this is: the ids of the turn that made it and of
the tool call itself. Every field is passed through from what the turn
was given (`context` on generate() / stream(), or the `authContext` of a
direct `executeTool`) and is absent when the turn had none. This is how a
host that runs many conversations on one instance knows which one a call
belongs to, on a first send, a resend and a retried attempt alike.

## Properties

### sessionId?

> `optional` **sessionId?**: `string`

---

### userId?

> `optional` **userId?**: `string`

---

### requestId?

> `optional` **requestId?**: `string`

`context.requestId` of the turn, when it has one.

---

### toolCallId?

> `optional` **toolCallId?**: `string`

The model's tool-call id, when a model loop made the call.

---

### executionId?

> `optional` **executionId?**: `string`

The per-invocation id `executeTool` gives a call (also on `tool:start` / `tool:end`).
