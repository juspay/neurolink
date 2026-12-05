[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsWindow

# Type Alias: DashboardAnalyticsWindow

> **DashboardAnalyticsWindow** = `object`

## Properties

### range

> **range**: [`DashboardAnalyticsRange`](DashboardAnalyticsRange.md)

---

### bucket

> **bucket**: [`DashboardAnalyticsBucket`](DashboardAnalyticsBucket.md)

---

### start

> **start**: `string`

ISO start of the window (inclusive).

---

### end

> **end**: `string`

ISO end of the window (now, exclusive).

---

### previousStart

> **previousStart**: `string`

ISO start of the previous window of the same length, which deltas compare against.
