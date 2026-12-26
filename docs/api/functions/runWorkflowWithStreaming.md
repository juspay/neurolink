[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / runWorkflowWithStreaming

# Function: runWorkflowWithStreaming()

> **runWorkflowWithStreaming**(`config`, `options`): `AsyncGenerator`\<[`WorkflowStreamChunk`](../type-aliases/WorkflowStreamChunk.md), `void`, `undefined`\>

Execute workflow with progressive streaming support
Yields preliminary response (first completed model) and final synthesized response

## Parameters

### config

[`WorkflowConfig`](../type-aliases/WorkflowConfig.md)

Validated workflow configuration

### options

[`RunWorkflowOptions`](../type-aliases/RunWorkflowOptions.md)

Execution options with streaming enabled

## Returns

`AsyncGenerator`\<[`WorkflowStreamChunk`](../type-aliases/WorkflowStreamChunk.md), `void`, `undefined`\>

AsyncGenerator yielding preliminary and final responses

## Example

```typescript
for await (const chunk of runWorkflowWithStreaming(config, options)) {
  if (chunk.type === "preliminary") {
    console.log("Fast response:", chunk.content);
  } else {
    console.log("Final synthesis:", chunk.content);
  }
}
```
