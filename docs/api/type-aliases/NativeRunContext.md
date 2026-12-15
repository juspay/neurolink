[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / NativeRunContext

# Type Alias: NativeRunContext

> **NativeRunContext** = `Omit`\<[`RunStartEvent`](RunStartEvent.md), `"type"`\> & `object`

## Type Declaration

### usage

> **usage**: (`usage`) => [`TokenUsage`](TokenUsage.md)

Hosts decide how cache and reasoning tokens contribute to totals.

#### Parameters

##### usage

[`AgenticLoopUsage`](AgenticLoopUsage.md)

#### Returns

[`TokenUsage`](TokenUsage.md)

### stepsUsed?

> `optional` **stepsUsed?**: () => `number`

Read after settlement because the engine does not return this count.

#### Returns

`number`
