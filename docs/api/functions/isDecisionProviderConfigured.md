[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / isDecisionProviderConfigured

# Function: isDecisionProviderConfigured()

> **isDecisionProviderConfigured**(`descriptor`, `credentials`): `boolean`

Whether a decision provider is fully configured: its key and every
extraRequired variable are set, each either in the environment or in
`credentials` — the same config a caller passes to
`new NeuroLink({ credentials })` or per call. Whitespace counts as unset.

A key found only in the environment does not count while the descriptor's
`ambientKeyGuard` finds that it belongs to something else, unless the host
routed the provider on purpose with its own base-URL variable or a
`credentials` base URL. A key in `credentials` always counts.

## Parameters

### descriptor

[`ProviderDescriptor`](../type-aliases/ProviderDescriptor.md)

### credentials

[`NeurolinkCredentials`](../type-aliases/NeurolinkCredentials.md) \| `undefined`

## Returns

`boolean`
