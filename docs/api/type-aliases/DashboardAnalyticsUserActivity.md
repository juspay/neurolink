[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsUserActivity

# Type Alias: DashboardAnalyticsUserActivity

> **DashboardAnalyticsUserActivity** = [`DashboardAnalyticsMeta`](DashboardAnalyticsMeta.md) & `object`

`GET admin/analytics/users/:id`: one person's activity, aggregated.

## Type Declaration

### userId

> **userId**: `string`

### requests

> **requests**: `number` \| `null`

### dictations

> **dictations**: `number` \| `null`

### transcriptions

> **transcriptions**: `number` \| `null`

### audioMinutes

> **audioMinutes**: `number` \| `null`

### errors

> **errors**: `number` \| `null`

### latencyMs

> **latencyMs**: [`DashboardAnalyticsLatency`](DashboardAnalyticsLatency.md)

### bySurface

> **bySurface**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

### byApp

> **byApp**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

### byOs

> **byOs**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

### eventsByType

> **eventsByType**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

### errorGroups

> **errorGroups**: [`DashboardAnalyticsErrorGroup`](DashboardAnalyticsErrorGroup.md)[]

### links

> **links**: [`DashboardAnalyticsLink`](DashboardAnalyticsLink.md)[]
