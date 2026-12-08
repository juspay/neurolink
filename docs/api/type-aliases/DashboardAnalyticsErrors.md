[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsErrors

# Type Alias: DashboardAnalyticsErrors

> **DashboardAnalyticsErrors** = [`DashboardAnalyticsMeta`](DashboardAnalyticsMeta.md) & `object`

`GET admin/analytics/errors`

## Type Declaration

### total

> **total**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

### affectedUsers

> **affectedUsers**: `number` \| `null`

Users who hit at least one error.

### series

> **series**: `object`

#### series.http

> **http**: [`DashboardAnalyticsPoint`](DashboardAnalyticsPoint.md)[]

#### series.app

> **app**: [`DashboardAnalyticsPoint`](DashboardAnalyticsPoint.md)[]

### byKind

> **byKind**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

### links

> **links**: [`DashboardAnalyticsLink`](DashboardAnalyticsLink.md)[]
