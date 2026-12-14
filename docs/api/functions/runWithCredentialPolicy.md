[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / runWithCredentialPolicy

# Function: runWithCredentialPolicy()

> **runWithCredentialPolicy**\<`T`\>(`policy`, `fn`): `T`

Run `fn` with `policy` in force for everything it starts.

A `NeuroLink` built with `strictCredentials` enters its own policy at every
public method, so a host needs this only for code that has no instance:
`AIProviderFactory.createProvider(...)`, `ProviderFactory`, the static
media processors or `ProviderHealthChecker` called directly. Outside any
policy those read the host's environment, as they always have; wrapped in
`runWithCredentialPolicy({ strict: true, credentials }, () => ...)` they
take credentials only from `credentials`. A provider built inside the
scope stays bound to it, so its later `generate()` / `stream()` calls are
strict as well.

## Type Parameters

### T

`T`

## Parameters

### policy

[`CredentialPolicy`](../type-aliases/CredentialPolicy.md)

### fn

() => `T`

## Returns

`T`
