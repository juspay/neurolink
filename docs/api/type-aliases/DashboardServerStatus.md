[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardServerStatus

# Type Alias: DashboardServerStatus

> **DashboardServerStatus** = `object`

`GET /api/dashboard/admin/server/status`: what the running server uses, checked now.

## Properties

### checkedAt

> **checkedAt**: `string`

---

### defaultEngine

> **defaultEngine**: `string`

---

### fallbackEngine

> **fallbackEngine**: `string` \| `null`

---

### engines

> **engines**: [`DashboardServerEngineHealth`](DashboardServerEngineHealth.md)[]

---

### decision

> **decision**: `object`

#### provider

> **provider**: `string` \| `null`

The decision provider a call naming none uses; `null` when none is configured.

#### model

> **model**: `string` \| `null`

#### configured

> **configured**: `string`[]

Every decision provider the environment configures, in precedence order.

---

### writer

> **writer**: `object`

#### enabled

> **enabled**: `boolean`

#### provider

> **provider**: `string` \| `null`

#### model

> **model**: `string` \| `null`

#### lastCall?

> `optional` **lastCall?**: `object`

The newest generation on this writer the in-process trace store holds.

##### lastCall.at

> **at**: `string`

##### lastCall.latencyMs

> **latencyMs**: `number`

##### lastCall.ok

> **ok**: `boolean`
