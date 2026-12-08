[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardDecideAnswer

# Type Alias: DashboardDecideAnswer

> **DashboardDecideAnswer** = \{ `type`: `"boolean"`; `probability`: `number`; \} \| \{ `type`: `"choice"`; `choice`: `string`; `probabilities`: `Record`\<`string`, `number`\>; `confidence`: `number`; `unknown?`: `boolean`; \} \| \{ `type`: `"score"`; `score`: `number`; `legend`: `Record`\<`string`, `string`\>; `probabilities`: `Record`\<`string`, `number`\>; `confidence`: `number`; \} \| \{ `type`: `"value"`; `value`: `string` \| `number` \| `null`; `confidence`: `number`; `unknown?`: `boolean`; \}

## Union Members

### Type Literal

\{ `type`: `"boolean"`; `probability`: `number`; \}

#### type

> **type**: `"boolean"`

#### probability

> **probability**: `number`

Probability the statement is true, 0–1.

---

### Type Literal

\{ `type`: `"choice"`; `choice`: `string`; `probabilities`: `Record`\<`string`, `number`\>; `confidence`: `number`; `unknown?`: `boolean`; \}

#### type

> **type**: `"choice"`

#### choice

> **choice**: `string`

The highest-probability option.

#### probabilities

> **probabilities**: `Record`\<`string`, `number`\>

Every option mapped to its probability (the distribution).

#### confidence

> **confidence**: `number`

Calibrated certainty, 0–1.

#### unknown?

> `optional` **unknown?**: `boolean`

---

### Type Literal

\{ `type`: `"score"`; `score`: `number`; `legend`: `Record`\<`string`, `string`\>; `probabilities`: `Record`\<`string`, `number`\>; `confidence`: `number`; \}

#### type

> **type**: `"score"`

#### score

> **score**: `number`

Probability-weighted 0-based level index; lands between levels.

#### legend

> **legend**: `Record`\<`string`, `string`\>

Level index (string key) → the level description.

#### probabilities

> **probabilities**: `Record`\<`string`, `number`\>

Level index (string key) → probability.

#### confidence

> **confidence**: `number`

---

### Type Literal

\{ `type`: `"value"`; `value`: `string` \| `number` \| `null`; `confidence`: `number`; `unknown?`: `boolean`; \}

#### type

> **type**: `"value"`

#### value

> **value**: `string` \| `number` \| `null`

A number for `int` / `float`, else a string; null when the model abstained.

#### confidence

> **confidence**: `number`

#### unknown?

> `optional` **unknown?**: `boolean`
