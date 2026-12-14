[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / runIsolatedAgent

# Function: runIsolatedAgent()

> **runIsolatedAgent**(`host`, `definition`, `input`, `options?`): `Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>

Run an isolated sub-agent: research pass with tools under the turn budget,
extraction pass tools-off on its own timeout, structured recovery,
delivery guarantee, abort chaining, events, and (when `options.leg` is
set) leashed legs with a TTL'd resume handle.

## Parameters

### host

[`NeuroLink`](../classes/NeuroLink.md)

### definition

[`IsolatedAgentDefinition`](../type-aliases/IsolatedAgentDefinition.md)

### input

`string` \| `Record`\<`string`, `unknown`\>

### options?

[`AgentRunOptions`](../type-aliases/AgentRunOptions.md) = `{}`

## Returns

`Promise`\<[`AgentRunOutcome`](../type-aliases/AgentRunOutcome.md)\>
