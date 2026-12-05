[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsPageQuery

# Type Alias: DashboardAnalyticsPageQuery

> **DashboardAnalyticsPageQuery** = [`DashboardPageQuery`](DashboardPageQuery.md) & `object`

A sortable analytics table's page: `sort` names a column the route lists
(an unknown one is a 400) and `order` its direction. A cursor belongs to
the order it was issued for: change the order, start without a cursor.

## Type Declaration

### sort?

> `optional` **sort?**: `string`

### order?

> `optional` **order?**: `"asc"` \| `"desc"`
