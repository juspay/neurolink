[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTFormattedText

# Type Alias: STTFormattedText

> **STTFormattedText** = `object`

Dictated text ready to type: the result's `formatted`.

## Properties

### target

> **target**: [`STTFormatTarget`](STTFormatTarget.md)

---

### text

> **text**: `string`

This text, formatted; it may hold line breaks and `- ` list items (never a break in `terminal`).

---

### join

> **join**: `"none"` \| `"space"` \| `"line"` \| `"paragraph"` \| `"item"`

How it attaches to the text before it: `"none"` at the start of a
stream, `"space"` within a paragraph or list item, `"line"` and
`"paragraph"` after a spoken break, `"item"` when it starts a list item.

---

### insert

> **insert**: `string`

`join` written out, then `text`: exactly what to type at the cursor.

---

### endsInList

> **endsInList**: `boolean`

Whether the text ends inside a list item, so following plain speech continues that item.

---

### commands

> **commands**: [`STTFormatCommand`](STTFormatCommand.md)[]

---

### content?

> `optional` **content?**: [`STTFormatContent`](STTFormatContent.md)

What the text was read as, which decided its punctuation, case and symbols.
