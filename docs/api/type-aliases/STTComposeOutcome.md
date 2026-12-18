[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTComposeOutcome

# Type Alias: STTComposeOutcome

> **STTComposeOutcome** = `object`

What the meaning pass or the document pass did with one text; `text` is the input unless `status` is `"ok"`.

## Properties

### status

> **status**: `"ok"` \| `"unchanged"` \| `"rejected"` \| `"timeout"` \| `"error"` \| `"no-credentials"`

---

### text

> **text**: `string`

---

### ms

> **ms**: `number`

---

### reason?

> `optional` **reason?**: `string`

---

### call?

> `optional` **call?**: [`STTModelCallUsage`](STTModelCallUsage.md)
