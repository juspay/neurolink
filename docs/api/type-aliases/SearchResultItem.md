[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchResultItem

# Type Alias: SearchResultItem

> **SearchResultItem** = `object`

One normalized result.

## Properties

### title

> **title**: `string`

---

### url

> **url**: `string`

---

### snippet

> **snippet**: `string`

---

### position

> **position**: `number`

1-based rank within this response.

---

### source?

> `optional` **source?**: `string`

Publisher or domain, when the vendor reports one.

---

### publishedAt?

> `optional` **publishedAt?**: `string`

Publication date as the vendor reports it (ISO 8601 when available).

---

### imageUrl?

> `optional` **imageUrl?**: `string`

Image URL (the image itself for image searches, a thumbnail otherwise).
