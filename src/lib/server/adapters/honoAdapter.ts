/**
 * Hono Server Adapter
 * Primary server adapter implementation using Hono framework
 * Hono is chosen for its performance, TypeScript-first design, and edge compatibility
 */

import { existsSync } from "node:fs";
import { resolve as resolvePath, sep as pathSeparator } from "node:path";
import type { Context as HonoContext, Hono, Next } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { NeuroLink } from "../../neurolink.js";
import { logger } from "../../utils/logger.js";
import {
  AlreadyRunningError,
  ServerAdapterError,
  ServerStopError,
  wrapError,
} from "../errors.js";
import { BaseServerAdapter } from "../abstract/baseServerAdapter.js";
import type {
  MiddlewareDefinition,
  RouteDefinition,
  ServerAdapterConfig,
  ServerAdapterEvents,
  ServerContext,
  ServerReverseProxyOptions,
  ServerStaticDirectoryOptions,
  HonoRateLimitEntry,
} from "../../types/index.js";
import { markContextCarried } from "../utils/carriedContextMark.js";
import { resolveClientAddress } from "../utils/clientAddress.js";
import { shapeRouteError } from "../utils/clientError.js";
import { pathMatchesAny } from "../utils/pathMatch.js";
import { isErrorResponse } from "../utils/validation.js";
import {
  isRawBodyContentType,
  isWebResponse,
  parseByteLimit,
  RawBodyTooLargeError,
  readBoundedRequestBody,
} from "../utils/rawBody.js";

// Declare global for runtime detection
declare const Bun: { serve: (options: unknown) => unknown } | undefined;
declare const Deno:
  | { serve: (options: unknown, handler: unknown) => unknown }
  | undefined;

/**
 * Hono-specific server adapter
 * Supports multiple runtimes: Bun, Deno, Node.js
 */

export class HonoServerAdapter extends BaseServerAdapter {
  private app!: Hono;
  private server?: unknown;
  private rateLimitStore = new Map<string, HonoRateLimitEntry>();
  private rateLimitCleanupInterval?: ReturnType<typeof setInterval>;
  // Context shared between middleware and the route handler. Keyed by the request
  // object, never by the request id: the id can be the
  // caller's own X-Request-ID, so two overlapping requests that send the same one
  // would share a context, and the second would run with the first one's
  // identity, headers and body. A WeakMap also frees an entry whose handler
  // never ran.
  private requestContextStore = new WeakMap<Request, ServerContext>();
  // One id per request, for logs and events: the caller's X-Request-ID when sent,
  // otherwise generated once, so every step reports the same id. With no header
  // every step used to invent its own.
  private requestIds = new WeakMap<Request, string>();
  // Populated by initializeFramework's dynamic imports; used by methods that
  // run after initialization (route registration, streaming) and so cannot
  // rely on initializeFramework's own local closure variables.
  private streamSSEFn!: typeof import("hono/streaming").streamSSE;
  private parseFormBody!: typeof import("hono/utils/body").parseBody;
  // The runtime's view of the TCP peer (Node, Bun or Deno); undefined where the
  // runtime offers none, and then requests carry no address.
  private getConnInfoFn?: typeof import("@hono/node-server/conninfo").getConnInfo;
  // The rate limiter counts nothing it cannot attribute, and says so once.
  private warnedNoClientAddress = false;
  // Static directories and reverse proxies registered before the app exists;
  // mounted by initializeFramework once it does.
  private pendingStaticDirectories: ServerStaticDirectoryOptions[] = [];
  private pendingReverseProxies: ServerReverseProxyOptions[] = [];

  constructor(neurolink: NeuroLink, config: ServerAdapterConfig = {}) {
    super(neurolink, config);
  }

  /**
   * Create rate limiter middleware for Hono
   */
  private createRateLimiter(): (
    c: HonoContext,
    next: Next,
  ) => Promise<Response | void> {
    return async (c: HonoContext, next: Next): Promise<Response | void> => {
      // Skip rate limiting for excluded paths
      if (pathMatchesAny(c.req.path, this.config.rateLimit.skipPaths)) {
        return next();
      }

      // Use custom keyGenerator if provided, otherwise default to IP-based key
      let key: string | undefined;
      if (this.config.rateLimit.keyGenerator) {
        // Build minimal context for keyGenerator
        const headers: Record<string, string> = {};
        c.req.raw.headers.forEach((value, name) => {
          headers[name] = value;
        });
        const minCtx = {
          requestId: this.requestIdFor(c),
          method: c.req.method,
          path: c.req.path,
          headers,
          query: this.extractQuery(c),
          params: c.req.param() as Record<string, string>,
          neurolink: this.neurolink,
          toolRegistry: this.toolRegistry,
          externalServerManager: this.externalServerManager,
          timestamp: Date.now(),
          metadata: {},
          remoteAddress: this.remoteAddressFor(c),
        };
        key = this.config.rateLimit.keyGenerator(minCtx as ServerContext);
      } else {
        // The TCP peer, or behind a declared proxy the client it reports. A
        // header alone used to be the key, so one shared "unknown" bucket
        // served every direct client and a rotating X-Forwarded-For escaped
        // the limit; a request with no attributable address is now let
        // through rather than pooled with every other such request.
        key = resolveClientAddress({
          remoteAddress: this.remoteAddressFor(c),
          forwardedFor: c.req.header("x-forwarded-for"),
          trustProxy: this.config.rateLimit.trustProxy,
          trustedProxies: this.config.rateLimit.trustedProxies,
        });
        if (key === undefined) {
          if (!this.warnedNoClientAddress) {
            this.warnedNoClientAddress = true;
            logger.alwaysStderr(
              "[HonoAdapter] The runtime reports no peer address for requests, so the rate limiter cannot count them; configure rateLimit.keyGenerator to limit by another key.",
            );
          }
          return next();
        }
      }
      const now = Date.now();
      const windowMs = this.config.rateLimit.windowMs;
      const maxRequests = this.config.rateLimit.maxRequests;

      let record = this.rateLimitStore.get(key);
      if (!record || now > record.resetAt) {
        record = { count: 0, resetAt: now + windowMs };
        this.rateLimitStore.set(key, record);
      }

      record.count++;

      // Set rate limit headers
      c.header("X-RateLimit-Limit", String(maxRequests));
      c.header(
        "X-RateLimit-Remaining",
        String(Math.max(0, maxRequests - record.count)),
      );
      c.header("X-RateLimit-Reset", String(Math.ceil(record.resetAt / 1000)));

      if (record.count > maxRequests) {
        const retryAfter = Math.ceil((record.resetAt - now) / 1000);
        c.header("Retry-After", String(retryAfter));
        return c.json(
          {
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: this.config.rateLimit.message,
            },
            metadata: {
              timestamp: new Date().toISOString(),
              retryAfter,
            },
          },
          429,
        );
      }

      return next();
    };
  }

  /**
   * Periodically clean up expired rate limit entries
   */
  private cleanupRateLimitStore(): void {
    const now = Date.now();
    for (const [key, entry] of this.rateLimitStore.entries()) {
      if (now > entry.resetAt) {
        this.rateLimitStore.delete(key);
      }
    }
  }

  /**
   * Initialize Hono framework
   * Dynamically imports Hono and its middleware so requiring only another
   * adapter (Express/Fastify/Koa) never pulls Hono's import graph in.
   */
  protected async initializeFramework(): Promise<void> {
    const [
      { Hono },
      { cors },
      { HTTPException },
      { logger: honoLogger },
      { secureHeaders },
      { streamSSE },
      { timeout },
      { parseBody },
    ] = await Promise.all([
      this.importFrameworkDependency<typeof import("hono")>("hono", "hono"),
      this.importFrameworkDependency<typeof import("hono/cors")>(
        "hono/cors",
        "hono",
      ),
      this.importFrameworkDependency<typeof import("hono/http-exception")>(
        "hono/http-exception",
        "hono",
      ),
      this.importFrameworkDependency<typeof import("hono/logger")>(
        "hono/logger",
        "hono",
      ),
      this.importFrameworkDependency<typeof import("hono/secure-headers")>(
        "hono/secure-headers",
        "hono",
      ),
      this.importFrameworkDependency<typeof import("hono/streaming")>(
        "hono/streaming",
        "hono",
      ),
      this.importFrameworkDependency<typeof import("hono/timeout")>(
        "hono/timeout",
        "hono",
      ),
      this.importFrameworkDependency<typeof import("hono/utils/body")>(
        "hono/utils/body",
        "hono",
      ),
    ]);

    this.streamSSEFn = streamSSE;
    this.parseFormBody = parseBody;
    this.getConnInfoFn = await this.loadConnInfo();

    this.app = new Hono();

    // Add secure headers
    this.app.use("*", secureHeaders());

    // Add CORS if enabled
    if (this.config.cors.enabled) {
      this.app.use(
        "*",
        cors({
          // Hono matches a list of origins literally, so `["*"]` (the default)
          // matches nothing and no CORS header is sent; the string "*" is the
          // wildcard. Pass it as such when the list contains it.
          origin: this.config.cors.origins.includes("*")
            ? "*"
            : this.config.cors.origins,
          allowMethods: this.config.cors.methods,
          allowHeaders: this.config.cors.headers,
          credentials: this.config.cors.credentials,
          maxAge: this.config.cors.maxAge,
        }),
      );
    }

    // Add timeout middleware
    this.app.use("*", timeout(this.config.timeout));

    // Add logging if enabled
    if (this.config.logging.enabled) {
      this.app.use("*", honoLogger());
    }

    // Add rate limiting if enabled
    if (this.config.rateLimit.enabled) {
      this.app.use("*", this.createRateLimiter());

      // Schedule periodic cleanup of expired rate limit entries (every minute)
      this.rateLimitCleanupInterval = setInterval(
        () => this.cleanupRateLimitStore(),
        60000,
      );
    }

    // Reverse proxies before static directories, so their prefixes never
    // reach the SPA fallback. Both mount before the routes are replayed, which
    // is harmless: the static handler steps aside for the API's own prefixes
    // before touching the file system.
    const pendingProxies = this.pendingReverseProxies;
    this.pendingReverseProxies = [];
    for (const options of pendingProxies) {
      this.mountReverseProxy(options);
    }

    const pendingStatic = this.pendingStaticDirectories;
    this.pendingStaticDirectories = [];
    for (const options of pendingStatic) {
      await this.mountStaticDirectory(options);
    }

    // Global error handler
    this.app.onError((error, c) => {
      const requestId = this.requestIdFor(c);

      this.logRequestError("HonoAdapter", requestId, error);

      this.emitRequestError({
        requestId,
        error,
        timestamp: new Date(),
      });

      if (error instanceof ServerAdapterError) {
        return c.json(
          {
            error: { code: error.code, message: error.message },
            metadata: {
              requestId,
              timestamp: new Date().toISOString(),
            },
          },
          error.getHttpStatus() as ContentfulStatusCode,
        );
      }

      if (error instanceof HTTPException) {
        return c.json(
          {
            error: {
              code: `HTTP_${error.status}`,
              message: error.message,
            },
            metadata: {
              requestId,
              timestamp: new Date().toISOString(),
            },
          },
          error.status,
        );
      }

      return c.json(
        {
          error: {
            code: "INTERNAL_ERROR",
            message: "An internal error occurred",
          },
          metadata: {
            requestId,
            timestamp: new Date().toISOString(),
          },
        },
        500,
      );
    });

    // 404 handler
    this.app.notFound((c) => {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: `Route ${c.req.method} ${c.req.path} not found`,
          },
        },
        404,
      );
    });
  }

  /**
   * Register route with Hono
   */
  protected registerFrameworkRoute(route: RouteDefinition): void {
    const method = route.method.toLowerCase() as
      | "get"
      | "post"
      | "put"
      | "delete"
      | "patch"
      | "options";

    this.app[method](route.path, async (c: HonoContext) => {
      const requestId = this.requestIdFor(c);
      // Not derived from the request id, which a caller may repeat: two
      // overlapping requests would then share one record and the first to
      // finish would untrack the other.
      const connectionId = `conn-${this.generateRequestId()}`;
      const startTime = Date.now();

      // Track connection for graceful shutdown
      this.trackConnection(connectionId, undefined, requestId);

      let abort: ReturnType<typeof this.attachRequestAbort> | undefined;
      try {
        // Extract path parameters
        const params = c.req.param() as Record<string, string>;

        // Reuse existing context from middleware if available, otherwise create new one
        const existingCtx = this.requestContextStore.get(c.req.raw);
        // Middleware ran before the router matched this route, so the shared
        // context carries no path parameters yet.
        if (existingCtx) {
          existingCtx.params = params;
          // The one request the handler already got the middleware's context
          // for before this adapter carried it on every request: the caller
          // sent its own X-Request-ID, which the old store was keyed by. That
          // context stays unmarked, so the agent routes keep trusting its
          // ctx.user there. A context found for any other request exists only
          // because the server carries middleware state, is new to the
          // handler, and is marked.
          if (!c.req.header("X-Request-ID")) {
            markContextCarried(existingCtx);
          }
        }
        let ctx = existingCtx;
        if (!ctx) {
          const created = await this.createRequestContext(c, requestId, params);
          if (isWebResponse(created)) {
            return created;
          }
          ctx = created;
        }

        // The handler learns of a client that went away through the request's
        // own signal, and of the request timeout through the same controller
        // (Hono's timeout middleware answers 504; this stops the work).
        abort = this.attachRequestAbort(ctx, {
          onClientClose: (listener) =>
            c.req.raw.signal.addEventListener("abort", listener, {
              once: true,
            }),
          applyTimeout: !route.streaming?.enabled,
        });

        // Emit request event
        this.emit("request", {
          requestId,
          method: ctx.method,
          path: ctx.path,
          timestamp: new Date(),
          ...(typeof ctx.user?.id === "string" ? { userId: ctx.user.id } : {}),
          ...(typeof ctx.user?.email === "string"
            ? { userEmail: ctx.user.email }
            : {}),
        } satisfies ServerAdapterEvents["request"]);

        // Handle streaming if configured
        if (route.streaming?.enabled) {
          return await this.handleStreamingResponse(c, ctx, route);
        }

        // Execute handler
        const result = await route.handler(ctx);
        const duration = Date.now() - startTime;

        // A route that answers in its own wire format returns a web Response.
        if (isWebResponse(result)) {
          this.emit("response", {
            requestId,
            statusCode: result.status,
            duration,
            timestamp: new Date(),
          } satisfies ServerAdapterEvents["response"]);
          for (const [key, value] of Object.entries(
            ctx.responseHeaders ?? {},
          )) {
            if (!result.headers.has(key)) {
              result.headers.set(key, value);
            }
          }
          return result;
        }

        // Check if result is an error response
        if (isErrorResponse(result)) {
          const statusCode = result.httpStatus ?? 500;

          // Emit response event with error status
          this.emit("response", {
            requestId,
            statusCode,
            duration,
            timestamp: new Date(),
          } satisfies ServerAdapterEvents["response"]);

          // Apply response headers from middleware
          if (ctx.responseHeaders) {
            for (const [key, value] of Object.entries(ctx.responseHeaders)) {
              c.header(key, value);
            }
          }

          // Return error response with proper status code
          // Cast to ContentfulStatusCode since we know error codes are valid HTTP status codes
          return c.json(
            {
              error: result.error,
              metadata: {
                ...result.metadata,
                requestId,
                timestamp: new Date().toISOString(),
                duration,
              },
            },
            statusCode as 400 | 401 | 403 | 404 | 429 | 500 | 503,
          );
        }

        // Emit response event
        this.emit("response", {
          requestId,
          statusCode: 200,
          duration,
          timestamp: new Date(),
        } satisfies ServerAdapterEvents["response"]);

        // Apply response headers from middleware
        if (ctx.responseHeaders) {
          for (const [key, value] of Object.entries(ctx.responseHeaders)) {
            c.header(key, value);
          }
        }

        // Return formatted response
        return c.json({
          data: result,
          metadata: {
            requestId,
            timestamp: new Date().toISOString(),
            duration,
          },
        });
      } catch (error) {
        // The exception's text stays in the log under this request id; the
        // client gets a fixed message for its category. It used to get the
        // text itself, environment variable names and upstream bodies included.
        const shaped = shapeRouteError("HonoAdapter", requestId, error);
        this.emit("response", {
          requestId,
          statusCode: shaped.status,
          duration: Date.now() - startTime,
          timestamp: new Date(),
        } satisfies ServerAdapterEvents["response"]);
        return c.json(
          {
            error: { code: shaped.code, message: shaped.message },
            metadata: { requestId, timestamp: new Date().toISOString() },
          },
          shaped.status as ContentfulStatusCode,
        );
      } finally {
        abort?.release();
        // Untrack connection when request completes
        this.untrackConnection(connectionId);
        // Clean up context store to prevent memory leaks
        this.requestContextStore.delete(c.req.raw);
      }
    });
  }

  /**
   * Handle streaming response using SSE
   */
  private async handleStreamingResponse(
    c: HonoContext,
    ctx: ServerContext,
    route: RouteDefinition,
  ): Promise<Response> {
    // Apply middleware response headers to streaming response before starting the stream
    if (ctx.responseHeaders) {
      for (const [key, value] of Object.entries(ctx.responseHeaders)) {
        c.header(key, value);
      }
    }

    return this.streamSSEFn(c, async (stream) => {
      try {
        // Get streaming result from handler
        const result = await route.handler(ctx);

        // If result is an async iterable, stream it
        if (
          result &&
          typeof result === "object" &&
          Symbol.asyncIterator in result
        ) {
          for await (const chunk of result as AsyncIterable<unknown>) {
            // Transform raw provider chunks into StreamEvent format
            // The client SDK expects { type, content, timestamp, ... } objects
            const streamEvent = this.toStreamEvent(chunk);
            await stream.writeSSE({
              data: JSON.stringify(streamEvent),
            });
          }
        } else if (result && isErrorResponse(result)) {
          // Error result, send as error event
          const errorResult = result as {
            error?: { message?: string; code?: string };
            httpStatus?: number;
          };
          const statusCode = errorResult.httpStatus ?? 500;
          await stream.writeSSE({
            data: JSON.stringify({
              type: "error",
              error: {
                code: errorResult.error?.code ?? "STREAM_ERROR",
                message: errorResult.error?.message ?? "Stream error",
                status: statusCode,
              },
              timestamp: Date.now(),
            }),
          });
        } else {
          // Single result, normalize into a StreamEvent so the client can
          // match on the `type` field via handleEvent()
          const streamEvent = this.toStreamEvent(result);
          await stream.writeSSE({
            data: JSON.stringify(streamEvent),
          });
        }

        // Send [DONE] signal that the client SDK expects
        await stream.writeSSE({
          data: "[DONE]",
        });
      } catch (error) {
        const shaped = shapeRouteError("HonoAdapter", ctx.requestId, error);
        await stream.writeSSE({
          data: JSON.stringify({
            type: "error",
            error: {
              code: shaped.code,
              message: shaped.message,
              status: shaped.status,
            },
            timestamp: Date.now(),
          }),
        });
        // Still send [DONE] after error so the client terminates cleanly
        await stream.writeSSE({
          data: "[DONE]",
        });
      }
    });
  }

  /**
   * Transform a raw provider chunk into a StreamEvent
   * Provider chunks are typically { content: string } objects;
   * the client SDK expects { type: "text", content: string, timestamp: number }
   */
  private toStreamEvent(chunk: unknown): Record<string, unknown> {
    // Already a StreamEvent (has a type field)
    if (
      chunk &&
      typeof chunk === "object" &&
      "type" in chunk &&
      typeof (chunk as Record<string, unknown>).type === "string"
    ) {
      return {
        ...(chunk as Record<string, unknown>),
        timestamp: (chunk as Record<string, unknown>).timestamp ?? Date.now(),
      };
    }

    // Raw text chunk from provider: { content: string }
    if (chunk && typeof chunk === "object" && "content" in chunk) {
      return {
        type: "text",
        content: String((chunk as Record<string, unknown>).content),
        timestamp: Date.now(),
      };
    }

    // String chunk
    if (typeof chunk === "string") {
      return {
        type: "text",
        content: chunk,
        timestamp: Date.now(),
      };
    }

    // Unknown shape — wrap as metadata event (StreamEventType has no "data" variant)
    return {
      type: "metadata",
      metadata: chunk,
      timestamp: Date.now(),
    };
  }

  /**
   * Register middleware with Hono
   */
  protected registerFrameworkMiddleware(
    middleware: MiddlewareDefinition,
  ): void {
    const paths = middleware.paths || ["*"];

    for (const path of paths) {
      this.app.use(path, async (c, next) => {
        // Skip excluded paths
        if (pathMatchesAny(c.req.path, middleware.excludePaths)) {
          return next();
        }

        // Extract path parameters
        const params = c.req.param() as Record<string, string>;

        // Get or generate request ID for context lookup
        const requestId = this.requestIdFor(c);

        // Reuse existing context from previous middleware if available
        let ctx = this.requestContextStore.get(c.req.raw);
        if (!ctx) {
          // Create new context for the first middleware
          const created = await this.createRequestContext(c, requestId, params);
          if (isWebResponse(created)) {
            return created;
          }
          ctx = created;
          // Share the context between the middleware steps and the route
          // handler when the server carries middleware state, or when the
          // caller sent its own X-Request-ID: the one case the old store, keyed
          // by that header, ever found a context again. Otherwise every step
          // and the handler build their own, and storing this one would only
          // leave it behind.
          if (this.carriesMiddlewareState() || c.req.header("X-Request-ID")) {
            this.requestContextStore.set(c.req.raw, ctx);
          }
        }

        // Execute middleware
        return middleware.handler(ctx, next);
      });
    }
  }

  /**
   * The id of this request: the caller's `X-Request-ID` when sent, otherwise
   * one generated on first use, and the same one on every later use.
   */
  private requestIdFor(c: HonoContext): string {
    const known = this.requestIds.get(c.req.raw);
    if (known) {
      return known;
    }
    const id = c.req.header("X-Request-ID") || this.generateRequestId();
    this.requestIds.set(c.req.raw, id);
    return id;
  }

  /**
   * Start the Hono server
   */
  public async start(): Promise<void> {
    // Validate lifecycle state
    this.validateLifecycleState("start", ["initialized", "stopped"]);

    if (this.isRunning) {
      throw new AlreadyRunningError(this.config.port, this.config.host);
    }

    this.lifecycleState = "starting";
    const { port, host } = this.config;

    try {
      // Check if running in Bun environment
      if (typeof Bun !== "undefined") {
        this.server = Bun.serve({
          port,
          hostname: host,
          fetch: this.app.fetch,
        });
      } else if (typeof Deno !== "undefined") {
        // Deno runtime
        this.server = Deno.serve(
          {
            port,
            hostname: host,
          },
          this.app.fetch,
        );
      } else {
        // Fallback to Node.js http module via @hono/node-server
        const { serve } = await import("@hono/node-server");
        this.server = serve({
          fetch: this.app.fetch,
          port,
          hostname: host,
        });
      }

      this.isRunning = true;
      this.startTime = new Date();
      this.lifecycleState = "running";

      logger.info(`[HonoAdapter] Server started on ${host}:${port}`);
      this.warnIfSensitiveRoutesUnauthenticated();

      this.emit("started", {
        port,
        host,
        timestamp: this.startTime,
      } satisfies ServerAdapterEvents["started"]);
    } catch (error) {
      this.lifecycleState = "error";
      throw error;
    }
  }

  /**
   * Stop the Hono server with graceful shutdown
   */
  public async stop(): Promise<void> {
    if (!this.isRunning) {
      return; // Already stopped, return gracefully (idempotent)
    }

    const uptime = this.startTime ? Date.now() - this.startTime.getTime() : 0;

    try {
      // Use graceful shutdown from base class
      await this.gracefulShutdown();

      // Clean up rate limit cleanup interval
      if (this.rateLimitCleanupInterval) {
        clearInterval(this.rateLimitCleanupInterval);
        this.rateLimitCleanupInterval = undefined;
      }

      logger.info("[HonoAdapter] Server stopped", { uptime });

      this.emit("stopped", {
        uptime,
        timestamp: new Date(),
      } satisfies ServerAdapterEvents["stopped"]);

      // Reset state for restart capability
      this.resetServerState();
      this.server = undefined;
      this.rateLimitStore.clear();
    } catch (error) {
      const wrappedError = wrapError(error);
      throw new ServerStopError(wrappedError.message, wrappedError);
    }
  }

  // ============================================
  // Lifecycle Methods (Framework-Specific)
  // ============================================

  /**
   * Stop accepting new connections
   */
  protected async stopAcceptingConnections(): Promise<void> {
    // For Hono, this is handled by the underlying server
    logger.debug("[HonoAdapter] Stopping acceptance of new connections");
  }

  /**
   * Close the underlying server
   */
  protected async closeServer(): Promise<void> {
    if (!this.server) {
      return;
    }

    // Handle different server types (Bun, Deno, Node.js)
    const serverObj = this.server as {
      stop?: () => void;
      shutdown?: () => Promise<void>;
      close?: (callback?: (err?: Error) => void) => void;
      closeAllConnections?: () => void;
    };

    if (typeof serverObj.stop === "function") {
      // Bun server
      serverObj.stop();
    } else if (typeof serverObj.shutdown === "function") {
      // Deno server
      await serverObj.shutdown();
    } else if (typeof serverObj.close === "function") {
      // Node.js http server
      await new Promise<void>((resolve, reject) => {
        serverObj.close?.((err?: Error) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    }
  }

  /**
   * Force close all active connections
   */
  protected async forceCloseConnections(): Promise<void> {
    logger.info("[HonoAdapter] Force closing connections", {
      count: this.activeConnections.size,
    });

    if (this.server) {
      const serverObj = this.server as {
        closeAllConnections?: () => void;
      };

      if (typeof serverObj.closeAllConnections === "function") {
        serverObj.closeAllConnections();
      }
    }

    this.activeConnections.clear();
  }

  /**
   * Get the Hono app instance
   */
  public getFrameworkInstance(): unknown {
    return this.app;
  }

  public override getNativeServer(): unknown {
    // @hono/node-server's serve() returns the http.Server; Bun/Deno do not.
    return this.server;
  }

  /** Forward `options.prefix` to `options.target`; queued until `initialize()` like static mounts. */
  public override registerReverseProxy(
    options: ServerReverseProxyOptions,
  ): void {
    if (!this.app) {
      this.pendingReverseProxies.push(options);
      return;
    }
    this.mountReverseProxy(options);
  }

  /**
   * The proxy: authorise from the request headers, then forward method, path,
   * query, headers and body unchanged (minus hop-by-hop headers and the
   * listed cookies) and stream the answer back. Redirects are passed through,
   * not followed. A browser page request without a session is sent to the
   * login page; anything else unauthorised is a JSON 401/403.
   */
  private mountReverseProxy(options: ServerReverseProxyOptions): void {
    const prefix = "/" + options.prefix.split("/").filter(Boolean).join("/");
    const target = options.target.replace(/\/+$/, "");
    const strip = new Set(
      (options.stripCookies ?? []).map((n) => n.toLowerCase()),
    );
    const authorizationSchemes = options.forwardAuthorizationSchemes
      ? new Set(options.forwardAuthorizationSchemes.map((n) => n.toLowerCase()))
      : undefined;
    const hopByHop = new Set([
      "connection",
      "keep-alive",
      "proxy-authenticate",
      "proxy-authorization",
      "te",
      "trailer",
      "transfer-encoding",
      "upgrade",
      "host",
      "content-length",
    ]);
    const handler = async (c: HonoContext): Promise<Response> => {
      const headers: Record<string, string | undefined> = {};
      c.req.raw.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const verdict = await options
        .authorize(headers, { method: c.req.method })
        .catch(() => "forbidden" as const);
      if (verdict !== "allow") {
        const wantsPage =
          c.req.method === "GET" &&
          (headers.accept ?? "").includes("text/html");
        if (verdict === "login" && wantsPage) {
          const back = encodeURIComponent(
            c.req.path + (new URL(c.req.url).search || ""),
          );
          return c.redirect(`${options.loginPath}?return_to=${back}`, 302);
        }
        return c.json(
          verdict === "login"
            ? {
                error: {
                  code: "UNAUTHENTICATED",
                  message: "Sign in to the dashboard first.",
                },
              }
            : { error: { code: "FORBIDDEN", message: "Operators only." } },
          verdict === "login" ? 401 : 403,
        );
      }
      const url = new URL(c.req.url);
      const path = options.keepPrefix
        ? url.pathname
        : url.pathname.slice(prefix.length) || "/";
      const forward = new Headers();
      c.req.raw.headers.forEach((value, key) => {
        const name = key.toLowerCase();
        if (hopByHop.has(name)) {
          return;
        }
        if (
          name === "authorization" &&
          authorizationSchemes &&
          !authorizationSchemes.has(value.trim().split(/\s+/)[0].toLowerCase())
        ) {
          return;
        }
        if (name === "cookie" && strip.size > 0) {
          const kept = value
            .split(";")
            .map((part) => part.trim())
            .filter(
              (part) =>
                part && !strip.has(part.split("=")[0].trim().toLowerCase()),
            );
          if (kept.length > 0) {
            forward.set("cookie", kept.join("; "));
          }
          return;
        }
        forward.set(key, value);
      });
      const hasBody = c.req.method !== "GET" && c.req.method !== "HEAD";
      try {
        const upstream = await fetch(`${target}${path}${url.search}`, {
          method: c.req.method,
          headers: forward,
          ...(hasBody ? { body: await c.req.raw.arrayBuffer() } : {}),
          redirect: "manual",
        });
        const back = new Headers();
        upstream.headers.forEach((value, key) => {
          const name = key.toLowerCase();
          if (!hopByHop.has(name) && name !== "content-encoding") {
            back.append(key, value);
          }
        });
        return new Response(upstream.body, {
          status: upstream.status,
          headers: back,
        });
      } catch (error) {
        logger.warn("[HonoAdapter] Reverse proxy target unreachable", {
          prefix,
          error: error instanceof Error ? error.message : String(error),
        });
        return c.json(
          {
            error: {
              code: "UPSTREAM_UNAVAILABLE",
              message: `${prefix} is not reachable right now.`,
            },
          },
          502,
        );
      }
    };
    this.app.all(prefix, handler);
    this.app.all(`${prefix}/*`, handler);
    logger.debug("[HonoAdapter] Reverse proxy mounted", { prefix });
  }

  /**
   * Serve `options.dir` at `options.prefix`. Before `initialize()` the mount
   * is queued; after it, it is added to the running app, which Hono allows.
   */
  public override registerStaticDirectory(
    options: ServerStaticDirectoryOptions,
  ): void {
    if (!this.app) {
      this.pendingStaticDirectories.push(options);
      return;
    }
    void this.mountStaticDirectory(options).catch((error: unknown) => {
      logger.error("[HonoAdapter] Could not mount static directory", {
        dir: options.dir,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * The static handler: a file under `dir` when there is one, else the SPA
   * fallback for a `GET` whose last segment has no extension, else `next()`
   * so an unknown API path stays the framework's JSON 404. `GET` and `HEAD`
   * only; paths under `excludePrefixes` are never looked up on disk.
   */
  private async mountStaticDirectory(
    options: ServerStaticDirectoryOptions,
  ): Promise<void> {
    const { serveStatic } = await this.importFrameworkDependency<
      typeof import("@hono/node-server/serve-static")
    >("@hono/node-server/serve-static", "hono");
    const dir = resolvePath(options.dir);
    if (!existsSync(dir)) {
      logger.warn(
        "[HonoAdapter] Static directory does not exist; not mounted",
        {
          dir,
        },
      );
      return;
    }
    const prefix = "/" + options.prefix.split("/").filter(Boolean).join("/");
    const exclude = options.excludePrefixes ?? [];
    const immutableRoot = options.immutablePathPrefix
      ? resolvePath(dir, options.immutablePathPrefix)
      : undefined;
    const fallbackFile = options.fallback
      ? resolvePath(dir, options.fallback)
      : undefined;
    const cacheHeaders = (filePath: string, c: HonoContext): void => {
      const absolute = resolvePath(filePath);
      if (
        immutableRoot &&
        (absolute === immutableRoot ||
          absolute.startsWith(immutableRoot + pathSeparator))
      ) {
        c.header("Cache-Control", "public, max-age=31536000, immutable");
      } else if (fallbackFile && absolute === fallbackFile) {
        c.header("Cache-Control", "no-cache");
      }
    };
    const files = serveStatic({
      root: dir,
      onFound: cacheHeaders,
      ...(prefix === "/"
        ? {}
        : {
            rewriteRequestPath: (path: string) =>
              path.slice(prefix.length) || "/",
          }),
    });
    const fallback = options.fallback
      ? serveStatic({
          root: dir,
          path: options.fallback,
          onFound: cacheHeaders,
        })
      : undefined;
    const hasExtension = (path: string): boolean => {
      const last = path.slice(path.lastIndexOf("/") + 1);
      return last.includes(".");
    };

    this.app.use(prefix === "/" ? "/*" : `${prefix}/*`, async (c, next) => {
      const method = c.req.method;
      if (
        (method !== "GET" && method !== "HEAD") ||
        pathMatchesAny(c.req.path, exclude)
      ) {
        return next();
      }
      let missing = false;
      const served = await files(c, async () => {
        missing = true;
      });
      if (!missing) {
        return served;
      }
      if (fallback && !hasExtension(c.req.path)) {
        return fallback(c, next);
      }
      // A missing asset must not be cached anywhere: a CDN in front may cache a 404 for a static
      // file and keep answering 404 after the file is deployed.
      c.header("Cache-Control", "no-store");
      return next();
    });
    logger.debug("[HonoAdapter] Static directory mounted", {
      prefix,
      dir,
      fallback: options.fallback,
    });
  }

  // ============================================
  // Helper Methods
  // ============================================

  private extractHeaders(c: HonoContext): Record<string, string> {
    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return headers;
  }

  /**
   * The runtime's connection-info helper: `@hono/node-server`'s on Node, the
   * Bun or Deno adapter's there. Absent on a runtime that offers none.
   */
  private async loadConnInfo(): Promise<
    typeof import("@hono/node-server/conninfo").getConnInfo | undefined
  > {
    try {
      if (typeof Bun !== "undefined") {
        const bun = await import("hono/bun");
        return bun.getConnInfo;
      }
      if (typeof Deno !== "undefined") {
        const deno = await import("hono/deno");
        return deno.getConnInfo;
      }
      const node = await import("@hono/node-server/conninfo");
      return node.getConnInfo;
    } catch (error) {
      logger.debug("[HonoAdapter] No connection-info helper for this runtime", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /** The TCP peer of this request, when the runtime reports one. */
  private remoteAddressFor(c: HonoContext): string | undefined {
    if (!this.getConnInfoFn) {
      return undefined;
    }
    try {
      const address = this.getConnInfoFn(c).remote.address;
      return typeof address === "string" && address.length > 0
        ? address
        : undefined;
    } catch {
      return undefined;
    }
  }

  private extractQuery(c: HonoContext): Record<string, string> {
    const query: Record<string, string> = {};
    const url = new URL(c.req.url);
    url.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    return query;
  }

  /**
   * A request's context, or the 413 that answers a JSON or form body over its
   * limit. That answer is built here, before the context exists, so no
   * middleware (an auth check included) and no route runs for the request.
   * An upload over the limit still reaches its route as the error itself,
   * which answers in its own wire format.
   */
  private async createRequestContext(
    c: HonoContext,
    requestId: string,
    params: Record<string, string>,
  ): Promise<ServerContext | Response> {
    const body = await this.extractBody(c);
    if (
      body instanceof RawBodyTooLargeError &&
      !isRawBodyContentType(c.req.header("Content-Type"))
    ) {
      logger.warn("[HonoAdapter] Request rejected", {
        requestId,
        code: "PAYLOAD_TOO_LARGE",
        error: body.message,
      });
      this.emitRequestError({
        requestId,
        error: body,
        timestamp: new Date(),
      });
      return c.json(
        {
          error: { code: "PAYLOAD_TOO_LARGE", message: body.message },
          metadata: { requestId, timestamp: new Date().toISOString() },
        },
        413,
      );
    }
    return this.createContext({
      requestId,
      method: c.req.method,
      path: c.req.path,
      headers: this.extractHeaders(c),
      query: this.extractQuery(c),
      params,
      body,
      remoteAddress: this.remoteAddressFor(c),
    });
  }

  private async extractBody(c: HonoContext): Promise<unknown> {
    if (!this.config.bodyParser.enabled) {
      return undefined;
    }

    const contentType = c.req.header("Content-Type") || "";

    // A compressed body (OTLP exporters gzip theirs) reaches the route as
    // bytes whatever its type: parsing it here would read gzip as text.
    const encoding = (c.req.header("Content-Encoding") || "")
      .trim()
      .toLowerCase();
    if (encoding !== "" && encoding !== "identity") {
      return readBoundedRequestBody(
        c.req.raw,
        parseByteLimit(this.config.bodyParser.rawMaxSize),
      );
    }

    // JSON and url-encoded forms are read through the same bounded read as
    // uploads, with the limits the other adapters apply: `jsonLimit` for JSON,
    // `maxSize` for forms. The bytes are then parsed the way Hono parses a
    // body it has already buffered. A body that cannot be read or parsed is
    // `undefined`, as it was when Hono did the reading.
    const isJson = contentType.includes("application/json");
    if (isJson || contentType.includes("application/x-www-form-urlencoded")) {
      try {
        const bytes = await readBoundedRequestBody(
          c.req.raw,
          parseByteLimit(
            isJson
              ? this.config.bodyParser.jsonLimit
              : this.config.bodyParser.maxSize,
          ),
        );
        if (bytes instanceof RawBodyTooLargeError) {
          return bytes;
        }
        return isJson
          ? JSON.parse(new TextDecoder().decode(bytes))
          : await this.parseFormBody(
              new Request(c.req.url, {
                method: "POST",
                headers: { "Content-Type": contentType },
                body: new Uint8Array(bytes),
              }),
            );
      } catch {
        return undefined;
      }
    }

    // Uploads (multipart, octet-stream, audio/*) reach the route as bytes.
    // Over the size limit the body is the error itself rather than a throw:
    // a throw from the middleware path would land in onError, which answers
    // 500. The route answers 413 (or a validation error) from it.
    if (isRawBodyContentType(contentType)) {
      return readBoundedRequestBody(
        c.req.raw,
        parseByteLimit(this.config.bodyParser.rawMaxSize),
      );
    }

    return undefined;
  }
}
