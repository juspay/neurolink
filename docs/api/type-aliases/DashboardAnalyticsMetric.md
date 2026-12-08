[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsMetric

# Type Alias: DashboardAnalyticsMetric

> **DashboardAnalyticsMetric** = `object`

A figure for the window and the one before it.

## Properties

### value

> **value**: `number` \| `null`

`null` when its source is unavailable.

---

### previous

> **previous**: `number` \| `null`

---

### change

> **change**: `number` \| `null`

`value / previous - 1`; `null` when either is null or `previous` is 0.
