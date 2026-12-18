[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTFormatStreamState

# Type Alias: STTFormatStreamState

> **STTFormatStreamState** = `object`

Where a stream's formatted text stands between utterances (for `join`).

## Properties

### atStart

> **atStart**: `boolean`

Nothing has been typed yet in this stream.

---

### endsInList?

> `optional` **endsInList?**: `boolean`

The last text ended inside a list item.

---

### pending?

> `optional` **pending?**: `"line"` \| `"paragraph"` \| `"item"`

A break spoken at the end of the last utterance ("… new line"), owed to the next text.

---

### pendingGap?

> `optional` **pendingGap?**: `boolean`

With `pending: "item"`: a paragraph break came before it ("… new paragraph bullet point"), so the item opens after a blank line.
