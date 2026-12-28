/**
 * Cache Middleware
 * Provides response caching for server adapters
 */

import { createHash } from "node:crypto";
import { SENSITIVE_URL_QUERY_PARAM_DENYLIST } from "../../utils/logSanitize.js";
import { isWebResponse } from "../../utils/rawBody.js";
import {
  BEHIND_AUTHENTICATION,
  saysUnshared,
  saysVaried,
  UNSHARED_REPLY,
  VARIED_REPLY,
} from "../utils/authenticatedRequest.js";
import { isErrorResponse } from "../utils/validation.js";
import type {
  AuthenticatedUser,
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
 * - `Cache-Control`: the route handler's own, else one with max-age, which is
 *   `private` for a user; a hit repeats it
 *
 * A reply with `Cache-Control: no-store`, `no-cache` or `private`, from the
 * handler or other middleware, or with a `Set-Cookie` of the handler's, is not
 * stored. Nor, with the default key, is one with `Vary`. Middleware has to set
 * these before it calls `next()`; after it, the reply is already stored.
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

      // The default key holds no header a `Vary` could name; a caller's own
      // key may.
      const mustNotShare = (): boolean =>
        Boolean(ctx.metadata[UNSHARED_REPLY]) ||
        saysUnshared(ctx.responseHeaders) ||
        (!keyGenerator &&
          (Boolean(ctx.metadata[VARIED_REPLY]) ||
            saysVaried(ctx.responseHeaders)));

      // Not to be answered with another request's reply either.
      if (mustNotShare()) {
        return next();
      }

      // Check cache
      const stores = Boolean(keyGenerator) || cacheKey !== NO_ACCOUNT_KEY;
      const cached = stores ? await store.get(cacheKey) : undefined;
      if (cached) {
        // Set cache headers in responseHeaders for actual HTTP response
        ctx.responseHeaders = ctx.responseHeaders || {};
        ctx.responseHeaders["X-Cache"] = "HIT";
        ctx.responseHeaders["X-Cache-Age"] = String(
          Math.floor((Date.now() - cached.createdAt) / 1000),
        );

        // Sent as the route handler's result would be. A cache directive this
        // request already has gives way to the handler's own, and to a user's,
        // which says `private`; it is kept over any other.
        for (const [name, value] of Object.entries(cached.headers ?? {})) {
          if (name.toLowerCase() !== "cache-control") {
            ctx.responseHeaders[name] = value;
          } else if (
            ctx.user ||
            cached.handlerCacheControl ||
            headersNamed(ctx, "cache-control").length === 0
          ) {
            setCacheControl(ctx, name, value);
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
      // Of two spellings of a header, the later one is what is sent.
      const given = headersNamed(ctx, "cache-control").pop();
      if (
        mustNotShare() ||
        headersNamed(ctx, "set-cookie").some(
          ([name, value]) => before[name] !== String(value),
        )
      ) {
        return result;
      }
      const own = ["content-type", "vary"].flatMap((name) => {
        const header = headersNamed(ctx, name).pop();
        return header && header[1] !== before[header[0]] ? [header] : [];
      });

      // Determine TTL for this path
      let pathTtl = ttlMs;
      for (const [pattern, patternTtl] of Object.entries(ttlByPath)) {
        if (ctx.path.startsWith(pattern)) {
          pathTtl = patternTtl;
          break;
        }
      }

      // A user's reply is for that user, whatever middleware says for all.
      const control =
        ctx.user && given && before[given[0]] === given[1] ? undefined : given;
      // The handler's cache directive stands; without one, the cache's own.
      const [directiveName, directive] = control ?? [
        "Cache-Control",
        `${ctx.user ? "private, " : ""}max-age=${Math.floor(pathTtl / 1000)}`,
      ];

      // Store in cache
      if (stores) {
        await store.set(cacheKey, {
          data: result,
          createdAt: Date.now(),
          ttlMs: pathTtl,
          ...(control && before[control[0]] !== control[1]
            ? { handlerCacheControl: true }
            : {}),
          // What the reply cannot do without: its cache directive, and a content
          // type and `Vary` the handler set. Its other headers are not repeated.
          headers: {
            [directiveName]: directive,
            ...Object.fromEntries(own),
          },
        });
      }

      // Set cache headers in responseHeaders for actual HTTP response
      ctx.responseHeaders = ctx.responseHeaders || {};
      ctx.responseHeaders["X-Cache"] = "MISS";
      setCacheControl(ctx, directiveName, directive);

      return result;
    },
  };
}

/** Sets the one cache directive of the reply, in place of any other. */
function setCacheControl(
  ctx: ServerContext,
  name: string,
  value: string,
): void {
  const headers = (ctx.responseHeaders ??= {});
  for (const [other] of headersNamed(ctx, "cache-control")) {
    delete headers[other];
  }
  headers[name] = value;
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
    "x-request-id x-requested-with " +
    // Set by browsers, about the request. By name: a server can call its own
    // key `sec-` something.
    "sec-ch-device-memory sec-ch-dpr sec-ch-prefers-color-scheme " +
    "sec-ch-prefers-reduced-motion sec-ch-prefers-reduced-transparency " +
    "sec-ch-ua sec-ch-ua-arch sec-ch-ua-bitness sec-ch-ua-form-factors " +
    "sec-ch-ua-full-version sec-ch-ua-full-version-list sec-ch-ua-mobile " +
    "sec-ch-ua-model sec-ch-ua-platform sec-ch-ua-platform-version " +
    "sec-ch-ua-wow64 sec-ch-viewport-height sec-ch-viewport-width " +
    "sec-ch-width sec-fetch-dest sec-fetch-mode sec-fetch-site " +
    "sec-fetch-storage-access sec-fetch-user sec-gpc sec-purpose"
  ).split(" "),
);

/** Query names that carry a credential. */
const CREDENTIAL_QUERY =
  /^(access[_-]?token|api[_-]?key|auth|authorization|key|password|secret|session|sig|signature|token)$/i;

function carriesCredentials(ctx: ServerContext): boolean {
  return (
    Object.keys(ctx.headers).some(
      (header) => !ANONYMOUS_HEADERS.has(header.toLowerCase()),
    ) ||
    Object.keys(ctx.query).some(
      (name) =>
        CREDENTIAL_QUERY.test(name) ||
        SENSITIVE_URL_QUERY_PARAM_DENYLIST.includes(name.toLowerCase()),
    )
  );
}

/**
 * Whether JSON writes down all of a value: text, finite numbers, true, false,
 * null, and plain objects and lists of these. Anything else could tell two
 * sign-ins apart without changing the JSON. An `undefined` field counts as
 * missing, as it does in JSON.
 */
function isPlainData(value: unknown, budget: { left: number }): boolean {
  budget.left -= typeof value === "string" ? value.length : 0;
  if (budget.left < 0) {
    return false;
  }
  if (typeof value !== "object" || value === null) {
    return (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      Number.isFinite(value)
    );
  }
  const isList = Array.isArray(value);
  // Kind and length first: the fields of a large buffer or list are many.
  if (
    Object.getPrototypeOf(value) !==
      (isList ? Array.prototype : Object.prototype) ||
    (isList && value.length > budget.left)
  ) {
    return false;
  }
  const keys = Reflect.ownKeys(value);
  // Taken before going deeper, so that data that holds itself ends soon.
  budget.left -= keys.length;
  // A list has its places, without a gap, and its length.
  if (budget.left < 0 || (isList && keys.length !== value.length + 1)) {
    return false;
  }
  return keys.every((key, index) => {
    if (isList) {
      if (index === value.length) {
        return key === "length";
      }
      if (key !== String(index)) {
        return false;
      }
    }
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !field?.enumerable || !("value" in field)) {
      return false;
    }
    budget.left -= isList ? 0 : key.length;
    return !isList && field.value === undefined
      ? budget.left >= 0
      : isPlainData(field.value, budget);
  });
}

/**
 * A digest of the user and the sign-in data of a request, or `undefined` when
 * two different ones could have the same.
 */
function accountDigest(ctx: ServerContext): string | undefined {
  // The order of names does not matter.
  const listed = (names: unknown): unknown =>
    Array.isArray(names) && names.every((name) => typeof name === "string")
      ? [...names].sort()
      : names;
  try {
    // Not read through a getter, which may answer only once.
    const held = Object.getOwnPropertyDescriptor(ctx.metadata, "auth");
    if ("auth" in ctx.metadata && !(held?.enumerable && "value" in held)) {
      return undefined;
    }
    const account = { user: ctx.user, auth: held?.value as unknown };
    if (!isPlainData(account, { left: 100_000 })) {
      return undefined;
    }
    const { roles, permissions } = (ctx.user ??
      {}) as Partial<AuthenticatedUser>;
    const user = {
      ...ctx.user,
      roles: listed(roles),
      permissions: listed(permissions),
    };
    return createHash("sha256")
      .update(JSON.stringify({ ...account, user }))
      .digest("hex");
  } catch {
    return undefined;
  }
}

/** The default key of a user whose sign-in data is not plain: never stored. */
const NO_ACCOUNT_KEY = "";

/**
 * Default cache key, or `undefined` for a request that is not to be cached: one
 * that is not a plain GET or HEAD (a body is not part of the key), or one with
 * no user id that was authenticated or carries credentials. The ids of user and
 * session are part of the key, so one user's reply is never served to another.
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
  // An identity several callers share names none of them.
  const user = ctx.user?.shared ? undefined : ctx.user?.id;
  if (
    !user &&
    (ctx.user ||
      ctx.session ||
      ctx.metadata[BEHIND_AUTHENTICATION] ||
      carriesCredentials(ctx))
  ) {
    return undefined;
  }
  const account = user ? accountDigest(ctx) : undefined;
  if (user && !account) {
    return NO_ACCOUNT_KEY;
  }
  // As JSON, so no value can read as a separator between two others.
  return JSON.stringify([
    method,
    ctx.headers.host ?? null,
    // What a handler may build its links from, behind a proxy.
    ["x-forwarded-host", "x-forwarded-proto", "x-forwarded-port"].map(
      (name) => ctx.headers[name] ?? null,
    ),
    ctx.headers.forwarded?.match(/\b(?:host|proto)=[^;,]*/gi) ?? null,
    ctx.path,
    user ? [user, account] : null,
    ctx.session?.id ?? null,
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
