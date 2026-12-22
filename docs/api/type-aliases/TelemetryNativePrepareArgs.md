[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / TelemetryNativePrepareArgs

# Type Alias: TelemetryNativePrepareArgs

> **TelemetryNativePrepareArgs** = `object`

Staging-only native collector migration; never activates a service.

## Properties

### collectorConfig

> **collectorConfig**: `string`

---

### output

> **output**: `string`

---

### queueDirectory

> **queueDirectory**: `string`

---

### compactionDirectory

> **compactionDirectory**: `string`

---

### bodyPort

> **bodyPort**: `number`

---

### bodyStream?

> `optional` **bodyStream?**: `string`

---

### metadataQueueMib

> **metadataQueueMib**: `number`

---

### bodyQueueMib

> **bodyQueueMib**: `number`

---

### diskQuotaMib

> **diskQuotaMib**: `number`

---

### metadataRetentionDays

> **metadataRetentionDays**: `number`

---

### bodyRetentionDays

> **bodyRetentionDays**: `number`

---

### captureBodies?

> `optional` **captureBodies?**: `boolean`

Stage proxy body capture; off unless asked for.
