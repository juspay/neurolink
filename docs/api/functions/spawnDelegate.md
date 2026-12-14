[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / spawnDelegate

# Function: spawnDelegate()

> **spawnDelegate**(`host`, `options`): `Promise`\<[`DelegateHandle`](../type-aliases/DelegateHandle.md)\>

Start a background worker and return its handle immediately — before the
pool is waited on, and long before the worker finishes.

The worker runs through `runIsolatedAgent`, so it gets a fresh session on a
worker instance sharing this host's tool registry (live MCP connections
included), waste detection, and an honest stop reason. Its full report is
banked to a file when it settles; `collectDelegates` hands back the bounded
summary and the pointer.

## Parameters

### host

[`NeuroLink`](../classes/NeuroLink.md)

### options

[`DelegateSpawnOptions`](../type-aliases/DelegateSpawnOptions.md)

## Returns

`Promise`\<[`DelegateHandle`](../type-aliases/DelegateHandle.md)\>

## Throws

when the task is empty or the caller is already at the depth ceiling
