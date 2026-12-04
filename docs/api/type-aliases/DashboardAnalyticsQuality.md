[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsQuality

# Type Alias: DashboardAnalyticsQuality

> **DashboardAnalyticsQuality** = [`DashboardAnalyticsMeta`](DashboardAnalyticsMeta.md) & `object`

`GET admin/analytics/quality`

## Type Declaration

### callsCollected

> **callsCollected**: `number`

Calls the collector took in the window.

### callsEvaluated

> **callsEvaluated**: `number`

Calls with both sides written, so a disagreement could be measured.

### callsWithoutShadow

> **callsWithoutShadow**: `number`

Calls whose shadow was `none` (nothing to compare).

### disagreement

> **disagreement**: `object`

#### disagreement.mean

> **mean**: `number` \| `null`

#### disagreement.p50

> **p50**: `number` \| `null`

#### disagreement.p90

> **p90**: `number` \| `null`

#### disagreement.histogram

> **histogram**: [`DashboardAnalyticsHistogramBin`](DashboardAnalyticsHistogramBin.md)[]

### shadowMissingRate

> **shadowMissingRate**: `number` \| `null`

Calls that ran a shadow but got nothing from it, over calls that ran one, 0..1.

### tailLossVsWispr

> **tailLossVsWispr**: `object`

Words lost at the end vs Wispr: over evaluated calls whose primary is
Wispr Flow, how many words at the very end of Wispr's text the shadow
engine lacks (word LCS alignment, counted in the
collector; no text leaves it).

#### tailLossVsWispr.calls

> **calls**: `number`

Calls compared (Wispr primary, both sides wrote text).

#### tailLossVsWispr.shareLosing2Plus

> **shareLosing2Plus**: `number` \| `null`

Share of those calls losing two or more trailing words, 0..1.

#### tailLossVsWispr.meanWordsLost

> **meanWordsLost**: `number` \| `null`

Mean trailing words lost per call.

### byEnginePair

> **byEnginePair**: `object`[]

### byLanguage

> **byLanguage**: `object`[]

### evalTraces

> **evalTraces**: `object`

#### evalTraces.configured

> **configured**: `boolean`

#### evalTraces.projectUrl?

> `optional` **projectUrl?**: `string`

### links

> **links**: [`DashboardAnalyticsLink`](DashboardAnalyticsLink.md)[]
