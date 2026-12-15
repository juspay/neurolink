[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunExecution

# Type Alias: RunExecution

> **RunExecution** = `object`

Each callback enters the existing implementation without calling run().

## Properties

### decide

> **decide**: (`options`) => `Promise`\<[`DecisionResult`](DecisionResult.md)\>

#### Parameters

##### options

[`DecisionOptions`](DecisionOptions.md)

#### Returns

`Promise`\<[`DecisionResult`](DecisionResult.md)\>

---

### transcribe

> **transcribe**: (`options`) => `Promise`\<[`TranscribeResult`](TranscribeResult.md)\>

#### Parameters

##### options

[`TranscribeOptions`](TranscribeOptions.md)

#### Returns

`Promise`\<[`TranscribeResult`](TranscribeResult.md)\>

---

### transcribeStream

> **transcribeStream**: (`options`) => `AsyncIterable`\<[`TranscribeStreamEvent`](TranscribeStreamEvent.md)\>

#### Parameters

##### options

[`TranscribeStreamOptions`](TranscribeStreamOptions.md)

#### Returns

`AsyncIterable`\<[`TranscribeStreamEvent`](TranscribeStreamEvent.md)\>

---

### embeddingProvider

> **embeddingProvider**: (`options`) => `Promise`\<`Pick`\<[`AIProvider`](AIProvider.md), `"embed"` \| `"embedMany"`\>\>

#### Parameters

##### options

[`RunEmbedOptions`](RunEmbedOptions.md)

#### Returns

`Promise`\<`Pick`\<[`AIProvider`](AIProvider.md), `"embed"` \| `"embedMany"`\>\>

---

### generate

> **generate**: (`options`) => `Promise`\<[`GenerateResult`](GenerateResult.md)\>

#### Parameters

##### options

[`GenerateOptions`](GenerateOptions.md)

#### Returns

`Promise`\<[`GenerateResult`](GenerateResult.md)\>

---

### stream

> **stream**: (`options`) => `Promise`\<[`StreamResult`](StreamResult.md)\>

#### Parameters

##### options

[`StreamOptions`](StreamOptions.md)

#### Returns

`Promise`\<[`StreamResult`](StreamResult.md)\>
