[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardEvaluateResponse

# Type Alias: DashboardEvaluateResponse

> **DashboardEvaluateResponse** = `object`

Mirrors `PipelineResult`.

## Properties

### scores

> **scores**: [`DashboardEvaluateScore`](DashboardEvaluateScore.md)[]

---

### overallScore

> **overallScore**: `number`

0–1, by `aggregationMethod`.

---

### aggregationMethod

> **aggregationMethod**: `"average"` \| `"weighted"` \| `"minimum"` \| `"maximum"` \| `"custom"`

---

### passed

> **passed**: `boolean`

---

### passThreshold

> **passThreshold**: `number`

---

### totalComputeTime

> **totalComputeTime**: `number`

---

### timestamp

> **timestamp**: `number`

---

### pipeline

> **pipeline**: `object`

#### name?

> `optional` **name?**: `string`

#### description?

> `optional` **description?**: `string`

#### executionMode?

> `optional` **executionMode?**: `"parallel"` \| `"sequential"`

---

### errors

> **errors**: `object`[]

`PipelineResult.errors`.

#### scorerId

> **scorerId**: `string`

#### error

> **error**: `string`

---

### skippedScorers

> **skippedScorers**: `string`[]

---

### judge?

> `optional` **judge?**: `object`

The judge the `llm` scorers used, when any ran.

#### provider

> **provider**: `string`

#### model

> **model**: `string`

---

### usage?

> `optional` **usage?**: `object`

#### inputTokens

> **inputTokens**: `number`

#### outputTokens

> **outputTokens**: `number`

---

### correlationId?

> `optional` **correlationId?**: `string`
