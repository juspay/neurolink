[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ScoreOptions

# Type Alias: ScoreOptions

> **ScoreOptions** = `object`

Options for judge scoring

## Properties

### judges

> **judges**: [`JudgeConfig`](JudgeConfig.md)[]

---

### responses

> **responses**: [`EnsembleResponse`](EnsembleResponse.md)[]

---

### originalPrompt

> **originalPrompt**: `string`

---

### systemPrompt?

> `optional` **systemPrompt?**: `string`

---

### timeout?

> `optional` **timeout?**: `number`

---

### workflowDefaults?

> `optional` **workflowDefaults?**: `object`

#### judgePrompt?

> `optional` **judgePrompt?**: `string`

---

### credentials?

> `optional` **credentials?**: [`NeurolinkCredentials`](NeurolinkCredentials.md)

Credentials for the providers this stage builds. Defaults to the
credentials of the call the workflow runs under.

---

### strictCredentials?

> `optional` **strictCredentials?**: `boolean`

Never fall back to the environment for a provider credential.
