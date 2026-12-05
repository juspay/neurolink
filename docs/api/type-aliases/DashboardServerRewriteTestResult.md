[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardServerRewriteTestResult

# Type Alias: DashboardServerRewriteTestResult

> **DashboardServerRewriteTestResult** = `object`

## Properties

### provider

> **provider**: `string`

---

### model

> **model**: `string` \| `null`

---

### status

> **status**: `string`

The correction layer's outcome: `ok`, or why it kept the input (`timeout`, `error`, `empty`, `dropped`, `added`).

---

### latencyMs

> **latencyMs**: `number`

---

### input

> **input**: `string`

---

### output

> **output**: `string`

---

### error?

> `optional` **error?**: `string`
