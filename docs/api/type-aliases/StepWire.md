[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / StepWire

# Type Alias: StepWire

> **StepWire** = `object`

How one step of the Chat Completions stream engine reaches the provider.
stream() never sets it (SSE, no per-step budget). generate() answered
through the engine sets it so its wire stays what generate() has always
sent: JSON unless the provider opts into SSE for generate
(useStreamingWireForGenerate), with the same per-step timeout and the same
one-shot JSON retry when a backend rejects `stream` itself.

## Properties

### mode

> **mode**: `"sse"` \| `"json"`

---

### fallbackToJsonOnStreamRejection?

> `optional` **fallbackToJsonOnStreamRejection?**: `boolean`

On a 400 that names `stream`, retry this step once on the JSON wire.

---

### stepTimeoutMs?

> `optional` **stepTimeoutMs?**: `number`

Per-step budget: an idle timer, plus a never-reset ceiling on SSE.
