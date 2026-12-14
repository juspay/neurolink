[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ProviderHealthCheckOptions

# Type Alias: ProviderHealthCheckOptions

> **ProviderHealthCheckOptions** = `object`

## Properties

### timeout?

> `optional` **timeout?**: `number`

---

### includeConnectivityTest?

> `optional` **includeConnectivityTest?**: `boolean`

---

### includeModelValidation?

> `optional` **includeModelValidation?**: `boolean`

---

### cacheResults?

> `optional` **cacheResults?**: `boolean`

---

### maxCacheAge?

> `optional` **maxCacheAge?**: `number`

Max age (ms) of a cached health-check result before it is treated as
stale. Only consulted when `cacheResults` is true — with
`cacheResults: false` this option has no effect. It does not affect the
circuit breaker's blacklist expiry, which uses its own fixed window
independent of any caller's `maxCacheAge`.

---

### credentials?

> `optional` **credentials?**: [`NeurolinkCredentials`](NeurolinkCredentials.md)

Whose credentials the check is about, for a host that asks on behalf of
a tenant outside any NeuroLink call. With `strictCredentials` the answer
is whether these credentials configure the provider: the host's
environment is not read, nothing is probed and nothing is cached.

---

### strictCredentials?

> `optional` **strictCredentials?**: `boolean`

Check under the strict credential policy (see
`NeurolinkConstructorConfig.strictCredentials`). Defaults to the policy
of the call the check is made from, and to false outside any call.
