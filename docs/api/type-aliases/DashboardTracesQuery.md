[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTracesQuery

# Type Alias: DashboardTracesQuery

> **DashboardTracesQuery** = `object`

Query string of `GET /api/dashboard/traces`.

## Properties

### limit?

> `optional` **limit?**: `number`

Newest-first cap; the server's default is 50.

---

### provider?

> `optional` **provider?**: `string`

Keep traces whose model span ran on this provider id.

---

### status?

> `optional` **status?**: [`DashboardTraceStatus`](DashboardTraceStatus.md)
