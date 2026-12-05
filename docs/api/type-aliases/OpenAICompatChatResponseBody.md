[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / OpenAICompatChatResponseBody

# Type Alias: OpenAICompatChatResponseBody

> **OpenAICompatChatResponseBody** = `Omit`\<[`OpenAICompatChatResponse`](OpenAICompatChatResponse.md), `"choices"`\> & `object`

A non-streaming Chat Completions body as received. Some gateways answer
HTTP 200 with an error envelope, with or without `choices`, so both are
optional here. Only the stream engine's JSON step reader (`readJsonStep`)
checks `error` before reading `choices`; the native `doGenerate` reader
reads `choices?.[0]` directly. `OpenAICompatChatResponse` keeps `choices`
required for its callers.

## Type Declaration

### choices?

> `optional` **choices?**: [`OpenAICompatChatChoice`](OpenAICompatChatChoice.md)[]

### error?

> `optional` **error?**: `object`

#### error.message?

> `optional` **message?**: `string`

#### error.type?

> `optional` **type?**: `string`

#### error.code?

> `optional` **code?**: `string` \| `number`
