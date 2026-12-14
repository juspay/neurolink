[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / McpInputRequiredHandler

# Type Alias: McpInputRequiredHandler

> **McpInputRequiredHandler** = (`call`) => `unknown` \| `Promise`\<`unknown`\>

Answers an external MCP call whose result is `input_required`
(`NeuroLink.setMcpInputRequiredHandler`). What it returns becomes the
call's result. The time it takes is not charged to the call: the call's own
time limit has already ended, and the deadlines around the call (a model
loop's per-tool bound, the turn's deadline and stall watchdog) are paused
for the wait.

## Parameters

### call

[`McpInputRequiredRequest`](McpInputRequiredRequest.md)

## Returns

`unknown` \| `Promise`\<`unknown`\>
