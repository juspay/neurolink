[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerTelemetryForwardConfig

# Type Alias: ServerTelemetryForwardConfig

> **ServerTelemetryForwardConfig** = `object`

Where `/opentelemetry/*` forwards to: an OTLP/HTTP base and the headers to send.

## Properties

### endpoint

> **endpoint**: `string`

OTLP/HTTP base; `/v1/<signal>` is appended.

---

### headers

> **headers**: `Record`\<`string`, `string`\>
