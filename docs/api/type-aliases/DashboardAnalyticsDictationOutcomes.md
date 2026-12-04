[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAnalyticsDictationOutcomes

# Type Alias: DashboardAnalyticsDictationOutcomes

> **DashboardAnalyticsDictationOutcomes** = `object`

Dictations in a window by how they ended.

## Properties

### started

> **started**: `number`

---

### finished

> **finished**: `number`

Text was typed (`dictation.finished`).

---

### empty

> **empty**: `number`

Nothing was heard (`dictation.empty`).

---

### cancelled

> **cancelled**: `number`

The person cancelled (`dictation.cancelled`).

---

### lost

> **lost**: `number`

The stream and the upload fallback both failed (`fallback.failed`, failed `dictation.fallback`).
