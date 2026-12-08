[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAuthMiddlewareOptions

# Type Alias: DashboardAuthMiddlewareOptions

> **DashboardAuthMiddlewareOptions** = `object`

Options of the dashboard authentication middleware.

## Properties

### basePath

> **basePath**: `string`

Route prefix the API lives under (`/api`); everything outside it and `/v1` is public.

---

### apiKeys?

> `optional` **apiKeys?**: `string`[]

`NEUROLINK_SERVER_API_KEY` values; a bearer or `X-API-Key` match admits a request without a cookie.

---

### publicPaths?

> `optional` **publicPaths?**: `string`[]

Exact paths served without any credential, besides the sign-in steps and
everything outside the API: the CLI passes its health probes.
