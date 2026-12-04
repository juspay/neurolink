[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / TranscribeStreamEvent

# Type Alias: TranscribeStreamEvent

> **TranscribeStreamEvent** = \{ `type`: `"interim"`; `utterance`: `number`; `text`: `string`; `committed`: `string`; `tail`: `string`; `seconds`: `number`; `latencyMs`: `number`; `engine`: `string`; \} \| \{ `type`: `"language"`; `utterance`: `number`; `language`: `string`; `detected`: `boolean`; `scores?`: [`STTLanguageScore`](STTLanguageScore.md)[]; \} \| \{ `type`: `"final"`; `utterance`: `number`; `text`: `string`; `segment`: [`TranscriptionSegment`](TranscriptionSegment.md); `words?`: [`WordTiming`](WordTiming.md)[]; `language?`: `string`; `languageDetected?`: `boolean`; `engine`: `string`; `fallbackUsed?`: `boolean`; `seconds`: `number`; `vad?`: `string`; `speechSeconds?`: `number`; `alternative?`: \{ `engine`: `string`; `text`: `string`; \}; \} \| \{ `type`: `"correcting"`; `utterance`: `number`; `text`: `string`; \} \| \{ `type`: `"corrected"`; `utterance`: `number`; `raw`: `string`; `text`: `string`; `decisions`: [`STTDecisionRecord`](STTDecisionRecord.md)[]; `steps`: `string`[]; `timings`: [`TranscribeTimings`](TranscribeTimings.md); `formatted?`: [`STTFormattedText`](STTFormattedText.md); `language?`: `string`; `revision?`: `true`; \} \| \{ `type`: `"output"`; `utterance`: `number`; `language`: `string`; `text`: `string`; `status`: [`STTOutputStatus`](STTOutputStatus.md); `basedOn`: `"final"` \| `"corrected"`; `ms`: `number`; `reason?`: `string`; \} \| \{ `type`: `"document"`; `text`: `string`; `typed`: `string`; `target`: [`STTFormatTarget`](STTFormatTarget.md); `changed`: `boolean`; `utterances`: `number`[]; `steps`: `string`[]; `ms`: `number`; \} \| \{ `type`: `"silence"`; `utterance`: `number`; `seconds`: `number`; `vad?`: `string`; `speechSeconds?`: `number`; \} \| \{ `type`: `"error"`; `utterance?`: `number`; `message`: `string`; `recoverable`: `boolean`; \}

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

\{ `type`: `"final"`; `utterance`: `number`; `text`: `string`; `segment`: [`TranscriptionSegment`](TranscriptionSegment.md); `words?`: [`WordTiming`](WordTiming.md)[]; `language?`: `string`; `languageDetected?`: `boolean`; `engine`: `string`; `fallbackUsed?`: `boolean`; `seconds`: `number`; `vad?`: `string`; `speechSeconds?`: `number`; `alternative?`: \{ `engine`: `string`; `text`: `string`; \}; \}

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

\{ `type`: `"corrected"`; `utterance`: `number`; `raw`: `string`; `text`: `string`; `decisions`: [`STTDecisionRecord`](STTDecisionRecord.md)[]; `steps`: `string`[]; `timings`: [`TranscribeTimings`](TranscribeTimings.md); `formatted?`: [`STTFormattedText`](STTFormattedText.md); `language?`: `string`; `revision?`: `true`; \}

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

#### language?

> `optional` **language?**: `string`

The utterance's language, when this correction changed it (`revision`).

#### revision?

> `optional` **revision?**: `true`

The utterance was read again in the stream's language (`streaming.reviseLanguages`); replaces earlier text.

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

\{ `type`: `"document"`; `text`: `string`; `typed`: `string`; `target`: [`STTFormatTarget`](STTFormatTarget.md); `changed`: `boolean`; `utterances`: `number`[]; `steps`: `string`[]; `ms`: `number`; \}

#### type

> **type**: `"document"`

With `correction.format` (and `smart` on): the whole dictation,
written by its meaning once the audio has ended, so a list or a
paragraph spread over several utterances is laid out too. Sent once,
after the last `corrected`, when two or more utterances had text.
`changed: false` means the utterances as typed already read right.

Client contract: when `changed` is true, replace the text this stream
inserted (the `corrected` events' `formatted.insert`, joined in
utterance order, which is `typed`) with `text`. When the client's own
buffer no longer equals `typed` (the user edited it meanwhile), keep
the user's text. When `changed` is false, do nothing.

#### text

> **text**: `string`

#### typed

> **typed**: `string`

The utterances as they were typed, joined: what `text` replaces.

#### target

> **target**: [`STTFormatTarget`](STTFormatTarget.md)

#### changed

> **changed**: `boolean`

#### utterances

> **utterances**: `number`[]

The utterances it covers, in order.

#### steps

> **steps**: `string`[]

#### ms

> **ms**: `number`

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

\{ `type`: `"error"`; `utterance?`: `number`; `message`: `string`; `recoverable`: `boolean`; \}

#### type

> **type**: `"error"`

#### utterance?

> `optional` **utterance?**: `number`

#### message

> **message**: `string`

#### recoverable

> **recoverable**: `boolean`

`true` when the stream continues with the next utterance.
