[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsOverview

# Type Alias: DashboardAnalyticsOverview

> **DashboardAnalyticsOverview** = [`DashboardAnalyticsMeta`](DashboardAnalyticsMeta.md) & `object`

`GET admin/analytics/overview`

## Type Declaration

### users

> **users**: `object`

#### users.total

> **total**: `number`

People who have signed in to this server, ever.

#### users.new

> **new**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

People first seen in the window.

#### users.dau

> **dau**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

Distinct people active in the last 24 h / 7 d / 30 d (independent of `range`), and the period before.

#### users.wau

> **wau**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

#### users.mau

> **mau**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

### apps

> **apps**: `object`

#### apps.signedIn

> **signedIn**: `number`

App sign-ins (token families) not revoked.

#### apps.devices

> **devices**: `number`

Distinct named devices among them.

### requests

> **requests**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

Server requests in the access log: `/api/*` and `/v1/*`, health checks and
the monitor excluded. Live dictation streams are WebSockets and are not in it.

### requestsByKind

> **requestsByKind**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

requests by what they were for, most first.

### dictations

> **dictations**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

`dictation.started` app events.

### meetings

> **meetings**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

`meeting.started` app events.

### transcriptions

> **transcriptions**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

Server-side transcriptions (`stt.transcribe` and `stt.transcribeStream` spans).

### errors

> **errors**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

5xx responses plus app events whose type names an error or a failure.

### errorRate

> **errorRate**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

5xx responses over requests, 0..1.

### costUsd

> **costUsd**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

Ledger cost in USD over the days the window touches.

### links

> **links**: [`DashboardAnalyticsLink`](DashboardAnalyticsLink.md)[]
