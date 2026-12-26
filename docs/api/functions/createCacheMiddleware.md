[**NeuroLink API Reference**](../README.md)

---

[NeuroLink API Reference](../README.md) / createCacheMiddleware

# Function: createCacheMiddleware()

> **createCacheMiddleware**(`config`): [`MiddlewareDefinition`](../type-aliases/MiddlewareDefinition.md)

Create cache middleware

Response headers set by this middleware:

- `X-Cache`: "HIT" if served from cache, "MISS" if freshly generated
- `X-Cache-Age`: Seconds since the response was cached (only on HIT)
- `Cache-Control`: the route handler's own, else one with max-age, which is
  `private` for a user; a hit repeats it

A reply with `Cache-Control: no-store`, `no-cache` or `private`, from the
handler or other middleware, or with a `Set-Cookie` of the handler's, is not
stored. Nor, with the default key, is one with `Vary`. Middleware has to set
these before it calls `next()`; after it, the reply is already stored.

## Parameters

### config

[`ServerCacheConfig`](../type-aliases/ServerCacheConfig.md)

## Returns

[`MiddlewareDefinition`](../type-aliases/MiddlewareDefinition.md)

## Example

```typescript
const cacheMiddleware = createCacheMiddleware({
  ttlMs: 60 * 1000, // 1 minute
  methods: ["GET"],
  excludePaths: ["/api/health"],
});

server.registerMiddleware(cacheMiddleware);
```
