[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerOtlpProtoRoot

# Type Alias: ServerOtlpProtoRoot

> **ServerOtlpProtoRoot** = `object`

The part of `@opentelemetry/otlp-transformer`'s generated root the ingestion routes use.

## Properties

### opentelemetry

> **opentelemetry**: `object`

#### proto

> **proto**: `object`

##### proto.collector

> **collector**: `object`

##### proto.collector.logs

> **logs**: `object`

##### proto.collector.logs.v1

> **v1**: `object`

##### proto.collector.logs.v1.ExportLogsServiceRequest

> **ExportLogsServiceRequest**: [`ServerOtlpProtoType`](ServerOtlpProtoType.md)

##### proto.collector.trace

> **trace**: `object`

##### proto.collector.trace.v1

> **v1**: `object`

##### proto.collector.trace.v1.ExportTraceServiceRequest

> **ExportTraceServiceRequest**: [`ServerOtlpProtoType`](ServerOtlpProtoType.md)

##### proto.collector.metrics

> **metrics**: `object`

##### proto.collector.metrics.v1

> **v1**: `object`

##### proto.collector.metrics.v1.ExportMetricsServiceRequest

> **ExportMetricsServiceRequest**: [`ServerOtlpProtoType`](ServerOtlpProtoType.md)
