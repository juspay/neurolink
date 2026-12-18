[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAICompatStepFailure

# Type Alias: OpenAICompatStepFailure

> **OpenAICompatStepFailure** = `object`

## Properties

### error

> **error**: `unknown`

---

### format

> **format**: [`OpenAICompatResponseFormat`](OpenAICompatResponseFormat.md) \| `undefined`

---

### prompt

> **prompt**: [`OpenAICompatChatMessage`](OpenAICompatChatMessage.md)[]

---

### replayRecords?

> `optional` **replayRecords?**: `ReadonlyMap`\<`string`, [`MiddlewareReplayRecord`](MiddlewareReplayRecord.md)\>

The replay records of the middleware invocation that sent this request,
by layer id: what generate()'s schema resend replays when this request's
rejection is the one that escaped.
