[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAppMe

# Type Alias: DashboardAppMe

> **DashboardAppMe** = `object`

`GET /api/auth/app/me`

## Properties

### user

> **user**: [`DashboardUser`](DashboardUser.md)

---

### client?

> `optional` **client?**: [`DashboardAppClient`](DashboardAppClient.md)

The app and grant behind the access token; absent for a browser session.

---

### grant?

> `optional` **grant?**: [`DashboardAppGrant`](DashboardAppGrant.md)

---

### budget

> **budget**: [`DashboardBudgetStatus`](DashboardBudgetStatus.md)
