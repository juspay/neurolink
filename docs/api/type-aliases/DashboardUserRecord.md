[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardUserRecord

# Type Alias: DashboardUserRecord

> **DashboardUserRecord** = `object`

A stored dashboard user.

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

### picture?

> `optional` **picture?**: `string`

---

### hd?

> `optional` **hd?**: `string`

Google Workspace hosted domain at the last sign-in; what the allowlist re-checks on an app refresh.

---

### firstSeen

> **firstSeen**: `string`

---

### lastSeen

> **lastSeen**: `string`

---

### disabled

> **disabled**: `boolean`

Set by an operator: every session and app token of the user is refused.

---

### budget?

> `optional` **budget?**: [`DashboardUserBudgetOverride`](DashboardUserBudgetOverride.md)

The per-user budget an operator set; absent means the server-wide default applies.
