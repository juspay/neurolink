[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsEvalCall

# Type Alias: DashboardAnalyticsEvalCall

> **DashboardAnalyticsEvalCall** = `object`

A row of `GET admin/analytics/quality/calls` (paginated, worst first). No transcript text.

## Properties

### callId

> **callId**: `string`

---

### primary

> **primary**: `string`

---

### shadow

> **shadow**: `string`

---

### language

> **language**: `string` \| `null`

The primary's most frequent language.

---

### disagreement

> **disagreement**: `number` \| `null`

---

### phoneticDisagreement

> **phoneticDisagreement**: `number` \| `null`

---

### updatedAt

> **updatedAt**: `string`

ISO time the collector last took a batch for it.

---

### links

> **links**: [`DashboardAnalyticsLink`](DashboardAnalyticsLink.md)[]
