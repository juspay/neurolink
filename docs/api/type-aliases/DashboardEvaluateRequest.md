[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardEvaluateRequest

# Type Alias: DashboardEvaluateRequest

> **DashboardEvaluateRequest** = `object`

`POST /api/dashboard/evaluate` body — `ScorerInput` plus `evaluate()`'s options; a preset or scorer ids.

## Properties

### query

> **query**: `string`

`ScorerInput.query`.

---

### response

> **response**: `string`

`ScorerInput.response`.

---

### context?

> `optional` **context?**: `string`[]

`ScorerInput.context` — retrieved passages, one string each.

---

### groundTruth?

> `optional` **groundTruth?**: `string`

`ScorerInput.groundTruth`.

---

### preset?

> `optional` **preset?**: `string`

`evaluate(input, { pipeline })`.

---

### scorers?

> `optional` **scorers?**: `string`[]

`evaluate(input, { scorers })` — used when `preset` is absent.

---

### passThreshold?

> `optional` **passThreshold?**: `number`

`evaluate(input, { passThreshold })`, 0–1.

---

### executionMode?

> `optional` **executionMode?**: `"parallel"` \| `"sequential"`

---

### judgeProvider?

> `optional` **judgeProvider?**: `string`

The judge model for `llm` scorers (`LLMScorerConfig.provider` / `model`); the server default when omitted.

---

### judgeModel?

> `optional` **judgeModel?**: `string`
