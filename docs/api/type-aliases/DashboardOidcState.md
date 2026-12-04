[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardOidcState

# Type Alias: DashboardOidcState

> **DashboardOidcState** = `object`

What the short-lived `nl_dash_oidc` cookie carries between the redirect and the callback.

## Properties

### state

> **state**: `string`

---

### nonce

> **nonce**: `string`

---

### codeVerifier

> **codeVerifier**: `string`

---

### issuedAt

> **issuedAt**: `number`

Epoch milliseconds; the cookie is refused after ten minutes.

---

### returnTo?

> `optional` **returnTo?**: `string`

Same-origin path to land on after the callback (`/agents/42`); `/` when absent.
