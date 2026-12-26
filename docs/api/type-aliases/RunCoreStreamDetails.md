[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunCoreStreamDetails

# Type Alias: RunCoreStreamDetails

> **RunCoreStreamDetails** = `object`

Per-turn details a provider's stream path records for `run()` under a
hidden metadata key: the step count and stop reason generate() reports, and
the id of each tool call, in execution order.

## Properties

### stepsUsed

> **stepsUsed**: `number`

---

### stopReason

> **stopReason**: [`GenerateStopReason`](GenerateStopReason.md)

---

### toolCallIds

> **toolCallIds**: `string`[]

---

### toolStartTimes

> **toolStartTimes**: `number`[]

Each tool execution's start time, epoch milliseconds, in execution order.

---

### finalStepText

> **finalStepText**: `string`

The last step's text, which is generate()'s answer for a tool turn.

---

### toolErrors?

> `optional` **toolErrors?**: `boolean`[]

Whether each tool execution failed, in execution order. Absent reads as
no failures.

---

### answerText?

> `optional` **answerText?**: `string`

The turn's answer when generate()'s schema recovery replaced it, on a turn
answered through the stream engine. The streamed text deltas are the
replaced attempt's; this is what generate() returns as `content`.

---

### answerReasoning?

> `optional` **answerReasoning?**: `string`

The replacing attempt's reasoning, which goes with `answerText`. It can
be set without `answerText`: a discarded empty re-ask restores the
original reasoning and leaves the answer alone.
