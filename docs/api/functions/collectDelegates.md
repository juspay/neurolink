[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / collectDelegates

# Function: collectDelegates()

> **collectDelegates**(`host`, `request`): `Promise`\<[`DelegateCollectResult`](../type-aliases/DelegateCollectResult.md)\>

Claim finished workers.

`{ mode: "any" }` returns the first worker to FINISH — spawn order is
irrelevant. `{ mode: "all" }` returns every outstanding worker in completion
order. `{ workerId }` waits for one named worker. Each outcome is claimed
exactly once and then dropped, so two collects never report the same work
twice.

`waitMs: 0` polls (whatever is ready right now); omitting it waits up to the
runtime default. `timedOut` says work was still outstanding when the call
returned — the signal to come back later, not an error.

## Parameters

### host

[`NeuroLink`](../classes/NeuroLink.md)

### request

[`DelegateCollectRequest`](../type-aliases/DelegateCollectRequest.md)

## Returns

`Promise`\<[`DelegateCollectResult`](../type-aliases/DelegateCollectResult.md)\>

## Throws

when a named workerId is unknown to this host and session
