[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / rewriteTranscript

# Function: rewriteTranscript()

> **rewriteTranscript**(`input`, `rewrite`): `Promise`\<[`STTRewriteOutcome`](../type-aliases/STTRewriteOutcome.md)\>

Rewrite one transcript (a sentence, an utterance, or a short multi-line
text). `primary` is the leading text — already dictionary-applied — and the
one the drop guard measures against. Never throws.

## Parameters

### input

#### primary

`string`

#### secondOpinion?

`string`

#### dictionary?

readonly [`STTDictionaryEntry`](../type-aliases/STTDictionaryEntry.md)[]

#### options?

[`STTCorrectionOptions`](../type-aliases/STTCorrectionOptions.md)

#### labels?

\{ `primary?`: `string`; `secondary?`: `string`; \}

#### labels.primary?

`string`

#### labels.secondary?

`string`

#### literal?

readonly `string`[]

#### language?

`string`

Detected language of the speech.

#### previous?

readonly `string`[]

Earlier corrected utterances, oldest first.

#### pairs?

readonly [`STTWordPair`](../type-aliases/STTWordPair.md)[]

The two transcripts aligned word by word (see `reconcilePairs`).

#### onPartial?

(`text`) => `void`

### rewrite

(`opts`) => `Promise`\<`string`\>

## Returns

`Promise`\<[`STTRewriteOutcome`](../type-aliases/STTRewriteOutcome.md)\>
