[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / GenerateWireRerun

# Type Alias: GenerateWireRerun

> **GenerateWireRerun** = `object`

One more run of the Chat Completions stream engine's loop after the caller's
stream drained (generate()'s schema recovery), with the tokens it spent.

## Properties

### finishReason

> **finishReason**: `string`

---

### steps

> **steps**: `number`

---

### finalStepText

> **finalStepText**: `string`

---

### reasoning?

> `optional` **reasoning?**: `string`

The rerun's reasoning, which goes with its answer when it replaces one.

---

### responseFormatDropped

> **responseFormatDropped**: `boolean`

---

### schemaFormatSent?

> `optional` **schemaFormatSent?**: `boolean`

Whether the turn's last request carried a `response_format`.

---

### inputTokens

> **inputTokens**: `number`

---

### outputTokens

> **outputTokens**: `number`

---

### cacheReadTokens?

> `optional` **cacheReadTokens?**: `number`

Cached prompt tokens, apart from `inputTokens`.

---

### reasoningTokens?

> `optional` **reasoningTokens?**: `number`

Reasoning tokens, a part of `outputTokens`.
