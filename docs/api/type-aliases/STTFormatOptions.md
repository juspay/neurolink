[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTFormatOptions

# Type Alias: STTFormatOptions

> **STTFormatOptions** = `object`

Dictation formatting settings (`correction.format`).

## Properties

### target

> **target**: [`STTFormatTarget`](STTFormatTarget.md)

---

### app?

> `optional` **app?**: `string`

Name of the application the text is typed into; told to the model so it matches that application's conventions.

---

### commands?

> `optional` **commands?**: `boolean`

Spoken commands become formatting. Default true.

---

### content?

> `optional` **content?**: `"auto"` \| [`STTFormatContent`](STTFormatContent.md)

What the dictation is. `"auto"` (default) reads it from the words: a
question keeps its punctuation in a terminal, a command keeps its exact
symbols in a chat. Unclear text is asked of the decision model; without
an answer, `terminal` and `code` mean `command` and every other target
`message`.

---

### smart?

> `optional` **smart?**: `boolean`

Write the text by its meaning with one model call per text: numbers,
money, dates, versions, web and email addresses, file names and
technical terms in written form, and the target's layout (lists for
named items, numbered steps, paragraphs by topic). Kept only when every
word said survives. Default true; `false` leaves the rule-based passes,
which call no text model.

---

### provider?

> `optional` **provider?**: `string`

Text provider of the meaning pass; the instance default when omitted.

---

### model?

> `optional` **model?**: `string`

---

### timeoutMs?

> `optional` **timeoutMs?**: `number`

On expiry the rule-formatted text is kept and the pass is reported as an error. Default 12000.

---

### prompt?

> `optional` **prompt?**: `string`

Replaces the built-in system prompt of the meaning pass. The dictionary
block is still appended, and the answer still has to pass the same
guards (every word said survives, spoken symbols survive).
