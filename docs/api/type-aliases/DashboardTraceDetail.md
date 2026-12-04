[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTraceDetail

# Type Alias: DashboardTraceDetail

> **DashboardTraceDetail** = [`DashboardTraceSummary`](DashboardTraceSummary.md) & `object`

`GET /api/dashboard/traces/:traceId` — the summary plus every span, root first, in start order.

## Type Declaration

### spans

> **spans**: [`DashboardSpan`](DashboardSpan.md)[]
