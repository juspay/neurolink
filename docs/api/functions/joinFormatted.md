[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / joinFormatted

# Function: joinFormatted()

> **joinFormatted**(`target`, `parts`): [`STTFormattedText`](../type-aliases/STTFormattedText.md)

One recording's formatted text from its utterances, in utterance order:
each utterance after the first is typed with its own join ("\n- " before
a list item, a space within a paragraph).

## Parameters

### target

[`STTFormatTarget`](../type-aliases/STTFormatTarget.md)

### parts

readonly ([`STTFormattedText`](../type-aliases/STTFormattedText.md) \| `undefined`)[]

## Returns

[`STTFormattedText`](../type-aliases/STTFormattedText.md)
