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
has passed another stream on, so a stream it discarded stops, or when it
cancels a stream that fed the step nothing.

---

### fed?

> `optional` **fed?**: `boolean`

The step read a part of this request's stream.

---

### cancelled?

> `optional` **cancelled?**: `boolean`

The middleware cancelled this stream before the step read any of it.

---

### settled?

> `optional` **settled?**: `boolean`

`ran` has settled, fulfilled or rejected.

---

### failed?

> `optional` **failed?**: `object`

What `ran` rejected with.

#### error

> **error**: `unknown`

---

### rewrite

> **rewrite**: [`OpenAICompatStepRewrite`](OpenAICompatStepRewrite.md)

The step's prompt rewrite as this request left it (later steps).

---

### loopConversation?

> `optional` **loopConversation?**: `Record`\<`string`, `unknown`\>[]

The conversation this request was sent on a first step, which sends the loop's own.
