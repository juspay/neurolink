[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunRequest

# Type Alias: RunRequest

> **RunRequest** = \{ `kind`: `"text"`; `options`: [`RunOptions`](RunOptions.md) \| [`DynamicOptions`](DynamicOptions.md); \} \| \{ `kind`: `"decide"`; `options`: [`DecisionOptions`](DecisionOptions.md); \} \| [`RunTranscribeRequest`](RunTranscribeRequest.md) \| \{ `kind`: `"embed"`; `options`: [`RunEmbedOptions`](RunEmbedOptions.md); \} \| \{ `kind`: `"image"`; `options`: [`RunImageOptions`](RunImageOptions.md); \} \| \{ `kind`: `"video"`; `options`: [`RunVideoOptions`](RunVideoOptions.md); \} \| [`RunSpeechRequest`](RunSpeechRequest.md)

The envelope stays outside the options passed to the legacy implementation.
