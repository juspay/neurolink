[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / registerAllRoutes

# Function: registerAllRoutes()

> **registerAllRoutes**(`adapter`, `basePath?`, `rawOptions?`): `void`

Register all routes with a server adapter

With `options.perUserAuth` this also turns on the adapter's
`carryMiddlewareState` (`enableMiddlewareStateCarry()`): the agent routes can
only take identity from `ctx.user` if the adapter hands the handler what
authentication middleware set. An adapter without that method must carry
state itself; otherwise the routes see a user only where the adapter happens
to share its context (Hono, when the client sent its own `X-Request-ID`), and
every other request runs as anonymous.

## Parameters

### adapter

#### registerRouteGroup

(`group`) => `void`

#### listRoutes?

() => [`RouteDefinition`](../type-aliases/RouteDefinition.md)[]

#### enableMiddlewareStateCarry?

() => `void`

#### hasAuthenticationMiddleware?

() => `boolean`

#### noteSensitiveRoutes?

(`options?`) => `void`

### basePath?

`string` = `"/api"`

### rawOptions?

[`CreateRoutesOptions`](../type-aliases/CreateRoutesOptions.md)

## Returns

`void`
