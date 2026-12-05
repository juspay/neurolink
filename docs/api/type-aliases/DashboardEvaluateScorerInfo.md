[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardEvaluateScorerInfo

# Type Alias: DashboardEvaluateScorerInfo

> **DashboardEvaluateScorerInfo** = `object`

Mirrors `ScorerMetadata` — one row of `getAvailableScorers()`.

## Properties

### id

> **id**: `string`

---

### name

> **name**: `string`

---

### description

> **description**: `string`

---

### type

> **type**: `"llm"` \| `"rule"` \| `"hybrid"`

`llm` scorers call a judge model and cost tokens; `rule` scorers run locally.

---

### category

> **category**: `"accuracy"` \| `"relevancy"` \| `"safety"` \| `"quality"` \| `"faithfulness"` \| `"custom"`

---

### version?

> `optional` **version?**: `string`

---

### requiredInputs

> **requiredInputs**: [`DashboardEvaluateInputField`](DashboardEvaluateInputField.md)[]

---

### optionalInputs

> **optionalInputs**: [`DashboardEvaluateInputField`](DashboardEvaluateInputField.md)[]

---

### defaultThreshold?

> `optional` **defaultThreshold?**: `number`

`defaultConfig.threshold`, 0–1.
