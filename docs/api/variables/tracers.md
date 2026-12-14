[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / tracers

# Variable: tracers

> `const` **tracers**: `object`

Pre-resolved tracers cached at module load.

Module-load timing is intentional and safe: `trace.getTracer(name)` from
`@opentelemetry/api` always returns a proxy that defers to whatever
`TracerProvider` is registered globally at the moment a span is created.
If the OTel SDK initializes _after_ this module is imported (the common
case — telemetry setup typically runs once at app boot, after lazy
imports have already pulled this file), the tracer reference is still
valid; spans created via it correctly route to the SDK once registered.

Pre-SDK calls produce a noop span — `span.end()` etc. are valid; nothing
is exported. This is OTel's documented contract:
https://opentelemetry.io/docs/specs/otel/trace/api/#tracerprovider

If a future refactor moves to a non-proxy TracerProvider API (e.g. a
custom provider where `getTracer` returns the live instance), revisit
this file and switch to lazy accessors.

## Type Declaration

### sdk

> `readonly` **sdk**: `Tracer`

### provider

> `readonly` **provider**: `Tracer`

### generation

> `readonly` **generation**: `Tracer`

### decision

> `readonly` **decision**: `Tracer`

### stream

> `readonly` **stream**: `Tracer`

### http

> `readonly` **http**: `Tracer`

### mcp

> `readonly` **mcp**: `Tracer`

### memory

> `readonly` **memory**: `Tracer`

### redis

> `readonly` **redis**: `Tracer`

### factory

> `readonly` **factory**: `Tracer`

### rag

> `readonly` **rag**: `Tracer`

### context

> `readonly` **context**: `Tracer`

### middleware

> `readonly` **middleware**: `Tracer`

### processor

> `readonly` **processor**: `Tracer`

### file

> `readonly` **file**: `Tracer`

### autoresearch

> `readonly` **autoresearch**: `Tracer`

### auth

> `readonly` **auth**: `Tracer`

### workflow

> `readonly` **workflow**: `Tracer`
