[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / EmbedCallOptions

# Type Alias: EmbedCallOptions

> **EmbedCallOptions** = `object`

Per-call options for `embed` / `embedMany`. Optional trailing argument, so
providers that ignore it stay compatible.

## Properties

### abortSignal?

> `optional` **abortSignal?**: `AbortSignal`

Cancels the in-flight request(s); the call rejects when it aborts.
