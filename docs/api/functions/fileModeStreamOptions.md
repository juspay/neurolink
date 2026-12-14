[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / fileModeStreamOptions

# Function: fileModeStreamOptions()

> **fileModeStreamOptions**\<`T`\>(`options`): `T`

The stream options a recording gets when it goes through the live
pipeline, whether by `chunking: "utterances"` or over the WebSocket with
`mode: "file"`: no interim passes, several utterances at a time, one retry
of a failed final, file-sized engine timeouts and shorter cuts. Anything
the caller set explicitly is kept.

## Type Parameters

### T

`T` _extends_ `object`

## Parameters

### options

`T`

## Returns

`T`
