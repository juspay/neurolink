[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerRealtimeSessionConfig

# Type Alias: ServerRealtimeSessionConfig

> **ServerRealtimeSessionConfig** = `object`

What a realtime client configured, read from either session dialect.

## Properties

### dialect

> **dialect**: `"ga"` \| `"beta"`

---

### rate

> **rate**: `number`

---

### model?

> `optional` **model?**: `string`

---

### language?

> `optional` **language?**: `string`

---

### prompt?

> `optional` **prompt?**: `string`

---

### silenceMs?

> `optional` **silenceMs?**: `number`

---

### format?

> `optional` **format?**: [`STTFormatOptions`](STTFormatOptions.md)

NeuroLink extension (`session.neurolink.format`): where the dictation is
typed. Applies when the profile corrects; a stock client never sends it.
