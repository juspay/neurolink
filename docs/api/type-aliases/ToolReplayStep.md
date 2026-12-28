[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ToolReplayStep

# Type Alias: ToolReplayStep

> **ToolReplayStep** = `object`

One paired call/result from a session's history, ready to replay.

## Properties

### callId

> **callId**: `string`

---

### toolName

> **toolName**: `string`

---

### args

> **args**: `Record`\<`string`, `unknown`\>

---

### rawArguments?

> `optional` **rawArguments?**: `string`

---

### output

> **output**: `string`

---

### outcome

> **outcome**: [`ToolReplayOutcome`](ToolReplayOutcome.md)
