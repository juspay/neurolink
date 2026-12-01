[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / RunCoreWireLookup

# Type Alias: RunCoreWireLookup

> **RunCoreWireLookup** = (`provider`) => `string` \| `undefined`

Looks up a provider's request format (its descriptor's `wire`). Kept for
callers that imported it: the shared Chat Completions providers always
answer generate() through their stream engine, so nothing in the package
calls one.

## Parameters

### provider

`string`

## Returns

`string` \| `undefined`
