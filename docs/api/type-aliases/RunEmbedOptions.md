[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunEmbedOptions

# Type Alias: RunEmbedOptions

> **RunEmbedOptions** = `object` & \{ `input`: `string` \| [`EmbedInput`](EmbedInput.md); `texts?`: `never`; \} \| \{ `texts`: `string`[]; `input?`: `never`; \}

## Type Declaration

### provider

> **provider**: `string`

### model?

> `optional` **model?**: `string`

### credentials?

> `optional` **credentials?**: [`NeurolinkCredentials`](NeurolinkCredentials.md)

### abortSignal?

> `optional` **abortSignal?**: `AbortSignal`
