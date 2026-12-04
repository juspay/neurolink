[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerAgentCallRecorder

# Type Alias: ServerAgentCallRecorder

> **ServerAgentCallRecorder** = `object`

One resolved step of an agent call (the primary or a fallback) and the `record` it came with.

## Properties

### provider?

> `optional` **provider?**: `string`

The provider the step runs on, matched against the one the result names.

---

### record

> **record**: (`usage`) => `Promise`\<`void`\>

#### Parameters

##### usage

[`ServerAgentCallUsage`](ServerAgentCallUsage.md)

#### Returns

`Promise`\<`void`\>
