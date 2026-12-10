[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / SearchProviderOptions

# Type Alias: SearchProviderOptions

> **SearchProviderOptions** = `object`

Per-provider options. Every field is optional.

## Properties

### apiKey?

> `optional` **apiKey?**: `string`

Falls back to the provider's environment variable (e.g. `SERPER_API_KEY`).

---

### baseUrl?

> `optional` **baseUrl?**: `string`

Override the vendor endpoint — a proxy, a regional host or a test server.
Must be https; plain http is accepted only for localhost, 127.0.0.1 and [::1].

---

### timeoutMs?

> `optional` **timeoutMs?**: `number`

Per-request timeout. Defaults to 15 000 ms.

---

### maxRetries?

> `optional` **maxRetries?**: `number`

Retries on HTTP 429, and on 5xx for GET requests. Defaults to 1.

---

### retryPostOn5xx?

> `optional` **retryPostOn5xx?**: `boolean`

Also retry a POST on 5xx. Off by default: the failed call may have been billed.

---

### retryDelayMs?

> `optional` **retryDelayMs?**: `number`

Base backoff before a retry; doubled per attempt. Defaults to 500 ms.

---

### maxResponseBytes?

> `optional` **maxResponseBytes?**: `number`

Largest response body read; a larger one is `BAD_RESPONSE`. Defaults to 4 MiB.

---

### maxRawBytes?

> `optional` **maxRawBytes?**: `number`

Largest body `includeRaw` attaches; above it `raw` is `{ omitted: true, bytes, maxRawBytes }`. Defaults to 256 KiB.
