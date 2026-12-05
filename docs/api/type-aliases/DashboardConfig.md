[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardConfig

# Type Alias: DashboardConfig

> **DashboardConfig** = `object`

Server-side configuration, resolved from the environment by `resolveDashboardConfig()`.

## Properties

### enabled

> **enabled**: `boolean`

---

### staticDir

> **staticDir**: `string`

Absolute path of the built SPA (`dist/dashboard` by default).

---

### publicUrl

> **publicUrl**: `string`

---

### google

> **google**: `object`

#### clientId

> **clientId**: `string`

#### clientSecret

> **clientSecret**: `string`

#### issuer

> **issuer**: `string`

OIDC issuer; Google's in production, a loopback stand-in in tests.

---

### allowedDomains

> **allowedDomains**: `string`[]

---

### allowedEmails

> **allowedEmails**: `string`[]

---

### operators

> **operators**: `string`[]

---

### secret

> **secret**: `string`

≥32 bytes; HMAC for cookies and the AES key for stored provider keys.

---

### dailyBudgetUsd

> **dailyBudgetUsd**: `number` \| `null`

`NEUROLINK_DASHBOARD_DAILY_BUDGET_USD`; `null` (unset) means no server-wide limit.

---

### appClients

> **appClients**: [`DashboardAppClient`](DashboardAppClient.md)[]

Client ids that may use app sign-in (`/api/auth/app/*`): `vaani` built in,
plus `NEUROLINK_DASHBOARD_APP_CLIENTS` (`id` or `id:Display Name`, comma-separated).

---

### dbDir

> **dbDir**: `string`

pglite data directory.

---

### sessionTtlSeconds

> **sessionTtlSeconds**: `number`

---

### secureCookies

> **secureCookies**: `boolean`

`secure` cookie flag; false only on loopback dev.

---

### devLoginEnabled

> **devLoginEnabled**: `boolean`

`GET /api/auth/dev-login?email=` mints a session without Google. Only
ever true on a loopback host started with `--allow-unauthenticated` and
no Google client configured, for local UI development.

---

### redisUrl?

> `optional` **redisUrl?**: `string`

`REDIS_URL` when set: sessions live in Redis instead of memory.

---

### monitorTokenSha256?

> `optional` **monitorTokenSha256?**: `string`

`NEUROLINK_DASHBOARD_MONITOR_TOKEN_SHA256`: the SHA-256 (hex) of the
monitor's bearer token. Set, the token reads `GET <base>/monitor/summary`
on a direct connection and posts canary recordings; it opens nothing else.
