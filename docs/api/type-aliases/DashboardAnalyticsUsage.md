[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsUsage

# Type Alias: DashboardAnalyticsUsage

> **DashboardAnalyticsUsage** = [`DashboardAnalyticsMeta`](DashboardAnalyticsMeta.md) & `object`

`GET admin/analytics/usage`

## Type Declaration

### series

> **series**: `object`

#### series.requests

> **requests**: [`DashboardAnalyticsPoint`](DashboardAnalyticsPoint.md)[]

#### series.dictations

> **dictations**: [`DashboardAnalyticsPoint`](DashboardAnalyticsPoint.md)[]

#### series.activeUsers

> **activeUsers**: [`DashboardAnalyticsPoint`](DashboardAnalyticsPoint.md)[]

### bySurface

> **bySurface**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

Access-log requests by surface (chat, decide, voice, agents, …).

### byProvider

> **byProvider**: [`DashboardAnalyticsProviderRow`](DashboardAnalyticsProviderRow.md)[]

Ledger requests by provider and model.

### byApp

> **byApp**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

App telemetry by app name and version (distinct installs).

### byOs

> **byOs**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

App telemetry by operating system (distinct installs).

### links

> **links**: [`DashboardAnalyticsLink`](DashboardAnalyticsLink.md)[]
