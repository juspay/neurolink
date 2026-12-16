[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTStreamContext

# Type Alias: STTStreamContext

> **STTStreamContext** = `object`

What a live stream is told besides its audio. `signal` aborts when the
stream is cancelled or its consumer leaves, so an engine parked on a frame
that never comes can release its worker at once.

## Properties

### signal?

> `optional` **signal?**: `AbortSignal`
