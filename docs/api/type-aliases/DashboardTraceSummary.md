[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTraceSummary

# Type Alias: DashboardTraceSummary

> **DashboardTraceSummary** = `object`

One row of `GET /api/dashboard/traces`: a `TraceView` without its spans.

## Properties

### traceId

> **traceId**: `string`

---

### startedAt

> **startedAt**: `string`

ISO timestamp of the root span's start.

---

### durationMs

> **durationMs**: `number`

`TraceView.totalDurationMs`.

---

### rootName

> **rootName**: `string`

The root span's name, e.g. `neurolink.generate`, `neurolink.decide`, `agent.run`.

---

### provider?

> `optional` **provider?**: `string`

`ai.provider` of the trace's model span, when it has one.

---

### model?

> `optional` **model?**: `string`

`ai.model` of the trace's model span, when it has one.

---

### status

> **status**: [`DashboardTraceStatus`](DashboardTraceStatus.md)

---

### spanCount

> **spanCount**: `number`

---

### tokensIn?

> `optional` **tokensIn?**: `number`

Summed over the trace's `model.generation` / `model.decision` spans; absent when none recorded them.

---

### tokensOut?

> `optional` **tokensOut?**: `number`

---

### costUsd?

> `optional` **costUsd?**: `number`

---

### site?

> `optional` **site?**: `string`

`decision.site` of a decision trace (`routing`, `toolRouting`, `contextRelevance`, `summaryGate`, `ragPlan`).
