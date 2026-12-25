[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / StreamingConfig

# Type Alias: StreamingConfig

> **StreamingConfig** = `object`

Streaming response configuration

## Properties

### enabled

> **enabled**: `boolean`

Enable streaming response

---

### contentType?

> `optional` **contentType?**: `"text/event-stream"` \| `"application/x-ndjson"`

Content type for streaming

---

### keepAliveInterval?

> `optional` **keepAliveInterval?**: `number`

Keep-alive interval in milliseconds

---

### handlerFramed?

> `optional` **handlerFramed?**: `boolean`

The handler answers in its own wire format, never turned into stream
events or wrapped in `{ data, metadata }`:

- a `Response`, sent as it is;
- text chunks already framed for the wire (an async iterable of strings),
  sent as they are, always as `text/event-stream` with
  `cache-control: no-cache` and `x-accel-buffering: no`; a route that
  wants another type for them returns a `Response`;
- a string, `Buffer` or `Uint8Array`, sent byte for byte, as
  `text/plain; charset=utf-8` or `application/octet-stream`;
- anything else, sent as JSON, where `httpStatus` or `type: "error"`
  sets the status.

A `content-type` the handler puts in `ctx.responseHeaders` replaces the
default for the last two. With `enabled: false` the request timeout
applies until the handler has answered.
