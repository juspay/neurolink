[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardEvaluateScore

# Type Alias: DashboardEvaluateScore

> **DashboardEvaluateScore** = `object`

Mirrors `ScoreResult`.

## Properties

### scorerId

> **scorerId**: `string`

---

### scorerName

> **scorerName**: `string`

---

### type

> **type**: `"llm"` \| `"rule"` \| `"hybrid"`

---

### score

> **score**: `number`

Raw score on `scale`.

---

### normalizedScore

> **normalizedScore**: `number`

0–1.

---

### scale

> **scale**: `object`

#### min

> **min**: `number`

#### max

> **max**: `number`

#### precision

> **precision**: `number`

---

### reasoning

> **reasoning**: `string`

---

### passed

> **passed**: `boolean`

---

### threshold

> **threshold**: `number`

---

### confidence?

> `optional` **confidence?**: `number`

0–1, `llm` scorers only.

---

### computeTime

> **computeTime**: `number`

---

### error?

> `optional` **error?**: `string`

Set when the scorer could not run (a missing required input, a judge failure).
