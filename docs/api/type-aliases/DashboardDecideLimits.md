[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardDecideLimits

# Type Alias: DashboardDecideLimits

> **DashboardDecideLimits** = `object`

What `decisionLimits()` reports for the provider and model a call used (`DecisionLimitsReading`).

## Properties

### provider

> **provider**: `string`

---

### model

> **model**: `string`

---

### maxStateTokens

> **maxStateTokens**: `number`

---

### maxQuestions?

> `optional` **maxQuestions?**: `number`

Absent when the provider caps by tokens, not by question count.

---

### questionTypes?

> `optional` **questionTypes?**: ([`DashboardDecideQuestionType`](DashboardDecideQuestionType.md) \| `"choice-unknown"`)[]

Absent means `boolean`, `choice` and `score`.

---

### maxScoreLevels?

> `optional` **maxScoreLevels?**: `number`

---

### maxChoiceOptions?

> `optional` **maxChoiceOptions?**: `number`

---

### media?

> `optional` **media?**: `object`

#### maxImages

> **maxImages**: `number`

#### video

> **video**: `boolean`

#### maxRequestBytes

> **maxRequestBytes**: `number`

#### audio?

> `optional` **audio?**: `object`

##### audio.maxSeconds

> **maxSeconds**: `number`

---

### enforcedLocally

> **enforcedLocally**: `boolean`

True when NeuroLink refuses an over-limit request before any call; false when it only reports the ceiling.
