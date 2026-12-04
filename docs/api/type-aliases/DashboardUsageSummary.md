[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardUsageSummary

# Type Alias: DashboardUsageSummary

> **DashboardUsageSummary** = `object`

`GET /api/dashboard/usage?days=7`

## Properties

### from

> **from**: `string`

---

### to

> **to**: `string`

---

### totals

> **totals**: `object`

#### requests

> **requests**: `number`

#### tokensIn

> **tokensIn**: `number`

#### tokensOut

> **tokensOut**: `number`

#### costUsd

> **costUsd**: `number`

---

### byDay

> **byDay**: `object`[]

#### day

> **day**: `string`

#### requests

> **requests**: `number`

#### costUsd

> **costUsd**: `number`

#### tokensIn

> **tokensIn**: `number`

#### tokensOut

> **tokensOut**: `number`

---

### byProvider

> **byProvider**: [`DashboardUsageByProvider`](DashboardUsageByProvider.md)[]

---

### budget

> **budget**: [`DashboardBudgetStatus`](DashboardBudgetStatus.md)
