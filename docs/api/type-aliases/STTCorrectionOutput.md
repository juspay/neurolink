[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTCorrectionOutput

# Type Alias: STTCorrectionOutput

> **STTCorrectionOutput** = `object`

## Properties

### text

> **text**: `string`

---

### decisions

> **decisions**: [`STTDecisionRecord`](STTDecisionRecord.md)[]

---

### steps

> **steps**: `string`[]

---

### timings

> **timings**: `Pick`\<[`TranscribeTimings`](TranscribeTimings.md), `"decideMs"` \| `"rewriteMs"` \| `"correctionMs"`\>

---

### formatted?

> `optional` **formatted?**: [`STTFormattedText`](STTFormattedText.md)

Present when `options.format` was given; `text` then equals `formatted.text`.
