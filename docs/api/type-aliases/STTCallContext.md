[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTCallContext

# Type Alias: STTCallContext

> **STTCallContext** = `object`

What a transcription run tells one `transcribe` call. A handler may ignore it.

## Properties

### signal?

> `optional` **signal?**: `AbortSignal`

Aborts when the run is cancelled: the request in flight is no longer wanted.
