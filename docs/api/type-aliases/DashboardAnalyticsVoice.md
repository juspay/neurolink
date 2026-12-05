[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsVoice

# Type Alias: DashboardAnalyticsVoice

> **DashboardAnalyticsVoice** = [`DashboardAnalyticsMeta`](DashboardAnalyticsMeta.md) & `object`

`GET admin/analytics/voice`

## Type Declaration

### dictations

> **dictations**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

### transcriptions

> **transcriptions**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

### audioMinutes

> **audioMinutes**: [`DashboardAnalyticsMetric`](DashboardAnalyticsMetric.md)

### latencyMs

> **latencyMs**: [`DashboardAnalyticsLatency`](DashboardAnalyticsLatency.md)

Server transcription latency (`stt.latency_ms`), milliseconds.

### series

> **series**: `object`

#### series.dictations

> **dictations**: [`DashboardAnalyticsPoint`](DashboardAnalyticsPoint.md)[]

#### series.transcriptions

> **transcriptions**: [`DashboardAnalyticsPoint`](DashboardAnalyticsPoint.md)[]

#### series.latencyP90

> **latencyP90**: [`DashboardAnalyticsPoint`](DashboardAnalyticsPoint.md)[]

### byEngine

> **byEngine**: [`DashboardAnalyticsEngineRow`](DashboardAnalyticsEngineRow.md)[]

### byLanguage

> **byLanguage**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

### outcomes

> **outcomes**: [`DashboardAnalyticsBreakdownRow`](DashboardAnalyticsBreakdownRow.md)[]

ok / empty / error from the spans, plus fallback from the spans' `stt.fallback_used`.

### fallbackRate

> **fallbackRate**: `number` \| `null`

Transcriptions that fell back to another engine, 0..1.

### streamFallbackRate

> **streamFallbackRate**: `number` \| `null`

`dictation.fallback` events (a stream dropped, the app retried over HTTP) over `dictation.started`, 0..1.

### inserts

> **inserts**: `object`

`dictation.insert` / `dictation.inserted` verdicts.

#### inserts.landed

> **landed**: `number`

#### inserts.notLanded

> **notLanded**: `number`

#### inserts.unknown

> **unknown**: `number`

### cancellations

> **cancellations**: `number`

`dictation.cancelled` events.

### dictationOutcomes

> **dictationOutcomes**: [`DashboardAnalyticsDictationOutcomes`](DashboardAnalyticsDictationOutcomes.md)

How the window's dictations ended, from the app's events.

### dictationLatency

> **dictationLatency**: [`DashboardAnalyticsLatencyStep`](DashboardAnalyticsLatencyStep.md)[]

Where a dictation's time goes, per step, from the timings the app reports with each finished dictation.

### languageUnknown

> **languageUnknown**: `number`

Transcriptions with no language recorded (live streams do not record one); left out of `byLanguage`.

### links

> **links**: [`DashboardAnalyticsLink`](DashboardAnalyticsLink.md)[]
