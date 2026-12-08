[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTFormatOptions

# Type Alias: STTFormatOptions

> **STTFormatOptions** = `object`

## Properties

### target

> **target**: [`STTFormatTarget`](STTFormatTarget.md)

---

### app?

> `optional` **app?**: `string`

The app in focus ("Slack", "iTerm2"); told to the rewrite so it matches the app's conventions.

---

### commands?

> `optional` **commands?**: `boolean`

Spoken commands become formatting. Default true.

---

### content?

> `optional` **content?**: `"auto"` \| [`STTFormatContent`](STTFormatContent.md)

What the dictation is. `"auto"` (default) reads it from the words: a
question or a sentence keeps its punctuation in a terminal, a command
keeps its exact symbols in a chat. Unclear text is asked of the decision
model; without an answer, `terminal` and `code` mean `command` and every
other target `message`.

---

### smart?

> `optional` **smart?**: `boolean`

Write the text by its meaning, with one model call per utterance (and
one for the whole dictation at the end of a stream): numbers, money,
dates, versions, web and email addresses, file names and technical terms
in written form, and the destination's layout (lists for named items,
numbered steps, paragraphs by topic, greeting lines in an email). Kept
only when every word said survives. Default true; off when the rewrite
is off.
