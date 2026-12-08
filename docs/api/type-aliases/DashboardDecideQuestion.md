[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / DashboardDecideQuestion

# Type Alias: DashboardDecideQuestion

> **DashboardDecideQuestion** = \{ `type`: `"boolean"`; `question`: `string`; \} \| \{ `type`: `"choice"`; `question`: `string`; `options`: `string`[]; `unknown?`: `boolean`; \} \| \{ `type`: `"score"`; `question`: `string`; `levels`: `string`[]; \} \| \{ `type`: `"value"`; `question`: `string`; `valueType?`: [`DashboardDecideValueType`](DashboardDecideValueType.md); \}

## Union Members

### Type Literal

\{ `type`: `"boolean"`; `question`: `string`; \}

---

### Type Literal

\{ `type`: `"choice"`; `question`: `string`; `options`: `string`[]; `unknown?`: `boolean`; \}

#### type

> **type**: `"choice"`

#### question

> **question**: `string`

#### options

> **options**: `string`[]

Option names, at least two; each becomes a `criteria` key with no rubric.

#### unknown?

> `optional` **unknown?**: `boolean`

Adds an `unknown` option the model may pick; only providers listing `choice-unknown` accept it.

---

### Type Literal

\{ `type`: `"score"`; `question`: `string`; `levels`: `string`[]; \}

#### type

> **type**: `"score"`

#### question

> **question**: `string`

#### levels

> **levels**: `string`[]

Ordered level descriptions, at least two; the answer is a 0-based index into them.

---

### Type Literal

\{ `type`: `"value"`; `question`: `string`; `valueType?`: [`DashboardDecideValueType`](DashboardDecideValueType.md); \}
