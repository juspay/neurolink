[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardSttEventOwner

# Type Alias: DashboardSttEventOwner

> **DashboardSttEventOwner** = `object`

Who sent an event, as the server identified the caller.

## Properties

### userId

> **userId**: `string`

The person's id, or `api-key` / `anonymous` for a caller with no per-user identity.

---

### email?

> `optional` **email?**: `string`

---

### grantId?

> `optional` **grantId?**: `string`

The app token family the request came with, when it came with one.
