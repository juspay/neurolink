[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardWorkflowRunResponse

# Type Alias: DashboardWorkflowRunResponse

> **DashboardWorkflowRunResponse** = `object`

Mirrors `WorkflowResult`, with the candidates and judges flattened for display.

## Properties

### workflowId

> **workflowId**: `string`

---

### workflowName

> **workflowName**: `string`

---

### kind

> **kind**: [`DashboardWorkflowKind`](DashboardWorkflowKind.md)

---

### sdkType

> **sdkType**: `"ensemble"` \| `"chain"` \| `"adaptive"`

---

### content

> **content**: `string`

The chosen output (`WorkflowResult.content`).

---

### selected

> **selected**: `string`

Id of the chosen candidate.

---

### score

> **score**: `number`

`WorkflowResult.score` (0–100) and `reasoning`.

---

### reasoning

> **reasoning**: `string`

---

### confidence

> **confidence**: `number`

0–1.

---

### consensus?

> `optional` **consensus?**: `number`

Agreement across judges (`MultiJudgeScores.consensusLevel`), 0–1, when several judged.

---

### candidates

> **candidates**: [`DashboardWorkflowCandidateResult`](DashboardWorkflowCandidateResult.md)[]

---

### judges

> **judges**: [`DashboardWorkflowJudgeResult`](DashboardWorkflowJudgeResult.md)[]

---

### timings

> **timings**: `object`

#### totalTime

> **totalTime**: `number`

#### ensembleTime

> **ensembleTime**: `number`

#### judgeTime?

> `optional` **judgeTime?**: `number`

---

### usage?

> `optional` **usage?**: `object`

#### totalInputTokens

> **totalInputTokens**: `number`

#### totalOutputTokens

> **totalOutputTokens**: `number`

#### totalTokens

> **totalTokens**: `number`

---

### cost?

> `optional` **cost?**: `number`

USD, `WorkflowResult.cost`.

---

### config

> **config**: `Record`\<`string`, `unknown`\>

The `WorkflowConfig` the route built, for Developer mode and "show as code".

---

### timestamp

> **timestamp**: `string`
