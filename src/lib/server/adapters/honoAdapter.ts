/**
 * Hono Server Adapter
 * Primary server adapter implementation using Hono framework
 * Hono is chosen for its performance, TypeScript-first design, and edge compatibility
 */

import type { Context as HonoContext, Hono, Next } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { NeuroLink } from "../../neurolink.js";
import { logger } from "../../utils/logger.js";
import {
  AlreadyRunningError,
  ServerAdapterError,
  ServerStopError,
  wrapError,
  ServerTimeoutError,
} from "../errors.js";
import { BaseServerAdapter } from "../abstract/baseServerAdapter.js";
import type {
  MiddlewareDefinition,
  RouteDefinition,
  ServerAdapterConfig,
  ServerAdapterEvents,
  ServerContext,
  HonoRateLimitEntry,
} from "../../types/index.js";
import { markContextCarried } from "../utils/carriedContextMark.js";
import { resolveClientAddress } from "../utils/clientAddress.js";
import {
  saysUnshared,
  saysVaried,
  UNSHARED_REPLY,
  VARIED_REPLY,
} from "../utils/authenticatedRequest.js";
import { toMiddlewareReply } from "../utils/middlewareReply.js";
import { shapeRouteError } from "../utils/clientError.js";
import { pathIsCovered, pathIsExempt } from "../utils/pathMatch.js";
import { isErrorResponse } from "../utils/validation.js";
import { discardLateResult, toWireResponse } from "../utils/wireResponse.js";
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

/** A parameter as Hono reads it: any name, a constraint, optional or not. */
const HONO_PARAMETER = /^:[^{}]+(?:\{.+\})?\??$/;

/**
 * `true` when a `paths` entry uses Hono pattern syntax (`:param`, `{regex}`,
 * inner `*`). A literal `:` or `{` in a path also counts, so such an entry is
 * matched by Hono exactly, not as a prefix.
 */
function isHonoPattern(path: string): boolean {
  if (path === "*") {
    return false;
  }
  return /[:{]/.test(path) || path.replace(/\/\*$/, "").includes("*");
}

/**
 * Hono-specific server adapter
 * Supports multiple runtimes: Bun, Deno, Node.js
 */

export class HonoServerAdapter extends BaseServerAdapter {
  protected override readonly ignoresPathCase = false;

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
  /** Requests whose middleware said the reply is not to be shared. */
  private readonly unsharedReplies = new WeakSet<HonoContext>();
  /** Requests whose middleware said the reply depends on a request header. */
  private readonly variedReplies = new WeakSet<HonoContext>();
  // Populated by initializeFramework's dynamic imports; used by methods that
  // run after initialization (route registration, streaming) and so cannot
  // rely on initializeFramework's own local closure variables.
  private streamSSEFn!: typeof import("hono/streaming").streamSSE;
  /** Requests the timeout middleware has already answered 504. */
  private readonly timedOutRequests = new WeakSet<HonoContext>();
  /** Takes a request out from under the timeout. */
  private readonly stopTimers = new WeakMap<HonoContext, () => void>();
  /** What stops the handler of a request that is not a stream. */
  private readonly runningHandlers = new WeakMap<HonoContext, () => void>();
  private parseFormBody!: typeof import("hono/utils/body").parseBody;
  // The runtime's view of the TCP peer (Node, Bun or Deno); undefined where the
  // runtime offers none, and then requests carry no address.
  private getConnInfoFn?: typeof import("@hono/node-server/conninfo").getConnInfo;
  // The rate limiter counts nothing it cannot attribute, and says so once.
  private warnedNoClientAddress = false;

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
      if (this.isRateLimitExempt(c.req.method, c.req.path)) {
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

    // Add timeout middleware. Not Hono's `timeout`: the handler of a framed
    // stream answers only once its upstream has, so it stops this timer.
    this.app.use("*", async (c, next) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // By the context: `bodyLimit` and the like replace `c.req.raw`.
          this.timedOutRequests.add(c);
          reject(new HTTPException(504, { message: "Gateway Timeout" }));
          this.runningHandlers.get(c)?.();
        }, this.config.timeout);
      });
      this.stopTimers.set(c, () => clearTimeout(timer));
      try {
        await Promise.race([next(), expired]);
      } finally {
        clearTimeout(timer);
      }
    });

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

    const handle = async (c: HonoContext) => {
      const requestId = this.requestIdFor(c);
      // Not derived from the request id, which a caller may repeat: two
      // overlapping requests would then share one record and the first to
      // finish would untrack the other.
      const connectionId = `conn-${this.generateRequestId()}`;
      const startTime = Date.now();

      // Track connection for graceful shutdown
      this.trackConnection(connectionId, undefined, requestId);

      let abort: ReturnType<typeof this.attachRequestAbort> | undefined;
      // One per request: what the handler does after a 504 is not recorded.
      let responded = false;
      const respond = (statusCode: number) => {
        if (responded) {
          return;
        }
        responded = true;
        this.emit("response", {
          requestId,
          statusCode: this.timedOutRequests.has(c) ? 504 : statusCode,
          duration: Date.now() - startTime,
          timestamp: new Date(),
        } satisfies ServerAdapterEvents["response"]);
      };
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
        if (this.unsharedReplies.has(c)) {
          ctx.metadata[UNSHARED_REPLY] = true;
        }
        if (this.variedReplies.has(c)) {
          ctx.metadata[VARIED_REPLY] = true;
        }

        // The handler learns of a client that went away through the request's
        // own signal, and of the request timeout through the same controller
        // (the timeout middleware answers 504; this stops the work).
        abort = this.attachRequestAbort(ctx, {
          onClientClose: (listener) => {
            // Already aborted if the client left while middleware ran.
            const { signal } = c.req.raw;
            if (signal.aborted) {
              listener();
            } else {
              signal.addEventListener("abort", listener, { once: true });
            }
          },
          applyTimeout: !route.streaming?.enabled,
        });

        // The request timeout can answer while the handler runs, ahead of the
        // handler's own deadline.
        if (!route.streaming?.enabled) {
          const { controller } = abort;
          this.runningHandlers.set(c, () => {
            controller.abort(
              new ServerTimeoutError(
                this.config.timeout,
                `${c.req.method} ${c.req.path}`,
                requestId,
              ),
            );
            try {
              respond(504);
            } catch (error) {
              // In a timer, what a listener throws would end the process.
              logger.warn("[HonoAdapter] A response listener failed", {
                requestId,
                error: error instanceof Error ? error.name : "unknown",
              });
            }
          });
        }

        // Emit request event
        this.emit("request", {
          requestId,
          method: ctx.method,
          path: ctx.path,
          timestamp: new Date(),
        } satisfies ServerAdapterEvents["request"]);

        // The timeout does not stop the chain, so middleware that outlasted it
        // still arrives here, and the 504 has been sent.
        const answered504 = () => {
          respond(504);
          return c.body(null, 504);
        };
        if (this.timedOutRequests.has(c)) {
          return answered504();
        }

        if (route.streaming?.handlerFramed) {
          if (route.streaming.enabled) {
            this.stopTimers.get(c)?.();
          }
          const answer = await route.handler(ctx);
          if (this.timedOutRequests.has(c)) {
            discardLateResult(answer);
            return answered504();
          }
          const reply = toWireResponse(answer, ctx.responseHeaders);
          respond(reply.status);
          // A bare Response would drop what middleware set with `c.header`.
          return c.newResponse(reply.body, reply);
        }

        // Handle streaming if configured
        if (route.streaming?.enabled) {
          return await this.handleStreamingResponse(c, ctx, route);
        }

        // Execute handler
        const result = await route.handler(ctx);
        if (this.timedOutRequests.has(c)) {
          discardLateResult(result);
          return answered504();
        }
        const duration = Date.now() - startTime;

        // A route that answers in its own wire format returns a web Response.
        if (isWebResponse(result)) {
          respond(result.status);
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
          respond(statusCode);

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
        respond(200);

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
        respond(shaped.status);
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
    };
    this.app[method](route.path, handle);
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
              requestId: ctx.requestId,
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
            requestId: ctx.requestId,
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
    // Plain prefixes match at segment boundaries, as in the other adapters;
    // Hono patterns ("/users/:id") go to `app.use()` unchanged.
    const paths = middleware.paths ?? ["*"];
    const patterns = paths.filter(isHonoPattern);

    // A dispatch that matches more than one entry runs the middleware once.
    const handled = new WeakSet<HonoContext>();

    const run = async (c: HonoContext, next: Next) => {
      if (handled.has(c)) {
        return next();
      }

      // Skip excluded paths
      if (pathIsExempt(c.req.path, middleware.excludePaths)) {
        return next();
      }
      handled.add(c);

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
      } else {
        // Those of this match, not of an earlier middleware's.
        ctx.params = params;
      }

      // Execute middleware
      let passedOn = false;
      const value = await middleware.handler(ctx, () => {
        passedOn = true;
        // The route handler may build its own context, without these headers.
        if (saysUnshared(ctx.responseHeaders)) {
          this.unsharedReplies.add(c);
        }
        if (saysVaried(ctx.responseHeaders)) {
          this.variedReplies.add(c);
        }
        return next();
      });
      if (passedOn || value === undefined || value === null) {
        return value;
      }
      const reply = toMiddlewareReply(value, ctx);
      // A bare Response would drop what earlier middleware set with `c.header`.
      return c.newResponse(reply.body, reply);
    };

    // Patterns go first so a match keeps its route parameters. An empty
    // `paths` registers nothing.
    for (const pattern of patterns) {
      this.app.use(pattern, run);
    }
    // Patterns too; `run` acts once per request.
    if (paths.length > 0) {
      this.app.use("*", (c, next) =>
        pathIsCovered(c.req.path, paths, false, HONO_PARAMETER)
          ? run(c, next)
          : next(),
      );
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
