[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / MetricsTraceContext

# Type Alias: MetricsTraceContext

> **MetricsTraceContext** = `object`

Trace + parent span IDs used to correlate metric records with spans.

## Properties

### traceId

> **traceId**: `string`

---

### parentSpanId

> **parentSpanId**: `string`

---

### userId?

> `optional` **userId?**: `string`

The end user of the call (`context.userId`), so the in-process span a
native provider's own `generation:end` produces is still attributed to
the person when the emit payload did not carry the id.
