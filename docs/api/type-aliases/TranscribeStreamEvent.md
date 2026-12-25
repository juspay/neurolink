[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / TranscribeStreamEvent

# Type Alias: TranscribeStreamEvent

> **TranscribeStreamEvent** = \{ `type`: `"interim"`; `utterance`: `number`; `text`: `string`; `committed`: `string`; `tail`: `string`; `seconds`: `number`; `latencyMs`: `number`; `engine`: `string`; \} \| \{ `type`: `"language"`; `utterance`: `number`; `language`: `string`; `detected`: `boolean`; `scores?`: [`STTLanguageScore`](STTLanguageScore.md)[]; \} \| \{ `type`: `"final"`; `utterance`: `number`; `text`: `string`; `segment`: [`TranscriptionSegment`](TranscriptionSegment.md); `words?`: [`WordTiming`](WordTiming.md)[]; `language?`: `string`; `languageDetected?`: `boolean`; `engine`: `string`; `fallbackUsed?`: `boolean`; `seconds`: `number`; `vad?`: `string`; `speechSeconds?`: `number`; `alternative?`: \{ `engine`: `string`; `text`: `string`; \}; `formatted?`: [`STTFormattedText`](STTFormattedText.md); \} \| \{ `type`: `"correcting"`; `utterance`: `number`; `text`: `string`; \} \| \{ `type`: `"corrected"`; `utterance`: `number`; `raw`: `string`; `text`: `string`; `decisions`: [`STTDecisionRecord`](STTDecisionRecord.md)[]; `steps`: `string`[]; `timings`: [`TranscribeTimings`](TranscribeTimings.md); `formatted?`: [`STTFormattedText`](STTFormattedText.md); `passes?`: [`STTPassReport`](STTPassReport.md)[]; `revision?`: `true`; `language?`: `string`; \} \| `object` & [`STTReread`](STTReread.md) \| \{ `type`: `"document"`; `utterance?`: `undefined`; `text`: `string`; `typed`: `string`; `status`: [`STTPassStatus`](STTPassStatus.md); `changed`: `boolean`; `utterances`: `number`[]; `target?`: [`STTFormatTarget`](STTFormatTarget.md); `reason?`: `string`; `steps`: `string`[]; `ms`: `number`; `report`: [`STTPassReport`](STTPassReport.md); \} \| \{ `type`: `"output"`; `utterance`: `number`; `language`: `string`; `text`: `string`; `status`: [`STTOutputStatus`](STTOutputStatus.md); `basedOn`: `"final"` \| `"corrected"`; `ms`: `number`; `reason?`: `string`; \} \| \{ `type`: `"silence"`; `utterance`: `number`; `seconds`: `number`; `vad?`: `string`; `speechSeconds?`: `number`; \} \| \{ `type`: `"error"`; `utterance?`: `number`; `message`: `string`; `recoverable`: `boolean`; `code?`: `string`; `missingCredentials?`: [`STTCredentialSkippedPass`](STTCredentialSkippedPass.md)[]; \}

## Union Members

### Type Literal

\{ `type`: `"interim"`; `utterance`: `number`; `text`: `string`; `committed`: `string`; `tail`: `string`; `seconds`: `number`; `latencyMs`: `number`; `engine`: `string`; \}

#### type

> **type**: `"interim"`

#### utterance

> **utterance**: `number`

#### text

> **text**: `string`

Full current text of the utterance.

#### committed

> **committed**: `string`

Prefix two consecutive passes agreed on (LocalAgreement).

#### tail

> **tail**: `string`

The rest, still subject to change.

#### seconds

> **seconds**: `number`

#### latencyMs

> **latencyMs**: `number`

#### engine

> **engine**: `string`

---

### Type Literal

\{ `type`: `"language"`; `utterance`: `number`; `language`: `string`; `detected`: `boolean`; `scores?`: [`STTLanguageScore`](STTLanguageScore.md)[]; \}

---

### Type Literal

\{ `type`: `"final"`; `utterance`: `number`; `text`: `string`; `segment`: [`TranscriptionSegment`](TranscriptionSegment.md); `words?`: [`WordTiming`](WordTiming.md)[]; `language?`: `string`; `languageDetected?`: `boolean`; `engine`: `string`; `fallbackUsed?`: `boolean`; `seconds`: `number`; `vad?`: `string`; `speechSeconds?`: `number`; `alternative?`: \{ `engine`: `string`; `text`: `string`; \}; `formatted?`: [`STTFormattedText`](STTFormattedText.md); \}

#### type

> **type**: `"final"`

#### utterance

> **utterance**: `number`

#### text

> **text**: `string`

#### segment

> **segment**: [`TranscriptionSegment`](TranscriptionSegment.md)

#### words?

> `optional` **words?**: [`WordTiming`](WordTiming.md)[]

#### language?

> `optional` **language?**: `string`

#### languageDetected?

> `optional` **languageDetected?**: `boolean`

#### engine

> **engine**: `string`

#### fallbackUsed?

> `optional` **fallbackUsed?**: `boolean`

#### seconds

> **seconds**: `number`

#### vad?

> `optional` **vad?**: `string`

The detector that found this utterance: `"silero"`, `"energy"`, or a caller's own.

#### speechSeconds?

> `optional` **speechSeconds?**: `number`

Seconds the detector counted as speech inside the utterance.

#### alternative?

> `optional` **alternative?**: `object`

The other engine's reading of the same utterance, when the two
disagreed on its language and the final ran both: code-mixed speech
is reconciled from both readings (`secondOpinion: "auto"`).

##### alternative.engine

> **engine**: `string`

##### alternative.text

> **text**: `string`

#### formatted?

> `optional` **formatted?**: [`STTFormattedText`](STTFormattedText.md)

With `correction.format`: the rule-based formatting of this text (no
model), as a preview. The `corrected` event that follows carries
the settled one, and its `join` is the one to type by.

---

### Type Literal

\{ `type`: `"correcting"`; `utterance`: `number`; `text`: `string`; \}

#### type

> **type**: `"correcting"`

Partial text of the streamed rewrite, in order.

#### utterance

> **utterance**: `number`

#### text

> **text**: `string`

---

### Type Literal

\{ `type`: `"corrected"`; `utterance`: `number`; `raw`: `string`; `text`: `string`; `decisions`: [`STTDecisionRecord`](STTDecisionRecord.md)[]; `steps`: `string`[]; `timings`: [`TranscribeTimings`](TranscribeTimings.md); `formatted?`: [`STTFormattedText`](STTFormattedText.md); `passes?`: [`STTPassReport`](STTPassReport.md)[]; `revision?`: `true`; `language?`: `string`; \}

#### type

> **type**: `"corrected"`

#### utterance

> **utterance**: `number`

#### raw

> **raw**: `string`

#### text

> **text**: `string`

#### decisions

> **decisions**: [`STTDecisionRecord`](STTDecisionRecord.md)[]

#### steps

> **steps**: `string`[]

#### timings

> **timings**: [`TranscribeTimings`](TranscribeTimings.md)

#### formatted?

> `optional` **formatted?**: [`STTFormattedText`](STTFormattedText.md)

With `correction.format`: what to type at the cursor (`insert`) and how it joins the text before it.

#### passes?

> `optional` **passes?**: [`STTPassReport`](STTPassReport.md)[]

With `correction.format`: what the formatting pass did for this utterance.

#### revision?

> `optional` **revision?**: `true`

The utterance was read again in the stream's language
(`streaming.reviseLanguages`): this replaces its earlier text, and
the times of its words no longer apply. Always after its first
`corrected` event, when it had one.

#### language?

> `optional` **language?**: `string`

With `revision`: the language it was read again in.

---

`object` & [`STTReread`](STTReread.md)

---

### Type Literal

\{ `type`: `"document"`; `utterance?`: `undefined`; `text`: `string`; `typed`: `string`; `status`: [`STTPassStatus`](STTPassStatus.md); `changed`: `boolean`; `utterances`: `number`[]; `target?`: [`STTFormatTarget`](STTFormatTarget.md); `reason?`: `string`; `steps`: `string`[]; `ms`: `number`; `report`: [`STTPassReport`](STTPassReport.md); \}

#### type

> **type**: `"document"`

With `document` or `streaming.sentencePass`: the whole dictation read
again as one text, sent once after the last utterance has settled. `text` is the re-read
text when `changed`, else `typed`. `status` is `"ok"` when the model
answered and its text passed the guards (changed or not),
`"skipped"` when there was nothing to re-read, the decision model
said it reads right, or no credentials were given, and `"error"`
when the call failed, timed out or its answer was refused; the
utterances then stand as they were.

A client that typed the utterances replaces them with `text` only
when `changed` is true and its own buffer still equals `typed`.

#### utterance?

> `optional` **utterance?**: `undefined`

Never set: the event belongs to no one utterance.

#### text

> **text**: `string`

#### typed

> **typed**: `string`

The utterances as they were sent, joined: what `text` replaces.

#### status

> **status**: [`STTPassStatus`](STTPassStatus.md)

#### changed

> **changed**: `boolean`

#### utterances

> **utterances**: `number`[]

The utterances it covers, in order.

#### target?

> `optional` **target?**: [`STTFormatTarget`](STTFormatTarget.md)

The target the text was laid out for, with `correction.format`.

#### reason?

> `optional` **reason?**: `string`

#### steps

> **steps**: `string`[]

#### ms

> **ms**: `number`

#### report

> **report**: [`STTPassReport`](STTPassReport.md)

---

### Type Literal

\{ `type`: `"output"`; `utterance`: `number`; `language`: `string`; `text`: `string`; `status`: [`STTOutputStatus`](STTOutputStatus.md); `basedOn`: `"final"` \| `"corrected"`; `ms`: `number`; `reason?`: `string`; \}

#### type

> **type**: `"output"`

The utterance in one output language. Follows `corrected` when
correction runs (`basedOn: "corrected"`), else the `final`.

#### utterance

> **utterance**: `number`

#### language

> **language**: `string`

#### text

> **text**: `string`

#### status

> **status**: [`STTOutputStatus`](STTOutputStatus.md)

#### basedOn

> **basedOn**: `"final"` \| `"corrected"`

#### ms

> **ms**: `number`

#### reason?

> `optional` **reason?**: `string`

---

### Type Literal

\{ `type`: `"silence"`; `utterance`: `number`; `seconds`: `number`; `vad?`: `string`; `speechSeconds?`: `number`; \}

#### type

> **type**: `"silence"`

An utterance no engine could read; its audio length is reported so nothing disappears silently.

#### utterance

> **utterance**: `number`

#### seconds

> **seconds**: `number`

#### vad?

> `optional` **vad?**: `string`

#### speechSeconds?

> `optional` **speechSeconds?**: `number`

---

### Type Literal

\{ `type`: `"error"`; `utterance?`: `number`; `message`: `string`; `recoverable`: `boolean`; `code?`: `string`; `missingCredentials?`: [`STTCredentialSkippedPass`](STTCredentialSkippedPass.md)[]; \}

#### type

> **type**: `"error"`

#### utterance?

> `optional` **utterance?**: `number`

#### message

> **message**: `string`

#### recoverable

> **recoverable**: `boolean`

`true` when the stream continues with the next utterance.

#### code?

> `optional` **code?**: `string`

`"MISSING_CREDENTIAL"` on the one event a strict instance emits at
the end of a stream whose correction passes were skipped for want of
credentials; `missingCredentials` then names the passes.

#### missingCredentials?

> `optional` **missingCredentials?**: [`STTCredentialSkippedPass`](STTCredentialSkippedPass.md)[]
