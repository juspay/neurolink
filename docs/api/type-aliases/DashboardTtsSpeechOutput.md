[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTtsSpeechOutput

# Type Alias: DashboardTtsSpeechOutput

> **DashboardTtsSpeechOutput** = `object`

The bytes a speech request answers with, and how to label them.

## Properties

### bytes

> **bytes**: `Uint8Array`

---

### contentType

> **contentType**: `string`

---

### format

> **format**: [`DashboardTtsSpeechFormat`](DashboardTtsSpeechFormat.md)

---

### providerFormat

> **providerFormat**: `string`

The provider's own format label (`pcm16` wrapped into `wav`, say), for the response header.
