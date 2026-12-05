[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerSTTEvalOperatorCall

# Type Alias: ServerSTTEvalOperatorCall

> **ServerSTTEvalOperatorCall** = [`ServerSTTEvalReport`](ServerSTTEvalReport.md) & `object`

One evaluated call as the operator's analytics read it: the comparison without segments, plus who owns it.

## Type Declaration

### owner?

> `optional` **owner?**: `string`

### audioSeconds

> **audioSeconds**: `number`

Seconds of primary audio the call's segments span.

### trailingWordsLost

> **trailingWordsLost**: `number` \| `null`

Words at the very end of the primary's text that the shadow's text lacks
(word-level longest-common-subsequence alignment of the two whole texts;
every primary word after the last one the shadow also has). `null` when
either side wrote nothing. A count, never text.
