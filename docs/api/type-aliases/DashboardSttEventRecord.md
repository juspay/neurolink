[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardSttEventRecord

# Type Alias: DashboardSttEventRecord

> **DashboardSttEventRecord** = `object`

One stored event, as `GET /v1/evals/stt/events` returns it.

## Properties

### id

> **id**: `string`

---

### ts

> **ts**: `number`

---

### type

> **type**: `string`

---

### call_id?

> `optional` **call_id?**: `string`

---

### data

> **data**: `Record`\<`string`, `unknown`\>

---

### install_id

> **install_id**: `string`

---

### client

> **client**: `object`

#### name

> **name**: `string`

#### version

> **version**: `string`

#### os

> **os**: `string`

---

### user_id

> **user_id**: `string`

---

### user_email?

> `optional` **user_email?**: `string`

---

### grant_id?

> `optional` **grant_id?**: `string`

---

### received_at

> **received_at**: `number`

Unix seconds the server stored it.
