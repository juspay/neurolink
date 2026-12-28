[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / StreamToolCall

# Type Alias: StreamToolCall

> **StreamToolCall** = `object`

Type for tool execution calls (AI SDK compatible)

## Properties

### type?

> `optional` **type?**: `"tool-call"`

---

### toolCallId?

> `optional` **toolCallId?**: `string`

---

### toolName

> **toolName**: `string`

---

### parameters?

> `optional` **parameters?**: [`UnknownRecord`](UnknownRecord.md)

---

### args?

> `optional` **args?**: [`UnknownRecord`](UnknownRecord.md)

---

### id?

> `optional` **id?**: `string`

---

### rawArguments?

> `optional` **rawArguments?**: `string`

The model's arguments text, on a call to a tool the caller runs.
