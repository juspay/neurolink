[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardWorkflowJudge

# Type Alias: DashboardWorkflowJudge

> **DashboardWorkflowJudge** = `object`

Mirrors `JudgeConfig` minus the fixed 0–100 `scoreScale` and the prompt overrides.

## Properties

### provider

> **provider**: `string`

---

### model

> **model**: `string`

---

### criteria?

> `optional` **criteria?**: `string`[]

Default: accuracy, clarity, completeness.

---

### outputFormat?

> `optional` **outputFormat?**: `"scores"` \| `"ranking"` \| `"best"` \| `"detailed"`

---

### blindEvaluation?

> `optional` **blindEvaluation?**: `boolean`

Hide provider names from the judge.
