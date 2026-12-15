[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunRequestEvent

# Type Alias: RunRequestEvent\<K\>

> **RunRequestEvent**\<`K`\> = `K` _extends_ `"text"` ? [`RunEvent`](RunEvent.md) : `K` _extends_ keyof [`RunPayloadByKind`](RunPayloadByKind.md) ? [`RunStartEvent`](RunStartEvent.md) \| [`RunPayloadByKind`](RunPayloadByKind.md)\[`K`\] \| [`RunUsageEvent`](RunUsageEvent.md) \| [`RunFinishEvent`](RunFinishEvent.md) \| [`RunErrorEvent`](RunErrorEvent.md) : `never`

## Type Parameters

### K

`K` _extends_ [`RunRequest`](RunRequest.md)\[`"kind"`\] = [`RunRequest`](RunRequest.md)\[`"kind"`\]
