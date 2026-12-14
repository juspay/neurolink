[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / continueIsolatedAgent

# Function: continueIsolatedAgent()

> **continueIsolatedAgent**(`host`, `handle`, `guidance?`): `Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>

Resume a leashed run. `guidance`, when provided, is appended as a user
turn before the next leg — this is how a supervisor re-steers a drifting
worker. An expired handle returns its tombstoned final outcome once.
Handles are owned by the host that created them; a handle with a leg
already in flight refuses a second continuation instead of racing it.

## Parameters

### host

[`NeuroLink`](../classes/NeuroLink.md)

### handle

`string`

### guidance?

`string`

## Returns

`Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>
