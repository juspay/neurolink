[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardEvaluatePresetInfo

# Type Alias: DashboardEvaluatePresetInfo

> **DashboardEvaluatePresetInfo** = `object`

Mirrors a preset `PipelineConfig` — one of `getEvaluationPresets()`.

## Properties

### id

> **id**: `string`

---

### description

> **description**: `string`

---

### scorers

> **scorers**: `object`[]

#### id

> **id**: `string`

#### weight?

> `optional` **weight?**: `number`

#### threshold?

> `optional` **threshold?**: `number`

---

### aggregation

> **aggregation**: `"average"` \| `"weighted"` \| `"minimum"` \| `"maximum"` \| `"custom"`

---

### passThreshold?

> `optional` **passThreshold?**: `number`

---

### executionMode?

> `optional` **executionMode?**: `"parallel"` \| `"sequential"`
