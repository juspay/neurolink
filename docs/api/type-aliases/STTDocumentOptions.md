[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTDocumentOptions

# Type Alias: STTDocumentOptions

> **STTDocumentOptions** = `object`

The whole-document pass of a stream (`document`): once the audio has
ended, the dictation is read again as one text, so a list or a paragraph
spread over several utterances is laid out as one. One model call, kept
only when every word said survives.

## Properties

### provider?

> `optional` **provider?**: `string`

Text provider of the pass; the instance default when omitted.

---

### model?

> `optional` **model?**: `string`

---

### timeoutMs?

> `optional` **timeoutMs?**: `number`

On expiry the utterances stand as they were and the pass is reported as an error. Default 20000.

---

### prompt?

> `optional` **prompt?**: `string`

Replaces the built-in system prompt of the pass (see `STTFormatOptions.prompt`).

---

### gate?

> `optional` **gate?**: `boolean`

Ask the decision model first whether the dictation needs re-reading at
all, and skip the model call when it is sure it does not. Default true;
without a decision provider the pass always runs.

---

### minUtterances?

> `optional` **minUtterances?**: `number`

Fewest utterances with text worth re-reading as a whole. A dictation of
fewer, each of which the formatting pass already wrote by its meaning
(`correction.format` with `smart` on), ends without this pass and
without a `document` event, so a one-sentence dictation is not waited on
twice: 2 does that. Formatting by rule only never skips it. Default: the
pass runs, and the event is sent, whatever the count.
