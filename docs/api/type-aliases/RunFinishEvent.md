[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunFinishEvent

# Type Alias: RunFinishEvent

> **RunFinishEvent** = `object`

Why the run ended, unified, plus the provider's own value when known.

## Properties

### type

> **type**: `"finish"`

---

### reason

> **reason**: `string`

---

### rawReason?

> `optional` **rawReason?**: `string`

---

### stopReason?

> `optional` **stopReason?**: [`GenerateStopReason`](GenerateStopReason.md)

Why the agentic turn ended (completed, step cap, provider error).

---

### stepsUsed?

> `optional` **stepsUsed?**: `number`

Model calls the turn made.

---

### answerText?

> `optional` **answerText?**: `string`

The answer of a multi-step turn: the last step's text. The text events
carry every step's text, as stream() does; generate() returns only this.

---

### answerReasoning?

> `optional` **answerReasoning?**: `string`

The reasoning that goes with a replaced answer (generate()'s schema
recovery): it replaces the reasoning the text events carried.
