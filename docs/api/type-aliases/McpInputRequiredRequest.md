[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / McpInputRequiredRequest

# Type Alias: McpInputRequiredRequest

> **McpInputRequiredRequest** = `object`

An external MCP call whose result asks for input (`resultType:
"input_required"`, a server's form elicitation), as the input-required
handler sees it.

## Properties

### serverId

> **serverId**: `string`

---

### toolName

> **toolName**: `string`

---

### args

> **args**: [`JsonObject`](JsonObject.md)

The arguments the call was sent with.

---

### result

> **result**: [`JsonObject`](JsonObject.md)

The server's `input_required` result.

---

### resend

> **resend**: () => `Promise`\<`unknown`\>

Sends the same call again, with the same arguments, and returns its
result. The call-meta provider is asked again for this send, and the send
has the call's own time limit. Rejects when the call fails or its caller
cancelled it.

#### Returns

`Promise`\<`unknown`\>

---

### signal?

> `optional` **signal?**: `AbortSignal`

The caller's cancellation signal for the call, when it passed one.

---

### context?

> `optional` **context?**: [`McpCallContext`](McpCallContext.md)

Whose call this is. Absent when the call was made outside a turn with no ids.
