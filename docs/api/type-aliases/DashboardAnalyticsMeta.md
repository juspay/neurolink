[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsMeta

# Type Alias: DashboardAnalyticsMeta

> **DashboardAnalyticsMeta** = `object`

What every analytics response carries.

## Properties

### window

> **window**: [`DashboardAnalyticsWindow`](DashboardAnalyticsWindow.md)

---

### generatedAt

> **generatedAt**: `string`

ISO time the aggregate was computed (it may be served from the 60 s cache).

---

### unavailable

> **unavailable**: [`DashboardAnalyticsSource`](DashboardAnalyticsSource.md)[]

Sources that could not be read for this answer; their figures are `null` or empty.
