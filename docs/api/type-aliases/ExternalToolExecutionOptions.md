[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ExternalToolExecutionOptions

# Type Alias: ExternalToolExecutionOptions

> **ExternalToolExecutionOptions** = `object`

External MCP tool execution options
Moved from src/lib/mcp/toolDiscoveryService.ts

## Properties

### timeout?

> `optional` **timeout?**: `number`

Execution timeout in milliseconds

---

### context?

> `optional` **context?**: `Partial`\<[`ExternalMCPToolContext`](ExternalMCPToolContext.md)\>

Additional context for execution

---

### validateInput?

> `optional` **validateInput?**: `boolean`

Whether to validate input parameters

---

### validateOutput?

> `optional` **validateOutput?**: `boolean`

Whether to validate output

---

### signal?

> `optional` **signal?**: `AbortSignal`

Aborting it cancels the in-flight MCP request: the SDK rejects the call
and sends `notifications/cancelled` to the server.

---

### onToolStart?

> `optional` **onToolStart?**: () => `void`

Called once the call is validated and about to be sent.

#### Returns

`void`

---

### callContext?

> `optional` **callContext?**: [`McpCallContext`](McpCallContext.md)

Whose call this is, handed to the call-meta provider.
