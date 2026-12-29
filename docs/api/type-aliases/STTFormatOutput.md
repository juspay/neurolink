[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTFormatOutput

# Type Alias: STTFormatOutput

> **STTFormatOutput** = `object`

What the formatting pass produced; `formatted` is always usable.

## Properties

### formatted

> **formatted**: [`STTFormattedText`](STTFormattedText.md)

---

### steps

> **steps**: `string`[]

---

### report

> **report**: [`STTPassReport`](STTPassReport.md)

---

### rewritten?

> `optional` **rewritten?**: [`STTCorrectionOutput`](STTCorrectionOutput.md)

The corrections that ran in this pass (`STTFormatInput.rewriteInstead`, `correctBlock`); `text` is `formatted.text`.
