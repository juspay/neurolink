[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsErrorGroup

# Type Alias: DashboardAnalyticsErrorGroup

> **DashboardAnalyticsErrorGroup** = `object`

A row of `GET admin/analytics/errors/groups` (paginated, most frequent first).

## Properties

### id

> **id**: `string`

Stable for the group: kind plus its key.

---

### kind

> **kind**: [`DashboardAnalyticsErrorKind`](DashboardAnalyticsErrorKind.md)

---

### title

> **title**: `string`

Route family and status, event type, or app log area.

---

### count

> **count**: `number`

---

### affectedUsers

> **affectedUsers**: `number`

---

### firstSeen

> **firstSeen**: `string` \| `null`

ISO.

---

### lastSeen

> **lastSeen**: `string` \| `null`

---

### links

> **links**: [`DashboardAnalyticsLink`](DashboardAnalyticsLink.md)[]
