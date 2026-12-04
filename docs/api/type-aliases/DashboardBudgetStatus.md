[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardBudgetStatus

# Type Alias: DashboardBudgetStatus

> **DashboardBudgetStatus** = `object`

## Properties

### dailyLimitUsd

> **dailyLimitUsd**: `number` \| `null`

House-key allowance per user per UTC day, in USD; `null` when no limit
applies (the default: an operator sets one globally or per user).

---

### limitSource

> **limitSource**: [`DashboardBudgetLimitSource`](DashboardBudgetLimitSource.md)

Where the limit comes from: none at all, the server-wide default, or a per-user setting.

---

### spentUsd

> **spentUsd**: `number`

---

### remainingUsd

> **remainingUsd**: `number` \| `null`

`null` when no limit applies.

---

### resetsAt

> **resetsAt**: `string`

ISO timestamp of the next UTC midnight.

---

### ownKeyProviders

> **ownKeyProviders**: `string`[]

Providers for which this user has an own key; calls to them never count against the budget.
