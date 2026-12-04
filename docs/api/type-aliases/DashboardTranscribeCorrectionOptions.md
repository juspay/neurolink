[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardTranscribeCorrectionOptions

# Type Alias: DashboardTranscribeCorrectionOptions

> **DashboardTranscribeCorrectionOptions** = `object`

Mirrors `STTCorrectionOptions`, the fields the UI sets.

## Properties

### enabled?

> `optional` **enabled?**: `boolean`

---

### punctuate?

> `optional` **punctuate?**: `boolean`

Add punctuation and capitalization in the rewrite. Default true.

---

### rewrite?

> `optional` **rewrite?**: `false` \| `"auto"`

`"auto"` rewrites only when there is something to do; `false` keeps dictionary-only correction.

---

### transliterate?

> `optional` **transliterate?**: `"latin"` \| `"native"`

---

### cleanup?

> `optional` **cleanup?**: `"verbatim"` \| `"clean"` \| `"meeting"`

---

### context?

> `optional` **context?**: `string`

---

### format?

> `optional` **format?**: [`DashboardTranscribeFormatOptions`](DashboardTranscribeFormatOptions.md)
