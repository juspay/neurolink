[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunToolResultEvent

# Type Alias: RunToolResultEvent

> **RunToolResultEvent** = `object`

The output of a tool call the core ran.

## Properties

### type

> **type**: `"tool-result"`

---

### toolCallId?

> `optional` **toolCallId?**: `string`

---

### toolName

> **toolName**: `string`

---

### output

> **output**: `unknown`

---

### durationMs?

> `optional` **durationMs?**: `number`

How long the tool ran, when the provider path measured it.

---

### startedAt?

> `optional` **startedAt?**: `number`

When the tool started, epoch milliseconds, when the provider path recorded it.
