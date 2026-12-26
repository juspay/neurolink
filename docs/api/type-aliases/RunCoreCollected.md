[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunCoreCollected

# Type Alias: RunCoreCollected

> **RunCoreCollected** = `object`

What collecting a run's events produces, before schema recovery.

## Properties

### content

> **content**: `string`

---

### provider?

> `optional` **provider?**: `string`

---

### model?

> `optional` **model?**: `string`

---

### usage?

> `optional` **usage?**: [`TokenUsage`](TokenUsage.md)

---

### finishReason?

> `optional` **finishReason?**: `string`

---

### rawFinishReason?

> `optional` **rawFinishReason?**: `string`

---

### stopReason?

> `optional` **stopReason?**: [`GenerateStopReason`](GenerateStopReason.md)

---

### stepsUsed?

> `optional` **stepsUsed?**: `number`

---

### structuredData?

> `optional` **structuredData?**: `unknown`

---

### hasObject

> **hasObject**: `boolean`

---

### reasoning

> **reasoning**: `string`

Reasoning deltas joined, across every step.

---

### toolCalls

> **toolCalls**: `object`[]

#### toolCallId

> **toolCallId**: `string`

#### toolName

> **toolName**: `string`

#### args

> **args**: `Record`\<`string`, `unknown`\>

---

### toolResults

> **toolResults**: `unknown`[]

---

### toolExecutions

> **toolExecutions**: `object`[]

One entry per tool run, in the shape toToolExecutionRecords reads.

#### name

> **name**: `string`

#### input

> **input**: `unknown`

#### output

> **output**: `unknown`

#### duration

> **duration**: `number`

#### startedAt?

> `optional` **startedAt?**: `number`

#### isError?

> `optional` **isError?**: `boolean`

Set when the call failed rather than ran to a result.

---

### toolsUsed

> **toolsUsed**: `string`[]

---

### toolsRan?

> `optional` **toolsRan?**: `boolean`

True once a tool call ran to a result (`enhancedWithTools`). Absent reads
as false.
