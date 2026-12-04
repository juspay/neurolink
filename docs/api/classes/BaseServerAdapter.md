[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / BaseServerAdapter

# Abstract Class: BaseServerAdapter

Abstract base class for server adapters
Provides common functionality and defines the interface for framework-specific implementations

## Extends

- `EventEmitter`

## Extended by

- [`ExpressServerAdapter`](ExpressServerAdapter.md)
- [`FastifyServerAdapter`](FastifyServerAdapter.md)
- [`HonoServerAdapter`](HonoServerAdapter.md)
- [`KoaServerAdapter`](KoaServerAdapter.md)

## Constructors

### Constructor

> **new BaseServerAdapter**(`neurolink`, `config?`): `BaseServerAdapter`

#### Parameters

##### neurolink

[`NeuroLink`](NeuroLink.md)

##### config?

[`ServerAdapterConfig`](../type-aliases/ServerAdapterConfig.md) = `{}`

#### Returns

`BaseServerAdapter`

#### Overrides

`EventEmitter.constructor`

## Properties

### config

> `protected` `readonly` **config**: [`RequiredServerAdapterConfig`](../type-aliases/RequiredServerAdapterConfig.md)

---

### redactionConfig?

> `protected` `readonly` `optional` **redactionConfig?**: [`RedactionConfig`](../type-aliases/RedactionConfig.md)

---

### neurolink

> `protected` `readonly` **neurolink**: [`NeuroLink`](NeuroLink.md)

---

### toolRegistry

> `protected` `readonly` **toolRegistry**: [`MCPToolRegistry`](MCPToolRegistry.md)

---

### externalServerManager?

> `protected` `readonly` `optional` **externalServerManager?**: [`ExternalServerManager`](ExternalServerManager.md)

---

### routes

> `protected` **routes**: `Map`\<`string`, [`RouteDefinition`](../type-aliases/RouteDefinition.md)\>

---

### middlewares

> `protected` **middlewares**: [`MiddlewareDefinition`](../type-aliases/MiddlewareDefinition.md)[] = `[]`

---

### isRunning

> `protected` **isRunning**: `boolean` = `false`

---

### startTime?

> `protected` `optional` **startTime?**: `Date`

---

### lifecycleState

> `protected` **lifecycleState**: [`ServerLifecycleState`](../type-aliases/ServerLifecycleState.md) = `"uninitialized"`

---

### activeConnections

> `protected` **activeConnections**: `Map`\<`string`, [`TrackedConnection`](../type-aliases/TrackedConnection.md)\>

---

### shutdownConfig

> `protected` `readonly` **shutdownConfig**: [`RequiredShutdownConfig`](../type-aliases/RequiredShutdownConfig.md)

## Methods

### hasAuthenticationMiddleware()

> **hasAuthenticationMiddleware**(): `boolean`

Whether middleware marked `authenticates: true` is registered (the
built-in authentication middleware marks itself). The tool and MCP
execution routes ask on every request; `registerAllRoutes()` wires them.

#### Returns

`boolean`

---

### noteSensitiveRoutes()

> **noteSensitiveRoutes**(`options?`): `void`

Called by `registerAllRoutes()`: routes that act on the host (tool and
MCP execution) are mounted, so `start()` warns when no authentication
middleware guards them. The check runs at start, when the middleware set
is final, so registering authentication after the routes is fine.

#### Parameters

##### options?

###### allowUnauthenticated?

`boolean`

#### Returns

`void`

---

### warnIfSensitiveRoutesUnauthenticated()

> `protected` **warnIfSensitiveRoutesUnauthenticated**(): `void`

The warning promised by `noteSensitiveRoutes()`, always on stderr: a
`logger.warn` is dropped unless debug logging is on, which would hide a
notice meant for the operator who just started the server.

#### Returns

`void`

---

### attachRequestAbort()

> `protected` **attachRequestAbort**(`ctx`, `options`): `object`

Give the handler a way to notice that the client is gone or the request
is over time. The controller is this request's own unless middleware
already attached one that the adapter carried; `applyTimeout` arms the
configured request timeout, which the caller leaves off for a streaming
route (a stream legitimately outlives it, as under Hono's own timeout
middleware). `release()` disarms the timer once the response is written.

#### Parameters

##### ctx

[`ServerContext`](../type-aliases/ServerContext.md)

##### options

###### onClientClose

(`listener`) => `void`

###### applyTimeout

`boolean`

#### Returns

`object`

##### controller

> **controller**: `AbortController`

##### deadline

> **deadline**: `Promise`\<`never`\> \| `undefined`

##### timedOut

> **timedOut**: () => `boolean`

###### Returns

`boolean`

##### release

> **release**: () => `void`

###### Returns

`void`

---

### initializeFramework()

> `abstract` `protected` **initializeFramework**(): `void` \| `Promise`\<`void`\>

Initialize the underlying server framework
May be async: adapters that dynamically import their framework package
(e.g. Hono) return a Promise; adapters with a synchronous no-op stub that
defer real setup to their own overridden `initialize()` (Express/Fastify/
Koa) still return void.

#### Returns

`void` \| `Promise`\<`void`\>

---

### registerFrameworkRoute()

> `abstract` `protected` **registerFrameworkRoute**(`route`): `void`

Register a route with the framework

#### Parameters

##### route

[`RouteDefinition`](../type-aliases/RouteDefinition.md)

#### Returns

`void`

---

### registerFrameworkMiddleware()

> `abstract` `protected` **registerFrameworkMiddleware**(`middleware`): `void`

Register middleware with the framework

#### Parameters

##### middleware

[`MiddlewareDefinition`](../type-aliases/MiddlewareDefinition.md)

#### Returns

`void`

---

### start()

> `abstract` **start**(): `Promise`\<`void`\>

Start the server

#### Returns

`Promise`\<`void`\>

---

### stop()

> `abstract` **stop**(): `Promise`\<`void`\>

Stop the server

#### Returns

`Promise`\<`void`\>

---

### getFrameworkInstance()

> `abstract` **getFrameworkInstance**(): `unknown`

Get the underlying framework instance (for advanced usage)

#### Returns

`unknown`

---

### getNativeServer()

> **getNativeServer**(): `unknown`

The listening Node `http.Server`, once `start()` has run and the runtime
is Node (Bun and Deno serve without one). A WebSocket upgrade handler
such as `attachTranscribeWebSocket` attaches to it; `undefined` means
there is nothing to attach to.

#### Returns

`unknown`

---

### registerReverseProxy()

> **registerReverseProxy**(`options`): `void`

Forward a path prefix to another HTTP service on this host, body and
headers untouched, after `options.authorize` admits the request. Only
the Hono adapter implements it; every other adapter throws at setup.

#### Parameters

##### options

[`ServerReverseProxyOptions`](../type-aliases/ServerReverseProxyOptions.md)

#### Returns

`void`

---

### registerStaticDirectory()

> **registerStaticDirectory**(`options`): `void`

Serve a directory of files, with a single-page-app fallback, next to the
API (the dashboard SPA at `/`). The Hono adapter implements it; every
other adapter throws, so a server that needs it fails at setup rather
than answering 404 for every page. `options.excludePrefixes` keeps the
API's own paths out of the static handler.

#### Parameters

##### options

[`ServerStaticDirectoryOptions`](../type-aliases/ServerStaticDirectoryOptions.md)

#### Returns

`void`

---

### stopAcceptingConnections()

> `abstract` `protected` **stopAcceptingConnections**(): `Promise`\<`void`\>

Stop accepting new connections
Called during graceful shutdown to prevent new requests

#### Returns

`Promise`\<`void`\>

---

### closeServer()

> `abstract` `protected` **closeServer**(): `Promise`\<`void`\>

Close the underlying server
Called after connections are drained or timeout

#### Returns

`Promise`\<`void`\>

---

### forceCloseConnections()

> `abstract` `protected` **forceCloseConnections**(): `Promise`\<`void`\>

Force close all active connections
Called when drain timeout expires and forceClose is true

#### Returns

`Promise`\<`void`\>

---

### importFrameworkDependency()

> `protected` **importFrameworkDependency**\<`T`\>(`pkg`, `framework`): `Promise`\<`T`\>

Import an optional framework dependency (express/fastify/koa and their
plugins), converting a missing package into a [MissingDependencyError](MissingDependencyError.md)
instead of letting the framework's `Cannot find package` propagate raw.

Delegates to tryImport for the actual resolution and message
formatting, then re-wraps only the "package genuinely absent" case — the
one `tryImport` signals by attaching the loader's own module-not-found
error as `cause` — into the adapter-specific error type. Any other
failure (installed but broken, non-package specifier) passes through
unchanged, matching `tryImport`'s own contract.

#### Type Parameters

##### T

`T`

#### Parameters

##### pkg

`string`

##### framework

`string`

#### Returns

`Promise`\<`T`\>

---

### initialize()

> **initialize**(): `Promise`\<`void`\>

Initialize the server adapter
Sets up routes, middleware, and framework

#### Returns

`Promise`\<`void`\>

---

### registerRoute()

> **registerRoute**(`route`): `void`

Register a custom route

#### Parameters

##### route

[`RouteDefinition`](../type-aliases/RouteDefinition.md)

#### Returns

`void`

---

### registerRouteGroup()

> **registerRouteGroup**(`group`): `void`

Register multiple routes from a route group

#### Parameters

##### group

###### prefix

`string`

###### routes

[`RouteDefinition`](../type-aliases/RouteDefinition.md)[]

###### middleware?

[`MiddlewareDefinition`](../type-aliases/MiddlewareDefinition.md)[]

#### Returns

`void`

---

### registerMiddleware()

> **registerMiddleware**(`middleware`): `void`

Register custom middleware

#### Parameters

##### middleware

[`MiddlewareDefinition`](../type-aliases/MiddlewareDefinition.md)

#### Returns

`void`

---

### logRequestError()

> `protected` **logRequestError**(`source`, `requestId`, `error`): `void`

Log a failed request. A client error (a rejected API key, a failed
validation) is routine traffic, so it is a one-line warning rather than
an error with a stack trace that anyone could flood the logs with.

#### Parameters

##### source

`string`

##### requestId

`string` \| `undefined`

##### error

`Error`

#### Returns

`void`

---

### emitRequestError()

> `protected` **emitRequestError**(`payload`): `void`

Notify "error" listeners about a failed request. EventEmitter throws when
"error" has no listener, which inside a framework's error handler turns
every failure into an empty 500, so emit only when someone is listening.

#### Parameters

##### payload

###### requestId?

`string`

###### error

`Error`

###### timestamp

`Date`

#### Returns

`void`

---

### createContext()

> `protected` **createContext**(`options`): [`ServerContext`](../type-aliases/ServerContext.md)

Create request context from incoming request

#### Parameters

##### options

###### requestId

`string`

###### method

`string`

###### path

`string`

###### headers

`Record`\<`string`, `string`\>

###### query?

`Record`\<`string`, `string`\>

###### params?

`Record`\<`string`, `string`\>

###### body?

`unknown`

###### remoteAddress?

`string`

#### Returns

[`ServerContext`](../type-aliases/ServerContext.md)

---

### registerBuiltInMiddleware()

> `protected` **registerBuiltInMiddleware**(): `void`

Register built-in middleware

#### Returns

`void`

---

### registerBuiltInRoutes()

> `protected` **registerBuiltInRoutes**(): `Promise`\<`void`\>

Register built-in routes
Only registers health routes if disableBuiltInHealth is false (default)

#### Returns

`Promise`\<`void`\>

---

### enableMiddlewareStateCarry()

> **enableMiddlewareStateCarry**(): `void`

Ask the adapter to carry middleware state (`ctx.user` and the rest) to later
middleware and the route handler, as the `carryMiddlewareState` option does.
`registerAllRoutes()` calls it when given `perUserAuth`, which cannot work
without the user in the handler. It takes effect for requests that start
after the call, so call it before the server starts, as registering routes
is.

#### Returns

`void`

---

### carriesMiddlewareState()

> `protected` **carriesMiddlewareState**(): `boolean`

Whether this adapter carries middleware state to the handler.

#### Returns

`boolean`

---

### captureCarriedContext()

> `protected` **captureCarriedContext**(`ctx`): [`ServerCarriedContext`](../type-aliases/ServerCarriedContext.md) \| `undefined`

What middleware has set on its context that later middleware and the route
handler must see. Each step gets a freshly built context, so unless this is
parked in the framework's per-request storage an authenticated `ctx.user`
set by middleware is gone before the handler runs. `undefined` when the
adapter does not carry middleware state, so nothing is parked.

#### Parameters

##### ctx

[`ServerContext`](../type-aliases/ServerContext.md)

#### Returns

[`ServerCarriedContext`](../type-aliases/ServerCarriedContext.md) \| `undefined`

---

### restoreCarriedContext()

> `protected` **restoreCarriedContext**(`ctx`, `carried`): `void`

Put what `captureCarriedContext` saved onto a freshly built context, and
mark the context as one that received the carry. The agent routes read the
mark: a request that never used to reach its handler with `ctx.user` must
not start being identified by it unless the server opts in. Does nothing
when the adapter does not carry middleware state: the context stays the
fresh one it always was, and unmarked.

#### Parameters

##### ctx

[`ServerContext`](../type-aliases/ServerContext.md)

##### carried

[`ServerCarriedContext`](../type-aliases/ServerCarriedContext.md) \| `undefined`

#### Returns

`void`

---

### generateRequestId()

> `protected` **generateRequestId**(): `string`

Generate unique request ID

#### Returns

`string`

---

### getLifecycleState()

> **getLifecycleState**(): [`ServerLifecycleState`](../type-aliases/ServerLifecycleState.md)

Get the current lifecycle state

#### Returns

[`ServerLifecycleState`](../type-aliases/ServerLifecycleState.md)

---

### trackConnection()

> `protected` **trackConnection**(`id`, `socket?`, `requestId?`): `void`

Track a new connection

#### Parameters

##### id

`string`

Unique connection identifier

##### socket?

`unknown`

Optional underlying socket object

##### requestId?

`string`

Optional associated request ID

#### Returns

`void`

---

### untrackConnection()

> `protected` **untrackConnection**(`id`): `void`

Untrack a connection (when it's completed)

#### Parameters

##### id

`string`

Connection identifier to remove

#### Returns

`void`

---

### getActiveConnectionCount()

> **getActiveConnectionCount**(): `number`

Get the number of active connections

#### Returns

`number`

---

### gracefulShutdown()

> `protected` **gracefulShutdown**(): `Promise`\<`void`\>

Perform graceful shutdown with connection draining
This method handles the complete shutdown lifecycle

#### Returns

`Promise`\<`void`\>

---

### drainConnections()

> `protected` **drainConnections**(): `Promise`\<`void`\>

Wait for all active connections to drain
Resolves when activeConnections is empty

#### Returns

`Promise`\<`void`\>

---

### resetServerState()

> `protected` **resetServerState**(): `void`

Reset server state for restart capability
Call this after stop() completes to allow restart

#### Returns

`void`

---

### validateLifecycleState()

> `protected` **validateLifecycleState**(`operation`, `allowedStates`): `void`

Validate lifecycle state transition

#### Parameters

##### operation

`string`

The operation being performed

##### allowedStates

[`ServerLifecycleState`](../type-aliases/ServerLifecycleState.md)[]

States that allow the operation

#### Returns

`void`

---

### getStatus()

> **getStatus**(): [`ServerStatus`](../type-aliases/ServerStatus.md)

Get server status

#### Returns

[`ServerStatus`](../type-aliases/ServerStatus.md)

---

### listRoutes()

> **listRoutes**(): [`RouteDefinition`](../type-aliases/RouteDefinition.md)[]

List all registered routes

#### Returns

[`RouteDefinition`](../type-aliases/RouteDefinition.md)[]

---

### getConfig()

> **getConfig**(): [`RequiredServerAdapterConfig`](../type-aliases/RequiredServerAdapterConfig.md)

Get configuration

#### Returns

[`RequiredServerAdapterConfig`](../type-aliases/RequiredServerAdapterConfig.md)
