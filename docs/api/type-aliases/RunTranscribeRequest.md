[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunTranscribeRequest

# Type Alias: RunTranscribeRequest

> **RunTranscribeRequest** = \{ `kind`: `"transcribe"`; `stream?`: `false`; `options`: [`TranscribeOptions`](TranscribeOptions.md); `signal?`: `AbortSignal`; \} \| \{ `kind`: `"transcribe"`; `stream`: `true`; `options`: [`TranscribeStreamOptions`](TranscribeStreamOptions.md); `signal?`: `AbortSignal`; \}
