[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerOtlpStampResult

# Type Alias: ServerOtlpStampResult

> **ServerOtlpStampResult** = `object`

What decoding, stamping and re-encoding one OTLP payload produced.

## Properties

### body

> **body**: `Uint8Array`

---

### contentType

> **contentType**: `"application/json"` \| `"application/x-protobuf"`

---

### serviceName?

> `optional` **serviceName?**: `string`

`service.name` of the first resource, when one is set.
