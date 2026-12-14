[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / McpCallMetaProvider

# Type Alias: McpCallMetaProvider

> **McpCallMetaProvider** = (`call`) => `Record`\<`string`, `unknown`\> \| `undefined` \| `Promise`\<`Record`\<`string`, `unknown`\> \| `undefined`\>

Supplies the `_meta` of an outgoing external MCP `tools/call`
(`NeuroLink.setMcpCallMetaProvider`). It is asked once per call sent, a
resend included, after the arguments were coerced and validated. The
object it returns is sent as `params._meta`; `undefined` (or an empty
object) sends none. A provider that throws fails the call before anything
is sent to the server.

## Parameters

### call

[`McpCallMetaRequest`](McpCallMetaRequest.md)

## Returns

`Record`\<`string`, `unknown`\> \| `undefined` \| `Promise`\<`Record`\<`string`, `unknown`\> \| `undefined`\>
