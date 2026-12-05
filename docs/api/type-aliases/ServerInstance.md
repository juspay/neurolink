[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / ServerInstance

# Type Alias: ServerInstance

> **ServerInstance** = `object`

Minimal server instance contract used by `neurolink serve`.

## Properties

### initialize

> **initialize**: () => `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

---

### start

> **start**: () => `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

---

### stop

> **stop**: () => `Promise`\<`void`\>

#### Returns

`Promise`\<`void`\>

---

### registerRouteGroup

> **registerRouteGroup**: (`group`) => `void`

#### Parameters

##### group

[`RouteGroup`](RouteGroup.md)

#### Returns

`void`

---

### registerMiddleware

> **registerMiddleware**: (`middleware`) => `void`

#### Parameters

##### middleware

[`MiddlewareDefinition`](MiddlewareDefinition.md)

#### Returns

`void`

---

### listRoutes?

> `optional` **listRoutes?**: () => [`RouteDefinition`](RouteDefinition.md)[]

#### Returns

[`RouteDefinition`](RouteDefinition.md)[]

---

### getNativeServer?

> `optional` **getNativeServer?**: () => `unknown`

The listening Node http.Server, when the adapter has one to attach WebSocket upgrades to.

#### Returns

`unknown`

---

### registerStaticDirectory?

> `optional` **registerStaticDirectory?**: (`options`) => `void`

Serve a directory of files with a single-page-app fallback; Hono only, others throw.

#### Parameters

##### options

[`ServerStaticDirectoryOptions`](ServerStaticDirectoryOptions.md)

#### Returns

`void`

---

### registerReverseProxy?

> `optional` **registerReverseProxy?**: (`options`) => `void`

Forward a path prefix to another HTTP service on this host; Hono only, others throw.

#### Parameters

##### options

[`ServerReverseProxyOptions`](ServerReverseProxyOptions.md)

#### Returns

`void`

---

### on?

> `optional` **on?**: \<`K`\>(`event`, `listener`) => `unknown`

The adapter's request lifecycle events (the adapters are event emitters).

#### Type Parameters

##### K

`K` _extends_ `"request"` \| `"response"` \| `"error"`

#### Parameters

##### event

`K`

##### listener

(`payload`) => `void`

#### Returns

`unknown`
