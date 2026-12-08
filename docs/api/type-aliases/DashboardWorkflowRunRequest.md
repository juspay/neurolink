[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardWorkflowRunRequest

# Type Alias: DashboardWorkflowRunRequest

> **DashboardWorkflowRunRequest** = `object`

`POST /api/dashboard/workflows/:kind/run` body.

## Properties

### kind

> **kind**: [`DashboardWorkflowKind`](DashboardWorkflowKind.md)

---

### prompt

> **prompt**: `string`

---

### systemPrompt?

> `optional` **systemPrompt?**: `string`

`WorkflowConfig.defaultSystemPrompt`.

---

### candidates

> **candidates**: [`DashboardWorkflowCandidate`](DashboardWorkflowCandidate.md)[]

In order: tiers for fallback / adaptive, parallel peers otherwise.

---

### judges?

> `optional` **judges?**: [`DashboardWorkflowJudge`](DashboardWorkflowJudge.md)[]

One for ensemble / consensus / adaptive; two or more for judge; none for fallback.

---

### timeout?

> `optional` **timeout?**: `number`

`RunWorkflowOptions.timeout`, ms.
