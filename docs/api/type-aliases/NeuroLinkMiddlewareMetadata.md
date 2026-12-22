[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / NeuroLinkMiddlewareMetadata

# Type Alias: NeuroLinkMiddlewareMetadata

> **NeuroLinkMiddlewareMetadata** = `object`

Metadata type for NeuroLink middleware
Provides additional information about middleware without affecting execution

## Properties

### id

> **id**: `string`

Unique identifier for the middleware

---

### name

> **name**: `string`

Human-readable name

---

### description?

> `optional` **description?**: `string`

Description of what the middleware does

---

### priority?

> `optional` **priority?**: `number`

Priority for ordering (higher = earlier in chain)

---

### defaultEnabled?

> `optional` **defaultEnabled?**: `boolean`

Whether this middleware is enabled by default

---

### configSchema?

> `optional` **configSchema?**: `Record`\<`string`, `unknown`\>

Configuration schema for the middleware

---

### schemaResend?

> `optional` **schemaResend?**: `"replay-transform"`

Opt in to having this middleware's `transformParams` edits recorded and
replayed when a schema request is sent again: on generate()'s and
stream()'s resend, and on a structured-output re-ask's resend, after a
provider rejects `response_format`, the recorded edits are applied to this
layer's input instead of calling `transformParams` a second time.
stream() also sends these layers' tool and `toolChoice` edits, on every
request of the streamed turn including the first; it does not send those
of a layer that did not opt in.
Edits to `providerOptions`, `headers`, `abortSignal` or `responseFormat`
are not replayed (a warning names them). A layer with
duplicate tool names in its input or output keeps no record and runs
again on the resend, as does one whose input on the resend has duplicate
names; stream() does not send the tool or `toolChoice` edits of a layer
that keeps no record. Node only; in the browser build the layer runs again
on the resend, as before, and stream() does not send its tool or
`toolChoice` edits. A wrapper must call `doGenerate` or `doStream` in the
same async context it was called in; work queued from another context may
lose or mix replay records.
Only valid for a middleware that defines no `wrapGenerate` or
`wrapStream`; registration rejects the combination.
