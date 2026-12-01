[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / StepWire

# Type Alias: StepWire

> **StepWire** = `object`

How one step of the Chat Completions stream engine reaches the provider.
stream() never sets it (SSE). generate() answered through the engine sets it
to keep its wire: JSON unless the provider opts into SSE
(useStreamingWireForGenerate), with the same per-step timeout and one-shot
JSON retry when a backend rejects `stream` itself.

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

---

### defaultStepTimeoutMs?

> `optional` **defaultStepTimeoutMs?**: `number`

The provider's own budget, which a middleware that clears the caller's falls back to.

---

### retriedOutside?

> `optional` **retriedOutside?**: `boolean`

The caller retries a retryable failure around the step, so the fetch does not.
