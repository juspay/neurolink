[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardSessionInfo

# Type Alias: DashboardSessionInfo

> **DashboardSessionInfo** = `object`

`GET /api/auth/me`

## Properties

### user

> **user**: [`DashboardUser`](DashboardUser.md)

---

### budget

> **budget**: [`DashboardBudgetStatus`](DashboardBudgetStatus.md)

---

### server

> **server**: `object`

Server build + feature flags the UI adapts to.

#### version

> **version**: `string`

#### ownKeysEnabled

> **ownKeysEnabled**: `boolean`

#### stdioMcpAllowed

> **stdioMcpAllowed**: `boolean`
