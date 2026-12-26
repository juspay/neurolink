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

### stepCapped?

> `optional` **stepCapped?**: `boolean`

Whether the step cap ended the run (its last allowed step ran tools).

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

### textFormatSent?

> `optional` **textFormatSent?**: `boolean`

Whether the turn's last request explicitly asked for plain text.

---

### answeredByMiddleware?

> `optional` **answeredByMiddleware?**: `boolean`

Whether a middleware, not the provider, produced the last answer.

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

### cacheCreationTokens?

> `optional` **cacheCreationTokens?**: `number`

Prompt tokens written to the cache, apart from `inputTokens`.

---

### reasoningTokens?

> `optional` **reasoningTokens?**: `number`

Reasoning tokens, a part of `outputTokens`.
