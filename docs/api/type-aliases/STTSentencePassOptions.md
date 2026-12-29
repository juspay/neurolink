[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / STTSentencePassOptions

# Type Alias: STTSentencePassOptions

> **STTSentencePassOptions** = `object`

Sentence pass for a chunked dictation: the pieces the endpointer cut at
each pause are grouped into sentences (the decision model says where one
ends), a sentence finished while the speaker talks is transcribed again as
one clip, each sentence is corrected once, and the sentences are the
dictation's `document` event, with no second whole-document call. The
pieces still give the live text and are formatted by rule only. A reading
that lost words, or that failed, keeps the pieces' text. Every clip sent
again is announced as a `reread` event with its seconds.

Runs only with `correction.format` (`smart` on), the rewrite not switched
off, and the chunked adapter; never on a recording cut into utterances.

## Properties

### enabled

> **enabled**: `boolean`

---

### maxSeconds?

> `optional` **maxSeconds?**: `number`

Audio a sentence may hold before it is closed without an end. Default 10 s.

---

### decideTimeoutMs?

> `optional` **decideTimeoutMs?**: `number`

How long the sentence-end question may take. Default 1500 ms.

---

### whole?

> `optional` **whole?**: `boolean`

Whole pass: no sentence-end questions. Every piece joins one group,
which is transcribed again as one clip when the dictation ends (that
reading is waited on) and corrected once. A piece that would take the
group past `wholeMaxSeconds` starts the next, so a long dictation is
read in clips cut at the speaker's own pauses.

---

### wholeMaxSeconds?

> `optional` **wholeMaxSeconds?**: `number`

Audio one whole-pass clip may hold. Default 30 s.
