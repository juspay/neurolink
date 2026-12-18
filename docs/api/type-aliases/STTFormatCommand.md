[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTFormatCommand

# Type Alias: STTFormatCommand

> **STTFormatCommand** = `object`

One spoken command the formatter applied, or kept as words.

## Properties

### heard

> **heard**: `string`

The words as heard ("next point").

---

### wrote

> **wrote**: `string`

What they became ("\n- ", "./"), or the words themselves when kept literal.

---

### applied

> **applied**: `boolean`

---

### reason?

> `optional` **reason?**: `string`

Why an ambiguous command was applied or kept ("at start", "decision 0.91", "mid-sentence").
