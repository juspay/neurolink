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

### cancel

> **cancel**: `AbortController`

Cancels this request alone (never the turn): aborted once the middleware
has passed another stream on, so a stream it discarded stops.

---

### settled?

> `optional` **settled?**: `boolean`

`ran` has settled, fulfilled or rejected.

---

### rewrite

> **rewrite**: [`OpenAICompatStepRewrite`](OpenAICompatStepRewrite.md)

The step's prompt rewrite as this request left it (later steps).

---

### loopConversation?

> `optional` **loopConversation?**: `Record`\<`string`, `unknown`\>[]

The conversation this request was sent on a first step, which sends the loop's own.

---

### addedFromWire?

> `optional` **addedFromWire?**: `Map`\<`string`, `string`\>

Wire → registry names of the tools a middleware added to this request.
