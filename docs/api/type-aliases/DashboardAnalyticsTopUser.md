[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsTopUser

# Type Alias: DashboardAnalyticsTopUser

> **DashboardAnalyticsTopUser** = `object`

A row of `GET admin/analytics/users` (paginated, most active first).

## Properties

### userId

> **userId**: `string`

---

### email

> **email**: `string`

---

### name?

> `optional` **name?**: `string`

---

### requests

> **requests**: `number`

---

### dictations

> **dictations**: `number`

---

### audioMinutes

> **audioMinutes**: `number` \| `null`

Minutes of audio Vaani recorded for them (dictations and meetings, as the app reports them); `null` with no app events.

---

### costUsd

> **costUsd**: `number`

---

### errors

> **errors**: `number`

---

### lastActive

> **lastActive**: `string` \| `null`

ISO; the latest of web, app, ledger and telemetry activity.

---

### appVersion

> **appVersion**: `string` \| `null`

The app version of their newest app event in the window, else the newest they ever sent.

---

### links

> **links**: [`DashboardAnalyticsLink`](DashboardAnalyticsLink.md)[]
