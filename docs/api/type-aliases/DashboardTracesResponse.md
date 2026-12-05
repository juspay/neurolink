[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTracesResponse

# Type Alias: DashboardTracesResponse

> **DashboardTracesResponse** = `object`

`GET /api/dashboard/traces`

## Properties

### traces

> **traces**: [`DashboardTraceSummary`](DashboardTraceSummary.md)[]

---

### total

> **total**: `number`

Traces the server holds before `limit` and filters.

---

### note?

> `optional` **note?**: `string`

When the server keeps no spans (telemetry off, or the in-memory aggregator disabled), says why.
