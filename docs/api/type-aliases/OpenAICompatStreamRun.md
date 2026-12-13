[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAICompatStreamRun

# Type Alias: OpenAICompatStreamRun

> **OpenAICompatStreamRun** = `object`

One inner stream a `wrapStream` started, and what its request was sent with.

## Properties

### ran

> **ran**: `Promise`\<[`OpenAICompatSSEResult`](OpenAICompatSSEResult.md)\>

---

### rewrite

> **rewrite**: [`OpenAICompatStepRewrite`](OpenAICompatStepRewrite.md)

The step's prompt rewrite as this request left it (later steps).

---

### loopConversation?

> `optional` **loopConversation?**: `Record`\<`string`, `unknown`\>[]

The conversation this request was sent on a first step, which sends the loop's own.
