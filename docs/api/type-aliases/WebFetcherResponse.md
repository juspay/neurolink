[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebFetcherResponse

# Type Alias: WebFetcherResponse

> **WebFetcherResponse** = `object`

What a fetcher backend hands back. A backend returns `html` (the toolkit
then derives markdown, text, links and metadata itself) and/or anything it
already produced; fields it supplies win over derived ones.

## Properties

### finalUrl

> **finalUrl**: `string`

---

### status

> **status**: `number`

---

### contentType

> **contentType**: `string`

---

### html?

> `optional` **html?**: `string`

---

### markdown?

> `optional` **markdown?**: `string`

---

### text?

> `optional` **text?**: `string`

---

### title?

> `optional` **title?**: `string` \| `null`

---

### description?

> `optional` **description?**: `string` \| `null`

---

### links?

> `optional` **links?**: [`WebPageLink`](WebPageLink.md)[]

---

### metadata?

> `optional` **metadata?**: `Partial`\<[`WebPageMetadata`](WebPageMetadata.md)\>
