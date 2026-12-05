[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAdminTotals

# Type Alias: DashboardAdminTotals

> **DashboardAdminTotals** = `object`

`GET /api/dashboard/admin/totals`

## Properties

### users

> **users**: `number`

---

### disabledUsers

> **disabledUsers**: `number`

---

### activeToday

> **activeToday**: `number`

---

### active7d

> **active7d**: `number`

---

### dictations

> **dictations**: `object`

Transcription requests counted on the ledger (HTTP transcriptions and stream sessions).

#### today

> **today**: `number`

#### last7d

> **last7d**: `number`

---

### requests

> **requests**: `object`

#### today

> **today**: `number`

#### last7d

> **last7d**: `number`

---

### costUsd

> **costUsd**: `object`

#### today

> **today**: `number`

#### last7d

> **last7d**: `number`

---

### eventsByType

> **eventsByType**: `Record`\<`string`, `number`\>

App events of the last 7 days, by `type`.

---

### errors7d

> **errors7d**: `number`

App events of the last 7 days whose type names an error or a failure.

---

### activeAppTokens

> **activeAppTokens**: `number`
