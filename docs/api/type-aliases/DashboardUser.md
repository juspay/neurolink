[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardUser

# Type Alias: DashboardUser

> **DashboardUser** = `object`

The signed-in person, as the session cookie resolves them.

## Properties

### id

> **id**: `string`

Google `sub`, stable across sign-ins.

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

### operator

> **operator**: `boolean`

Listed in `NEUROLINK_DASHBOARD_OPERATORS`: may change MCP servers and see admin views.
