[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ConditionOptions

# Type Alias: ConditionOptions

> **ConditionOptions** = `object`

Options for response conditioning

## Properties

### content

> **content**: `string`

---

### selectedResponse

> **selectedResponse**: [`EnsembleResponse`](EnsembleResponse.md)

---

### allResponses

> **allResponses**: [`EnsembleResponse`](EnsembleResponse.md)[]

---

### judgeScores?

> `optional` **judgeScores?**: [`JudgeScores`](JudgeScores.md) \| [`MultiJudgeScores`](MultiJudgeScores.md)

---

### config?

> `optional` **config?**: [`ConditioningConfig`](ConditioningConfig.md)

---

### originalPrompt?

> `optional` **originalPrompt?**: `string`

---

### credentials?

> `optional` **credentials?**: [`NeurolinkCredentials`](NeurolinkCredentials.md)

Credentials for the providers this stage builds. Defaults to the
credentials of the call the workflow runs under.

---

### strictCredentials?

> `optional` **strictCredentials?**: `boolean`

Never fall back to the environment for a provider credential.
