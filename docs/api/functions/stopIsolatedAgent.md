[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / stopIsolatedAgent

# Function: stopIsolatedAgent()

> **stopIsolatedAgent**(`host`, `handle`): `Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>

Stop a leashed run: dispose the worker and return the final outcome
(mechanical digest over everything gathered so far). Refuses while a leg
is in flight — cancel an in-flight leg via the run's `abortSignal` instead
of disposing its worker mid-generate.

## Parameters

### host

[`NeuroLink`](../classes/NeuroLink.md)

### handle

`string`

## Returns

`Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>
