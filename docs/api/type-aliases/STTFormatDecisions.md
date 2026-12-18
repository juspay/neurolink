[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTFormatDecisions

# Type Alias: STTFormatDecisions

> **STTFormatDecisions** = `object`

What the decision model judged about one text: each ambiguous command, and whether the text is ready as typed.

## Properties

### verdicts

> **verdicts**: `Map`\<[`STTFormatMatch`](STTFormatMatch.md), \{ `command`: `boolean`; `reason`: `string`; \}\>

---

### ready?

> `optional` **ready?**: `boolean`

`true` when the gate said "ready" with enough confidence; absent when it was not asked or did not answer.

---

### readyReason?

> `optional` **readyReason?**: `string`

---

### asked?

> `optional` **asked?**: `boolean`

Whether a decision request was made.
