[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerAnalyticsSources

# Type Alias: ServerAnalyticsSources

> **ServerAnalyticsSources** = `object`

What the analytics aggregations read.

## Properties

### store

> **store**: `DashboardStore`

---

### openObserve?

> `optional` **openObserve?**: `DashboardOpenObserve`

Absent when no telemetry store is configured.

---

### evals

> **evals**: [`ServerSTTEvalReaderSlot`](ServerSTTEvalReaderSlot.md)

---

### evalTraces?

> `optional` **evalTraces?**: `DashboardEvalTraces`

---

### isOperator

> **isOperator**: (`email`) => `boolean`

#### Parameters

##### email

`string`

#### Returns

`boolean`
