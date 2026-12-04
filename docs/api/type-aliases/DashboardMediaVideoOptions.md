[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMediaVideoOptions

# Type Alias: DashboardMediaVideoOptions

> **DashboardMediaVideoOptions** = `object`

Mirrors `VideoOutputOptions`; `image` is the required input frame (`VideoGenerateOptions.image`).

## Properties

### provider?

> `optional` **provider?**: `string`

---

### model?

> `optional` **model?**: `string`

---

### resolution?

> `optional` **resolution?**: `"720p"` \| `"1080p"`

---

### length?

> `optional` **length?**: `number`

Seconds: Vertex Veo 4 / 6 / 8, Kling and Runway 5 / 10.

---

### aspectRatio?

> `optional` **aspectRatio?**: `"9:16"` \| `"16:9"` \| `"1:1"`

---

### audio?

> `optional` **audio?**: `boolean`

---

### image?

> `optional` **image?**: [`DashboardMediaInputFile`](DashboardMediaInputFile.md)
