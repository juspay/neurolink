[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OmniVideoResponseFormat

# Type Alias: OmniVideoResponseFormat

> **OmniVideoResponseFormat** = `object`

`response_format` entry asking for a video.

## Properties

### type

> **type**: `"video"`

---

### delivery?

> `optional` **delivery?**: `"inline"` \| `"uri"`

---

### gcs_uri?

> `optional` **gcs_uri?**: `string`

---

### aspect_ratio?

> `optional` **aspect_ratio?**: `"16:9"` \| `"9:16"`

---

### resolution?

> `optional` **resolution?**: `"360p"` \| `"720p"` \| `"1080p"` \| `"4k"`

---

### duration?

> `optional` **duration?**: `string`

Whole seconds with an "s" suffix, e.g. "10s".
