[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardCredentialsResolution

# Type Alias: DashboardCredentialsResolution

> **DashboardCredentialsResolution** = \{ `source`: `"own"`; `credentials`: `Record`\<`string`, `Record`\<`string`, `string`\>\>; \} \| \{ `source`: `"house"`; \}

What the credentials resolver hands a call: the user's own key as the
provider's per-request `credentials` slice, or nothing (the house key, with
the budget armed).
