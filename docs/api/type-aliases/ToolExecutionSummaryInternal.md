[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ToolExecutionSummaryInternal

# Type Alias: ToolExecutionSummaryInternal

> **ToolExecutionSummaryInternal** = `object`

## Properties

### toolCallId

> **toolCallId**: `string`

---

### toolName

> **toolName**: `string`

---

### input

> **input**: `unknown`

---

### output?

> `optional` **output?**: `unknown`

---

### error?

> `optional` **error?**: `string`

---

### startTime

> **startTime**: `Date`

---

### endTime

> **endTime**: `Date`

---

### stepIndex?

> `optional` **stepIndex?**: `number`

Zero-based loop step that ran this tool, when the loop tracks one.

---

### callerArguments?

> `optional` **callerArguments?**: `string`

Set when the tool was declared without `execute`, so the caller runs it:
the model's arguments text.
