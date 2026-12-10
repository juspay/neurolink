[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / WebFetcherRequest

# Type Alias: WebFetcherRequest

> **WebFetcherRequest** = `object`

What a fetcher backend is asked to do for one URL.

## Properties

### url

> **url**: `string`

---

### format

> **format**: [`WebFetchFormat`](WebFetchFormat.md)

The format the caller ultimately wants; a backend may return more.

---

### timeoutMs

> **timeoutMs**: `number`

---

### maxBytes

> **maxBytes**: `number`

Hard cap on the response body, in bytes.

---

### userAgent

> **userAgent**: `string`

---

### allowPrivateNetwork

> **allowPrivateNetwork**: `boolean`

---

### allowedPrivateHosts

> **allowedPrivateHosts**: `string`[]

Hosts exempt from the private-range check (`host` or `host:port`).

---

### allowHttp

> **allowHttp**: `boolean`

Accept `http:` targets as well as `https:`.

---

### signal?

> `optional` **signal?**: `AbortSignal`

---

### onRedirect?

> `optional` **onRedirect?**: (`target`) => `Promise`\<`void`\>

Rejects when a redirect target may not be fetched (SSRF guard,
robots.txt). A backend that follows redirects itself awaits it per hop.

#### Parameters

##### target

`string`

#### Returns

`Promise`\<`void`\>
