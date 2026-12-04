[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardWorkflowCandidateResult

# Type Alias: DashboardWorkflowCandidateResult

> **DashboardWorkflowCandidateResult** = `object`

Mirrors `EnsembleResponse`, keyed the way the judge keys it (`response-0`, `response-1`, …).

## Properties

### id

> **id**: `string`

---

### provider

> **provider**: `string`

---

### model

> **model**: `string`

---

### label?

> `optional` **label?**: `string`

---

### tier?

> `optional` **tier?**: `string`

The tier (`ModelGroup.id`) that ran it, for fallback / adaptive.

---

### content

> **content**: `string`

---

### responseTime

> **responseTime**: `number`

---

### status

> **status**: `"success"` \| `"failure"` \| `"timeout"` \| `"partial"`

---

### error?

> `optional` **error?**: `string`

---

### usage?

> `optional` **usage?**: `object`

#### inputTokens

> **inputTokens**: `number`

#### outputTokens

> **outputTokens**: `number`

#### totalTokens

> **totalTokens**: `number`

---

### score?

> `optional` **score?**: `number`

The judge's (or the averaged) score, 0–100, when a judge ran.

---

### selected

> **selected**: `boolean`
