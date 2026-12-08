[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardDecideFailure

# Type Alias: DashboardDecideFailure

> **DashboardDecideFailure** = `object`

How `POST /api/dashboard/decide` answers a `decide()` that threw: the error
code, the classified first line of the provider's message (never a stack),
and the structured `DecisionError` detail (`kind`, `status`, `retryable`,
`requestId`) when the provider attached one.

## Properties

### code

> **code**: [`DashboardApiErrorCode`](DashboardApiErrorCode.md)

---

### message

> **message**: `string`

---

### details?

> `optional` **details?**: `Record`\<`string`, `unknown`\>
