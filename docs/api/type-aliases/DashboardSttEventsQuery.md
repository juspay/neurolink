[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardSttEventsQuery

# Type Alias: DashboardSttEventsQuery

> **DashboardSttEventsQuery** = `object`

Filters of `GET /v1/evals/stt/events`.

## Properties

### type?

> `optional` **type?**: `string`

---

### since?

> `optional` **since?**: `number`

Unix seconds; events with `ts` at or after it.

---

### installId?

> `optional` **installId?**: `string`

---

### userId?

> `optional` **userId?**: `string`

Only this user's events; `undefined` reads every user's (operators).

---

### limit

> **limit**: `number`
