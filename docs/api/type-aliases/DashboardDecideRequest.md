[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardDecideRequest

# Type Alias: DashboardDecideRequest

> **DashboardDecideRequest** = `object`

`POST /api/dashboard/decide` body.

## Properties

### state

> **state**: `unknown`

Text, or JSON (object / array) the model judges.

---

### questions

> **questions**: `Record`\<`string`, [`DashboardDecideQuestion`](DashboardDecideQuestion.md)\>

---

### provider?

> `optional` **provider?**: `string`

Decision provider id; the server default when omitted.

---

### model?

> `optional` **model?**: `string`

Overrides the provider's configured model for this call only.
