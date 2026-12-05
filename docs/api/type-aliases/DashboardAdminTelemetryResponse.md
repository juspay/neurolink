[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardAdminTelemetryResponse

# Type Alias: DashboardAdminTelemetryResponse

> **DashboardAdminTelemetryResponse** = `object`

`GET /api/dashboard/admin/users/:id/telemetry`

## Properties

### configured

> **configured**: `boolean`

`false` when no telemetry target (or no search API) is configured.

---

### records

> **records**: [`DashboardAdminTelemetryRecord`](DashboardAdminTelemetryRecord.md)[]

---

### failedStreams

> **failedStreams**: `string`[]

Streams that could not be searched, by name; never the store's own error text.
