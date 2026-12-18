[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / formatTranscript

# Function: formatTranscript()

> **formatTranscript**(`input`, `deps`): `Promise`\<[`STTFormatOutput`](../type-aliases/STTFormatOutput.md)\>

Format one corrected transcript (a recording, or one final utterance when
streaming) for `input.format`. Never throws on a layer's failure:
`formatted` is the rule-based text whenever the decision model or the
meaning pass did not answer, and `report` says which it was.

## Parameters

### input

[`STTFormatInput`](../type-aliases/STTFormatInput.md)

### deps

`Pick`\<[`STTCorrectionDeps`](../type-aliases/STTCorrectionDeps.md), `"decide"` \| `"rewrite"`\>

## Returns

`Promise`\<[`STTFormatOutput`](../type-aliases/STTFormatOutput.md)\>
