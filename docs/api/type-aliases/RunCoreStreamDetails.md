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
