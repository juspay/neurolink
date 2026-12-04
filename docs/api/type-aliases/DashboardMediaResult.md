[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMediaResult

# Type Alias: DashboardMediaResult

> **DashboardMediaResult** = `object`

What a finished job produced, one shape for every mode: `url` is a same-origin download / stream
path or a data URL. `ImageGenResult.base64 + mimeType`, `VideoGenerationResult.data + metadata`,
`MusicResult` / `AvatarResult` `buffer + format + duration`, `PPTGenerationResult.filePath + totalSlides`.

## Properties

### url

> **url**: `string`

---

### mimeType

> **mimeType**: `string`

---

### fileName

> **fileName**: `string`

---

### size?

> `optional` **size?**: `number`

---

### width?

> `optional` **width?**: `number`

---

### height?

> `optional` **height?**: `number`

---

### duration?

> `optional` **duration?**: `number`

Seconds, for video, music and avatar.

---

### slides?

> `optional` **slides?**: `number`

`PPTGenerationResult.totalSlides`.

---

### metadata?

> `optional` **metadata?**: `Record`\<`string`, `string` \| `number` \| `boolean`\>

`PPTGenerationResult.metadata` — what the model chose when the request said "AI will decide".
