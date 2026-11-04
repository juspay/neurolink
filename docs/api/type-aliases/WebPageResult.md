[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebPageResult

# Type Alias: WebPageResult

> **WebPageResult** = `object`

A fetched, normalised page.

## Properties

### url

> **url**: `string`

---

### finalUrl

> **finalUrl**: `string`

---

### status

> **status**: `number`

---

### contentType

> **contentType**: `string`

---

### title

> **title**: `string` \| `null`

---

### description

> **description**: `string` \| `null`

---

### markdown?

> `optional` **markdown?**: `string`

---

### html?

> `optional` **html?**: `string`

---

### text?

> `optional` **text?**: `string`

---

### links

> **links**: [`WebPageLink`](WebPageLink.md)[]

---

### metadata

> **metadata**: [`WebPageMetadata`](WebPageMetadata.md)

---

### fetchedWith

> **fetchedWith**: `string`

Name of the fetcher backend that produced the page.

---

### truncated

> **truncated**: `boolean`

True when the content was cut at `maxChars` or `parseTruncated` is set.

---

### parseTruncated?

> `optional` **parseTruncated?**: `boolean`

True when the HTML exceeded the parse cap and only its start was read.

---

### attempts?

> `optional` **attempts?**: [`WebFetchAttempt`](WebFetchAttempt.md)[]

Earlier backends that failed before `fetchedWith` succeeded.
