[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ToolEventPayload

# Type Alias: ToolEventPayload

> **ToolEventPayload** = `object`

Payload emitted for tool:start and tool:end events.
Always includes both `tool` and `toolName` for backward compatibility.

## Properties

### tool

> **tool**: `string`

---

### toolName

> **toolName**: `string`

---

### input?

> `optional` **input?**: `unknown`

---

### result?

> `optional` **result?**: `unknown`

---

### error?

> `optional` **error?**: `string`

---

### success?

> `optional` **success?**: `boolean`

---

### responseTime?

> `optional` **responseTime?**: `number`

---

### timestamp?

> `optional` **timestamp?**: `number`

---

### duration?

> `optional` **duration?**: `number`

---

### executionId?

> `optional` **executionId?**: `string`

---

### toolCallId?

> `optional` **toolCallId?**: `string`

The model's tool-call id when the loop supplied one, for pairing start/end.

---

### sessionId?

> `optional` **sessionId?**: `string`

The `context.sessionId` of the generate() or stream() turn that ran the
tool. Absent when the turn has no session id, or the tool ran outside one.
