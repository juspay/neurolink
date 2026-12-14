[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ExecuteEnsembleOptions

# Type Alias: ExecuteEnsembleOptions

> **ExecuteEnsembleOptions** = `object`

Options for ensemble execution

## Properties

### prompt

> **prompt**: `string`

---

### models

> **models**: [`WorkflowModelConfig`](WorkflowModelConfig.md)[]

---

### executionConfig?

> `optional` **executionConfig?**: [`ExecutionConfig`](ExecutionConfig.md)

---

### systemPrompt?

> `optional` **systemPrompt?**: `string`

---

### workflowDefaults?

> `optional` **workflowDefaults?**: `object`

#### systemPrompt?

> `optional` **systemPrompt?**: `string`

---

### credentials?

> `optional` **credentials?**: [`NeurolinkCredentials`](NeurolinkCredentials.md)

Credentials for the providers this stage builds. Defaults to the
credentials of the call the workflow runs under.

---

### strictCredentials?

> `optional` **strictCredentials?**: `boolean`

Never fall back to the environment for a provider credential.
