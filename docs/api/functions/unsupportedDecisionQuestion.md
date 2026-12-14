[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / unsupportedDecisionQuestion

# Function: unsupportedDecisionQuestion()

> **unsupportedDecisionQuestion**(`question`, `limits`): `string` \| `undefined`

Why a provider with these limits cannot be asked `question`, or undefined
when it can. Applies whether or not the limits are advisory: a question type
the server does not know is refused outright, never answered from a guess.
`limits` is null for a provider that declares no limits at all, which reads
the default types and has no per-question caps.

## Parameters

### question

[`DecisionQuestion`](../type-aliases/DecisionQuestion.md)

### limits

`Pick`\<[`DecisionLimitsReading`](../type-aliases/DecisionLimitsReading.md), `"questionTypes"` \| `"maxScoreLevels"` \| `"maxChoiceOptions"`\> \| `null`

## Returns

`string` \| `undefined`
