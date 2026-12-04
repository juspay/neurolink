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

### ownKey?

> `optional` **ownKey?**: `boolean`

Whether the step runs on the person's own key (see `ServerAgentCallResolution.ownKey`).

---

### record

> **record**: (`usage`) => `Promise`\<`void`\>

#### Parameters

##### usage

[`ServerAgentCallUsage`](ServerAgentCallUsage.md)

#### Returns

`Promise`\<`void`\>
