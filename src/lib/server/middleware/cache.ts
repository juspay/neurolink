/**
 * Cache Middleware
 * Provides response caching for server adapters
 */

import { SENSITIVE_URL_QUERY_PARAM_DENYLIST } from "../../utils/logSanitize.js";
import { isWebResponse } from "../../utils/rawBody.js";
import {
  BEHIND_AUTHENTICATION,
  saysUnshared,
  UNSHARED_REPLY,
} from "../utils/authenticatedRequest.js";
import { isErrorResponse } from "../utils/validation.js";
import type {
  CacheEntry,
  MiddlewareDefinition,
  ResponseCacheEntry,
  ServerCacheConfig,
  ServerContext,
} from "../../types/index.js";
import type { CacheStore } from "../../types/index.js";
/**
 * Cache entry
 */

/**
 * Cache store interface
 */

/**
 * In-memory LRU cache store
 */
export class InMemoryCacheStore implements CacheStore {
  private cache = new Map<string, CacheEntry>();
  private accessOrder: string[] = [];
  private maxSize: number;

  constructor(maxSize: number = 1000) {
    this.maxSize = maxSize;
  }

  async get(key: string): Promise<CacheEntry | undefined> {
    const entry = this.cache.get(key);
    if (!entry) {
      return undefined;
    }

    // Check if expired
    if (Date.now() - entry.createdAt > entry.ttlMs) {
      await this.delete(key);
      return undefined;
    }

    // Update access order (LRU)
    this.updateAccessOrder(key);

    return entry;
  }

  async set(key: string, entry: CacheEntry): Promise<void> {
    // Check size limit
    if (this.cache.size >= this.maxSize && !this.cache.has(key)) {
      // Remove least recently used
      const lruKey = this.accessOrder.shift();
      if (lruKey) {
        this.cache.delete(lruKey);
      }
    }

    this.cache.set(key, entry);
    this.updateAccessOrder(key);
  }

  async delete(key: string): Promise<void> {
    this.cache.delete(key);
    const index = this.accessOrder.indexOf(key);
    if (index > -1) {
      this.accessOrder.splice(index, 1);
    }
  }

  async clear(): Promise<void> {
    this.cache.clear();
    this.accessOrder = [];
  }

  private updateAccessOrder(key: string): void {
    const index = this.accessOrder.indexOf(key);
    if (index > -1) {
      this.accessOrder.splice(index, 1);
    }
    this.accessOrder.push(key);
  }
}

/**
 * Create cache middleware
 *
 * Response headers set by this middleware:
 * - `X-Cache`: "HIT" if served from cache, "MISS" if freshly generated
 * - `X-Cache-Age`: Seconds since the response was cached (only on HIT)
 * - `Cache-Control`: the route handler's own, else one with max-age; a hit
 *   repeats it
 *
 * A reply with `Cache-Control: no-store`, `no-cache` or `private`, from the
 * handler or other middleware, or with a `Set-Cookie` of the handler's, is not
 * stored.
 *
 * @example
 * ```typescript
 * const cacheMiddleware = createCacheMiddleware({
 *   ttlMs: 60 * 1000, // 1 minute
 *   methods: ["GET"],
 *   excludePaths: ["/api/health"],
 * });
 *
 * server.registerMiddleware(cacheMiddleware);
 * ```
 */
export function createCacheMiddleware(
  config: ServerCacheConfig,
): MiddlewareDefinition {
  const {
    ttlMs,
    maxSize = 1000,
    keyGenerator,
    methods = ["GET"],
    paths,
    excludePaths = [],
    store = new InMemoryCacheStore(maxSize),
    includeQuery: _includeQuery = true,
    ttlByPath = {},
  } = config;

  return {
    name: "cache",
    order: 20, // Run after auth but before route handlers
    wrapsHandler: true,
    excludePaths,
    handler: async (ctx, next) => {
      // Only cache specified methods
      if (!methods.includes(ctx.method.toUpperCase())) {
        return next();
      }

      // Check if path should be cached
      if (paths && !paths.some((p) => ctx.path.startsWith(p))) {
        return next();
      }

      // A caller's own generator decides alone; the default one declines a
      // request whose reply may be meant for that caller only.
      const cacheKey = keyGenerator ? keyGenerator(ctx) : defaultCacheKey(ctx);
      if (cacheKey === undefined) {
        return next();
      }

      // Check cache
      const cached = await store.get(cacheKey);
      if (cached) {
        // Set cache headers in responseHeaders for actual HTTP response
        ctx.responseHeaders = ctx.responseHeaders || {};
        ctx.responseHeaders["X-Cache"] = "HIT";
        ctx.responseHeaders["X-Cache-Age"] = String(
          Math.floor((Date.now() - cached.createdAt) / 1000),
        );

        // Sent as the route handler's result would be. A cache directive this
        // request already has is kept.
        for (const [name, value] of Object.entries(cached.headers ?? {})) {
          if (
            name.toLowerCase() !== "cache-control" ||
            headersNamed(ctx, "cache-control").length === 0
          ) {
            ctx.responseHeaders[name] = value;
          }
        }
        ctx.metadata.cachedResponse = cached.data;
        return cached.data;
      }

      // Execute handler and cache result
      // As text: the handler may extend a list of values in place.
      const before = Object.fromEntries(
        Object.entries(ctx.responseHeaders ?? {}).map(([name, value]) => [
          name,
          String(value),
        ]),
      );
      const result = await next();
      // Not a reply to repeat, and not one a client should be told to keep.
      if (!isCacheable(result) || ctx.abortSignal?.aborted) {
        return result;
      }
      // A reply that says it is not to be kept, or that sets a cookie for its
      // caller, is not repeated to another request.
      const control = headersNamed(ctx, "cache-control");
      if (
        ctx.metadata[UNSHARED_REPLY] ||
        saysUnshared(ctx.responseHeaders) ||
        headersNamed(ctx, "set-cookie").some(
          ([name, value]) => before[name] !== String(value),
        )
      ) {
        return result;
      }
      const [type] = headersNamed(ctx, "content-type");

      // Determine TTL for this path
      let pathTtl = ttlMs;
      for (const [pattern, patternTtl] of Object.entries(ttlByPath)) {
        if (ctx.path.startsWith(pattern)) {
          pathTtl = patternTtl;
          break;
        }
      }

      // The handler's cache directive stands; without one, the cache's own.
      const [directiveName, directive] = control[0] ?? [
        "Cache-Control",
        `${ctx.user ? "private, " : ""}max-age=${Math.floor(pathTtl / 1000)}`,
      ];

      // Store in cache
      await store.set(cacheKey, {
        data: result,
        createdAt: Date.now(),
        ttlMs: pathTtl,
        // What the reply cannot do without: its cache directive, and a content
        // type the handler set. Its other headers are not repeated.
        headers: {
          [directiveName]: directive,
          ...(type && type[1] !== before[type[0]]
            ? { [type[0]]: type[1] }
            : {}),
        },
      });

      // Set cache headers in responseHeaders for actual HTTP response
      ctx.responseHeaders = ctx.responseHeaders || {};
      ctx.responseHeaders["X-Cache"] = "MISS";
      ctx.responseHeaders[directiveName] = directive;

      return result;
    },
  };
}

/** The response headers of this name, however it is capitalized. */
function headersNamed(ctx: ServerContext, name: string): [string, string][] {
  return Object.entries(ctx.responseHeaders ?? {}).filter(
    ([header]) => header.toLowerCase() === name,
  );
}

/**
 * Whether a handler's result can be sent again: not nothing, not a stream or a
 * web `Response` (each can be read only once), and not an error.
 */
function isCacheable(result: unknown): boolean {
  if (result === undefined) {
    return false;
  }
  if (result === null || typeof result !== "object") {
    return true;
  }
  return !(
    isWebResponse(result) ||
    Symbol.asyncIterator in result ||
    "getReader" in result ||
    "httpStatus" in result ||
    isErrorResponse(result) ||
    (result as { type?: unknown }).type === "error"
  );
}

/**
 * Request headers that say nothing about who is asking. A request with any
 * other (`authorization`, `cookie`, an API key under whatever name) is cached
 * only for a known user. An allow-list, since a list of credential headers
 * would miss the one a server chose itself.
 */
const ANONYMOUS_HEADERS = new Set(
  (
    "accept accept-charset accept-encoding accept-language cache-control " +
    "cdn-loop cf-connecting-ip cf-ipcountry cf-ray cf-visitor connection " +
    "content-length content-type date dnt forwarded host if-modified-since " +
    "if-none-match keep-alive origin pragma priority referer te traceparent " +
    "tracestate true-client-ip upgrade-insecure-requests user-agent via " +
    "x-amzn-trace-id x-cloud-trace-context x-correlation-id x-forwarded-for " +
    "x-forwarded-host x-forwarded-port x-forwarded-proto x-real-ip " +
    "x-request-id x-requested-with"
  ).split(" "),
);

/** Query names that carry a credential. */
const CREDENTIAL_QUERY =
  /^(access[_-]?token|api[_-]?key|auth|authorization|key|password|secret|session|sig|signature|token)$/i;

function carriesCredentials(ctx: ServerContext): boolean {
  return (
    Object.keys(ctx.headers).some((header) => {
      const name = header.toLowerCase();
      // Browser-set `sec-*` headers describe the request, not the caller.
      return !ANONYMOUS_HEADERS.has(name) && !name.startsWith("sec-");
    }) ||
    Object.keys(ctx.query).some(
      (name) =>
        CREDENTIAL_QUERY.test(name) ||
        SENSITIVE_URL_QUERY_PARAM_DENYLIST.includes(name.toLowerCase()),
    )
  );
}

/**
 * Default cache key, or `undefined` for a request that is not to be cached: one
 * that is not a plain GET or HEAD (a body is not part of the key), or one with
 * no user id that was authenticated or carries credentials. A user id is part
 * of the key, so one user's reply is never served to another.
 */
function defaultCacheKey(ctx: ServerContext): string | undefined {
  const method = ctx.method.toUpperCase();
  const length = ctx.headers["content-length"];
  if (
    (method !== "GET" && method !== "HEAD") ||
    (length !== undefined && length !== "0") ||
    ctx.headers["transfer-encoding"] !== undefined
  ) {
    return undefined;
  }
  const user = ctx.user?.id;
  if (
    !user &&
    (ctx.user ||
      ctx.session ||
      ctx.metadata[BEHIND_AUTHENTICATION] ||
      carriesCredentials(ctx))
  ) {
    return undefined;
  }
  // As JSON, so no value can read as a separator between two others.
  return JSON.stringify([
    method,
    ctx.headers.host ?? null,
    ctx.path,
    user ?? null,
    Object.keys(ctx.query)
      .sort()
      .map((name) => [name, ctx.query[name]]),
  ]);
}

/**
 * Create a cache invalidation helper
 */
export function createCacheInvalidator(store: CacheStore): {
  invalidate: (pattern: string) => Promise<void>;
  clear: () => Promise<void>;
} {
  return {
    invalidate: async (pattern: string) => {
      // For in-memory store, this would need iteration
      // For Redis, you could use pattern matching
      await store.delete(pattern);
    },
    clear: async () => {
      await store.clear();
    },
  };
}

// ============================================
// LRU Cache (Synchronous)
// ============================================

/**
 * Generic LRU (Least Recently Used) Cache
 *
 * Provides a simple in-memory cache with LRU eviction policy.
 *
 * @example
 * ```typescript
 * const cache = new LRUCache<string, number>(100);
 *
 * cache.set("key1", 42);
 * cache.get("key1"); // => 42
 * cache.has("key1"); // => true
 * cache.delete("key1");
 * ```
 */
export class LRUCache<K, V> {
  private cache = new Map<K, V>();
  private accessOrder: K[] = [];
  private maxSize: number;

  constructor(maxSize: number = 1000) {
    this.maxSize = maxSize;
  }

  /**
   * Get a value from the cache
   */
  get(key: K): V | undefined {
    const value = this.cache.get(key);
    if (value !== undefined) {
      this.updateAccessOrder(key);
    }
    return value;
  }

  /**
   * Set a value in the cache
   */
  set(key: K, value: V): void {
    // Check size limit
    if (this.cache.size >= this.maxSize && !this.cache.has(key)) {
      // Remove least recently used
      const lruKey = this.accessOrder.shift();
      if (lruKey !== undefined) {
        this.cache.delete(lruKey);
      }
    }

    this.cache.set(key, value);
    this.updateAccessOrder(key);
  }

  /**
   * Check if a key exists in the cache
   */
  has(key: K): boolean {
    return this.cache.has(key);
  }

  /**
   * Iterate over all keys currently in the cache
   */
  keys(): IterableIterator<K> {
    return this.cache.keys();
  }

  /**
   * Delete a key from the cache
   */
  delete(key: K): boolean {
    const deleted = this.cache.delete(key);
    if (deleted) {
      const index = this.accessOrder.indexOf(key);
      if (index > -1) {
        this.accessOrder.splice(index, 1);
      }
    }
    return deleted;
  }

  /**
   * Clear the cache
   */
  clear(): void {
    this.cache.clear();
    this.accessOrder = [];
  }

  /**
   * Get the current size of the cache
   */
  get size(): number {
    return this.cache.size;
  }

  private updateAccessOrder(key: K): void {
    const index = this.accessOrder.indexOf(key);
    if (index > -1) {
      this.accessOrder.splice(index, 1);
    }
    this.accessOrder.push(key);
  }
}

// ============================================
// Response Cache Store (Synchronous)
// ============================================

/**
 * Synchronous response cache store with TTL support
 *
 * Designed for caching HTTP responses with automatic expiration.
 *
 * @example
 * ```typescript
 * const store = new ResponseCacheStore(100, 60000); // 100 entries, 60s TTL
 *
 * store.set("GET:/api/users", { status: 200, data: [...] });
 * const cached = store.get("GET:/api/users");
 *
 * // Invalidate specific key
 * store.invalidate("GET:/api/users");
 *
 * // Invalidate by pattern (e.g., all user endpoints)
 * store.invalidateByPattern("/api/users");
 * ```
 */
export class ResponseCacheStore<T = unknown> {
  private cache: LRUCache<string, ResponseCacheEntry<T>>;
  private ttlMs: number;

  constructor(maxSize: number = 1000, ttlMs: number = 60000) {
    this.cache = new LRUCache<string, ResponseCacheEntry<T>>(maxSize);
    this.ttlMs = ttlMs;
  }

  /**
   * Get a value from the cache
   */
  get(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) {
      return undefined;
    }

    // Check if expired
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }

    return entry.value;
  }

  /**
   * Set a value in the cache
   */
  set(key: string, value: T, ttlMs?: number): void {
    const effectiveTtl = ttlMs ?? this.ttlMs;
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + effectiveTtl,
    });
  }

  /**
   * Check if a key exists and is not expired
   */
  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  /**
   * Invalidate (delete) a specific key
   */
  invalidate(key: string): boolean {
    return this.cache.delete(key);
  }

  /**
   * Invalidate all keys matching a pattern (substring match or regex)
   * @param pattern - String to match or RegExp
   */
  invalidateByPattern(pattern: string | RegExp): number {
    return this.invalidatePattern(pattern);
  }

  /**
   * Invalidate all keys matching a pattern (substring match or regex)
   * @param pattern - String to match or RegExp
   */
  invalidatePattern(pattern: string | RegExp): number {
    // Note: This is O(n) because we need to iterate through all keys
    // For production, consider using a more efficient data structure
    let invalidated = 0;
    const keysToDelete: string[] = [];

    for (const key of this.cache.keys()) {
      const matches =
        pattern instanceof RegExp ? pattern.test(key) : key.includes(pattern);
      if (matches) {
        keysToDelete.push(key);
      }
    }

    for (const key of keysToDelete) {
      if (this.cache.delete(key)) {
        invalidated++;
      }
    }

    return invalidated;
  }

  /**
   * Clear the entire cache
   */
  clear(): void {
    this.cache.clear();
  }

  /**
   * Get the current size of the cache
   */
  get size(): number {
    return this.cache.size;
  }
}
