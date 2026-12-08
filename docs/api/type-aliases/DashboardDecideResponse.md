[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardDecideResponse

# Type Alias: DashboardDecideResponse

> **DashboardDecideResponse** = `object`

`POST /api/dashboard/decide` response: `DecisionResult` plus the limits reading for the model used.

## Properties

### answers

> **answers**: `Record`\<`string`, [`DashboardDecideAnswer`](DashboardDecideAnswer.md)\>

---

### provider

> **provider**: `string`

---

### model

> **model**: `string`

The resolved model id, not the alias sent.

---

### latencyMs

> **latencyMs**: `number`

Wall-clock round trip, measured on the server.

---

### usage?

> `optional` **usage?**: [`DashboardDecideUsage`](DashboardDecideUsage.md)

---

### requestId?

> `optional` **requestId?**: `string`

Vendor request id, for support escalation.

---

### upstreamMs?

> `optional` **upstreamMs?**: `number`

Server-side time behind the provider's edge.

---

### limits?

> `optional` **limits?**: [`DashboardDecideLimits`](DashboardDecideLimits.md)
