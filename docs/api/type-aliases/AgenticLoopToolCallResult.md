[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / AgenticLoopToolCallResult

# Type Alias: AgenticLoopToolCallResult

> **AgenticLoopToolCallResult** = [`AgenticLoopToolCall`](AgenticLoopToolCall.md) & `object`

## Type Declaration

### output

> **output**: `unknown`

### error?

> `optional` **error?**: `string`

### permanentlyFailed?

> `optional` **permanentlyFailed?**: `boolean`

### startTime?

> `optional` **startTime?**: `Date`

Set only when the adapter turned `toolDispatch.recordToolTiming` on.

### endTime?

> `optional` **endTime?**: `Date`
