[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTCredentialsCarrier

# Type Alias: STTCredentialsCarrier

> **STTCredentialsCarrier** = [`NeurolinkCredentials`](NeurolinkCredentials.md)

The credentials of a transcription: the `stt` slice for the engines, and
the text-provider slices (`openai`, `anthropic`, ...) that the rewrite,
decision and output passes of the same call use.
