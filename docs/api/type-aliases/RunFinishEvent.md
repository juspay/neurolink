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

The answer of a multi-step turn (the last step's text) or one that
schema recovery replaced, even a single-step turn. The text events carry
every step's text, as stream() does; generate() returns only this. Use it
whenever defined, an empty string included.

---

### answerReasoning?

> `optional` **answerReasoning?**: `string`

The reasoning that goes with an answer the engine settled itself (a
replaced answer, or reasoning restored after a discarded tools-off re-ask).
It replaces the reasoning the `reasoning` events carried; use it whenever
defined, an empty string included.
