[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardMediaImageOptions

# Type Alias: DashboardMediaImageOptions

> **DashboardMediaImageOptions** = `object`

Mirrors `ImageGenOptions` minus the binary reference inputs.

## Properties

### provider?

> `optional` **provider?**: `string`

---

### model?

> `optional` **model?**: `string`

---

### negativePrompt?

> `optional` **negativePrompt?**: `string`

---

### aspectRatio?

> `optional` **aspectRatio?**: `"1:1"` \| `"16:9"` \| `"9:16"` \| `"4:3"` \| `"3:4"` \| `"3:2"` \| `"2:3"`

---

### style?

> `optional` **style?**: `"realistic"` \| `"photorealistic"` \| `"artistic"` \| `"cartoon"` \| `"anime"` \| `"watercolor"` \| `"oil-painting"` \| `"sketch"` \| `"digital-art"` \| `"3d-render"`

---

### numberOfImages?

> `optional` **numberOfImages?**: `number`

1–4; the SDK default is 1.

---

### temperature?

> `optional` **temperature?**: `number`

0–1.
