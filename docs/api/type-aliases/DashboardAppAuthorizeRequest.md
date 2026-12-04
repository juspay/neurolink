[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAppAuthorizeRequest

# Type Alias: DashboardAppAuthorizeRequest

> **DashboardAppAuthorizeRequest** = `object`

What `GET /api/auth/app/authorize` was asked for, once validated.

## Properties

### clientId

> **clientId**: `string`

---

### clientName

> **clientName**: `string`

---

### redirectUri

> **redirectUri**: `string`

---

### codeChallenge

> **codeChallenge**: `string`

---

### state?

> `optional` **state?**: `string`

---

### deviceName?

> `optional` **deviceName?**: `string`

Optional, shown in the Signed-in apps list (≤100 characters).
