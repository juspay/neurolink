[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerReverseProxyOptions

# Type Alias: ServerReverseProxyOptions

> **ServerReverseProxyOptions** = `object`

A path prefix forwarded as-is to another HTTP service on this host (the
dashboard's OpenObserve at `/openobserve`). See
`BaseServerAdapter.registerReverseProxy`.

## Properties

### prefix

> **prefix**: `string`

URL prefix, e.g. `/openobserve`; requests under it are forwarded.

---

### target

> **target**: `string`

Origin to forward to, e.g. `http://127.0.0.1:5090`.

---

### keepPrefix?

> `optional` **keepPrefix?**: `boolean`

Keep the prefix on the forwarded path (the target serves under it). Default `false`.

---

### authorize

> **authorize**: (`headers`, `request`) => `Promise`\<`"allow"` \| `"login"` \| `"forbidden"`\>

Decides each request from its headers: `"allow"`, `"login"` (a
browser with no session; it is redirected to `loginPath`) or
`"forbidden"`.

#### Parameters

##### headers

`Record`\<`string`, `string` \| `undefined`\>

##### request

###### method

`string`

#### Returns

`Promise`\<`"allow"` \| `"login"` \| `"forbidden"`\>

---

### loginPath

> **loginPath**: `string`

Where a `"login"` page request is sent, with `?return_to=`.

---

### stripCookies?

> `optional` **stripCookies?**: readonly `string`[]

Cookie names removed before forwarding (the dashboard's own session).

---

### forwardAuthorizationSchemes?

> `optional` **forwardAuthorizationSchemes?**: readonly `string`[]

The `Authorization` schemes forwarded to the target (case-insensitive,
e.g. `["basic"]`); a header with any other scheme is dropped. Omitted,
the header is forwarded as it came.
