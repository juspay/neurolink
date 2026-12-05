/**
 * Server Adapter Types
 * Comprehensive type system for NeuroLink server adapters
 */

import type {
  IncomingHttpHeaders,
  IncomingMessage,
  ServerResponse as NodeServerResponse,
} from "node:http";
import type { Readable } from "node:stream";
import type { ExternalServerManager } from "../mcp/externalServerManager.js";
import type { MCPToolRegistry } from "../mcp/toolRegistry.js";
import type { NeuroLink } from "../neurolink.js";
import type { DashboardBudget } from "../server/dashboard/budget.js";
import type { DashboardCredentialsResolver } from "../server/dashboard/credentialsResolver.js";
import type { DashboardOidcClient } from "../server/dashboard/googleOidc.js";
import type { DashboardMonitor } from "../server/dashboard/monitor.js";
import type { DashboardServerSettingsService } from "../server/dashboard/serverSettings.js";
import type { DashboardSessionService } from "../server/dashboard/sessionCookie.js";
import type { DashboardStore } from "../server/dashboard/store/dashboardStore.js";
import type { JsonObject, JsonValue } from "./common.js";
import type { DashboardAppAuthService } from "../server/dashboard/appAuth.js";
import type {
  DashboardMyLanguages,
  DashboardConfig,
  DashboardSttEventClient,
  DashboardSttEventInput,
  DashboardSttEventOwner,
  DashboardSttEventRecord,
  DashboardSttEventsAccepted,
  DashboardSttEventsPageQuery,
} from "./dashboard.js";
import type { ExternalMCPServerStatus } from "./externalMcp.js";
import type { NeurolinkCredentials, ProviderDescriptor } from "./providers.js";
import type {
  ProxyInboundAuthOptions,
  ProxyRuntimeConfigProvider,
} from "./proxy.js";
import type { TTSAudioFormat } from "./tts.js";
import type {
  STTCorrectionOptions,
  STTDecisionRecord,
  STTDictionaryEntry,
  STTEngineInfo,
  STTFormatOptions,
  STTFormattedText,
  STTFallbackOptions,
  STTOutputOptions,
  STTOutputRendering,
  STTRoutingOptions,
  STTStreamingOptions,
  TranscribeTimings,
} from "./transcribe.js";
// ConversationMessage is locally defined further down in this file (line ~1350)
// — used by ServerVoiceSessionState and other server-side types.

// ============================================
// Configuration Types
// ============================================

/**
 * Server adapter configuration
 */
export type ServerAdapterConfig = {
  /** Server port (default: 3000) */
  port?: number;

  /**
   * Interface to bind (default: `"127.0.0.1"`, loopback only). Pass
   * `"0.0.0.0"` or `"::"` to listen on every interface; a server reachable from
   * the network should register authentication middleware first, since the
   * tool, MCP and memory routes act on this host.
   */
  host?: string;

  /** Base path for all routes (default: "/api") */
  basePath?: string;

  /** CORS configuration */
  cors?: CORSConfig;

  /** Rate limiting configuration */
  rateLimit?: RateLimitConfig;

  /** Body parser configuration */
  bodyParser?: BodyParserConfig;

  /** Logging configuration */
  logging?: LoggingConfig;

  /** Request timeout in milliseconds (default: 30000) */
  timeout?: number;

  /** Enable metrics endpoint (default: true) */
  enableMetrics?: boolean;

  /** Enable Swagger/OpenAPI documentation (default: false) */
  enableSwagger?: boolean;

  /** Disable built-in health routes (use when registering healthRoutes separately) */
  disableBuiltInHealth?: boolean;

  /** Stream redaction configuration (disabled by default) */
  redaction?: RedactionConfig;

  /** Shutdown configuration for graceful shutdown behavior */
  shutdown?: ShutdownConfig;

  /**
   * Carry what middleware sets on its context (`ctx.user`, `ctx.session`,
   * `ctx.metadata`, `ctx.abortSignal` and `ctx.abortController`) to later
   * middleware and to the route handler, on every built-in adapter (default:
   * `false`). It does not apply to a context you build yourself: a custom
   * adapter, or a route handler called directly, can supply a context that
   * already has `ctx.user` set.
   *
   * Off, each adapter propagates context as it always did. Express, Fastify
   * and Koa build a fresh context for every middleware step and for the
   * handler and carry only `responseHeaders`; Hono shares one context between
   * the steps and the handler only when the caller sent its own
   * `X-Request-ID`. So a role guard, a permission guard or a rate-limit
   * `keyGenerator` registered after authentication sees `ctx.user` only on
   * that Hono request shape: on Express, Fastify and Koa, and on Hono without
   * a caller `X-Request-ID`, the user never reaches it and the guard refuses
   * everyone.
   *
   * On, the user and the rest reach later middleware and the handler on every
   * built-in adapter. Set it when guards or key generators depend on `ctx.user`.
   * `registerAllRoutes()` turns it on for the server by itself when called with
   * `perUserAuth`, which needs the user in the handler. A caller that builds
   * the agent routes with `createAgentRoutes(basePath, { perUserAuth: true })`
   * and registers them itself must set this on the server: with it off, such a
   * request has a user only on Hono when the client sent its own
   * `X-Request-ID`, and every other request runs as anonymous (no `userId`, no
   * session).
   *
   * The agent routes' warning about a body naming another user is raised only
   * with this on. With it off, a handler that does receive `ctx.user` (Hono
   * when the caller sent its own `X-Request-ID`) takes the user from it and
   * ignores the body's `userId`, so nothing is named over it; every other
   * request reaches the handler without a `ctx.user` to compare against.
   */
  carryMiddlewareState?: boolean;
};

/**
 * Required server adapter configuration (with defaults applied)
 */
export type RequiredServerAdapterConfig = {
  port: number;
  host: string;
  basePath: string;
  cors: RequiredCORSConfig;
  rateLimit: RequiredRateLimitConfig;
  bodyParser: RequiredBodyParserConfig;
  logging: RequiredLoggingConfig;
  timeout: number;
  enableMetrics: boolean;
  enableSwagger: boolean;
  disableBuiltInHealth: boolean;
  redaction?: RequiredRedactionConfig;
  shutdown: RequiredShutdownConfig;
  carryMiddlewareState: boolean;
};

/**
 * CORS configuration
 */
export type CORSConfig = {
  /** Enable CORS (default: true) */
  enabled?: boolean;

  /**
   * Allowed browser origins. Default `[]`: no cross-origin page may call the
   * server until an origin is listed; `["*"]` opts in to any origin.
   */
  origins?: string[];

  /** Allowed HTTP methods */
  methods?: string[];

  /**
   * Allowed request headers. Default `Content-Type`, `Authorization`,
   * `X-Request-ID` and `X-Session-Id`. A list you pass replaces the default, it
   * is not added to it, so keep the ones your clients send, and add the header
   * name of a custom `createSessionMiddleware({ headerName })`.
   */
  headers?: string[];

  /** Allow credentials */
  credentials?: boolean;

  /** Preflight cache max age in seconds */
  maxAge?: number;
};

/**
 * Required CORS configuration
 */
export type RequiredCORSConfig = {
  enabled: boolean;
  origins: string[];
  methods: string[];
  headers: string[];
  credentials: boolean;
  maxAge: number;
};

/**
 * Rate limiting configuration
 */
export type RateLimitConfig = {
  /** Enable rate limiting (default: true) */
  enabled?: boolean;

  /** Time window in milliseconds (default: 15 minutes) */
  windowMs?: number;

  /** Maximum requests per window (default: 100) */
  maxRequests?: number;

  /** Custom error message */
  message?: string;

  /**
   * Skip rate limiting for certain paths. An entry matches the path itself and
   * everything under it at a segment boundary: `/api/health` matches
   * `/api/health` and `/api/health/live`, never `/api/healthz`.
   */
  skipPaths?: string[];

  /**
   * Custom key generator function. Without one, requests are counted per
   * client address: the TCP peer, or, with `trustProxy`, the client address a
   * trusted reverse proxy reports in `X-Forwarded-For`.
   */
  keyGenerator?: (ctx: ServerContext) => string;

  /**
   * Read the client address from `X-Forwarded-For` (default: `false`). Off,
   * the header is ignored and every request is counted against the TCP peer,
   * so a client cannot pick its own bucket by sending the header. Turn it on
   * only behind a reverse proxy that overwrites or appends to the header.
   */
  trustProxy?: boolean;

  /**
   * Addresses of the reverse proxies in front of this server, consulted with
   * `trustProxy`. Hops listed here are skipped from the right of
   * `X-Forwarded-For`, so the key is the last hop no trusted proxy added, i.e.
   * the client the outermost trusted proxy saw. Empty (the default) takes the
   * rightmost entry, the one the nearest proxy appended.
   */
  trustedProxies?: string[];
};

/**
 * Required rate limit configuration
 */
export type RequiredRateLimitConfig = {
  enabled: boolean;
  windowMs: number;
  maxRequests: number;
  message: string;
  skipPaths?: string[];
  keyGenerator?: (ctx: ServerContext) => string;
  trustProxy: boolean;
  trustedProxies: string[];
};

/**
 * Body parser configuration
 */
export type BodyParserConfig = {
  /** Enable body parsing (default: true) */
  enabled?: boolean;

  /** Maximum body size for parsed bodies (default: "10mb") */
  maxSize?: string;

  /** JSON body limit (default: "10mb") */
  jsonLimit?: string;

  /**
   * Maximum size of a raw upload: `multipart/form-data`, `audio/*` and
   * `application/octet-stream` bodies, which reach a route as bytes
   * (the transcription routes). Default: `maxSize` when set, else "64mb";
   * the transcription routes apply their own `maxAudioBytes` (50 MB)
   * beneath it.
   */
  rawMaxSize?: string;

  /** Enable URL-encoded body parsing */
  urlEncoded?: boolean;
};

/**
 * Required body parser configuration
 */
export type RequiredBodyParserConfig = {
  enabled: boolean;
  maxSize: string;
  jsonLimit: string;
  rawMaxSize: string;
  urlEncoded: boolean;
};

/**
 * The request a body-parser middleware is handed in place of the real one: a
 * stream of bytes that were already read, with the headers the parser decides
 * from. `body` is where the parser leaves its result, as on a real request.
 */
export type ServerBufferedRequest = Readable & {
  headers: IncomingHttpHeaders;
  body: unknown;
};

/**
 * A body read as far as its limit: the bytes, and whether the connection is to
 * be closed after the answer. That is the case when a compressed body was
 * complete but the request kept sending past the cap on raw bytes, which are
 * then left unread.
 */
export type ServerBoundedBodyRead = {
  bytes: Buffer;
  closeConnection: boolean;
};

/** A Node request as a body-parser middleware sees it: `body` is where it leaves what it parsed. */
export type ServerParsedNodeRequest = IncomingMessage & { body?: unknown };

/**
 * A body-parser middleware (`express.json()`, `express.urlencoded()`) as
 * body-parser types it: Node's request and response, and a `next` that takes
 * an error. Typed without Express, which is an optional peer, so the published
 * declarations do not import it.
 */
export type ServerNodeMiddleware = (
  req: ServerParsedNodeRequest,
  res: NodeServerResponse,
  next: (error?: unknown) => void,
) => void;

/**
 * What a body-parser middleware decides about a request, asked before any of
 * its body is read: leave it alone, parse it, or refuse it. A refusal made
 * before the parser would read anything has `beforeRead` set; one the parser
 * only reaches once it starts to read (a charset the decoder cannot handle)
 * has not.
 */
export type ServerBodyParserVerdict =
  | { kind: "skip"; body: unknown }
  | { kind: "parse" }
  | { kind: "reject"; error: unknown; beforeRead: boolean };

/**
 * Logging configuration
 */
export type LoggingConfig = {
  /** Enable request logging (default: true) */
  enabled?: boolean;

  /** Log level */
  level?: "debug" | "info" | "warn" | "error";

  /** Include request body in logs */
  includeBody?: boolean;

  /** Include response body in logs */
  includeResponse?: boolean;
};

/**
 * Required logging configuration
 */
export type RequiredLoggingConfig = {
  enabled: boolean;
  level: "debug" | "info" | "warn" | "error";
  includeBody: boolean;
  includeResponse: boolean;
};

/**
 * Configuration for stream redaction
 *
 * IMPORTANT: Redaction is DISABLED by default (enabled: false)
 * This is an opt-in security feature to prevent accidental data exposure.
 */
export type RedactionConfig = {
  /**
   * Enable stream redaction (default: false)
   *
   * When false, redactStreamChunk() returns chunks unchanged.
   * Must be explicitly set to true to enable redaction.
   */
  enabled?: boolean;

  /** Additional field names to redact (case-insensitive) */
  additionalFields?: string[];

  /** Field names to preserve (not redact) */
  preserveFields?: string[];

  /** Whether to redact tool arguments when enabled (default: true) */
  redactToolArgs?: boolean;

  /** Whether to redact tool results when enabled (default: true) */
  redactToolResults?: boolean;

  /** Custom redaction placeholder (default: "[REDACTED]") */
  placeholder?: string;
};

/**
 * Required redaction configuration (with defaults applied)
 */
export type RequiredRedactionConfig = {
  enabled: boolean;
  additionalFields: string[];
  preserveFields: string[];
  redactToolArgs: boolean;
  redactToolResults: boolean;
  placeholder: string;
};

// ============================================
// Request/Response Types
// ============================================

/**
 * Server request context
 * Passed to all route handlers and middleware
 */
export type ServerContext = {
  /** Unique request ID */
  requestId: string;

  /** HTTP method */
  method: string;

  /** Request path */
  path: string;

  /** Request headers */
  headers: Record<string, string>;

  /** Query parameters */
  query: Record<string, string>;

  /** Path parameters */
  params: Record<string, string>;

  /** Request body (parsed) */
  body?: unknown;

  /**
   * The TCP peer's address, as the runtime reports it (`undefined` when the
   * runtime does not expose it). Never read from a header, so a client cannot
   * choose it; the rate limiters key on it.
   */
  remoteAddress?: string;

  /** NeuroLink SDK instance */
  neurolink: NeuroLink;

  /** Tool registry instance */
  toolRegistry: MCPToolRegistry;

  /** External server manager (optional) */
  externalServerManager?: ExternalServerManager;

  /** Request timestamp */
  timestamp: number;

  /** Additional metadata */
  metadata: Record<string, unknown>;

  /** User information (if authenticated) */
  user?: AuthenticatedUser;

  /** Session information */
  session?: {
    id: string;
    data?: Record<string, JsonValue>;
  };

  /** Abort signal for cancellation (set by abort signal middleware) */
  abortSignal?: AbortSignal;

  /** Abort controller for manual cancellation (set by abort signal middleware) */
  abortController?: AbortController;

  /** Raw framework response object (for framework-specific operations) */
  rawResponse?: unknown;

  /** Raw framework request object (for framework-specific operations) */
  rawRequest?: unknown;

  /** Response headers to be set (used by middleware to add headers) */
  responseHeaders?: Record<string, string>;

  /** Redaction configuration (for stream redaction support) */
  redaction?: RedactionConfig;
};

/**
 * What middleware sets on its context that later middleware and the route
 * handler must see. Adapters build a fresh context for every step, so this is
 * what they carry between steps in the framework's per-request storage.
 */
export type ServerCarriedContext = Pick<
  ServerContext,
  "user" | "session" | "metadata" | "abortSignal" | "abortController"
>;

/**
 * Server response object
 */
export type ServerResponse<T = unknown> = {
  /** Response data */
  data?: T;

  /** Error information */
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };

  /** Response metadata */
  metadata?: {
    requestId: string;
    timestamp: string;
    duration?: number;
  };
};

/**
 * Streaming response configuration
 */
export type StreamingConfig = {
  /** Enable streaming response */
  enabled: boolean;

  /** Content type for streaming */
  contentType?: "text/event-stream" | "application/x-ndjson";

  /** Keep-alive interval in milliseconds */
  keepAliveInterval?: number;
};

// ============================================
// Route Types
// ============================================

/**
 * HTTP methods supported by server adapters
 */
export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "DELETE"
  | "PATCH"
  | "OPTIONS";

/**
 * Route deprecation information
 */
export type RouteDeprecation = {
  /** Whether the route is deprecated */
  enabled: boolean;

  /** Version when deprecated */
  since?: string;

  /** Version when route will be removed */
  removeIn?: string;

  /** Alternative route to use */
  alternative?: string;

  /** Deprecation message */
  message?: string;
};

/**
 * Route definition
 */
export type RouteDefinition = {
  /** HTTP method */
  method: HttpMethod;

  /** Route path (supports parameters like :id) */
  path: string;

  /** Route handler function */
  handler: RouteHandler;

  /** Route description (for documentation) */
  description?: string;

  /** Request schema (for validation) */
  requestSchema?: JsonObject;

  /** Response schema (for documentation) */
  responseSchema?: JsonObject;

  /** Authentication required */
  auth?: boolean;

  /** Required roles */
  roles?: string[];

  /** Rate limit override for this route */
  rateLimit?: RateLimitConfig;

  /** Streaming configuration */
  streaming?: StreamingConfig;

  /** Route tags (for documentation) */
  tags?: string[];

  /** Route deprecation information */
  deprecated?: RouteDeprecation;
};

/**
 * Route handler function
 */
export type RouteHandler<T = unknown> = (
  ctx: ServerContext,
) => Promise<T | ServerResponse<T> | AsyncIterable<unknown>>;

/**
 * Route group for organizing related routes
 */
export type RouteGroup = {
  /** Group prefix */
  prefix: string;

  /** Routes in this group */
  routes: RouteDefinition[];

  /** Middleware specific to this group */
  middleware?: MiddlewareDefinition[];

  /** Group-level authentication */
  auth?: boolean;

  /** Group-level roles */
  roles?: string[];
};

// ============================================
// Middleware Types
// ============================================

/**
 * Middleware definition
 */
export type MiddlewareDefinition = {
  /** Middleware name */
  name: string;

  /**
   * Where this middleware belongs relative to the others, for reading and for
   * the debug log. Informational only: the adapters do not sort by it, they run
   * middleware in the order it was registered. The built-ins' numbers (for
   * example authentication 10, session 12) say what to register first.
   */
  order?: number;

  /** Middleware handler */
  handler: MiddlewareHandler;

  /**
   * Paths to apply middleware to (default: all). An entry matches the path
   * itself and everything under it at a segment boundary (`/api/agent` matches
   * `/api/agent/execute`, never `/api/agents`).
   */
  paths?: string[];

  /** Paths to exclude from middleware, matched the same way as `paths`. */
  excludePaths?: string[];

  /**
   * `true` when this middleware authenticates requests (sets `ctx.user` or
   * refuses). `createAuthMiddleware` and `createBearerAuthMiddleware` set it.
   * The adapter's `hasAuthenticationMiddleware()` reads it, and so the tool
   * and MCP execution routes decide whether the server is open to anyone who
   * can reach it. Set it on your own authentication middleware.
   */
  authenticates?: boolean;
};

/**
 * Middleware handler function
 */
export type MiddlewareHandler = (
  ctx: ServerContext,
  next: () => Promise<unknown>,
) => Promise<unknown>;

// ============================================
// Event Types
// ============================================

/**
 * Server adapter events
 */
/** Transcription WebSockets open right now, by kind. */
export type ServerTranscribeOpenSockets = {
  /** Live transcription streams connected (apps keep one open between dictations). */
  streams: number;
  /** Of those, the ones that took audio in the last 30 s: someone dictating or in a meeting. */
  activeStreams: number;
  /** Caption subscribers following someone else's stream. */
  listeners: number;
  /** OpenAI Realtime-style transcription sessions. */
  realtime: number;
};

export type ServerAdapterEvents = {
  /** Server initialized */
  initialized: {
    config: ServerAdapterConfig;
    routeCount: number;
    middlewareCount: number;
  };

  /** Server started */
  started: {
    port: number;
    host: string;
    timestamp: Date;
  };

  /** Server stopped */
  stopped: {
    uptime: number;
    timestamp: Date;
  };

  /** Request received */
  request: {
    requestId: string;
    method: string;
    path: string;
    timestamp: Date;
    /** The authenticated caller, when the middleware named one (a person, or "api-key"). */
    userId?: string;
    userEmail?: string;
  };

  /** Response sent */
  response: {
    requestId: string;
    statusCode: number;
    duration: number;
    timestamp: Date;
  };

  /** Error occurred */
  error: {
    requestId?: string;
    error: Error;
    timestamp: Date;
  };
};

// ============================================
// API Request/Response Types
// ============================================

/**
 * Agent execution request
 */
export type AgentExecuteRequest = {
  /** Input prompt or message */
  input: string | { text: string; images?: string[]; files?: string[] };

  /** Provider to use (optional) */
  provider?: string;

  /** Model to use (optional) */
  model?: string;

  /** System prompt (optional) */
  systemPrompt?: string;

  /** Temperature (0-1) */
  temperature?: number;

  /** Maximum tokens */
  maxTokens?: number;

  /** Tools to enable */
  tools?: string[];

  /** Enable streaming */
  stream?: boolean;

  /** Session ID for conversation memory */
  sessionId?: string;

  /** User ID for context */
  userId?: string;

  /** Reasoning depth for models that support it (Claude, Gemini 2.5+). */
  thinkingConfig?: { thinkingLevel?: "minimal" | "low" | "medium" | "high" };

  /** A JSON Schema the reply must follow (structured output). */
  schema?: Record<string, unknown>;

  /** Most tool-execution steps in the loop. */
  maxSteps?: number;

  /** Whether and which tool the model must call. */
  toolChoice?:
    | "auto"
    | "none"
    | "required"
    | { type: "tool"; toolName: string };

  /** Providers to try in order when the first one fails to start the reply. */
  fallback?: Array<{ provider: string; model?: string }>;

  /** Whole-call timeout in milliseconds. */
  timeout?: number;

  /** Skills to load into context before the first turn. */
  skills?: { preload?: string[] };
};

/** Options for `createAgentRoutes()`. */
export type ServerAgentRouteOptions = {
  /**
   * Directories a request's `input.images` / `input.files` entries may name as
   * local paths. Empty or omitted (the default) refuses every local path: a
   * server must not read its own disk on a caller's say-so unless the operator
   * names where.
   */
  allowedInputRoots?: string[];
  /**
   * Largest single attachment accepted, in bytes. Default 50 MiB. A `data:` URI
   * is measured by its string length. When `maxInputTotalBytes` is set lower,
   * the smaller of the two is the per-attachment cap.
   */
  maxInputBytes?: number;
  /**
   * Most attachments one request may carry, `input.images` and `input.files`
   * counted together. Default 20. A longer list is refused with 413 before any
   * attachment is read or downloaded.
   */
  maxInputAttachments?: number;
  /**
   * Largest sum of all attachments of one request, in bytes: images and files
   * share this one budget, and a `data:` URI is charged its string length.
   * Default 100 MiB. A request that overflows it is refused with 413, and a
   * file or download that would overflow it stops mid-transfer.
   */
  maxInputTotalBytes?: number;
  /**
   * For a caller of `createAgentRoutes()` itself; with `registerAllRoutes()` /
   * `createAllRoutes()` use `CreateRoutesOptions.perUserAuth` instead. The
   * routes can only take identity from `ctx.user` if the server hands it to
   * the handler, so a caller that registers them itself with this option must
   * create the server with `carryMiddlewareState: true`; `registerAllRoutes()`
   * does that for the server by itself. With `carryMiddlewareState` off, such a request has
   * a user only on Hono when the client sent its own `X-Request-ID` (Hono then
   * hands the handler the middleware's context regardless); every other request
   * runs as anonymous, with no `userId` and no session.
   *
   * Set to `true` when the authentication middleware identifies individual
   * people (one credential per person). The agent routes then take `userId`
   * and the session only from the authenticated user (`ctx.user`,
   * `ctx.session`) and ignore the request body's, on every adapter and for
   * every request, so a caller cannot act as someone else. A request with no
   * authenticated user gets no `userId` and no session, so with optional
   * authentication anonymous callers never share a conversation. Any truthy
   * value turns it on.
   *
   * **A server with per-person authentication must set this.** Left at the
   * default (`false`) identity resolves as it always has: requests choose
   * `userId` and `sessionId` in the body, so any authenticated caller can name
   * another person there and act as them. The one exception is Hono, where a
   * request whose client sent its own `X-Request-ID` header reaches the
   * handler with the middleware's context, and an authenticated `ctx.user`
   * (and `ctx.session`) wins over the body, as before, and so does it on a
   * context the built-in adapters did not build (your own adapter, a handler
   * called directly). Only this flag, with `carryMiddlewareState` on, makes the agent routes take
   * the user from `ctx.user`, and ignore the body's `userId`, on every
   * built-in adapter and every request. When the server carries middleware state
   * the routes log one warning per instance the first time a request served
   * from the body names a different `userId` than a `ctx.user` that is not
   * marked `shared: true`; the body's `userId` is still used. With `carryMiddlewareState`
   * off the handler has no `ctx.user` on such a request, so there is nothing to
   * compare and no warning.
   *
   * Leave it unset for no authentication or one shared API key, such as
   * `neurolink serve` with `NEUROLINK_SERVER_API_KEY`: a shared key names no
   * person, so requests choose `userId` and `sessionId` in the body. Middleware
   * for a shared key should set `shared: true` on the `AuthenticatedUser` it
   * returns, which keeps the warning quiet (the CLI's key middleware does).
   */
  perUserAuth?: boolean;
  /**
   * Called before every `execute` / `stream` call with the provider and model
   * the body named; what it returns replaces them and adds per-call
   * `credentials` the body can never carry. The dashboard uses it to run a
   * signed-in person's call on their own key or saved endpoint, and to refuse
   * a house-key call once the daily budget is spent. Omitted, the body's
   * provider and model go to the SDK unchanged.
   */
  resolveCall?: ServerAgentCallResolver;
};

/** What the dashboard's model listing is asked: which provider, with which key. */
export type DashboardProviderModelsRequest = {
  /** The provider id the route was asked about (`custom:<slug>` for an endpoint). */
  providerId: string;
  /** The descriptor whose static list is the fallback; absent for a custom endpoint. */
  descriptor?: ProviderDescriptor;
  /** The user's own key slice (`apiKey`, `baseURL`) or custom endpoint, when a call would use it. */
  own?: { apiKey?: string; baseURL?: string };
  /** Operators may name a base URL on the server's own network. */
  operator: boolean;
};

/** The provider and model an agent request named, as `resolveCall` receives them. */
export type ServerAgentCallTarget = {
  provider?: string;
  model?: string;
};

/** What `resolveCall` decided: the call to make, or the refusal to answer with. */
export type ServerAgentCallResolution =
  | {
      ok: true;
      provider?: string;
      model?: string;
      credentials?: NeurolinkCredentials;
      /** The name error messages use for the provider (a custom endpoint's display name). */
      label?: string;
      /** Told how the call ended, so a refusal can be remembered and a success can clear it. */
      report?: (outcome: ServerAgentCallOutcome) => void;
      /**
       * Told once what a finished call spent: after a completed call, and
       * after a failed or abandoned one whose usage is known. The route
       * awaits it but never fails the request on its error.
       */
      record?: (usage: ServerAgentCallUsage) => Promise<void>;
    }
  | { ok: false; code: string; message: string; status: number };

/**
 * What one agent call spent, as `ServerAgentCallResolution.record` hears it:
 * the provider and model that served it (as the result names them) and its
 * tokens. Tokens are 0 when a completed call reported no usage.
 */
export type ServerAgentCallUsage = {
  provider?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
};

/** One resolved step of an agent call (the primary or a fallback) and the `record` it came with. */
export type ServerAgentCallRecorder = {
  /** The provider the step runs on, matched against the one the result names. */
  provider?: string;
  record: (usage: ServerAgentCallUsage) => Promise<void>;
};

/** How an agent call ended, as `ServerAgentCallResolution.report` hears it: the client-facing code of a failure. */
export type ServerAgentCallOutcome = { ok: true } | { ok: false; code: string };

/** See `ServerAgentRouteOptions.resolveCall`. */
export type ServerAgentCallResolver = (
  ctx: ServerContext,
  target: ServerAgentCallTarget,
) => Promise<ServerAgentCallResolution>;

/**
 * The route options plus the one thing that belongs to a single call:
 * `resolveAgentInput` options. A signal is not route configuration, so it is
 * kept off {@link ServerAgentRouteOptions}, where `createAgentRoutes` would
 * apply it to every request.
 */
export type ServerAgentResolveOptions = ServerAgentRouteOptions & {
  /**
   * Cancels the resolution: an `https` download in flight is aborted and no
   * further attachment is started. Omitted, nothing can cancel it.
   */
  signal?: AbortSignal;
};

/**
 * An agent request's `input` once every attachment has been vetted: URLs and
 * allowed local paths are replaced by the bytes the server read itself, `data:`
 * URIs pass through untouched.
 */
export type ServerAgentResolvedInput = {
  text: string;
  images?: Array<Buffer | string>;
  files?: Array<Buffer | string>;
};

/**
 * Agent execution response
 */
export type AgentExecuteResponse = {
  /** Generated content */
  content: string;

  /** Provider used */
  provider: string;

  /** Model used */
  model: string;

  /** Token usage */
  usage?: {
    /** Input tokens (also known as prompt tokens) */
    input: number;
    /** Output tokens (also known as completion tokens) */
    output: number;
    /** Total tokens used */
    total: number;
    /** Cache creation tokens (if applicable) */
    cacheCreationTokens?: number;
    /** Cache read tokens (if applicable) */
    cacheReadTokens?: number;
    /** Reasoning tokens (if applicable) */
    reasoning?: number;
    /** Cache savings percentage */
    cacheSavingsPercent?: number;
  };

  /** Tool calls made */
  toolCalls?: Array<{
    name: string;
    arguments: Record<string, unknown>;
    result?: unknown;
  }>;

  /** Finish reason */
  finishReason?: string;

  /** Response metadata */
  metadata?: Record<string, JsonValue>;
};

/**
 * Embed request (single text)
 */
export type EmbedRequest = {
  /** Text to embed */
  text: string;

  /** Provider to use (optional) */
  provider?: string;

  /** Embedding model to use (optional) */
  model?: string;
};

/**
 * Embed response (single text)
 */
export type EmbedResponse = {
  /** The embedding vector */
  embedding: number[];

  /** Provider used */
  provider: string;

  /** Model used */
  model: string;

  /** Embedding dimension */
  dimension: number;
};

/**
 * Embed many request (batch texts)
 */
export type EmbedManyRequest = {
  /** Texts to embed */
  texts: string[];

  /** Provider to use (optional) */
  provider?: string;

  /** Embedding model to use (optional) */
  model?: string;
};

/**
 * Embed many response (batch texts)
 */
export type EmbedManyResponse = {
  /** The embedding vectors */
  embeddings: number[][];

  /** Provider used */
  provider: string;

  /** Model used */
  model: string;

  /** Number of embeddings */
  count: number;

  /** Embedding dimension */
  dimension: number;
};

/**
 * Tool execution request
 */
export type ToolExecuteRequest = {
  /** Tool name */
  name: string;

  /** Tool arguments */
  arguments: Record<string, unknown>;

  /** Session context */
  sessionId?: string;

  /** User context */
  userId?: string;
};

/**
 * Tool execution response
 */
export type ToolExecuteResponse = {
  /** Whether execution was successful */
  success: boolean;

  /** Result data */
  data?: unknown;

  /** Error message if failed */
  error?: string;

  /** Execution duration in ms */
  duration: number;

  /** Tool metadata */
  metadata?: Record<string, JsonValue>;
};

/**
 * MCP server status response
 */
export type MCPServerStatusResponse = {
  /** Server ID */
  serverId: string;

  /** Server name */
  name: string;

  /** Connection status */
  status: ExternalMCPServerStatus;

  /** Available tools count */
  toolCount: number;

  /** Last health check time */
  lastHealthCheck?: string;

  /** Error message if failed */
  error?: string;
};

/**
 * Health check response
 */
export type HealthResponse = {
  /** Health status */
  status: "ok" | "degraded" | "unhealthy";

  /** Timestamp */
  timestamp: string;

  /** Server uptime in milliseconds */
  uptime: number;

  /** Version information */
  version: string;
};

/**
 * Ready check response
 */
export type ReadyResponse = {
  /** Ready status */
  ready: boolean;

  /** Timestamp */
  timestamp: string;

  /** Service status */
  services: {
    neurolink: boolean;
    tools: boolean;
    externalServers: boolean;
  };
};

// ============================================
// Factory Types
// ============================================

/**
 * Supported server frameworks
 */
export type ServerFramework = "hono" | "express" | "fastify" | "koa";

/**
 * Server adapter factory options
 */
export type ServerAdapterFactoryOptions = {
  /** Framework to use */
  framework: ServerFramework;

  /** NeuroLink instance */
  neurolink: NeuroLink;

  /** Server configuration */
  config?: ServerAdapterConfig;
};

/**
 * Server status information
 */
export type ServerStatus = {
  /** Whether server is running */
  running: boolean;

  /** Server port */
  port: number;

  /** Server host */
  host: string;

  /** Server uptime in milliseconds */
  uptime: number;

  /** Number of registered routes */
  routes: number;

  /** Number of registered middleware */
  middlewares: number;

  /** Current lifecycle state */
  lifecycleState?: ServerLifecycleState;

  /** Number of active connections */
  activeConnections?: number;
};

// ============================================
// Streaming Types
// ============================================

/**
 * SSE write options
 */
export type SSEWriteOptions = {
  /** Event name */
  event?: string;

  /** Event data (will be JSON stringified if object) */
  data: string | object;

  /** Event ID */
  id?: string;

  /** Retry interval in milliseconds */
  retry?: number;
};

/**
 * Data stream writer interface
 */
export type DataStreamWriter = {
  /** Write text start event */
  writeTextStart(id: string): Promise<void>;

  /** Write text delta event */
  writeTextDelta(id: string, delta: string): Promise<void>;

  /** Write text end event */
  writeTextEnd(id: string): Promise<void>;

  /** Write tool call event */
  writeToolCall(toolCall: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }): Promise<void>;

  /** Write tool result event */
  writeToolResult(toolResult: {
    id: string;
    name: string;
    result: unknown;
  }): Promise<void>;

  /** Write arbitrary data event */
  writeData(data: unknown): Promise<void>;

  /** Write error event */
  writeError(error: { message: string; code?: string }): Promise<void>;

  /** Close the stream */
  close(): Promise<void>;
};

// ============================================
// WebSocket Types
// ============================================

/**
 * WebSocket message types
 */
export type WebSocketMessageType =
  | "text"
  | "binary"
  | "ping"
  | "pong"
  | "close";

/**
 * WebSocket message
 */
export type WebSocketMessage = {
  type: WebSocketMessageType;
  data: string | ArrayBuffer;
  timestamp: number;
};

/**
 * Client-supplied correlation id on an agent-protocol WebSocket message
 * (`{ type, payload, id }`). Echoed back on the matching response frame so a
 * caller with more than one in-flight message on a connection can tell which
 * frame answers which request; optional and ignored entirely by a client
 * that never sends one.
 */
export type WebSocketRequestId = string | number;

/**
 * Authenticated user information
 */
export type AuthenticatedUser = {
  id: string;
  /**
   * `true` when this identity stands for every holder of one credential, such
   * as a shared API key, rather than for one person. The agent routes then do
   * not warn when a request names a different `userId` in its body: with a
   * shared key every caller is one trust domain and the body is how callers
   * keep separate conversation memory. Middleware that sets one fixed user for
   * everyone holding a key should set this; per-person middleware should not.
   */
  shared?: boolean;
  email?: string;
  name?: string;
  roles?: string[];
  permissions?: string[];
  metadata?: Record<string, unknown>;
  /**
   * `true` for a dashboard user listed in `NEUROLINK_DASHBOARD_OPERATORS`:
   * may register stdio MCP servers (which run a command on this host). Set by
   * the dashboard authentication middleware; read by `checkDashboardMcpPolicy`.
   */
  operator?: boolean;
};

/**
 * WebSocket connection
 */
export type WebSocketConnection = {
  id: string;
  socket: unknown;
  user?: AuthenticatedUser;
  metadata: Record<string, unknown>;
  createdAt: number;
  lastActivity: number;
};

/**
 * Authentication strategy types
 */
export type AuthStrategy = "bearer" | "apiKey" | "basic" | "custom" | "none";

/**
 * Authentication configuration
 */
export type ServerAuthConfig = {
  strategy: AuthStrategy;
  required?: boolean;
  headerName?: string;
  queryParam?: string;
  validate?: (token: string) => Promise<AuthenticatedUser | null>;
  roles?: string[];
  permissions?: string[];
};

/**
 * WebSocket handler interface
 */
export type WebSocketHandler = {
  onOpen?: (connection: WebSocketConnection) => void | Promise<void>;
  onMessage?: (
    connection: WebSocketConnection,
    message: WebSocketMessage,
  ) => void | Promise<void>;
  onClose?: (
    connection: WebSocketConnection,
    code: number,
    reason: string,
  ) => void | Promise<void>;
  onError?: (
    connection: WebSocketConnection,
    error: Error,
  ) => void | Promise<void>;
};

/**
 * WebSocket server configuration
 */
export type WebSocketConfig = {
  path?: string;
  maxConnections?: number;
  pingInterval?: number;
  pongTimeout?: number;
  maxMessageSize?: number;
  auth?: ServerAuthConfig;
};

// ============================================
// Lifecycle Types
// ============================================

/**
 * Server lifecycle states
 * Represents the current state of the server adapter
 */
export type ServerLifecycleState =
  | "uninitialized"
  | "initializing"
  | "initialized"
  | "starting"
  | "running"
  | "draining"
  | "stopping"
  | "stopped"
  | "error";

/**
 * Configuration for graceful shutdown behavior
 */
export type ShutdownConfig = {
  /**
   * Maximum time to wait for graceful shutdown in milliseconds
   * Default: 30000 (30 seconds)
   */
  gracefulShutdownTimeoutMs?: number;

  /**
   * Maximum time to wait for connections to drain in milliseconds
   * Default: 15000 (15 seconds)
   */
  drainTimeoutMs?: number;

  /**
   * Whether to force close connections after timeout
   * Default: true
   */
  forceClose?: boolean;
};

/**
 * Required shutdown configuration (with defaults applied)
 */
export type RequiredShutdownConfig = {
  gracefulShutdownTimeoutMs: number;
  drainTimeoutMs: number;
  forceClose: boolean;
};

/**
 * Tracked connection for graceful shutdown
 */
export type TrackedConnection = {
  /** Unique connection identifier */
  id: string;

  /** Timestamp when connection was created */
  createdAt: number;

  /** Underlying socket or connection object */
  socket?: unknown;

  /** Request ID if associated with a request */
  requestId?: string;

  /** Whether the connection is currently processing a request */
  isActive?: boolean;
};

// ============================================
// Error Types
// ============================================

/**
 * Error categories for server adapter errors
 */
export const ErrorCategory = {
  CONFIG: "CONFIG",
  VALIDATION: "VALIDATION",
  EXECUTION: "EXECUTION",
  EXTERNAL: "EXTERNAL",
  RATE_LIMIT: "RATE_LIMIT",
  AUTHENTICATION: "AUTHENTICATION",
  AUTHORIZATION: "AUTHORIZATION",
  STREAMING: "STREAMING",
  WEBSOCKET: "WEBSOCKET",
} as const;

export type ErrorCategoryType =
  (typeof ErrorCategory)[keyof typeof ErrorCategory];

/**
 * Error severity levels
 */
export const ErrorSeverity = {
  LOW: "LOW",
  MEDIUM: "MEDIUM",
  HIGH: "HIGH",
  CRITICAL: "CRITICAL",
} as const;

export type ErrorSeverityType =
  (typeof ErrorSeverity)[keyof typeof ErrorSeverity];

/**
 * Server adapter error codes
 */
export const ServerAdapterErrorCode = {
  // Configuration errors
  INVALID_CONFIG: "SERVER_ADAPTER_INVALID_CONFIG",
  MISSING_DEPENDENCY: "SERVER_ADAPTER_MISSING_DEPENDENCY",
  FRAMEWORK_INIT_FAILED: "SERVER_ADAPTER_FRAMEWORK_INIT_FAILED",

  // Route errors
  ROUTE_NOT_FOUND: "SERVER_ADAPTER_ROUTE_NOT_FOUND",
  ROUTE_CONFLICT: "SERVER_ADAPTER_ROUTE_CONFLICT",
  INVALID_ROUTE: "SERVER_ADAPTER_INVALID_ROUTE",

  // Execution errors
  HANDLER_ERROR: "SERVER_ADAPTER_HANDLER_ERROR",
  TIMEOUT: "SERVER_ADAPTER_TIMEOUT",
  MIDDLEWARE_ERROR: "SERVER_ADAPTER_MIDDLEWARE_ERROR",

  // Rate limit errors
  RATE_LIMIT_EXCEEDED: "SERVER_ADAPTER_RATE_LIMIT_EXCEEDED",

  // Authentication/Authorization errors
  AUTH_REQUIRED: "SERVER_ADAPTER_AUTH_REQUIRED",
  AUTH_INVALID: "SERVER_ADAPTER_AUTH_INVALID",
  FORBIDDEN: "SERVER_ADAPTER_FORBIDDEN",

  // Streaming errors
  STREAM_ERROR: "SERVER_ADAPTER_STREAM_ERROR",
  STREAM_ABORTED: "SERVER_ADAPTER_STREAM_ABORTED",

  // WebSocket errors
  WEBSOCKET_ERROR: "SERVER_ADAPTER_WEBSOCKET_ERROR",
  WEBSOCKET_CONNECTION_FAILED: "SERVER_ADAPTER_WEBSOCKET_CONNECTION_FAILED",

  // Validation errors
  VALIDATION_ERROR: "SERVER_ADAPTER_VALIDATION_ERROR",
  SCHEMA_ERROR: "SERVER_ADAPTER_SCHEMA_ERROR",

  // Server lifecycle errors
  START_FAILED: "SERVER_ADAPTER_START_FAILED",
  STOP_FAILED: "SERVER_ADAPTER_STOP_FAILED",
  ALREADY_RUNNING: "SERVER_ADAPTER_ALREADY_RUNNING",
  NOT_RUNNING: "SERVER_ADAPTER_NOT_RUNNING",
} as const;

export type ServerAdapterErrorCodeType =
  (typeof ServerAdapterErrorCode)[keyof typeof ServerAdapterErrorCode];

/**
 * Error context for server adapter errors
 */
export type ServerAdapterErrorContext = {
  category: ErrorCategoryType;
  severity: ErrorSeverityType;
  retryable: boolean;
  retryAfterMs?: number;
  requestId?: string;
  path?: string;
  method?: string;
  details?: Record<string, unknown>;
  cause?: Error;
};

// Voice pipeline frame type
export type Frame =
  | { type: "audio"; data: Int16Array }
  | { type: "vad_start" }
  | { type: "vad_stop" }
  | { type: "transcript"; text: string; final: boolean }
  | { type: "llm_token"; text: string }
  | { type: "tts_audio"; data: Buffer }
  | { type: "interrupt" };

// =============================================================================
// SERVER VALIDATION TYPES (moved from server/utils/validation.ts)
// =============================================================================

/**
 * Standardized error response format
 */
export type ErrorResponse = {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
  metadata?: {
    timestamp: string;
    requestId?: string;
  };
  httpStatus?: number;
};

/**
 * Generic validation result with type-safe data or error.
 * Named ServerValidationResult to avoid collision with tools.ts ValidationResult.
 */
export type ServerValidationResult<T> =
  | { success: true; data: T; error?: undefined }
  | { success: false; error: ErrorResponse; data?: undefined };

/**
 * Session middleware configuration
 *
 * The middleware only has an effect on a server that carries middleware state
 * (`ServerAdapterConfig.carryMiddlewareState`, which `registerAllRoutes()`
 * turns on when given `perUserAuth`); without it the handler does not see the
 * session it sets, except on Hono for a request whose client sent its own
 * `X-Request-ID`, which shares one context with the handler either way (with
 * `perUserAuth` off, the agent routes can then use that session).
 */
export type ServerSessionConfig = {
  /**
   * Header that carries the session id (default: "X-Session-Id"). A header
   * holding an invalid id is a 400; an empty one counts as absent. The default
   * is in the servers' default CORS allowed headers; a different name is not,
   * so a browser client on another origin needs it added to `cors.headers`.
   */
  headerName?: string;

  /**
   * Cookie that carries the session id, read when the header is absent or
   * empty. Off by default: a cookie is sent by the browser on its own, so
   * enabling it is the operator's decision. A cookie holding an invalid id is
   * ignored, as if absent, rather than failing the request.
   */
  cookieName?: string;

  /** Skip the middleware for certain paths */
  skipPaths?: string[];
};

/**
 * Authentication configuration
 */

export type ServerServerAuthConfig = {
  /** Authentication type */
  type: "bearer" | "api-key" | "basic" | "custom";

  /**
   * Token validation function
   * Returns user information if valid, throws or returns null if invalid
   */
  validate: (token: string, ctx: ServerContext) => Promise<AuthResult | null>;

  /** Header name for token (default: "Authorization" for bearer, "X-API-Key" for api-key) */
  headerName?: string;

  /** Skip authentication for certain paths */
  skipPaths?: string[];

  /** Custom error message */
  errorMessage?: string;

  /**
   * Optional token extractor for custom authentication schemes
   * Only used when type is "custom"
   */
  extractToken?: (ctx: ServerContext) => string | null;

  /**
   * Skip authentication for dev playground requests during development.
   * When true (default), a request with an x-neurolink-dev-playground or
   * x-neurolink-playground header set to "true" bypasses authentication and
   * receives a default developer user context (`id: "playground"`,
   * `roles: ["developer"]`).
   *
   * Only applies when `process.env.NODE_ENV` is exactly `"development"`,
   * read on every request. With NODE_ENV unset, `"production"`, `"test"` or
   * any other value the header is ignored and the request must authenticate
   * as usual. Set this to `false` to refuse the header even in development.
   *
   * @default true
   */
  skipDevPlayground?: boolean;
};

/**
 * Cache configuration
 */

export type ServerCacheConfig = {
  /** Default TTL in milliseconds */
  ttlMs: number;

  /** Maximum cache size (number of entries) */
  maxSize?: number;

  /**
   * Custom key generator
   * Default: method + path + sorted query params
   */
  keyGenerator?: (ctx: ServerContext) => string;

  /**
   * Methods to cache (default: GET only)
   */
  methods?: string[];

  /**
   * Paths to cache (default: all paths)
   */
  paths?: string[];

  /**
   * Paths to exclude from caching
   */
  excludePaths?: string[];

  /**
   * Custom cache store
   * Default: in-memory store
   */
  store?: CacheStore;

  /**
   * Whether to include query params in cache key
   * Default: true
   */
  includeQuery?: boolean;

  /**
   * Custom TTL per path pattern
   */
  ttlByPath?: Record<string, number>;
};

/**
 * Base data stream event
 */

export type DataStreamEvent = {
  type: DataStreamEventType;
  id?: string;
  timestamp: number;
  data: unknown;
};

export type AuthResult = {
  /** User ID */
  id: string;

  /** User email (optional) */
  email?: string;

  /** User roles (optional) */
  roles?: string[];

  /**
   * `true` when this identity stands for every holder of one credential, such
   * as a shared API key, rather than one person. Carried to `ctx.user.shared`;
   * see `AuthenticatedUser.shared`.
   */
  shared?: boolean;

  /** Additional user data */
  metadata?: Record<string, unknown>;
};

export type CacheStore = {
  get(key: string): Promise<CacheEntry | undefined>;
  set(key: string, entry: CacheEntry): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
};

export type DataStreamEventType =
  | "text-start"
  | "text-delta"
  | "text-end"
  | "tool-call"
  | "tool-result"
  | "data"
  | "error"
  | "finish";

export type CacheEntry = {
  data: unknown;
  createdAt: number;
  ttlMs: number;
  headers?: Record<string, string>;
};

/** Voice-server conversation turn — superset role set. */
export type Message = {
  role: "system" | "user" | "assistant";
  content: string;
};

/** Subset of Message that excludes the system role (assistant+user only). */
export type ConversationMessage = {
  role: "user" | "assistant";
  content: string;
};

// =============================================================================
// OPENAPI GENERATOR (from server/openapi/generator.ts)
// =============================================================================

/** Configuration passed to the OpenAPI spec generator. */
export type OpenAPIGeneratorConfig = {
  info?: {
    title?: string;
    version?: string;
    description?: string;
  };
  servers?: Array<{
    url: string;
    description?: string;
  }>;
  includeSecurity?: boolean;
  basePath?: string;
  additionalTags?: Array<{
    name: string;
    description: string;
  }>;
  customSchemas?: Record<string, JsonObject>;
  routes?: RouteDefinition[];
};

/** Structured OpenAPI 3.1 specification object. */
export type OpenAPISpec = {
  openapi: "3.1.0";
  info: JsonObject;
  servers: JsonObject[];
  tags: JsonObject[];
  paths: Record<string, JsonObject>;
  components: {
    schemas: Record<string, JsonObject>;
    securitySchemes?: Record<string, JsonObject>;
    parameters?: Record<string, JsonObject>;
  };
  security?: JsonObject[];
};

// =============================================================================
// ROUTE HELPERS (from server/routes/index.ts)
// =============================================================================

/** Options for createAllRoutes / createRoutes. */
export type CreateRoutesOptions = {
  enableSwagger?: boolean;
  getRoutes?: () => RouteDefinition[];
  /** Enable every proxy door: Claude, OpenAI, Codex and Gemini. */
  proxy?: boolean;
  claudeProxy?: boolean;
  openaiProxy?: boolean;
  /**
   * Enable the Codex door on its own.
   *
   * Codex was reachable only from `neurolink proxy start` until this existed —
   * `createAllRoutes` mounted two of the doors, so an SDK consumer could not
   * expose it even deliberately.
   */
  codexProxy?: boolean;
  /** Enable the Gemini door on its own, for the same reason. */
  geminiProxy?: boolean;
  /**
   * Inbound authentication for the Claude and Codex proxy route groups. The
   * token defaults to `NEUROLINK_PROXY_INBOUND_TOKEN`; `allowUnauthenticated`
   * falls back to the top-level `allowUnauthenticated`. Mounting a proxy door
   * with neither logs a loud warning, because anyone who reaches the port can
   * spend the pooled subscriptions.
   */
  proxyAuth?: ProxyInboundAuthOptions;
  /**
   * Runtime config provider for engines that read it (currently: Codex
   * outbound fallback). NOTE: this option alone cannot make the Codex
   * outbound fallback's `anthropic` target reachable — that leg dispatches
   * through an in-process loopback (`loopbackPort` / `internalDispatch`)
   * that only `createCodexProxyRoutes`' direct, non-`CreateRoutesOptions`
   * parameters carry (the CLI's `neurolink proxy start` wires them; this
   * generic SDK route surface deliberately does not gain a new option for
   * it). Enabling the feature with an `anthropic` target here logs one
   * startup warning and then fails every such request at attempt time. A
   * `vertex`-only configuration is unaffected. See
   * docs/features/codex-proxy-support.md.
   */
  runtimeConfigProvider?: ProxyRuntimeConfigProvider;
  /**
   * Options for the transcription routes (`POST <basePath>/agent/transcribe`
   * and the OpenAI-compatible `POST /v1/audio/transcriptions`), which are
   * always mounted.
   */
  transcribe?: ServerTranscribeRouteOptions;
  /**
   * The authenticated OTLP/HTTP ingestion routes,
   * `POST /opentelemetry/v1/{logs,traces,metrics}`. Mounted always; without
   * a forward target (`NEUROLINK_TELEMETRY_OTLP_ENDPOINT`) they answer 404
   * `TELEMETRY_DISABLED`.
   */
  telemetry?: ServerTelemetryRouteOptions;
  /**
   * Options for the agent routes (`POST <basePath>/agent/execute` and
   * `/agent/stream`): where local-path attachments may be read from, and how
   * large an attachment may be. Whose identity the routes trust is decided by
   * the top-level `perUserAuth`, which is why it is not accepted here.
   */
  agent?: Omit<ServerAgentRouteOptions, "perUserAuth">;
  /**
   * `false` leaves the tool routes (`GET/POST <basePath>/tools/*`) out. They
   * execute whatever the server's registry holds, including the built-in
   * filesystem tools when those are enabled, so a server that only generates
   * text has no reason to mount them. Default: mounted.
   */
  tools?: boolean;
  /**
   * Serve the tool and MCP execution routes to callers the server has not
   * authenticated. By default those routes answer 403 whenever the server has
   * no authentication middleware (see `hasAuthentication`), because they run
   * tools and remove MCP servers on behalf of anyone who can reach the port.
   * `true` restores the open behaviour for a server that is protected some
   * other way (a reverse proxy, a private network). The environment variable
   * `NEUROLINK_SERVER_ALLOW_UNAUTHENTICATED=1` has the same effect.
   */
  allowUnauthenticated?: boolean;
  /**
   * Tells the tool and MCP execution routes whether the server authenticates
   * its callers; read on every request. `registerAllRoutes()` supplies one
   * that asks the adapter for middleware marked `authenticates: true`. With
   * neither this nor `allowUnauthenticated`, `createAllRoutes()` cannot tell
   * and leaves those routes open, as before.
   */
  hasAuthentication?: () => boolean;
  /**
   * Set to `true` when the authentication middleware identifies individual
   * people (one credential per person). The agent routes then take `userId`
   * and the session only from the authenticated user and ignore the request
   * body's, on every adapter and for every request; a request with no
   * authenticated user gets neither. The memory routes scope every session to
   * that user too (see `ServerMemoryRouteOptions`). Any truthy value turns it
   * on.
   *
   * **A server with per-person authentication must set this.** Left at the
   * default (`false`) requests choose `userId` and `sessionId` in the body, so
   * any authenticated caller can name another person there and act as them,
   * and the memory routes ignore who is calling. The agent routes have one
   * exception, Hono, where a request whose client sent its own
   * `X-Request-ID` header reaches the handler with the middleware's context and
   * an authenticated `ctx.user` wins over the body, as before, and so on a
   * context the built-in adapters did not build (your own adapter, a handler
   * called directly); only this flag, with `carryMiddlewareState` on, makes the agent routes take
   * the user from `ctx.user` everywhere. When the server carries middleware state, the first time a
   * request served from the body names a different `userId` than its
   * `ctx.user`, the routes log a warning (once per instance); with `carryMiddlewareState`
   * off the handler has no `ctx.user` to compare, and there is no warning.
   * Leave it unset for no authentication or one shared
   * API key, such as `neurolink serve` with `NEUROLINK_SERVER_API_KEY`:
   * requests choose `userId` and `sessionId` in the body. Middleware for a
   * shared key should set `shared: true` on the `AuthenticatedUser` it
   * returns, which keeps the warning quiet.
   *
   * This is the one switch for a server built with `registerAllRoutes` /
   * `createAllRoutes`: every route group that scopes by identity reads it from
   * here, so it cannot be set for the agent routes alone. `registerAllRoutes`
   * also turns on the server's `carryMiddlewareState` when this is set, since
   * the routes need the user in the handler; `createAllRoutes` returns route
   * groups only, so a caller that registers them itself must create the server
   * with `carryMiddlewareState: true`; with `carryMiddlewareState` off, a `perUserAuth`
   * request has a user only on Hono when the client sent its own
   * `X-Request-ID`, and every other request runs as anonymous.
   */
  perUserAuth?: boolean;
  /**
   * Options for the conversation-memory routes (`<basePath>/memory/*`): which
   * roles are admins when `perUserAuth` is on. Whether the routes are scoped is
   * decided by the top-level `perUserAuth`, so it is not accepted here.
   */
  memory?: Omit<ServerMemoryRouteOptions, "perUserAuth">;
  /**
   * Mount the dashboard routes (`<basePath>/auth/*`, `<basePath>/dashboard/*`)
   * on this runtime. The runtime comes from `createDashboardRuntime()`, and
   * the same instance must back the dashboard authentication middleware, so
   * that the session a login creates is the one the middleware resolves. A
   * server that mounts these should also pass `perUserAuth: true`.
   */
  dashboard?: ServerDashboardRuntime;
};

/**
 * Everything the dashboard's middleware and routes share: the resolved
 * configuration, the pglite-backed store, the session service (one instance,
 * so memory-backed sessions are visible to both), the OIDC client, the budget
 * and the credentials resolver. Built once per server by
 * `createDashboardRuntime()`; `close()` releases the store.
 */
export type ServerDashboardRuntime = {
  config: DashboardConfig;
  store: DashboardStore;
  sessions: DashboardSessionService;
  oidc: DashboardOidcClient;
  budget: DashboardBudget;
  credentials: DashboardCredentialsResolver;
  /** App sign-in: authorization codes, access and refresh tokens, grants. */
  appAuth: DashboardAppAuthService;
  /** Operators' overrides of the voice server's settings (the "Voice server" page). */
  serverSettings: DashboardServerSettingsService;
  /** The summary an external watchdog polls, and the response counts behind it. */
  monitor: DashboardMonitor;
  /** Per-person language preferences for transcription, learned from dictations. */
  languages: ServerDashboardLanguagePreferences;
  close: () => Promise<void>;
};

/** The dashboard's language-preference hook, plus the read behind `GET /api/dashboard/languages`. */
export type ServerDashboardLanguagePreferences =
  ServerSTTLanguagePreferences & {
    myLanguages: (userId: string) => Promise<DashboardMyLanguages>;
  };

/**
 * A directory of files an adapter serves as-is, with a single-page-app
 * fallback. See `BaseServerAdapter.registerStaticDirectory`.
 */
/**
 * A path prefix forwarded as-is to another HTTP service on this host (the
 * dashboard's OpenObserve at `/openobserve`). See
 * `BaseServerAdapter.registerReverseProxy`.
 */
export type ServerReverseProxyOptions = {
  /** URL prefix, e.g. `/openobserve`; requests under it are forwarded. */
  prefix: string;
  /** Origin to forward to, e.g. `http://127.0.0.1:5090`. */
  target: string;
  /** Keep the prefix on the forwarded path (the target serves under it). Default `false`. */
  keepPrefix?: boolean;
  /**
   * Decides each request from its headers: `"allow"`, `"login"` (a
   * browser with no session; it is redirected to `loginPath`) or
   * `"forbidden"`.
   */
  authorize: (
    headers: Record<string, string | undefined>,
    request: { method: string },
  ) => Promise<"allow" | "login" | "forbidden">;
  /** Where a `"login"` page request is sent, with `?return_to=`. */
  loginPath: string;
  /** Cookie names removed before forwarding (the dashboard's own session). */
  stripCookies?: readonly string[];
  /**
   * The `Authorization` schemes forwarded to the target (case-insensitive,
   * e.g. `["basic"]`); a header with any other scheme is dropped. Omitted,
   * the header is forwarded as it came.
   */
  forwardAuthorizationSchemes?: readonly string[];
};

export type ServerStaticDirectoryOptions = {
  /** URL prefix the directory is mounted at; `/` for the whole site. */
  prefix: string;
  /** Absolute path of the directory. */
  dir: string;
  /**
   * File served for a `GET` whose path names no file and has no extension
   * (`/agents/42` → `index.html`), so client-side routing works on reload.
   * Served with `Cache-Control: no-cache`. Omitted: such a request is a 404.
   */
  fallback?: string;
  /**
   * Files under this path (relative to `dir`, e.g. `_app/immutable`) carry
   * `Cache-Control: public, max-age=31536000, immutable`; their names embed a
   * content hash.
   */
  immutablePathPrefix?: string;
  /**
   * URL prefixes the static handler never answers for, so the API keeps
   * priority and an unknown API path is a JSON 404 rather than the fallback
   * page. The CLI passes its base path and `/v1`.
   */
  excludePrefixes?: string[];
};

// =============================================================================
// MEMORY ROUTES (from server/routes/memoryRoutes.ts)
// =============================================================================

/** Options for `createMemoryRoutes()`. */
export type ServerMemoryRouteOptions = {
  /**
   * Set to `true` when the authentication middleware identifies individual
   * people (one credential per person). Every memory route but
   * `GET <basePath>/memory/health` then needs an authenticated user (`401`
   * without one, or with an empty id) and is scoped to it: a caller reaches
   * only its own sessions, and statistics and clear-all need an admin role.
   * Any truthy value turns it on.
   *
   * Leave it unset (default `false`) for no authentication or one shared API
   * key, such as `neurolink serve` with `NEUROLINK_SERVER_API_KEY`. A shared key
   * names no person, so the routes do not read `ctx.user` at all and behave as
   * they always have: `?userId=` chooses the user on Redis, in-memory sessions
   * are keyed by id alone, and statistics and clear-all are open to every
   * caller that passes your authentication.
   *
   * The routes can only read `ctx.user` if the adapter hands it to the handler,
   * which it does when the server carries middleware state.
   * `registerAllRoutes` turns that on when given `perUserAuth`; a caller that
   * registers `createMemoryRoutes` itself must create the server with
   * `carryMiddlewareState: true`, or every request but `GET /memory/health` is
   * answered `401`.
   *
   * "Only its own sessions" holds on every manager because the routes refuse a
   * `:` (400) in the authenticated user's id, an admin's `?userId=` and the
   * session id: the Redis manager joins user and session unescaped as
   * `<keyPrefix><userId>:<sessionId>`, where user `a` asking for session `b:c`
   * would otherwise reach user `a:b`'s session `c`. A deployment whose user ids
   * contain `:` cannot use the scoped routes. On Redis a session created
   * without a `userId` shares the key of a user whose id is `session-only`, so
   * do not issue that id.
   */
  perUserAuth?: boolean;
  /**
   * Roles allowed to read another user's sessions, read memory statistics and
   * clear every session. Default `["admin"]`. Only consulted with
   * `perUserAuth`.
   *
   * On Redis, sessions are keyed per user, so an admin reaches another user's
   * session by naming that user in `?userId=` (without it the admin's own
   * sessions). A session created without a `userId` is stored under
   * `<keyPrefix>session-only:<sessionId>`, the key of a user named
   * `session-only`: an admin reaches it by naming `?userId=session-only` (so
   * does an ordinary user whose own id is `session-only`), no other name
   * reaches it, and clear-all removes it. The in-memory manager lists every
   * session for an admin.
   */
  adminRoles?: string[];
};

/**
 * Who is calling a memory route. `user` is the authenticated user the request
 * is scoped to, and `undefined` when the routes are unscoped (no `perUserAuth`).
 */
export type ServerMemoryActor = {
  user: AuthenticatedUser | undefined;
  admin: boolean;
};

/**
 * Options of the route groups that act on the host (tool execution, MCP
 * server execution and removal). `createAllRoutes` derives them from
 * `CreateRoutesOptions.allowUnauthenticated` / `hasAuthentication`.
 */
export type ServerSensitiveRouteOptions = {
  /**
   * Whether the server authenticates its callers, read on every request. When
   * it answers `false` the execution routes refuse with 403. Omitted, the
   * routes cannot tell and stay open.
   */
  hasAuthentication?: () => boolean;
  /** Serve the execution routes to unauthenticated callers regardless. */
  allowUnauthenticated?: boolean;
};

/** `neurolink serve` flags that relax its network hardening. */
export type ServerServeHardeningArgs = {
  /**
   * `--allow-unauthenticated`: listen on a non-loopback host without
   * `NEUROLINK_SERVER_API_KEY`, and serve the tool and MCP execution routes
   * to anyone who can reach the port.
   */
  allowUnauthenticated?: boolean;
  /**
   * `--enable-builtin-tools`: keep NeuroLink's built-in tools (file reads and
   * writes under the server's working directory among them) in the server's
   * registry. Off by default, so `/tools/execute` and the agent routes cannot
   * reach the host's filesystem.
   */
  enableBuiltinTools?: boolean;
};

/** What a route may tell the client about a failure, with the status to send it under. */
export type ServerClientFacingError = {
  code: string;
  message: string;
  status: number;
};

/** What `resolveClientAddress()` needs to name the client of a request. */
export type ServerClientAddressInput = {
  /** The TCP peer, as the runtime reports it. */
  remoteAddress: string | undefined;
  /** The request's `X-Forwarded-For` header, if any. */
  forwardedFor: string | undefined;
  /** Consult `forwardedFor` at all. */
  trustProxy: boolean;
  /** Reverse proxies whose hops are skipped from the right of `forwardedFor`. */
  trustedProxies: readonly string[];
};

// =============================================================================
// TRANSCRIBE ROUTES (from server/routes/transcribeRoutes.ts)
// =============================================================================

/** Options for `createTranscribeRoutes()`. */
/**
 * What `GET /agent/transcribe/providers` reports: the engines this server
 * can transcribe with, which one a request without a provider gets, and the
 * models behind the correction layer. Never a key or a URL with a secret.
 */
export type ServerTranscribeCapabilities = {
  /** The provider a request without one goes to. */
  default: string;
  providers: Array<{
    name: string;
    /** `builtin` ships with NeuroLink, `endpoint` comes from `NEUROLINK_STT_ENDPOINTS`, `registered` was added at runtime. */
    kind: "builtin" | "endpoint" | "registered";
    model?: string;
    /** The endpoint can answer a language verdict without transcribing (batch probe). */
    languageProbe?: boolean;
    /** The endpoint takes a language prior between utterances. */
    languagePrior?: boolean;
  }>;
  correction: {
    /** The decision model that judges dictionary candidates; `null` when none is configured (the dictionary is then applied as is). */
    decision: { provider: string; model: string } | null;
    /** The text model of the rewrite; `provider` is `null` when the instance default applies. */
    rewrite: { provider: string | null; model: string | null };
  };
};

export type ServerTranscribeRouteOptions = {
  /**
   * Directories a request's `audioPath` may point into. Empty or omitted (the
   * default) refuses every `audioPath`: a server must not read its own disk
   * on a caller's say-so unless the operator names where.
   */
  allowedAudioRoots?: string[];
  /** Largest audio accepted, decoded, in bytes. Default 50 MB. */
  maxAudioBytes?: number;
  /**
   * Prefix of the OpenAI-compatible route. Default `""`, so the route is
   * `/v1/audio/transcriptions` and an OpenAI client pointed at
   * `http://host:port/v1` works unchanged.
   */
  openaiBasePath?: string;
  /**
   * The STT evaluation collector, `POST <openaiBasePath>/v1/evals/stt`.
   * Off by default: it stores every transcript a caller posts and lets any
   * caller read them back. Pass an options object (`{}` for the defaults) to
   * mount it, or set `NEUROLINK_STT_EVAL_ENABLED=1`; `false` keeps it off
   * whatever the environment says.
   */
  evals?: ServerSTTEvalOptions | false;
  /** When the collector is mounted, its operator read side is put here (the dashboard's analytics read it). */
  evalReaderSlot?: ServerSTTEvalReaderSlot;
  /**
   * Where `POST /v1/evals/stt/events` keeps app events (mounted with the
   * collector). Default: memory, plus `<NEUROLINK_STT_EVAL_DIR>/events.jsonl`
   * when that is set. The dashboard passes its pglite-backed store.
   */
  eventStore?: ServerSTTEventStore;
  /** Requests per window per caller for the events route; default 60 per 15 minutes, `NEUROLINK_STT_EVENTS_RATE_LIMIT`. */
  eventsRateLimit?: ServerUserRateLimitConfig;
  /**
   * Called after each successful HTTP transcription, with the caller's
   * context; the dashboard counts it on the user's ledger. Never awaited.
   */
  onTranscribed?: (ctx: ServerContext, info: ServerTranscribedInfo) => void;
  /** Per-user language preferences for HTTP transcriptions; see `ServerSTTLanguagePreferences`. */
  languagePreferences?: ServerSTTLanguagePreferences;
};

/** What `onTranscribed` learns about a finished transcription. */
export type ServerTranscribedInfo = {
  provider: string;
  model?: string;
  route: string;
};

/** A store of app events: idempotent by (owner, event id). */
export type ServerSTTEventStore = {
  accept(
    client: DashboardSttEventClient,
    events: DashboardSttEventInput[],
    owner: DashboardSttEventOwner,
  ): Promise<DashboardSttEventsAccepted>;
  query(query: DashboardSttEventsPageQuery): Promise<DashboardSttEventRecord[]>;
  /** Events at or after `sinceSeconds`, by type (every owner). */
  countByType(sinceSeconds: number): Promise<Record<string, number>>;
};

/** A fixed-window request limit, per caller. */
export type ServerUserRateLimitConfig = {
  maxRequests: number;
  windowMs: number;
};

/** One request counted against a per-caller limit. */
export type ServerUserRateLimitDecision = {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Epoch milliseconds the window resets. */
  resetAt: number;
};

/** What the OTLP request log listens to: an adapter's `request` and `response` events. */
export type ServerRequestLogEmitter = {
  on(
    event: "request",
    listener: (payload: ServerAdapterEvents["request"]) => void,
  ): unknown;
  on(
    event: "response",
    listener: (payload: ServerAdapterEvents["response"]) => void,
  ): unknown;
};

/** The three OTLP signals. */
export type ServerOtlpSignal = "logs" | "traces" | "metrics";

/** Where `/opentelemetry/*` forwards to: an OTLP/HTTP base and the headers to send. */
export type ServerTelemetryForwardConfig = {
  /** OTLP/HTTP base; `/v1/<signal>` is appended. */
  endpoint: string;
  headers: Record<string, string>;
};

/** Options of the OTLP ingestion routes. */
export type ServerTelemetryRouteOptions = {
  /** Forward target; default from `NEUROLINK_TELEMETRY_OTLP_ENDPOINT` / `_HEADERS`; `null` turns forwarding off. */
  forward?: ServerTelemetryForwardConfig | null;
  /** Requests per window per caller; default 1200 per 15 minutes, `NEUROLINK_TELEMETRY_RATE_LIMIT`. */
  rateLimit?: ServerUserRateLimitConfig;
  /** Largest body, compressed or not; default 5 MiB. */
  maxBodyBytes?: number;
  fetch?: typeof fetch;
};

/** The identity stamped onto ingested telemetry. */
export type ServerTelemetryIdentity = {
  id: string;
  email?: string;
};

/** Why an OTLP payload could not be stamped. */
export type ServerOtlpStampFailure =
  | "too_large"
  | "unsupported_media_type"
  | "bad_payload";

/** A decoded protobufjs message: its fields, as plain properties. */
export type ServerOtlpProtoMessage = Record<string, unknown>;

/** One generated protobufjs message type. */
export type ServerOtlpProtoType = {
  decode(bytes: Uint8Array): ServerOtlpProtoMessage;
  encode(message: ServerOtlpProtoMessage): { finish(): Uint8Array };
};

/** The part of `@opentelemetry/otlp-transformer`'s generated root the ingestion routes use. */
export type ServerOtlpProtoRoot = {
  opentelemetry: {
    proto: {
      collector: {
        logs: { v1: { ExportLogsServiceRequest: ServerOtlpProtoType } };
        trace: { v1: { ExportTraceServiceRequest: ServerOtlpProtoType } };
        metrics: { v1: { ExportMetricsServiceRequest: ServerOtlpProtoType } };
      };
    };
  };
};

/** A validated `POST /v1/evals/stt/events` body, or why it was refused. */
export type ServerSTTEventsParse =
  | {
      ok: true;
      client: DashboardSttEventClient;
      events: DashboardSttEventInput[];
    }
  | { ok: false; status: number; code: string; message: string };

/** What decoding, stamping and re-encoding one OTLP payload produced. */
export type ServerOtlpStampResult = {
  body: Uint8Array;
  contentType: "application/json" | "application/x-protobuf";
  /** `service.name` of the first resource, when one is set. */
  serviceName?: string;
};

/** Where and how much the STT evaluation collector keeps. */
export type ServerSTTEvalOptions = {
  /**
   * Directory for one JSON-lines file per call, replayed on start. Default
   * `NEUROLINK_STT_EVAL_DIR`; without either, calls live in memory only.
   */
  dir?: string;
  /** Calls held in memory; the least recently updated are evicted (still on disk). Default 1000. */
  maxCalls?: number;
  /** Segments kept per call; later new ids are counted as `ignored`. Default 50,000. */
  maxSegmentsPerCall?: number;
  /**
   * Bytes of segment text and metadata held in memory across every call;
   * when a batch pushes the total over it the least recently updated calls
   * are evicted (still on disk when `dir` is set). Default 64 MiB.
   */
  maxBytes?: number;
};

/** One finalized transcript segment, from the STT people saw or the one run alongside it. */
export type ServerSTTEvalSegment = {
  /** Stable per segment: a resend with the same id replaces it. */
  id: string;
  /** `primary` = shown to users, `shadow` = run for evaluation only. */
  source: "primary" | "shadow";
  model: string;
  participant_identity: string;
  participant_name?: string;
  text: string;
  language?: string | null;
  /** Epoch seconds, when the STT reports timings. */
  start_time?: number | null;
  end_time?: number | null;
  /** Epoch seconds the sender received the final. */
  received_at: number;
};

/** Body of `POST /v1/evals/stt`: one batch of a call's segments. */
export type ServerSTTEvalBatchRequest = {
  call_id: string;
  room?: string;
  /** 1, 2, … per call. Numbers may skip when a send failed and was folded into the next. */
  batch: number;
  /** True on the batch sent after the last participant left. */
  final?: boolean;
  models: { primary: string; shadow: string };
  segments: ServerSTTEvalSegment[];
};

/** One line of a call's JSON-lines file: the batch as sent, plus who sent it when the server knew. */
export type ServerSTTEvalStoredBatch = ServerSTTEvalBatchRequest & {
  owner?: string;
};

/** Answer to `POST /v1/evals/stt`. */
export type ServerSTTEvalBatchResponse = {
  call_id: string;
  batch: number;
  final: boolean;
  /** New segment ids. */
  inserted: number;
  /** Ids already held (a resend), replaced. */
  updated: number;
  /** New ids refused because the call is at `maxSegmentsPerCall`. */
  ignored: number;
  segments: { primary: number; shadow: number };
};

/** One call in `GET /v1/evals/stt`. */
export type ServerSTTEvalCallSummary = {
  call_id: string;
  room: string | null;
  models: { primary: string; shadow: string };
  final: boolean;
  batches: number;
  segments: { primary: number; shadow: number };
  speakers: number;
  first_received_at: number | null;
  last_received_at: number | null;
  /** Epoch ms this server last accepted a batch. */
  updated_at: number;
};

/** One STT's side of a speaker's comparison. */
export type ServerSTTEvalSide = {
  model: string;
  segments: number;
  words: number;
  /** Languages the STT reported, most frequent first. */
  languages: string[];
  /** Mean seconds from the end of speech to the final, when the STT reports timings. */
  mean_latency_s: number | null;
};

/**
 * Agreement between the two STTs for one speaker. Neither side is ground
 * truth: `disagreement` is the word edit distance between them divided by the
 * primary's word count, so 0 means both wrote the same words.
 */
export type ServerSTTEvalComparison = {
  participant_identity: string;
  participant_name: string;
  primary: ServerSTTEvalSide;
  shadow: ServerSTTEvalSide;
  /** Word edit distance / primary words, on normalized text. Null when the primary wrote nothing. */
  disagreement: number | null;
  /** The same on phonetic word keys, so one STT writing Devanagari and the other Latin is not counted as a difference. */
  phonetic_disagreement: number | null;
  /** `full` aligns the whole speaker; `windowed` aligns 5-minute windows of a long speaker. */
  method: "full" | "windowed";
};

/**
 * Where the STT evaluation collector exports to Langfuse. Read only from the
 * server's environment (`NEUROLINK_STT_EVAL_LANGFUSE_*`): neither a request
 * nor a route option can redirect evaluation data.
 */
export type ServerSTTEvalLangfuseConfig = {
  publicKey: string;
  secretKey: string;
  /** Default `https://cloud.langfuse.com`. */
  baseUrl: string;
  environment?: string;
};

/** One event of Langfuse's public ingestion API (`POST /api/public/ingestion`). */
export type ServerSTTEvalLangfuseEvent = {
  id: string;
  timestamp: string;
  type: "trace-create" | "event-create" | "score-create";
  body: Record<string, unknown>;
};

/** A call as the evaluation store holds it in memory. */
export type ServerSTTEvalCallRecord = {
  callId: string;
  room: string | null;
  models: { primary: string; shadow: string };
  final: boolean;
  batches: Set<number>;
  segments: Map<string, ServerSTTEvalSegment>;
  updatedAt: number;
  /** Approximate bytes the call's segments take in memory; what `maxBytes` budgets. */
  bytes: number;
  /**
   * The authenticated caller that created the call, when the server identified
   * one; the call is then listed and readable only by that caller. `undefined`
   * for a call made under no authentication or a shared key.
   */
  owner?: string;
};

/** Word edit distance between two readings, and the reference's word count. */
export type ServerSTTEvalAlignment = { distance: number; refWords: number };

/** `GET /v1/evals/stt/:callId`. */
export type ServerSTTEvalReport = ServerSTTEvalCallSummary & {
  /** Over every speaker: summed edit distances / summed primary words. */
  overall: {
    disagreement: number | null;
    phonetic_disagreement: number | null;
  };
  speakers_compared: ServerSTTEvalComparison[];
  /** Present with `?segments=true`, ordered by time. */
  segment_list?: ServerSTTEvalSegment[];
};

/**
 * Body of `POST <basePath>/agent/transcribe`. Exactly one of `audio`,
 * `audioUrl` or `audioPath`. There is no `credentials` field: a caller cannot
 * swap in its own key or point an engine at another host.
 */
export type ServerTranscribeRequest = {
  /** Base64 audio, or a `data:` URL. */
  audio?: string;
  /** `http(s)` URL the server downloads (SSRF-guarded, size-capped). */
  audioUrl?: string;
  /** Server-local path; refused unless it lies under `allowedAudioRoots`. */
  audioPath?: string;
  format?: TTSAudioFormat;
  provider?: string;
  model?: string;
  language?: string;
  prompt?: string;
  dictionary?: STTDictionaryEntry[];
  correction?: STTCorrectionOptions;
  fallback?: STTFallbackOptions;
  routing?: STTRoutingOptions;
  /** `"utterances"` runs the recording through the live pipeline (see `TranscribeOptions.chunking`). */
  chunking?: "engine" | "utterances";
  /** Renderings in other languages and scripts (see `TranscribeOptions.output`). */
  output?: Omit<STTOutputOptions, "languages"> & { languages: string[] };
  diarization?: boolean;
  wordTimestamps?: boolean;
  timeoutMs?: number;
};

/** The transcribe WebSocket's first text frame: the JSON route's fields without the audio. */
export type ServerTranscribeStreamConfig = Omit<
  ServerTranscribeRequest,
  "audio" | "audioUrl" | "audioPath" | "format"
> & {
  streaming?: STTStreamingOptions;
};

/** One segment of the OpenAI `verbose_json` transcription shape. */
export type ServerOpenAITranscriptionSegment = {
  id: number;
  start: number;
  end: number;
  text: string;
  /** NeuroLink extension: speaker label when diarization ran. */
  speaker?: string;
};

/** One word of the OpenAI `verbose_json` transcription shape. */
export type ServerOpenAITranscriptionWord = {
  word: string;
  start: number;
  end: number;
  /** NeuroLink extension: speaker label when diarization ran. */
  speaker?: string;
};

/**
 * `POST /v1/audio/transcriptions` with `response_format=verbose_json`:
 * OpenAI's shape, plus NeuroLink's extras in snake_case.
 */
export type ServerOpenAITranscriptionResponse = {
  task: "transcribe";
  text: string;
  language?: string;
  duration?: number;
  segments?: ServerOpenAITranscriptionSegment[];
  words?: ServerOpenAITranscriptionWord[];
  /** Engine text before correction. */
  raw: string;
  /** Present when the correction changed the text. */
  corrected?: string;
  decisions?: STTDecisionRecord[];
  engine: STTEngineInfo;
  language_detected?: boolean;
  steps: string[];
  timings: TranscribeTimings;
  /** NeuroLink extension: one rendering per requested output language. */
  outputs?: Record<string, STTOutputRendering>;
  /** NeuroLink extension: dictation ready to type (`format_target`). */
  formatted?: STTFormattedText;
};

/** Options for `attachTranscribeWebSocket()`. */
/** Who an admitted WebSocket upgrade belongs to; stamped on its transcription spans. */
export type ServerUpgradeIdentity = { id: string; email?: string };

/** What a language-preference hook is told about one transcription request. */
export type ServerSTTPreferenceRequest = {
  /** The signed-in user, when the request carried one. */
  userId?: string;
  /** `stream`: the WebSocket; `file`: an HTTP transcription. */
  kind: "stream" | "file";
  /** The request reads only the user's own voice (a dictation, a call's own channel), so its languages are theirs. */
  ownVoice: boolean;
  /** A dictation (named, or recognised by an older client's config): its `corrected` events drive typing. */
  dictation?: boolean;
  /** Languages the request itself named, most used first. */
  languages?: readonly string[];
};

/** `NEUROLINK_STT_PREFERENCES`: off, evaluated and logged only, or applied. */
export type ServerSTTPreferenceMode = "off" | "shadow" | "on";

/** The preferences one request is transcribed with. */
export type ServerSTTPreferenceDecision = {
  /** Code → weight in (0, 1]; see `STTOptions.languagePreferences`. */
  preferences: Record<string, number>;
  /** Engines report what the preferences would choose and answer as without them. */
  shadow: boolean;
};

/** One finished utterance, as the preference hook's `observe` sees it. */
export type ServerSTTLanguageObservation = {
  language?: string;
  languageDetected?: boolean;
  text: string;
  /** Length of the utterance, and of its speech, in seconds. */
  seconds: number;
  speechSeconds?: number;
};

/**
 * Weighs language identification by the speaker's likely languages. `resolve`
 * runs once per request and must answer quickly (it is given 300 ms, then the
 * request goes without); `observe` sees each final and must not throw. Both
 * fail open: a rejection or a throw leaves the transcription as it would be
 * without them.
 */
export type ServerSTTLanguagePreferences = {
  resolve: (
    request: ServerSTTPreferenceRequest,
  ) => Promise<ServerSTTPreferenceDecision | undefined>;
  observe?: (
    request: ServerSTTPreferenceRequest,
    final: ServerSTTLanguageObservation,
  ) => void;
};

export type ServerTranscribeWebSocketOptions = {
  /** Upgrade path. Default `/v1/audio/transcriptions/stream`. */
  path?: string;
  /**
   * Token(s) required on the upgrade, as `Authorization: Bearer <token>` or,
   * for a browser (which cannot set headers), as the subprotocol
   * `neurolink-api-key.<token>` offered next to `neurolink` in
   * `Sec-WebSocket-Protocol` (the realtime path also takes OpenAI's
   * `openai-insecure-api-key.<token>`). `neurolink serve` passes the same keys
   * as its HTTP routes (`NEUROLINK_SERVER_API_KEY`, comma-separated), so one
   * setting guards both.
   */
  authToken?: string | readonly string[];
  /**
   * Also accept the token as `?token=<token>` in the upgrade URL (default:
   * `false`). A URL is written to access logs, proxies and `Referer` headers,
   * so a key carried there leaks; prefer the subprotocol carrier.
   */
  allowQueryToken?: boolean;
  /**
   * Most sockets open at once across every path this attaches (default 100).
   * A further upgrade is answered `503 Service Unavailable` before the
   * handshake, so it costs no transcription engine.
   */
  maxConnections?: number;
  /** Most sockets open at once from one remote address (default 16); the next is answered 503. */
  maxConnectionsPerAddress?: number;
  /**
   * Count `maxConnectionsPerAddress` by the client a trusted reverse proxy names in
   * `X-Forwarded-For`, as the HTTP rate limiter does (default: the TCP peer). Behind a
   * tunnel every socket otherwise shares the tunnel's address and one cap.
   */
  trustProxy?: boolean;
  /** Proxies whose `X-Forwarded-For` hops are skipped from the right; used with `trustProxy`. */
  trustedProxies?: readonly string[];
  /**
   * Admit an upgrade that carries no valid `authToken` when this resolves `true` (the
   * dashboard's session cookie). Consulted only after the token check fails; a rejection
   * or `false` refuses the upgrade with 401.
   */
  authorizeUpgrade?: (
    headers: Record<string, string | string[] | undefined>,
  ) => Promise<boolean | ServerUpgradeIdentity>;
  /**
   * Queued audio bytes per socket above which the socket is paused until the
   * engine catches up (TCP backpressure; default 8 MiB). Audio beyond
   * `maxQueuedBytes` (16 MiB live, 512 MiB in file mode) still closes the
   * socket with 1009.
   */
  highWaterMark?: number;
  /**
   * Queued audio bytes across every socket of this process (default 512 MiB).
   * A socket whose frame would push the total past it is closed with 1013
   * (try again later), so one burst of uploads cannot take the process down.
   */
  maxTotalQueuedBytes?: number;
  /**
   * Serve `mode: "file"` (whole recordings, buffered up to 512 MiB a socket)
   * to callers the server has not authenticated while it listens on a
   * non-loopback address (default: `false`, such a request is refused with
   * 1008). With `authToken` set, or on a loopback listener, file mode is open.
   */
  allowUnauthenticatedFileMode?: boolean;
  /**
   * Require a session secret (default: `false`). A speaker that opens a
   * session may pass `?secret=<value>`; from then on every speaker and
   * listener joining that `?session=` must present the same secret, or is
   * refused with 1008. `true` refuses a new session that sets no secret, so
   * no session can be joined by guessing its id.
   */
  requireSessionSecret?: boolean;
  /**
   * Browser origins allowed to upgrade. A browser always sends `Origin` on a
   * WebSocket upgrade, and an upgrade whose `Origin` is not listed is refused
   * with 403; a request without the header (a non-browser client) is let
   * through, as CORS does not apply to it. Omitted, or containing `"*"`, means
   * any origin. `neurolink serve` passes its `cors.origins` here so one
   * allow-list covers the HTTP routes and the stream.
   */
  allowedOrigins?: readonly string[];
  /** Largest single frame, in bytes. Default 1 MiB. */
  maxPayload?: number;
  /**
   * Listener path of transcription sessions: a socket here reads one
   * session's speakers in its own languages. Default `<path>/subscribe`;
   * `false` turns sessions off (a `?session=` on the stream path is then
   * ignored).
   */
  subscribePath?: string | false;
  /**
   * OpenAI Realtime transcription path (`?intent=transcription`): the
   * protocol of OpenAI's `/v1/realtime`, so any OpenAI-Realtime client — the
   * LiveKit `openai.STT(use_realtime=True)` plugin, Pipecat, the OpenAI SDK —
   * streams to NeuroLink with no adapter. Default `/v1/realtime`; `false`
   * turns it off.
   */
  realtimePath?: string | false;
  /**
   * Profiles a realtime client selects with its `model` name. Merged over
   * `NEUROLINK_STT_REALTIME_PROFILES` (a JSON object of the same shape);
   * these win on a name in both.
   */
  realtimeProfiles?: Readonly<Record<string, ServerSTTRealtimeProfile>>;
  /** Per-user language preferences for streams; see `ServerSTTLanguagePreferences`. */
  languagePreferences?: ServerSTTLanguagePreferences;
};

/**
 * What an OpenAI-Realtime client gets when it names this profile as its
 * `model`. A realtime client can send only a model, a language, a prompt and
 * turn-detection numbers, so everything NeuroLink-specific (engine, fallback,
 * dictionary, correction, output languages) is the operator's, here.
 *
 * A `model` that is no profile but a configured STT provider uses that
 * provider with the defaults; any other name (OpenAI's own
 * `gpt-4o-mini-transcribe`, say) uses the profile named `default`, or the
 * server's defaults when there is none.
 */
export type ServerSTTRealtimeProfile = Omit<
  ServerTranscribeStreamConfig,
  "mode"
> & {
  /**
   * What `…input_audio_transcription.completed` carries: the corrected text
   * (`"corrected"`, default; it waits up to `correctionWaitMs` for the
   * correction, then sends the raw final) or the raw final at once.
   */
  completed?: "corrected" | "final";
  /** Longest wait for the correction before `completed` goes out with the final. Default 3000. */
  correctionWaitMs?: number;
  /**
   * Whether the client's `language` pins the transcription. Default `true`.
   * Note the LiveKit plugin sends `"en"` unless `detect_language=True`.
   */
  clientLanguage?: boolean;
  /**
   * Whether the client's `turn_detection.silence_duration_ms` sets the
   * utterance's closing pause. Default `false`: NeuroLink's endpointer keeps
   * its own (750 ms), since a client default such as LiveKit's 350 ms cuts
   * conversational speech mid-sentence.
   */
  clientTurnDetection?: boolean;
};

/** The parts of a `ws` socket the realtime handler uses. */
export type ServerRealtimeSocket = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(
    event: "message",
    listener: (
      data: Buffer | ArrayBuffer | Buffer[],
      isBinary: boolean,
    ) => void,
  ): unknown;
  on(event: "close" | "error", listener: () => void): unknown;
};

/** What a realtime client configured, read from either session dialect. */
export type ServerRealtimeSessionConfig = {
  dialect: "ga" | "beta";
  rate: number;
  model?: string;
  language?: string;
  prompt?: string;
  silenceMs?: number;
  /**
   * NeuroLink extension (`session.neurolink.format`): where the dictation is
   * typed. Applies when the profile corrects; a stock client never sends it.
   */
  format?: STTFormatOptions;
};

/** One utterance on the realtime wire: a conversation item. */
export type ServerRealtimeItem = {
  utterance: number;
  itemId: string;
  /** `speech_started` went out. */
  started: boolean;
  /** The committed prefix already sent as deltas. */
  sent: string;
  /** Server events held until every earlier item has completed. */
  pending: Array<{ type: string; body: Record<string, unknown> }>;
  finalText?: string;
  engine?: string;
  language?: string;
  languageDetected?: boolean;
  corrected: boolean;
  /** The transcript `completed` will carry, once known. */
  ready?: string;
  done: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

// =============================================================================
// DATA STREAM (from server/streaming/dataStream.ts)
// =============================================================================

/** Data stream finish event. */
export type FinishEvent = DataStreamEvent & {
  type: "finish";
  data: {
    reason?: string;
    usage?: {
      input: number;
      output: number;
      total: number;
    };
  };
};

/** Configuration for DataStreamWriter. */
export type DataStreamWriterConfig = {
  write: (chunk: string) => void | Promise<void>;
  close?: () => void | Promise<void>;
  format?: "sse" | "ndjson";
  includeTimestamps?: boolean;
};

/** Configuration for the DataStreamResponse wrapper. */
export type DataStreamResponseConfig = {
  contentType?: "text/event-stream" | "application/x-ndjson";
  headers?: Record<string, string>;
  keepAliveInterval?: number;
  includeTimestamps?: boolean;
};

/** Options for a single SSE message. */
export type SSEEventOptions = {
  event?: string;
  data: string;
  id?: string;
  retry?: number;
};

// =============================================================================
// VOICE WEBSOCKET (from server/voice/voiceWebSocketHandler.ts)
// =============================================================================

/** Single token emitted by the Soniox STT stream. */
export type SonioxToken = {
  is_final?: boolean;
  text?: string;
};

/** Envelope received from the Soniox STT WebSocket. */
export type SonioxMessage = {
  error?: string;
  status?: string;
  type?: string;
  tokens?: SonioxToken[];
};

/** Control message received from the voice client over WebSocket. */
export type ClientControlMessage = {
  type?: string;
};

/**
 * Structural type for Picovoice Cobra VAD instance.
 * Defined here so the optional `@picovoice/cobra-node` package
 * is not required at typecheck time.
 */
export type CobraInstance = {
  frameLength: number;
  process: (pcm: Int16Array) => number;
  release: () => void;
};

/**
 * Per-WebSocket-connection context object passed to the voice connection
 * handler. Holds shared singletons that all per-connection state derives from.
 *
 * (Server-prefixed per CLAUDE.md Rule 9 — server-tier type.)
 */
export type ServerVoiceConnectionCtx = {
  neurolink: NeuroLink;
  accessKey: string;
};

/**
 * Per-session mutable state for one voice WebSocket connection.
 *
 * Threaded through the voice connection helper functions so each connection
 * has fully isolated turn / TTS / VAD / barge-in state. The class types
 * (`FrameBus`, `TurnManager`, `CartesiaStream`) are imported as types here so
 * that this file remains the single source of truth — consumers import this
 * type via the barrel and do not redefine it locally.
 *
 * (Server-prefixed per CLAUDE.md Rule 9 — server-tier type.)
 */
export type ServerVoiceSessionState = {
  cobra: CobraInstance | null;
  FRAME_LENGTH: number;
  FRAME_BYTES: number;
  bus: import("../server/voice/frameBus.js").FrameBus;
  turnManager: import("../server/voice/turnManager.js").TurnManager;
  sonioxWs: import("ws").WebSocket | null;
  keepAliveTimer: NodeJS.Timeout | null;
  sonioxReconnectTimer: ReturnType<typeof setTimeout> | null;
  sessionClosed: boolean;
  transcriptBuffer: string;
  activeTTS: import("../adapters/tts/cartesiaHandler.js").CartesiaStream | null;
  conversation: ConversationMessage[];
  currentTurnId: number;
  activePipelineTurnId: number | null;
  turnAborters: Set<{ aborted: boolean }>;
  playbackResetTimer: NodeJS.Timeout | null;
  bargeInLockedUntil: number;
  isSpeaking: boolean;
  silenceFrameCount: number;
  voiceFrameCount: number;
  frameRemainder: Buffer;
};

/**
 * Options accepted by `setupWebSocket()` in `server/voice/voiceWebSocketHandler.ts`.
 *
 * (Server-prefixed per CLAUDE.md Rule 9 — server-tier type. Lives in
 * `server.ts` rather than `cli.ts` because it configures a server-side
 * WebSocket upgrade handler, not CLI argument parsing.)
 */
export type ServerVoiceWebSocketOptions = {
  /**
   * Optional shared-secret bearer token. When set, the WebSocket upgrade
   * handshake must include `Authorization: Bearer <token>` or
   * `?token=<token>` in the URL. Without this, anyone reachable on the
   * network can open a session and consume Soniox / Cartesia / LLM credits.
   */
  authToken?: string;
  /**
   * Maximum WebSocket message size in bytes. Defaults to 1 MiB. Caps both
   * inbound audio frames and any client control messages — guards against
   * OOM via oversized uploads.
   */
  maxPayload?: number;
};

// ── Dashboard analytics (server-internal) ──

/** Where the dashboard reads its telemetry store (OpenObserve's search API), with the server's own credentials. */
export type ServerOpenObserveConfig = {
  /** Organisation API base, e.g. `http://127.0.0.1:5090/api/default`; `/_search` is appended. */
  apiBase: string;
  /** The organisation, the last segment of `apiBase`. */
  org: string;
  headers: Record<string, string>;
  /** Public UI base deep links point at, e.g. `https://host/openobserve/web`; absent: no links. */
  uiBase?: string;
  /** Per-query timeout, milliseconds. */
  timeoutMs: number;
};

export type ServerOpenObserveStreamType = "logs" | "traces";

/** One row of an aggregate query: column name to value. */
export type ServerOpenObserveRow = Record<string, unknown>;

/** The resolved bounds of an analytics window. */
export type ServerAnalyticsWindowBounds = {
  range: import("./dashboard.js").DashboardAnalyticsRange;
  bucket: import("./dashboard.js").DashboardAnalyticsBucket;
  bucketMs: number;
  startMs: number;
  endMs: number;
  previousStartMs: number;
};

/** One evaluated call as the operator's analytics read it: the comparison without segments, plus who owns it. */
export type ServerSTTEvalOperatorCall = ServerSTTEvalReport & {
  owner?: string;
  /** Seconds of primary audio the call's segments span. */
  audioSeconds: number;
  /**
   * Words at the very end of the primary's text that the shadow's text lacks
   * (word-level longest-common-subsequence alignment of the two whole texts;
   * every primary word after the last one the shadow also has). `null` when
   * either side wrote nothing. A count, never text.
   */
  trailingWordsLost: number | null;
};

/** Read access to the STT evaluation collector for operators (every owner's calls, never segment text). */
export type ServerSTTEvalReader = {
  operatorCalls: () => Promise<ServerSTTEvalOperatorCall[]>;
};

/** Filled by the transcribe routes when they mount the collector, read by the analytics routes. */
export type ServerSTTEvalReaderSlot = {
  reader?: ServerSTTEvalReader;
};

/** The Langfuse project the STT evaluation collector exports to. */
export type ServerEvalTracesConfig = {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  /** From `NEUROLINK_STT_EVAL_LANGFUSE_PROJECT_ID`, else looked up once with the keys. */
  projectId?: string;
};

/** A cached analytics answer. */
export type ServerAnalyticsCacheEntry = {
  expiresAt: number;
  value: Promise<unknown>;
};

/** What the analytics aggregations read. */
export type ServerAnalyticsSources = {
  store: DashboardStore;
  /** Absent when no telemetry store is configured. */
  openObserve?: import("../server/dashboard/openObserve.js").DashboardOpenObserve;
  evals: ServerSTTEvalReaderSlot;
  evalTraces?: import("../server/dashboard/evalTraces.js").DashboardEvalTraces;
  isOperator: (email: string) => boolean;
};

/** One analytics computation's bookkeeping: which sources could not be read. */
export type ServerAnalyticsContext = {
  unavailable: Set<import("./dashboard.js").DashboardAnalyticsSource>;
};

/** A top-users row while it is being assembled from several sources. */
export type ServerAnalyticsTopUserDraft =
  import("./dashboard.js").DashboardAnalyticsTopUser & {
    versionTs: number;
    ledgerRequests: number;
  };

/** An error group while its rows are being merged. */
export type ServerAnalyticsErrorGroupDraft = {
  kind: import("./dashboard.js").DashboardAnalyticsErrorKind;
  key: string;
  title: string;
  count: number;
  users: Set<string>;
  first: number;
  last: number;
  links: import("./dashboard.js").DashboardAnalyticsLink[];
};
