[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ProviderReasoningRules

# Type Alias: ProviderReasoningRules

> **ProviderReasoningRules** = `object`

Thinking defaults and per-model budgets (Gemini).

## Properties

### defaultLevel

> **defaultLevel**: `string`

---

### defaultBudgetTokens

> **defaultBudgetTokens**: `number`

---

### levelFractions

> **levelFractions**: `Record`\<`string`, `number`\>

Fraction of the budget range per thinking level.

---

### maxBudgetTokens

> **maxBudgetTokens**: `object`

#### rules

> **rules**: [`ProviderModelRule`](ProviderModelRule.md)\<\{ `value`: `number`; \}\>[]

#### default

> **default**: `number`

---

### budgetRanges

> **budgetRanges**: `object`

thinkingBudget bounds a model accepts; the first matching rule wins.

#### rules

> **rules**: [`ProviderModelRule`](ProviderModelRule.md)\<\{ `min`: `number`; `max`: `number`; \}\>[]

#### fallback

> **fallback**: `object`

##### fallback.min

> **min**: `number`

##### fallback.max

> **max**: `number`

---

### restrictedOutputTokenLimit

> **restrictedOutputTokenLimit**: `number`

---

### unrequestedThinkingHeadroomTokens?

> `optional` **unrequestedThinkingHeadroomTokens?**: `number`

Tokens added to maxOutputTokens when the caller sets maxTokens, asks for
no thinking, and the model thinks anyway (model-families.json
`thinksByDefault`), so the thoughts do not use up the answer's room.

---

### unrequestedThinkingHeadroomBelowMaxTokens?

> `optional` **unrequestedThinkingHeadroomBelowMaxTokens?**: `number`

The headroom applies only when maxTokens is below this.
