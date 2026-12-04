[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTFormatCommandSpec

# Type Alias: STTFormatCommandSpec

> **STTFormatCommandSpec** = `object`

One spoken command the formatter knows.

## Properties

### words

> **words**: readonly `string`[]

---

### kind

> **kind**: `"break"` \| `"punct"` \| `"symbol"`

---

### write

> **write**: `string`

For `break`: the break; for the others: the characters written.

---

### attach?

> `optional` **attach?**: [`STTFormatAttach`](STTFormatAttach.md)

---

### ambiguous?

> `optional` **ambiguous?**: `boolean`

Also an ordinary phrase: needs the decision model, or a position that makes it a command.
