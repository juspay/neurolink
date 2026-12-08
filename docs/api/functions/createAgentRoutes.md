[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / createAgentRoutes

# Function: createAgentRoutes()

> **createAgentRoutes**(`basePath?`, `options?`): [`RouteGroup`](../type-aliases/RouteGroup.md)

Server Adapters for exposing NeuroLink as HTTP APIs

Supports multiple frameworks: Hono, Express, Fastify, Koa

## Parameters

### basePath?

`string` = `"/api"`

### options?

[`ServerAgentRouteOptions`](../type-aliases/ServerAgentRouteOptions.md)

## Returns

[`RouteGroup`](../type-aliases/RouteGroup.md)

## Example

```typescript
import { NeuroLink } from "@juspay/neurolink";
import { createServer } from "@juspay/neurolink/server";

const neurolink = new NeuroLink({ provider: "openai" });
const server = await createServer(neurolink, {
  framework: "hono",
  config: { port: 3000 },
});
await server.start();
```
