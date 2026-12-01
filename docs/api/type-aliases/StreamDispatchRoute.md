[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / StreamDispatchRoute

# Type Alias: StreamDispatchRoute

> **StreamDispatchRoute** = `object`

Request-local routing state for one stream attempt. It rides on the options
object the attempt runs with, so it never reaches a nested `stream()` call
and needs no async context (a browser build has none).

## Properties

### explicitTarget?

> `optional` **explicitTarget?**: `true`

The attempt runs on a target the caller's fallback chose: a ModelPool dispatches it as given.

---

### served?

> `optional` **served?**: `object`

What the attempt was dispatched to, filled at dispatch (by the provider
call, or by a ModelPool with the member it chose): an omitted field of a
fallback is this, not the request's.

#### provider?

> `optional` **provider?**: `string`

#### model?

> `optional` **model?**: `string`

#### region?

> `optional` **region?**: `string`
