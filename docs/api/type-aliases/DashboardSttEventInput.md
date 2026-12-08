[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardSttEventInput

# Type Alias: DashboardSttEventInput

> **DashboardSttEventInput** = `object`

One app event as the app sends it. `data` never carries dictated text.

## Properties

### id

> **id**: `string`

The app's own id; a resend with the same id is stored once.

---

### ts

> **ts**: `number`

Unix seconds (fractional).

---

### type

> **type**: `string`

---

### call_id?

> `optional` **call_id?**: `string`

The dictation it belongs to (the `/v1/evals/stt` call id), when there is one.

---

### data

> **data**: `Record`\<`string`, `unknown`\>
