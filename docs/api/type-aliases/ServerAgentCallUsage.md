[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerAgentCallUsage

# Type Alias: ServerAgentCallUsage

> **ServerAgentCallUsage** = `object`

What one agent call spent, as `ServerAgentCallResolution.record` hears it:
the provider and model that served it (as the result names them) and its
tokens. Tokens are 0 when a completed call reported no usage.

## Properties

### provider?

> `optional` **provider?**: `string`

---

### model?

> `optional` **model?**: `string`

---

### inputTokens

> **inputTokens**: `number`

---

### outputTokens

> **outputTokens**: `number`

---

### estimated?

> `optional` **estimated?**: `boolean`

True when the tokens are the route's estimate (a stream that ended before its usage arrived).
