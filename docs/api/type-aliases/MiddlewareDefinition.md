[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / MiddlewareDefinition

# Type Alias: MiddlewareDefinition

> **MiddlewareDefinition** = `object`

Middleware definition

## Properties

### name

> **name**: `string`

Middleware name

---

### order?

> `optional` **order?**: `number`

Where this middleware belongs relative to the others, for reading and for
the debug log. Informational only: the adapters do not sort by it, they run
middleware in the order it was registered. The built-ins' numbers (for
example authentication 10, session 12) say what to register first.

---

### handler

> **handler**: [`MiddlewareHandler`](MiddlewareHandler.md)

Middleware handler

---

### wrapsHandler?

> `optional` **wrapsHandler?**: `boolean`

`true` when this middleware works on the route handler's reply: it runs
after the other middleware, its `next()` resolves to what the handler
returned, and what it returns is sent. It is not run for a streaming
route or a request that no route answers. A web `Response` it returns is
treated as a route handler's: all adapters but Hono read it to its end
before they send it. `createCacheMiddleware` sets it.

---

### paths?

> `optional` **paths?**: `string`[]

Paths to apply middleware to (default: all). An entry matches the path
itself and everything under it at a segment boundary (`/api/agent` matches
`/api/agent/execute`, never `/api/agents`). An entry with a pattern can
also run for its literal beginning (`/files/:name.json` for `/files`).

---

### excludePaths?

> `optional` **excludePaths?**: `string`[]

Paths to exclude from middleware, matched the same way as `paths`.

---

### authenticates?

> `optional` **authenticates?**: `boolean`

`true` when this middleware authenticates requests (sets `ctx.user` or
refuses). `createAuthMiddleware` and `createBearerAuthMiddleware` set it.
The adapter's `hasAuthenticationMiddleware()` reads it, and so the tool
and MCP execution routes decide whether the server is open to anyone who
can reach it. Set it on your own authentication middleware.
