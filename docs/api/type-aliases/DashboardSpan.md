[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardSpan

# Type Alias: DashboardSpan

> **DashboardSpan** = `object`

One span of a trace. `startOffsetMs` is relative to the trace's `startedAt`, so a waterfall needs
no clock arithmetic in the browser. Attributes follow NeuroLink's `ATTR` table — `ai.provider`,
`ai.model`, `ai.tokens.input`, `ai.tokens.output`, `ai.cost.total`, `gen_ai.*`, `decision.site`,
`gen_ai.tool.name`, `mcp.server_id` — with secrets already redacted by the span sanitizer.

## Properties

### spanId

> **spanId**: `string`

---

### parentId?

> `optional` **parentId?**: `string`

---

### name

> **name**: `string`

---

### type

> **type**: [`DashboardSpanType`](DashboardSpanType.md)

---

### startOffsetMs

> **startOffsetMs**: `number`

---

### durationMs

> **durationMs**: `number`

---

### status

> **status**: [`DashboardSpanStatus`](DashboardSpanStatus.md)

---

### statusMessage?

> `optional` **statusMessage?**: `string`

The span's status message; for an error, what went wrong.

---

### attributes

> **attributes**: `Record`\<`string`, [`DashboardSpanAttributeValue`](DashboardSpanAttributeValue.md)\>
