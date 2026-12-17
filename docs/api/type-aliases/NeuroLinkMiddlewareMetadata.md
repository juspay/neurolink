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

Opt in to having this middleware's `transformParams` edits recorded so a
later release can replay them when a schema request is sent again.
Only valid for a middleware that defines no `wrapGenerate` or
`wrapStream`; registration rejects the combination. Recording alone does
not change what is sent.
