[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAdminUser

# Type Alias: DashboardAdminUser

> **DashboardAdminUser** = `object`

One row of the admin users list.

## Properties

### id

> **id**: `string`

---

### email

> **email**: `string`

---

### name

> **name**: `string`

---

### firstSeen

> **firstSeen**: `string`

---

### lastActive

> **lastActive**: `string`

The latest of a web sign-in, a request on the house ledger and an app token's use.

---

### signInMethods

> **signInMethods**: (`"web"` \| `"app"`)[]

`web` for everyone who signed in; `app` too when an app token family exists.

---

### operator

> **operator**: `boolean`

---

### disabled

> **disabled**: `boolean`

---

### apps

> **apps**: [`DashboardAppGrant`](DashboardAppGrant.md)[]

---

### usage

> **usage**: `object`

#### today

> **today**: [`DashboardAdminUsageWindow`](DashboardAdminUsageWindow.md)

#### last7d

> **last7d**: [`DashboardAdminUsageWindow`](DashboardAdminUsageWindow.md)

#### last30d

> **last30d**: [`DashboardAdminUsageWindow`](DashboardAdminUsageWindow.md)

---

### budget

> **budget**: [`DashboardBudgetStatus`](DashboardBudgetStatus.md)

---

### budgetOverride?

> `optional` **budgetOverride?**: [`DashboardUserBudgetOverride`](DashboardUserBudgetOverride.md)

The per-user setting itself; absent when the default applies.
