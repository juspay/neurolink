/**
 * Express Server Adapter
 * Server adapter implementation using Express framework
 */

import { pipeline } from "node:stream/promises";
import type { Express, NextFunction, Request, Response } from "express";
import type { Socket } from "net";
import type { NeuroLink } from "../../neurolink.js";
import { logger } from "../../utils/logger.js";
import {
  AlreadyRunningError,
  ServerAdapterError,
  ServerStartError,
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
} from "../../types/index.js";
import { resolveClientAddress } from "../utils/clientAddress.js";
import { toMiddlewareReply } from "../utils/middlewareReply.js";
import { shapeRouteError } from "../utils/clientError.js";
import { pathIsCovered, pathIsExempt } from "../utils/pathMatch.js";
import { isErrorResponse } from "../utils/validation.js";
import {
  toNodeStream,
  toWireResponse,
  withinDeadline,
} from "../utils/wireResponse.js";
import { createBoundedBodyParser } from "../utils/expressBody.js";
import {
  isRawBodyContentType,
  isWebResponse,
  readWebResponse,
} from "../utils/rawBody.js";

/** How long `listen()` may take; `config.timeout` is the per-request budget. */
const STARTUP_TIMEOUT_MS = 30_000;

/**
 * Express-specific server adapter
 */
export class ExpressServerAdapter extends BaseServerAdapter {
  private app!: Express;
  private server?: import("http").Server;
  private frameworkInitialized = false;
  private sockets: Set<Socket> = new Set();
  // The rate limiter counts nothing it cannot attribute, and says so once.
  private warnedNoClientAddress = false;

  constructor(neurolink: NeuroLink, config: ServerAdapterConfig = {}) {
    super(neurolink, config);
  }

  /**
   * Initialize Express framework asynchronously
   */
  protected initializeFramework(): void {
    // Framework will be initialized asynchronously in initializeFrameworkAsync
    // This is called by the base class constructor, but we need async imports
  }

  /**
   * Initialize Express framework with async imports
   */
  private async initializeFrameworkAsync(): Promise<void> {
    if (this.frameworkInitialized) {
      return;
    }

    // Dynamic import to avoid loading if not used (ESM-compatible)
    const expressModule = await this.importFrameworkDependency<{
      default: typeof import("express");
    }>("express", "Express");
    const express = expressModule.default;
    this.app = express();

    // Body parsing
    if (this.config.bodyParser.enabled) {
      const bodyLimit =
        this.config.bodyParser.maxSize ||
        this.config.bodyParser.jsonLimit ||
        "10mb";
      const jsonLimit = this.config.bodyParser.jsonLimit || bodyLimit;
      // body-parser drains a body it refuses, so each is read through a bound.
      this.app.use(
        createBoundedBodyParser(express.json({ limit: jsonLimit }), jsonLimit),
      );
      this.app.use(
        createBoundedBodyParser(
          express.urlencoded({ extended: true, limit: bodyLimit }),
          bodyLimit,
        ),
      );
      // Uploads (multipart, octet-stream, audio/*) reach the route as bytes.
      this.app.use(
        express.raw({
          type: (req) => isRawBodyContentType(req.headers["content-type"]),
          limit: this.config.bodyParser.rawMaxSize || "64mb",
        }),
      );
    }

    // CORS
    if (this.config.cors.enabled) {
      const corsModule = await this.importFrameworkDependency<{
        default: typeof import("cors");
      }>("cors", "Express");
      const cors = corsModule.default;
      this.app.use(
        cors({
          // A list is matched literally, so the default `["*"]` would match
          // nothing; the wildcard has to be the string "*" (Koa handles it in
          // its origin callback).
          origin: this.config.cors.origins.includes("*")
            ? "*"
            : this.config.cors.origins,
          methods: this.config.cors.methods,
          allowedHeaders: this.config.cors.headers,
          credentials: this.config.cors.credentials,
          maxAge: this.config.cors.maxAge,
        }),
      );
    }

    // Rate limiting
    if (this.config.rateLimit.enabled) {
      const rateLimitModule = await this.importFrameworkDependency<
        typeof import("express-rate-limit")
      >("express-rate-limit", "Express");
      const rateLimit = rateLimitModule.default;
      const windowMs = this.config.rateLimit.windowMs;
      const limiter = rateLimit({
        windowMs,
        max: this.config.rateLimit.maxRequests,
        // The key is resolved here, from the TCP peer or, behind a declared
        // proxy, the client it reports; the library's own reading of the
        // request (and its warnings about it) is not used. A request with no
        // attributable address passes rather than share a bucket.
        validate: false,
        keyGenerator: (req: Request) => this.clientKeyFor(req) ?? "",
        skip: (req: Request) =>
          this.isRateLimitExempt(req.method, req.path) ||
          this.clientKeyFor(req) === undefined,
        message: {
          error: {
            code: "RATE_LIMIT_EXCEEDED",
            message: this.config.rateLimit.message,
          },
        },
        standardHeaders: true,
        legacyHeaders: false,
        handler: (req: Request, res: Response) => {
          const retryAfter = Math.ceil(windowMs / 1000);
          res.setHeader("Retry-After", String(retryAfter));
          res.status(429).json({
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: this.config.rateLimit.message,
            },
            metadata: {
              timestamp: new Date().toISOString(),
              retryAfter,
            },
          });
        },
      });
      this.app.use(limiter);
    }

    // Request ID middleware
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      const requestId =
        (req.headers["x-request-id"] as string) || this.generateRequestId();
      req.headers["x-request-id"] = requestId;
      res.setHeader("X-Request-ID", requestId);
      next();
    });

    // Logging middleware
    if (this.config.logging.enabled) {
      this.app.use((req: Request, res: Response, next: NextFunction) => {
        const startTime = Date.now();
        const requestId = req.headers["x-request-id"] as string;

        logger.info(`[ExpressAdapter] ${req.method} ${req.path}`, {
          requestId,
        });

        res.on("finish", () => {
          logger.info(
            `[ExpressAdapter] ${req.method} ${req.path} ${res.statusCode}`,
            {
              requestId,
              duration: Date.now() - startTime,
            },
          );
        });

        next();
      });
    }

    this.frameworkInitialized = true;
  }

  /** The address a request is counted against; `undefined` when there is none. */
  private clientKeyFor(req: Request): string | undefined {
    const key = resolveClientAddress({
      remoteAddress: req.socket?.remoteAddress,
      forwardedFor: req.headers["x-forwarded-for"] as string | undefined,
      trustProxy: this.config.rateLimit.trustProxy,
      trustedProxies: this.config.rateLimit.trustedProxies,
    });
    if (key === undefined && !this.warnedNoClientAddress) {
      this.warnedNoClientAddress = true;
      logger.alwaysStderr(
        "[ExpressAdapter] A request arrived with no peer address, so the rate limiter cannot count it; configure rateLimit.keyGenerator to limit by another key.",
      );
    }
    return key;
  }

  /**
   * Override initialize to ensure async framework setup
   */
  public async initialize(): Promise<void> {
    // Initialize Express asynchronously first. This runs before
    // super.initialize()'s try/catch even starts, so a failure here (e.g. the
    // "express" package is not installed) must be caught here too — otherwise
    // it propagates with lifecycleState left at "uninitialized" instead of
    // "error".
    try {
      await this.initializeFrameworkAsync();
    } catch (error) {
      this.lifecycleState = "error";
      throw error;
    }

    // Then call base class initialize
    await super.initialize();
  }

  /**
   * Register route with Express
   */
  protected registerFrameworkRoute(route: RouteDefinition): void {
    const method = route.method.toLowerCase() as
      | "get"
      | "post"
      | "put"
      | "delete"
      | "patch"
      | "options";

    this.app[method](
      route.path,
      async (req: Request, res: Response, _next: NextFunction) => {
        const requestId = req.headers["x-request-id"] as string;
        const startTime = Date.now();

        // Create server context
        const ctx = this.createContext({
          requestId,
          method: req.method,
          path: req.path,
          headers: req.headers as Record<string, string>,
          query: req.query as Record<string, string>,
          params: req.params as Record<string, string>,
          body: req.body,
          remoteAddress: req.socket?.remoteAddress,
        });

        // Copy response headers from middleware (stored in res.locals by middleware)
        if (res.locals.responseHeaders) {
          ctx.responseHeaders = { ...res.locals.responseHeaders };
        }
        this.restoreCarriedContext(ctx, res.locals.carriedContext);

        // The handler learns of a client that went away, and a request over
        // `config.timeout` is answered 504 and its work aborted. Express used
        // to apply that timeout only to its own listen().
        const abort = this.attachRequestAbort(ctx, {
          onClientClose: (listener) => {
            const gone = () => {
              if (!res.writableFinished) {
                listener();
              }
            };
            // Already closed if the client left while middleware ran.
            if (res.destroyed) {
              gone();
            } else {
              res.on("close", gone);
            }
          },
          applyTimeout: !route.streaming?.enabled,
        });

        // Emit request event
        this.emit("request", {
          requestId,
          method: ctx.method,
          path: ctx.path,
          timestamp: new Date(),
        } satisfies ServerAdapterEvents["request"]);

        try {
          if (route.streaming?.handlerFramed) {
            const reply = toWireResponse(
              // Only a route that is not a stream has a deadline.
              await withinDeadline(route.handler(ctx), abort.deadline),
              ctx.responseHeaders,
            );
            this.emit("response", {
              requestId,
              statusCode: reply.status,
              duration: Date.now() - startTime,
              timestamp: new Date(),
            } satisfies ServerAdapterEvents["response"]);
            // The reply starts here; the deadline was for getting here.
            await this.sendWebResponse(res, reply, () => abort.release());
            return;
          }

          // Handle streaming if configured
          if (route.streaming?.enabled) {
            return this.handleStreamingResponse(res, ctx, route);
          }

          // Execute handler
          const result = await withinDeadline(
            route.handler(ctx),
            abort.deadline,
          );
          const duration = Date.now() - startTime;

          // A route that answers in its own wire format returns a web Response.
          if (isWebResponse(result)) {
            const raw = await readWebResponse(result);
            this.emit("response", {
              requestId,
              statusCode: raw.status,
              duration,
              timestamp: new Date(),
            } satisfies ServerAdapterEvents["response"]);
            for (const [key, value] of Object.entries({
              ...ctx.responseHeaders,
              ...raw.headers,
            })) {
              res.setHeader(key, value);
            }
            res.status(raw.status).send(raw.body);
            return;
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

            // Apply response headers from middleware and handler
            if (ctx.responseHeaders) {
              for (const [key, value] of Object.entries(ctx.responseHeaders)) {
                res.setHeader(key, value);
              }
            }

            // Return error response with proper status code
            res.status(statusCode).json({
              error: result.error,
              metadata: {
                ...result.metadata,
                requestId,
                timestamp: new Date().toISOString(),
                duration,
              },
            });
            return;
          }

          // Emit response event
          this.emit("response", {
            requestId,
            statusCode: 200,
            duration,
            timestamp: new Date(),
          } satisfies ServerAdapterEvents["response"]);

          // Apply response headers from middleware and handler
          if (ctx.responseHeaders) {
            for (const [key, value] of Object.entries(ctx.responseHeaders)) {
              res.setHeader(key, value);
            }
          }

          // Return formatted response
          res.json({
            data: result,
            metadata: {
              requestId,
              timestamp: new Date().toISOString(),
              duration,
            },
          });
        } catch (error) {
          // The exception's text stays in the log under this request id; the
          // client gets a fixed message for its category.
          const shaped = shapeRouteError("ExpressAdapter", requestId, error);
          this.emitRequestError({
            requestId,
            error: error instanceof Error ? error : new Error(String(error)),
            timestamp: new Date(),
          });
          this.emit("response", {
            requestId,
            statusCode: shaped.status,
            duration: Date.now() - startTime,
            timestamp: new Date(),
          } satisfies ServerAdapterEvents["response"]);
          if (res.headersSent) {
            res.end();
            return;
          }
          res.status(shaped.status).json({
            error: { code: shaped.code, message: shaped.message },
            metadata: { requestId, timestamp: new Date().toISOString() },
          });
        } finally {
          abort.release();
        }
      },
    );

    // Error handling middleware (should be registered once after all routes)
    this.setupErrorHandler();
  }

  /**
   * Setup error handling middleware
   */
  private errorHandlerRegistered = false;
  private setupErrorHandler(): void {
    if (this.errorHandlerRegistered) {
      return;
    }
    this.errorHandlerRegistered = true;

    this.app.use(
      (error: Error, req: Request, res: Response, _next: NextFunction) => {
        const requestId = req.headers["x-request-id"] as string;

        this.logRequestError("ExpressAdapter", requestId, error);

        this.emitRequestError({
          requestId,
          error,
          timestamp: new Date(),
        });

        // Use dynamic status code from ServerAdapterError if available
        const isServerAdapterError = error instanceof ServerAdapterError;
        // body-parser marks an over-limit body; it is the client's error.
        const tooLarge =
          !isServerAdapterError &&
          "type" in error &&
          error.type === "entity.too.large";
        const statusCode = isServerAdapterError
          ? error.getHttpStatus()
          : tooLarge
            ? 413
            : 500;
        const errorCode = isServerAdapterError
          ? error.code
          : tooLarge
            ? "PAYLOAD_TOO_LARGE"
            : "INTERNAL_ERROR";
        const errorMessage =
          isServerAdapterError || tooLarge
            ? error.message
            : "An internal error occurred";

        res.status(statusCode).json({
          error: {
            code: errorCode,
            message: errorMessage,
          },
          metadata: {
            requestId,
            timestamp: new Date().toISOString(),
          },
        });
      },
    );
  }

  /**
   * Handle streaming response using SSE
   */
  private async handleStreamingResponse(
    res: Response,
    ctx: ServerContext,
    route: RouteDefinition,
  ): Promise<void> {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    try {
      const result = await route.handler(ctx);

      // A route that refuses (validation, the unauthenticated-execution
      // check) returns an ErrorResponse rather than throwing. Send it as an
      // error event in the shape Hono sends and the SDK client dispatches on
      // (`type: "error"`), not as a `complete` result.
      if (result && isErrorResponse(result)) {
        res.write(`event: error\n`);
        res.write(
          `data: ${JSON.stringify({
            type: "error",
            error: {
              code: result.error.code,
              message: result.error.message,
              status: result.httpStatus ?? 500,
            },
            requestId: ctx.requestId,
            timestamp: Date.now(),
          })}\n\n`,
        );
        res.end();
        return;
      }

      if (
        result &&
        typeof result === "object" &&
        Symbol.asyncIterator in result
      ) {
        for await (const chunk of result as AsyncIterable<unknown>) {
          res.write(`event: message\n`);
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
      } else {
        res.write(`event: complete\n`);
        res.write(`data: ${JSON.stringify(result)}\n\n`);
      }

      res.write(`event: done\n`);
      res.write(`data: \n\n`);
      res.end();
    } catch (error) {
      const shaped = shapeRouteError("ExpressAdapter", ctx.requestId, error);
      res.write(`event: error\n`);
      res.write(
        `data: ${JSON.stringify({
          type: "error",
          error: {
            code: shaped.code,
            message: shaped.message,
            status: shaped.status,
          },
          requestId: ctx.requestId,
          timestamp: Date.now(),
        })}\n\n`,
      );
      res.end();
    }
  }

  /**
   * Register middleware with Express
   */
  protected registerFrameworkMiddleware(
    middleware: MiddlewareDefinition,
  ): void {
    const paths = middleware.paths || ["/"];

    const handled = new WeakSet<Request>();
    const run = async (req: Request, res: Response, next: NextFunction) => {
      handled.add(req);
      // Skip excluded paths. `req.path` is relative to the mount path.
      if (pathIsExempt(req.baseUrl + req.path, middleware.excludePaths)) {
        return next();
      }

      // Initialize response headers storage in res.locals if not present
      if (!res.locals.responseHeaders) {
        res.locals.responseHeaders = {};
      }

      // Create context with existing response headers from previous middleware
      const ctx = this.createContext({
        requestId:
          (req.headers["x-request-id"] as string) || this.generateRequestId(),
        method: req.method,
        path: req.path,
        headers: req.headers as Record<string, string>,
        query: req.query as Record<string, string>,
        params: req.params as Record<string, string>,
        body: req.body,
        remoteAddress: req.socket?.remoteAddress,
      });

      // Copy existing response headers to context
      ctx.responseHeaders = { ...res.locals.responseHeaders };
      this.restoreCarriedContext(ctx, res.locals.carriedContext);

      // Execute middleware
      try {
        let passedOn = false;
        const value = await middleware.handler(ctx, async () => {
          passedOn = true;
          // What this middleware set (ctx.user included) is for the next
          // middleware and the route handler, which build their own contexts.
          res.locals.carriedContext = this.captureCarriedContext(ctx);
          // After middleware execution, merge response headers back to res.locals
          if (ctx.responseHeaders) {
            Object.assign(res.locals.responseHeaders, ctx.responseHeaders);
          }
          return new Promise<void>((resolve) => {
            next();
            resolve();
          });
        });

        if (!passedOn && value !== undefined && value !== null) {
          const answer = toMiddlewareReply(value, ctx);
          if (isWebResponse(value)) {
            await this.sendWebResponse(res, answer);
            return;
          }
          const reply = await readWebResponse(answer);
          for (const [key, header] of Object.entries(reply.headers)) {
            res.setHeader(key, header);
          }
          res.status(reply.status).send(reply.body);
          return;
        }

        // Also merge headers after handler returns (for middleware that set headers after next())
        if (ctx.responseHeaders) {
          Object.assign(res.locals.responseHeaders, ctx.responseHeaders);
        }
      } catch (error) {
        next(error);
      }
    };

    for (const path of paths) {
      this.app.use(path, run);
    }
    // Entries the mounts above did not run for.
    this.app.use((req: Request, res: Response, next: NextFunction) =>
      !handled.has(req) && pathIsCovered(req.path, paths, true, /^/)
        ? run(req, res, next)
        : next(),
    );
  }

  /** Sends a web `Response` as it is, its body as it arrives. */
  private async sendWebResponse(
    res: Response,
    reply: globalThis.Response,
    onStart?: () => void,
  ): Promise<void> {
    res.status(reply.status);
    reply.headers.forEach((value, key) => res.setHeader(key, value));
    // `forEach` yields each cookie by itself, so the last one won.
    const cookies = reply.headers.getSetCookie();
    if (cookies.length > 0) {
      res.setHeader("set-cookie", cookies);
    }
    if (!reply.body) {
      res.end();
      return;
    }
    onStart?.();
    res.flushHeaders();
    // Rejects when the client leaves; the stream is cancelled by then.
    await pipeline(toNodeStream(reply.body), res).catch(() => undefined);
  }

  /**
   * Start the Express server
   */
  public async start(): Promise<void> {
    // Validate lifecycle state
    this.validateLifecycleState("start", ["initialized", "stopped"]);

    if (this.isRunning) {
      throw new AlreadyRunningError(this.config.port, this.config.host);
    }

    this.lifecycleState = "starting";
    const { port, host } = this.config;
    const startupTimeout = STARTUP_TIMEOUT_MS;

    const startPromise = new Promise<void>((resolve, reject) => {
      try {
        this.server = this.app.listen(port, host, () => {
          this.isRunning = true;
          this.startTime = new Date();
          this.lifecycleState = "running";
          this.warnIfSensitiveRoutesUnauthenticated();

          // Track connections for graceful shutdown
          this.server?.on("connection", (socket: Socket) => {
            const connectionId = `conn-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
            this.sockets.add(socket);
            this.trackConnection(connectionId, socket);

            socket.on("close", () => {
              this.sockets.delete(socket);
              this.untrackConnection(connectionId);
            });
          });

          logger.info(`[ExpressAdapter] Server started on ${host}:${port}`);

          this.emit("started", {
            port,
            host,
            timestamp: this.startTime,
          } satisfies ServerAdapterEvents["started"]);

          resolve();
        });

        this.server?.on("error", (error: Error) => {
          this.lifecycleState = "error";
          reject(error);
        });
      } catch (error) {
        this.lifecycleState = "error";
        reject(error);
      }
    });

    let startupTimer: NodeJS.Timeout | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      startupTimer = setTimeout(() => {
        this.lifecycleState = "error";
        reject(
          new ServerStartError(
            `Express server startup timed out after ${startupTimeout}ms`,
            undefined,
            port,
            host,
          ),
        );
      }, startupTimeout);
    });

    try {
      await Promise.race([startPromise, timeoutPromise]);
    } finally {
      // Always clear the timeout to prevent memory leak
      if (startupTimer) {
        clearTimeout(startupTimer);
      }
    }
  }

  /**
   * Stop the Express server with graceful shutdown
   */
  public async stop(): Promise<void> {
    if (!this.isRunning || !this.server) {
      return; // Already stopped, return gracefully (idempotent)
    }

    const uptime = this.startTime ? Date.now() - this.startTime.getTime() : 0;

    try {
      // Use graceful shutdown from base class
      await this.gracefulShutdown();

      logger.info("[ExpressAdapter] Server stopped", { uptime });

      this.emit("stopped", {
        uptime,
        timestamp: new Date(),
      } satisfies ServerAdapterEvents["stopped"]);

      // Reset state for restart capability
      this.resetServerState();
      this.server = undefined;
      this.sockets.clear();
      this.frameworkInitialized = false;
      this.errorHandlerRegistered = false;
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
    // For Express/Node.js HTTP server, we don't explicitly stop accepting
    // The server.close() will stop accepting new connections
    // But we can prevent new requests by setting a flag checked in middleware
    logger.debug("[ExpressAdapter] Stopping acceptance of new connections");
  }

  /**
   * Close the underlying server
   */
  protected async closeServer(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!this.server) {
        resolve();
        return;
      }

      this.server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  /**
   * Force close all active connections
   */
  protected async forceCloseConnections(): Promise<void> {
    logger.info("[ExpressAdapter] Force closing connections", {
      count: this.sockets.size,
    });

    for (const socket of this.sockets) {
      socket.destroy();
    }

    this.sockets.clear();
    this.activeConnections.clear();
  }

  /**
   * Get the Express app instance
   */
  public getFrameworkInstance(): unknown {
    return this.app;
  }

  public override getNativeServer(): unknown {
    return this.server;
  }
}
