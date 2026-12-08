[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerTelemetryRouteOptions

# Type Alias: ServerTelemetryRouteOptions

> **ServerTelemetryRouteOptions** = `object`

Options of the OTLP ingestion routes.

## Properties

### forward?

> `optional` **forward?**: [`ServerTelemetryForwardConfig`](ServerTelemetryForwardConfig.md) \| `null`

Forward target; default from `NEUROLINK_TELEMETRY_OTLP_ENDPOINT` / `_HEADERS`; `null` turns forwarding off.

---

### rateLimit?

> `optional` **rateLimit?**: [`ServerUserRateLimitConfig`](ServerUserRateLimitConfig.md)

Requests per window per caller; default 1200 per 15 minutes, `NEUROLINK_TELEMETRY_RATE_LIMIT`.

---

### maxBodyBytes?

> `optional` **maxBodyBytes?**: `number`

Largest body, compressed or not; default 5 MiB.

---

### fetch?

> `optional` **fetch?**: _typeof_ `fetch`
