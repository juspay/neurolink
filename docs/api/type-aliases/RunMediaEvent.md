[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunMediaEvent

# Type Alias: RunMediaEvent

> **RunMediaEvent** = \{ `type`: `"media"`; `kind`: `"image"`; `imageOutput`: `NonNullable`\<[`GenerateResult`](GenerateResult.md)\[`"imageOutput"`\]\>; `result`: [`GenerateResult`](GenerateResult.md); \} \| \{ `type`: `"media"`; `kind`: `"video"`; `video`: `NonNullable`\<[`GenerateResult`](GenerateResult.md)\[`"video"`\]\>; `result`: [`GenerateResult`](GenerateResult.md); \} \| \{ `type`: `"media"`; `kind`: `"speech"`; `stream`: `false`; `audio`: `NonNullable`\<[`GenerateResult`](GenerateResult.md)\[`"audio"`\]\>; `result`: [`GenerateResult`](GenerateResult.md); \} \| \{ `type`: `"media"`; `kind`: `"speech"`; `stream`: `true`; `chunk`: `Extract`\<[`ProviderStreamChunk`](ProviderStreamChunk.md), \{ `type`: `"audio"` \| `"tts_audio"`; \}\>; \}
