[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTPassReport

# Type Alias: STTPassReport

> **STTPassReport** = `object`

What one formatting or document pass did: whether it ran, why not, and
what it cost. `text` on the result is whole whatever the status.

## Properties

### pass

> **pass**: `Extract`\<[`STTModelPass`](STTModelPass.md), `"format"` \| `"document"`\>

---

### status

> **status**: [`STTPassStatus`](STTPassStatus.md)

---

### reason?

> `optional` **reason?**: `string`

Why it was skipped or failed ("no credentials", "timeout", "lost words" …).

---

### calls

> **calls**: `number`

Text-model calls made.

---

### decisions

> **decisions**: `number`

Decision-model requests made.

---

### provider?

> `optional` **provider?**: `string`

The provider and model that answered, when the call reported them.

---

### model?

> `optional` **model?**: `string`

---

### usage?

> `optional` **usage?**: `object`

Tokens of the text-model calls, summed, when the provider reported them.

#### input

> **input**: `number`

#### output

> **output**: `number`

#### total

> **total**: `number`

---

### ms

> **ms**: `number`
