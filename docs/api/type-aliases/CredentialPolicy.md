[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / CredentialPolicy

# Type Alias: CredentialPolicy

> **CredentialPolicy** = `object`

The credential policy in force for the current call.

## Properties

### strict

> **strict**: `boolean`

When true, provider keys, secrets, tokens and credential-bearing base
URLs come only from `credentials`; the process environment and
`~/.neurolink/*` credential files are never consulted.

---

### credentials?

> `optional` **credentials?**: [`NeurolinkCredentials`](NeurolinkCredentials.md)

The caller's resolved credentials (per-call merged over instance).
