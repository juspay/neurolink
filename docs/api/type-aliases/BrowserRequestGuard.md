[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BrowserRequestGuard

# Type Alias: BrowserRequestGuard

> **BrowserRequestGuard** = `object`

What the request guard of one session reports back to the tools.

## Methods

### takeBlockedNavigation()

> **takeBlockedNavigation**(): `string` \| `undefined`

Host of the last navigation request the guard aborted; clears it.

#### Returns

`string` \| `undefined`

---

### takeRedirectViolation()

> **takeRedirectViolation**(): `Promise`\<`string` \| `undefined`\>

Host of a blocked address a redirect hop reached; waits for pending
verdicts and clears it.

#### Returns

`Promise`\<`string` \| `undefined`\>
