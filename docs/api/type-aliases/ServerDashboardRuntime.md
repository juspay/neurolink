[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerDashboardRuntime

# Type Alias: ServerDashboardRuntime

> **ServerDashboardRuntime** = `object`

Everything the dashboard's middleware and routes share: the resolved
configuration, the pglite-backed store, the session service (one instance,
so memory-backed sessions are visible to both), the OIDC client, the budget
and the credentials resolver. Built once per server by
`createDashboardRuntime()`; `close()` releases the store.

## Properties

### config

> **config**: [`DashboardConfig`](DashboardConfig.md)

---

### store

> **store**: `DashboardStore`

---

### sessions

> **sessions**: `DashboardSessionService`

---

### oidc

> **oidc**: `DashboardOidcClient`

---

### budget

> **budget**: `DashboardBudget`

---

### credentials

> **credentials**: `DashboardCredentialsResolver`

---

### appAuth

> **appAuth**: `DashboardAppAuthService`

App sign-in: authorization codes, access and refresh tokens, grants.

---

### serverSettings

> **serverSettings**: `DashboardServerSettingsService`

Operators' overrides of the voice server's settings (the "Voice server" page).

---

### monitor

> **monitor**: `DashboardMonitor`

The summary an external watchdog polls, and the response counts behind it.

---

### languages

> **languages**: [`ServerDashboardLanguagePreferences`](ServerDashboardLanguagePreferences.md)

Per-person language preferences for transcription, learned from dictations.

---

### close

> **close**: () => `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>
