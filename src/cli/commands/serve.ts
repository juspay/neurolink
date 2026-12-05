/**
 * Serve CLI Commands for NeuroLink
 * Simplified HTTP server management commands for Server Adapters feature
 *
 * Usage:
 *   neurolink serve --framework <hono|express|fastify|koa> --port <n>
 *   neurolink serve --config <file>
 *   neurolink serve --cors --rate-limit
 *   neurolink serve status
 */

import chalk from "chalk";
import fs from "fs";
import ora from "ora";
import path from "path";
import type { Argv, CommandModule } from "yargs";
import { NeuroLink } from "../../lib/neurolink.js";
import {
  ConfigurationError,
  ServerStartError,
} from "../../lib/server/errors.js";
import type {
  DashboardConfig,
  DashboardConfigResolution,
  ServeCommandArgs,
  ServeState,
  ServerAdapterConfig,
  ServerConfigFile,
  ServerDashboardRuntime,
  ServerRequestLogEmitter,
  ServerFramework,
  ServerInstance,
  ServerServeHardeningArgs,
} from "../../lib/types/index.js";
import {
  DASHBOARD_ENV,
  resolveDashboardConfig,
} from "../../lib/server/dashboard/config.js";
import { createDashboardRateLimitKeyGenerator } from "../../lib/server/dashboard/rateLimitKey.js";
import { withTimeout } from "../../lib/utils/errorHandling.js";
import { logger } from "../../lib/utils/logger.js";
import {
  clearStateOnExit,
  createServerApiKeyMiddleware,
  DEFAULT_SERVER_HOST,
  envFlag,
  formatUptime,
  healthExemptPaths,
  isLoopbackHost,
  isOtherServerRunning,
  isProcessRunning,
  readServerApiKeys,
  resolveServerPort,
  SERVER_ALLOW_UNAUTHENTICATED_ENV,
  SERVER_API_KEY_ENV,
  SERVER_ENABLE_BUILTIN_TOOLS_ENV,
  SERVER_WS_ALLOW_QUERY_TOKEN_ENV,
  StateFileManager,
  unauthenticatedBindRefusal,
} from "../utils/serverUtils.js";
// ============================================
// State Management
// ============================================

// Use StateFileManager for serve state persistence
const serveStateManager = new StateFileManager<ServeState>("serve-state.json");

function saveServeState(state: ServeState): void {
  serveStateManager.save(state);
}

function loadServeState(): ServeState | null {
  return serveStateManager.load();
}

function clearServeState(): void {
  serveStateManager.clear();
}

function loadConfigFile(configPath: string): ServerConfigFile {
  const absolutePath = path.isAbsolute(configPath)
    ? configPath
    : path.resolve(process.cwd(), configPath);

  if (!fs.existsSync(absolutePath)) {
    throw new ConfigurationError(`Config file not found: ${absolutePath}`, {
      configPath,
      absolutePath,
    });
  }

  const content = fs.readFileSync(absolutePath, "utf8");

  // Support both JSON and JS/TS module format (for JSON only at runtime)
  if (absolutePath.endsWith(".json")) {
    return JSON.parse(content) as ServerConfigFile;
  }

  throw new ConfigurationError(
    "Only JSON config files are supported. Use .json extension.",
    {
      configPath,
      absolutePath,
    },
  );
}

// ============================================
// Watch Mode Utilities
// ============================================

/**
 * Directories to watch for changes in watch mode
 */
const WATCH_DIRS = ["src", "lib"];

/**
 * File extensions to watch for changes
 */
const WATCH_EXTENSIONS = [".ts", ".js", ".json"];

/**
 * Debounce time for file changes (ms)
 */
const WATCH_DEBOUNCE_MS = 500;

/**
 * Create a file watcher for watch mode
 * Returns a cleanup function to stop watching
 */
function createFileWatcher(
  onRestart: () => Promise<void>,
  quiet: boolean,
): () => void {
  const watchers: fs.FSWatcher[] = [];
  let debounceTimer: NodeJS.Timeout | null = null;
  let isRestarting = false;

  const handleChange = (eventType: string, filename: string | null) => {
    // Skip if no filename or if it doesn't match our extensions
    if (!filename) {
      return;
    }
    const ext = path.extname(filename);
    if (!WATCH_EXTENSIONS.includes(ext)) {
      return;
    }

    // Debounce rapid changes
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }

    debounceTimer = setTimeout(async () => {
      if (isRestarting) {
        return;
      }
      isRestarting = true;

      if (!quiet) {
        logger.always("");
        logger.always(
          chalk.yellow(`File changed: ${filename}. Restarting server...`),
        );
      }

      try {
        await onRestart();
      } finally {
        isRestarting = false;
      }
    }, WATCH_DEBOUNCE_MS);
  };

  // Watch each directory
  const cwd = process.cwd();
  for (const dir of WATCH_DIRS) {
    const watchPath = path.join(cwd, dir);
    if (fs.existsSync(watchPath)) {
      try {
        const watcher = fs.watch(watchPath, { recursive: true }, handleChange);
        watchers.push(watcher);
      } catch {
        // Ignore errors for directories that can't be watched
      }
    }
  }

  // Return cleanup function
  return () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    for (const watcher of watchers) {
      watcher.close();
    }
  };
}

// ============================================
// Serve Command Factory
// ============================================

/**
 * Serve CLI command factory
 */
/** A Node `http.Server` (or `https.Server`): it can take an `upgrade` listener. */
function isNodeHttpServer(value: unknown): value is import("node:http").Server {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { on?: unknown }).on === "function" &&
    typeof (value as { listen?: unknown }).listen === "function"
  );
}

/**
 * Live transcription streams over a WebSocket upgrade, which the HTTP
 * adapters cannot route; it attaches to the Node server once it listens, on
 * the first start and on every watch-mode restart. Bun and Deno serve
 * without one, and then the route is simply absent. Guarded by the same
 * NEUROLINK_SERVER_API_KEY(s) as the HTTP routes.
 */
/** `--cors-origin` values, split on commas and trimmed; `undefined` when none were given. */
function corsOriginsFromArgv(
  values: readonly string[] | undefined,
): string[] | undefined {
  if (!values || values.length === 0) {
    return undefined;
  }
  const origins = values
    .flatMap((value) => String(value).split(","))
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  return origins.length > 0 ? origins : undefined;
}

async function attachTranscriptionWebSocket(
  server: ServerInstance,
  neurolink: NeuroLink,
  serverConfig: ServerAdapterConfig,
  hardening: ServerServeHardeningArgs,
  dashboard?: ServerDashboardRuntime,
): Promise<void> {
  const native = server.getNativeServer?.();
  if (!isNodeHttpServer(native)) {
    return;
  }
  const { attachTranscribeWebSocket } =
    await import("../../lib/server/websocket/transcribeWebSocket.js");
  const apiKeys = readServerApiKeys();
  // The same origin allow-list as the HTTP routes: with CORS on and a list
  // that is not "*", a page from an unlisted origin cannot open the stream.
  const origins = serverConfig.cors?.origins;
  const allowedOrigins =
    serverConfig.cors?.enabled !== false && origins && !origins.includes("*")
      ? origins
      : undefined;
  const sockets = await attachTranscribeWebSocket(native, neurolink, {
    ...(apiKeys.length > 0 ? { authToken: apiKeys } : {}),
    ...(allowedOrigins ? { allowedOrigins } : {}),
    // The key rides in the Authorization header or the subprotocol; a URL is
    // logged, so `?token=` is an explicit choice.
    allowQueryToken: envFlag(SERVER_WS_ALLOW_QUERY_TOKEN_ENV),
    // The same opt-out as the HTTP routes: whoever runs open on purpose also
    // gets file mode without a key.
    allowUnauthenticatedFileMode: hardening.allowUnauthenticated === true,
    trustProxy: serverConfig.rateLimit?.trustProxy === true,
    trustedProxies: serverConfig.rateLimit?.trustedProxies ?? [],
    ...(dashboard ? { languagePreferences: dashboard.languages } : {}),
    // A signed-in dashboard user streams with their session cookie, from the dashboard's own
    // origin only: a page elsewhere cannot ride the cookie into a socket. An app streams with
    // its access token, as `Authorization: Bearer` or the `neurolink-api-key.<token>`
    // subprotocol; a token is not ambient, so no origin check applies to it. Each admitted
    // stream counts as one dictation on the person's ledger.
    ...(dashboard
      ? {
          authorizeUpgrade: async (headers) => {
            const { csrfOriginAllowed } =
              await import("../../lib/server/dashboard/sessionCookie.js");
            const { looksLikeAppAccessToken } =
              await import("../../lib/server/dashboard/appTokenFormat.js");
            const { resolveAdmittedSession } =
              await import("../../lib/server/dashboard/dashboardAuthMiddleware.js");
            const header = Array.isArray(headers.authorization)
              ? headers.authorization[0]
              : headers.authorization;
            const offered = String(headers["sec-websocket-protocol"] ?? "")
              .split(",")
              .map((protocol) => protocol.trim());
            const token =
              /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1] ??
              offered
                .find((protocol) => protocol.startsWith("neurolink-api-key."))
                ?.slice("neurolink-api-key.".length);
            let userId: string | undefined;
            let email: string | undefined;
            if (token && looksLikeAppAccessToken(token)) {
              const resolved =
                await dashboard.appAuth.resolveAccessToken(token);
              userId =
                resolved && resolved !== "disabled"
                  ? resolved.user.id
                  : undefined;
              email =
                resolved && resolved !== "disabled"
                  ? resolved.user.email
                  : undefined;
            } else if (csrfOriginAllowed(headers, dashboard.config.publicUrl)) {
              const admission = await resolveAdmittedSession(
                dashboard,
                Array.isArray(headers.cookie)
                  ? headers.cookie.join("; ")
                  : headers.cookie,
              );
              if (admission.state === "admitted") {
                userId = admission.user.id;
                email = admission.user.email;
              }
            }
            if (userId) {
              void dashboard.budget
                .record(userId, "stt:stream", "stream", undefined, false, 0)
                .catch(() => undefined);
            }
            return userId === undefined
              ? false
              : { id: userId, ...(email ? { email } : {}) };
          },
        }
      : {}),
  });
  // The monitor reports open streams, so a deploy can wait for them to end.
  dashboard?.monitor.setOpenSockets(sockets.openSockets);
  logger.debug(
    "[serve] transcription WebSocket attached at /v1/audio/transcriptions/stream",
  );
}

/** An adapter that emits `request` / `response` events (every built-in one is an EventEmitter). */
function isRequestLogEmitter(value: unknown): value is ServerRequestLogEmitter {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { on?: unknown }).on === "function"
  );
}

/**
 * The hardening flags, from the command line or the environment:
 * `--allow-unauthenticated` / NEUROLINK_SERVER_ALLOW_UNAUTHENTICATED=1 and
 * `--enable-builtin-tools` / NEUROLINK_SERVER_ENABLE_BUILTIN_TOOLS=1.
 */
function resolveHardening(
  argv: ServeCommandArgs & ServerServeHardeningArgs,
): ServerServeHardeningArgs {
  return {
    allowUnauthenticated:
      argv.allowUnauthenticated === true ||
      envFlag(SERVER_ALLOW_UNAUTHENTICATED_ENV),
    enableBuiltinTools:
      argv.enableBuiltinTools === true ||
      envFlag(SERVER_ENABLE_BUILTIN_TOOLS_ENV),
  };
}

export class ServeCommandFactory {
  /**
   * Create the main serve command
   */
  static createServeCommands(): CommandModule {
    return {
      command: "serve [subcommand]",
      describe: "Start NeuroLink HTTP server with server adapters",
      builder: (yargs) => {
        // The server options carry no yargs defaults: a default would always
        // win over the --config file. Defaults are applied after merging.
        return yargs
          .command(
            "status",
            "Show server status",
            (yargs) => ServeCommandFactory.buildStatusOptions(yargs),
            (argv) =>
              ServeCommandFactory.executeStatus(argv as ServeCommandArgs),
          )
          .command(
            "voice",
            "Start the real-time voice assistant server (OpenAI Realtime / Gemini Live)",
            (yargs) =>
              yargs.option("port", {
                alias: "p",
                type: "number",
                default: 3000,
                describe: "Port to listen on",
              }),
            async (argv) => {
              const { startVoiceServer } =
                await import("../../lib/server/voice/voiceServerApp.js");
              await startVoiceServer(argv.port as number);
            },
          )
          .option("port", {
            type: "number",
            alias: "p",
            description:
              "Port to listen on (default: config file, then $PORT, then 3000)",
          })
          .option("host", {
            type: "string",
            alias: "H",
            description: `Host to bind to (default: ${DEFAULT_SERVER_HOST}, this machine only; 0.0.0.0 listens on every interface and needs ${SERVER_API_KEY_ENV} or --allow-unauthenticated)`,
          })
          .option("allow-unauthenticated", {
            type: "boolean",
            alias: "allowUnauthenticated",
            default: false,
            description: `Listen on a non-loopback host with no ${SERVER_API_KEY_ENV}, and serve tool and MCP execution to anyone who can reach the port (${SERVER_ALLOW_UNAUTHENTICATED_ENV}=1)`,
          })
          .option("enable-builtin-tools", {
            type: "boolean",
            alias: "enableBuiltinTools",
            default: false,
            description: `Keep NeuroLink's built-in tools, file reads and writes under the working directory among them, in the server's registry (${SERVER_ENABLE_BUILTIN_TOOLS_ENV}=1)`,
          })
          .option("dashboard", {
            type: "boolean",
            default: false,
            description: `Serve the NeuroLink dashboard (Google sign-in, /api/auth/*, /api/dashboard/*, the SPA at /); also ${DASHBOARD_ENV.enabled}=1`,
          })
          .option("dashboard-dir", {
            type: "string",
            alias: "dashboardDir",
            description:
              "Directory of the built dashboard SPA to serve at / (default: the package's dist/dashboard)",
          })
          .option("framework", {
            type: "string",
            alias: "f",
            choices: ["hono", "express", "fastify", "koa"] as ServerFramework[],
            description: "Web framework to use (default: hono, recommended)",
          })
          .option("basePath", {
            type: "string",
            alias: "b",
            description: "Base path for all routes (default: /api)",
          })
          .option("cors", {
            type: "boolean",
            description: "Enable CORS middleware (default: true)",
          })
          .option("max-upload", {
            type: "string",
            alias: "maxUpload",
            description:
              "Largest raw upload the server accepts (multipart / audio bodies), e.g. 64mb (default)",
          })
          .option("cors-origin", {
            type: "array",
            string: true,
            alias: "corsOrigin",
            description:
              "Browser origin allowed by CORS (repeat or comma-separate; '*' for any). " +
              "Default: none, so no web page can call the server cross-origin",
          })
          .option("rate-limit", {
            type: "number",
            alias: "rateLimit",
            description:
              "Rate limit (requests per 15 min window, 0 to disable; default: 100)",
          })
          .option("swagger", {
            type: "boolean",
            description:
              "Enable OpenAPI/Swagger documentation (default: false)",
          })
          .option("config", {
            type: "string",
            alias: "c",
            description: "Path to server config file (JSON)",
          })
          .option("watch", {
            type: "boolean",
            alias: "w",
            default: false,
            description: "Watch mode (restart server on file changes)",
          })
          .option("quiet", {
            type: "boolean",
            alias: "q",
            default: false,
            description: "Suppress non-essential output",
          })
          .option("debug", {
            type: "boolean",
            alias: "d",
            default: false,
            description: "Enable debug output",
          })
          .example(
            "neurolink serve",
            "Start server with default settings (Hono on port 3000)",
          )
          .example(
            "neurolink serve --framework express --port 8080",
            "Start Express server on port 8080",
          )
          .example(
            "neurolink serve --config server.config.json",
            "Start server with config file",
          )
          .example(
            "neurolink serve --cors --rate-limit 50",
            "Start server with CORS and rate limiting (50 req/15min)",
          )
          .example(
            "neurolink serve --swagger",
            "Start server with OpenAPI documentation enabled",
          )
          .example(
            "neurolink serve --watch",
            "Start server in watch mode (restart on changes)",
          )
          .example(
            "NEUROLINK_SERVER_API_KEY=secret neurolink serve --host 0.0.0.0",
            "Listen on every interface; require 'Authorization: Bearer secret' (or X-API-Key) on every route except the health probes",
          )
          .example(
            "neurolink serve --dashboard --allow-unauthenticated",
            "Serve the dashboard on loopback with GET /api/auth/dev-login?email=<you> standing in for Google",
          )
          .example("neurolink serve status", "Show server status")
          .help();
      },
      handler: async (argv) => {
        // If subcommand is provided (like 'status'), it will be handled by the subcommand
        // Otherwise, start the server
        if (!argv.subcommand || argv.subcommand === "serve") {
          await ServeCommandFactory.executeServe(
            argv as ServeCommandArgs & ServerServeHardeningArgs,
          );
        }
      },
    };
  }

  private static buildStatusOptions(yargs: Argv): Argv {
    return yargs
      .option("format", {
        type: "string",
        choices: ["text", "json"],
        default: "text",
        description: "Output format",
      })
      .option("quiet", {
        type: "boolean",
        alias: "q",
        default: false,
        description: "Suppress non-essential output",
      })
      .example("neurolink serve status", "Show server status")
      .example("neurolink serve status --format json", "Show status as JSON");
  }

  // ============================================
  // Command Executors
  // ============================================

  private static async executeServe(
    argv: ServeCommandArgs & ServerServeHardeningArgs,
  ): Promise<void> {
    const spinner = argv.quiet
      ? null
      : ora("Starting NeuroLink server...").start();

    try {
      // Check if server is already running
      ServeCommandFactory.guardAlreadyRunning(spinner);

      // Load config file if provided
      const fileConfig = ServeCommandFactory.loadFileConfig(argv, spinner);

      // Merge CLI args with file config (CLI takes precedence)
      const port = resolveServerPort(argv.port, fileConfig.port);
      const host = argv.host ?? fileConfig.host ?? DEFAULT_SERVER_HOST;
      const framework = argv.framework ?? fileConfig.framework ?? "hono";
      const basePath = argv.basePath ?? fileConfig.basePath ?? "/api";
      const hardening = resolveHardening(argv);

      // The dashboard's configuration is checked first: every problem is
      // printed, and a server that was asked for the dashboard never starts
      // without it.
      const dashboard = ServeCommandFactory.resolveDashboard(
        resolveDashboardConfig(process.env, {
          enabled: argv.dashboard === true,
          staticDir: argv.dashboardDir,
          host,
          port,
          allowUnauthenticated: hardening.allowUnauthenticated === true,
        }),
        framework,
        spinner,
      );

      // A listener the network can reach with no key is refused unless the
      // operator asked for exactly that. The dashboard's Google sign-in counts
      // as authentication; its loopback-only dev-login does not.
      const refusal = unauthenticatedBindRefusal({
        host,
        apiKeyCount: readServerApiKeys().length,
        allowUnauthenticated: hardening.allowUnauthenticated === true,
        hasOtherAuthentication:
          dashboard !== undefined && !dashboard.devLoginEnabled,
      });
      if (refusal) {
        if (spinner) {
          spinner.fail(chalk.red("Refusing to start"));
        }
        logger.error(chalk.red(refusal));
        process.exit(1);
      }

      // Build server adapter config from merged values
      const serverConfig = ServeCommandFactory.buildServerConfig(
        argv,
        fileConfig,
        {
          port,
          host,
          basePath,
        },
        dashboard,
      );

      if (spinner) {
        spinner.text = `Creating ${framework} server...`;
      }

      // Create, register routes, initialize and start server
      const serverRef = await ServeCommandFactory.createAndStartServer(
        { framework, serverConfig, basePath, port, host, hardening, dashboard },
        spinner,
      );

      // Save state and print startup banner
      ServeCommandFactory.saveAndPrintStartupInfo(
        {
          argv,
          port,
          host,
          framework,
          basePath,
          serverConfig,
          hardening,
          dashboard,
        },
        spinner,
      );

      // Set up watch mode if enabled
      const stopWatcher = ServeCommandFactory.setupWatchMode(argv, {
        serverRef,
        framework,
        serverConfig,
        basePath,
        port,
        host,
        hardening,
      });

      // Register signal handlers for graceful shutdown
      ServeCommandFactory.registerSignalHandlers(serverRef, stopWatcher);
    } catch (error) {
      ServeCommandFactory.handleStartupError(error, argv, spinner);
    }
  }

  // ============================================
  // executeServe Helpers
  // ============================================

  /**
   * Guard against a server that is already running. Exits the process if so.
   */
  private static guardAlreadyRunning(
    spinner: ReturnType<typeof ora> | null,
  ): void {
    const existingState = loadServeState();
    if (existingState && isOtherServerRunning(existingState.pid)) {
      if (spinner) {
        spinner.fail(
          chalk.red(
            `Server already running on port ${existingState.port} (PID: ${existingState.pid})`,
          ),
        );
      }
      logger.always(
        chalk.yellow(
          "Use 'neurolink server stop' or kill the process to stop it first",
        ),
      );
      process.exit(1);
    }
  }

  /**
   * The dashboard configuration, or `undefined` when the dashboard is off.
   * Prints every warning; prints every error and exits when there are any,
   * or when the framework cannot serve the SPA (only Hono mounts a static
   * directory).
   */
  private static resolveDashboard(
    resolution: DashboardConfigResolution,
    framework: string,
    spinner: ReturnType<typeof ora> | null,
  ): DashboardConfig | undefined {
    if (!resolution.enabled) {
      return undefined;
    }
    const errors = [...resolution.errors];
    if (framework !== "hono") {
      errors.push({
        variable: "--framework",
        message: `The dashboard serves its SPA through the Hono adapter; --framework ${framework} cannot mount a static directory. Use --framework hono (the default).`,
      });
    }
    if (errors.length > 0) {
      if (spinner) {
        spinner.fail(chalk.red("Refusing to start the dashboard"));
      }
      logger.error(
        chalk.red(
          `The dashboard cannot start; fix ${errors.length === 1 ? "this" : "these"} and try again:`,
        ),
      );
      for (const error of errors) {
        logger.error(chalk.red(`  ${error.variable}: ${error.message}`));
      }
      process.exit(1);
    }
    for (const warning of resolution.warnings) {
      logger.always(chalk.yellow(`Dashboard: ${warning}`));
    }
    return resolution.config ?? undefined;
  }

  /**
   * Load a config file if one was specified in argv. Returns empty object otherwise.
   */
  private static loadFileConfig(
    argv: ServeCommandArgs,
    spinner: ReturnType<typeof ora> | null,
  ): ServerConfigFile {
    if (!argv.config) {
      return {};
    }
    try {
      const config = loadConfigFile(argv.config);
      if (spinner) {
        spinner.text = `Loading config from ${argv.config}...`;
      }
      return config;
    } catch (configError) {
      if (spinner) {
        spinner.fail(chalk.red("Failed to load config file"));
      }
      logger.error(
        chalk.red(
          `Error: ${configError instanceof Error ? configError.message : String(configError)}`,
        ),
      );
      process.exit(1);
    }
  }

  /**
   * Merge CLI args with file config to produce a ServerAdapterConfig.
   */
  private static buildServerConfig(
    argv: ServeCommandArgs,
    fileConfig: ServerConfigFile,
    merged: { port: number; host: string; basePath: string },
    dashboard?: DashboardConfig,
  ): ServerAdapterConfig {
    const defaultConfig = {
      cors: { enabled: true },
      rateLimit: { enabled: true, maxRequests: 100 },
    };
    // The SPA's content-hashed assets load in a burst on every first visit
    // and are not what the limit is for; the API calls behind them still count.
    // App events and OTLP ingestion keep their own per-caller limits, so a
    // chatty logger never spends the requests dictation needs.
    const ownLimitPaths = ["/opentelemetry", "/v1/evals/stt/events"];
    const rateLimitSkipPaths = dashboard
      ? [...(fileConfig.rateLimit?.skipPaths ?? []), "/_app", ...ownLimitPaths]
      : [...(fileConfig.rateLimit?.skipPaths ?? []), ...ownLimitPaths];

    return {
      port: merged.port,
      host: merged.host,
      basePath: merged.basePath,
      cors: {
        ...defaultConfig.cors,
        ...(fileConfig.cors || {}),
        enabled:
          argv.cors !== undefined
            ? argv.cors
            : (fileConfig.cors?.enabled ?? defaultConfig.cors.enabled),
        ...(corsOriginsFromArgv(argv.corsOrigin)
          ? { origins: corsOriginsFromArgv(argv.corsOrigin) }
          : {}),
      },
      rateLimit: {
        ...defaultConfig.rateLimit,
        ...(fileConfig.rateLimit || {}),
        enabled:
          argv.rateLimit !== undefined
            ? argv.rateLimit > 0
            : (fileConfig.rateLimit?.enabled ??
              defaultConfig.rateLimit.enabled),
        maxRequests:
          argv.rateLimit !== undefined
            ? argv.rateLimit
            : (fileConfig.rateLimit?.maxRequests ??
              defaultConfig.rateLimit.maxRequests),
        skipPaths: rateLimitSkipPaths,
        // On a dashboard server the limit is per person (app token, session), else per address.
        ...(dashboard
          ? {
              keyGenerator: createDashboardRateLimitKeyGenerator(dashboard, {
                trustProxy: fileConfig.rateLimit?.trustProxy === true,
                trustedProxies: fileConfig.rateLimit?.trustedProxies ?? [],
              }),
            }
          : {}),
      },
      bodyParser: argv.maxUpload?.trim()
        ? {
            ...(fileConfig.bodyParser ?? {}),
            rawMaxSize: argv.maxUpload.trim(),
          }
        : fileConfig.bodyParser,
      logging: fileConfig.logging,
      // Transcription of a long recording through a remote engine can take
      // longer than the 30 s default, so the request timeout is also
      // settable from the environment (milliseconds); the config file wins.
      timeout:
        fileConfig.timeout ??
        (Number(process.env.NEUROLINK_SERVER_TIMEOUT_MS) > 0
          ? Number(process.env.NEUROLINK_SERVER_TIMEOUT_MS)
          : undefined),
      enableMetrics: fileConfig.enableMetrics ?? true,
      enableSwagger:
        argv.swagger !== undefined
          ? argv.swagger
          : (fileConfig.enableSwagger ?? false),
      disableBuiltInHealth: true, // We register health routes separately
    };
  }

  /**
   * Create server, register routes, initialize and start it.
   * Returns a mutable reference wrapper so signal handlers always access the current server.
   */
  private static async createAndStartServer(
    opts: {
      framework: string;
      serverConfig: ServerAdapterConfig;
      basePath: string;
      port: number;
      host: string;
      hardening: ServerServeHardeningArgs;
      dashboard?: DashboardConfig;
    },
    spinner: ReturnType<typeof ora> | null,
  ): Promise<{ current: ServerInstance; dashboard?: ServerDashboardRuntime }> {
    const { createServer, registerAllRoutes } =
      await import("../../lib/server/index.js");

    // The store, sessions and OIDC client live for the whole process; a
    // watch-mode restart builds a new adapter around the same runtime. It is
    // built before the NeuroLink instance, because opening it applies the
    // operators' server settings onto process.env, and everything after it
    // (provider and STT handler registration, the routes) reads them.
    let dashboardRuntime: ServerDashboardRuntime | undefined;
    if (opts.dashboard) {
      if (spinner) {
        spinner.text = "Opening the dashboard store...";
      }
      const { createDashboardRuntime } =
        await import("../../lib/server/dashboard/runtime.js");
      dashboardRuntime = await createDashboardRuntime(opts.dashboard);
    }

    const neurolink = ServeCommandFactory.createServerNeuroLink(opts.hardening);

    const serverRef: {
      current: ServerInstance;
      dashboard?: ServerDashboardRuntime;
    } = {
      current: await createServer(neurolink, {
        framework: opts.framework as ServerFramework,
        config: opts.serverConfig,
      }),
      ...(dashboardRuntime ? { dashboard: dashboardRuntime } : {}),
    };

    await ServeCommandFactory.wireServer(
      serverRef.current,
      {
        basePath: opts.basePath,
        hardening: opts.hardening,
        enableSwagger: opts.serverConfig.enableSwagger === true,
      },
      registerAllRoutes,
      dashboardRuntime,
    );

    if (spinner) {
      spinner.text = "Initializing server...";
    }

    await withTimeout(
      serverRef.current.initialize(),
      30000,
      new ServerStartError(
        "Server initialization timed out after 30 seconds",
        undefined,
        opts.port,
        opts.host,
      ),
    );
    await withTimeout(
      serverRef.current.start(),
      30000,
      new ServerStartError(
        "Server startup timed out after 30 seconds",
        undefined,
        opts.port,
        opts.host,
      ),
    );

    await attachTranscriptionWebSocket(
      serverRef.current,
      neurolink,
      opts.serverConfig,
      opts.hardening,
      dashboardRuntime,
    );

    // The server's own access log to OTEL_EXPORTER_OTLP_ENDPOINT, next to its traces.
    if (isRequestLogEmitter(serverRef.current)) {
      const { attachOtlpRequestLogs } =
        await import("../../lib/server/utils/otlpRequestLogs.js");
      await attachOtlpRequestLogs(serverRef.current);
    }

    return serverRef;
  }

  /**
   * The NeuroLink instance the server runs. Its registry holds no built-in
   * tool unless `--enable-builtin-tools`: those tools read and write files
   * under the server's working directory, and `/tools/execute` and the agent
   * routes would hand them to every caller. The switch is the SDK's own
   * (NEUROLINK_DISABLE_BUILTIN_TOOLS), set before the instance and its
   * providers read it, so generate() in this process does not see them either.
   */
  private static createServerNeuroLink(
    hardening: ServerServeHardeningArgs,
  ): NeuroLink {
    if (!hardening.enableBuiltinTools) {
      process.env.NEUROLINK_DISABLE_BUILTIN_TOOLS = "true";
    }
    // NEUROLINK_MEMORY_ENABLED is the documented switch; memory is a constructor option, so
    // the server has to pass it for the memory routes (and the dashboard's Memory page) to work.
    return new NeuroLink(
      process.env.NEUROLINK_MEMORY_ENABLED === "true"
        ? { conversationMemory: { enabled: true } }
        : undefined,
    );
  }

  /**
   * Authentication, routes and the static SPA, in that order: the
   * authentication middleware must be registered before the routes it
   * guards. Without the dashboard, every route except the health probes sits
   * behind the API key(s) in NEUROLINK_SERVER_API_KEY. With it, the dashboard
   * session middleware takes that place (it still admits an API key, as a
   * shared identity), the routes are mounted with `perUserAuth`, and the SPA
   * is served at `/` with the API's prefixes kept out of the static handler.
   */
  private static async wireServer(
    server: ServerInstance,
    opts: {
      basePath: string;
      hardening: ServerServeHardeningArgs;
      /** `--swagger`: mount `<basePath>/openapi.json`, `.yaml` and `/docs` (behind the same authentication). */
      enableSwagger?: boolean;
    },
    registerAllRoutes: typeof import("../../lib/server/index.js").registerAllRoutes,
    dashboard: ServerDashboardRuntime | undefined,
  ): Promise<void> {
    const apiKeys = readServerApiKeys();
    if (dashboard) {
      const { createDashboardAuthMiddleware } =
        await import("../../lib/server/dashboard/dashboardAuthMiddleware.js");
      server.registerMiddleware(
        createDashboardAuthMiddleware(dashboard, {
          basePath: opts.basePath,
          apiKeys,
          publicPaths: healthExemptPaths(opts.basePath),
        }),
      );
    } else if (apiKeys.length > 0) {
      server.registerMiddleware(
        createServerApiKeyMiddleware(apiKeys, opts.basePath),
      );
    }
    registerAllRoutes(server, opts.basePath, {
      allowUnauthenticated: opts.hardening.allowUnauthenticated,
      ...(opts.enableSwagger ? { enableSwagger: true } : {}),
      ...(dashboard ? { dashboard, perUserAuth: true } : {}),
    });
    if (dashboard && server.on) {
      // Response counts for the monitor's summary: in-memory, per minute.
      const monitor = dashboard.monitor;
      server.on("request", (event) =>
        monitor.onRequest(event.requestId, event.path),
      );
      server.on("response", (event) =>
        monitor.onResponse(event.requestId, event.statusCode),
      );
      server.on("error", (event) =>
        monitor.onError(event.error, event.requestId),
      );
    }
    if (dashboard) {
      if (!server.registerStaticDirectory) {
        throw new ConfigurationError(
          "This server adapter cannot serve the dashboard's static files",
        );
      }
      // The dashboard's log store (OpenObserve, started with ZO_BASE_URI=/openobserve so its page
      // links carry the prefix; it still serves at its root, so the prefix is stripped) at
      // /openobserve, for operators only. Off unless NEUROLINK_DASHBOARD_OPENOBSERVE_URL is set.
      const openObserve =
        process.env.NEUROLINK_DASHBOARD_OPENOBSERVE_URL?.trim();
      if (openObserve) {
        if (!server.registerReverseProxy) {
          throw new ConfigurationError(
            "This server adapter cannot forward /openobserve",
          );
        }
        const { DASHBOARD_SESSION_COOKIE, csrfOriginAllowed } =
          await import("../../lib/server/dashboard/sessionCookie.js");
        const { resolveAdmittedSession } =
          await import("../../lib/server/dashboard/dashboardAuthMiddleware.js");
        server.registerReverseProxy({
          prefix: "/openobserve",
          target: openObserve,
          loginPath: "/login",
          stripCookies: [DASHBOARD_SESSION_COOKIE],
          // OpenObserve's own UI authenticates with `Basic` after its own
          // login; any other scheme is a NeuroLink credential (an app token,
          // a server API key) and is not passed on.
          forwardAuthorizationSchemes: ["basic"],
          authorize: async (headers, request) => {
            const admission = await resolveAdmittedSession(
              dashboard,
              headers.cookie,
            );
            if (admission.state === "disabled") {
              return "forbidden";
            }
            if (admission.state !== "admitted") {
              return "login";
            }
            if (!admission.user.operator) {
              return "forbidden";
            }
            // The cookie is ambient: a state-changing request must come from
            // the dashboard's own page, exactly as on the API.
            const method = request.method.toUpperCase();
            if (
              method !== "GET" &&
              method !== "HEAD" &&
              !csrfOriginAllowed(headers, dashboard.config.publicUrl)
            ) {
              return "forbidden";
            }
            return "allow";
          },
        });
      }
      server.registerStaticDirectory({
        prefix: "/",
        dir: dashboard.config.staticDir,
        fallback: "index.html",
        immutablePathPrefix: "_app/immutable",
        excludePrefixes: [
          opts.basePath,
          "/v1",
          "/opentelemetry",
          "/openobserve",
        ],
      });
    }
  }

  /**
   * Save server state and print the startup info banner.
   */
  private static saveAndPrintStartupInfo(
    opts: {
      argv: ServeCommandArgs;
      port: number;
      host: string;
      framework: string;
      basePath: string;
      serverConfig: ServerAdapterConfig;
      hardening: ServerServeHardeningArgs;
      dashboard?: DashboardConfig;
    },
    spinner: ReturnType<typeof ora> | null,
  ): ServeState {
    const state: ServeState = {
      pid: process.pid,
      port: opts.port,
      host: opts.host,
      framework: opts.framework,
      startTime: new Date().toISOString(),
      basePath: opts.basePath,
      configFile: opts.argv.config,
    };
    saveServeState(state);
    clearStateOnExit(clearServeState);

    if (spinner) {
      spinner.succeed(chalk.green("NeuroLink server started successfully"));
    }

    const url = `http://${opts.host === "0.0.0.0" || opts.host === "::" ? "localhost" : opts.host}:${opts.port}`;

    const corsEnabled =
      opts.argv.cors ?? opts.serverConfig.cors?.enabled ?? true;
    // The origin list and the API key together decide whether any browser
    // page may call this server; the banner says which case this is.
    const corsOrigins = opts.serverConfig.cors?.origins ?? [];
    const corsWildcard = corsEnabled && corsOrigins.includes("*");
    const corsNoOrigins = corsEnabled && corsOrigins.length === 0;
    const rateLimitValue =
      opts.argv.rateLimit ?? opts.serverConfig.rateLimit?.maxRequests ?? 100;
    const rateLimitEnabled = rateLimitValue > 0;
    const swaggerEnabled =
      opts.argv.swagger ?? opts.serverConfig.enableSwagger ?? false;

    ServeCommandFactory.printStartupBanner({
      url,
      host: opts.host,
      framework: opts.framework,
      basePath: opts.basePath,
      pid: state.pid,
      configFile: opts.argv.config,
      corsEnabled,
      corsWildcard,
      corsNoOrigins,
      rateLimitEnabled,
      rateLimitValue,
      swaggerEnabled,
      watchEnabled: opts.argv.watch ?? false,
      authEnabled: readServerApiKeys().length > 0,
      allowUnauthenticated: opts.hardening.allowUnauthenticated === true,
      builtinToolsEnabled: opts.hardening.enableBuiltinTools === true,
      dashboard: opts.dashboard,
    });

    return state;
  }

  /**
   * Print the server startup banner with server info, middleware status and endpoints.
   */
  private static printStartupBanner(info: {
    url: string;
    host: string;
    framework: string;
    basePath: string;
    pid: number;
    configFile?: string;
    corsEnabled: boolean;
    corsWildcard: boolean;
    corsNoOrigins: boolean;
    rateLimitEnabled: boolean;
    rateLimitValue: number;
    swaggerEnabled: boolean;
    watchEnabled: boolean;
    authEnabled: boolean;
    allowUnauthenticated: boolean;
    builtinToolsEnabled: boolean;
    dashboard?: DashboardConfig;
  }): void {
    logger.always("");
    logger.always(chalk.bold.cyan("NeuroLink Server"));
    logger.always(chalk.gray("=".repeat(50)));
    logger.always("");
    logger.always(`  ${chalk.bold("URL:")}        ${chalk.cyan(info.url)}`);
    if (info.dashboard) {
      logger.always(
        `  ${chalk.bold("Dashboard:")}  ${chalk.cyan(`${info.dashboard.publicUrl}/`)} ${chalk.gray(`(SPA from ${info.dashboard.staticDir})`)}`,
      );
      logger.always(
        `  ${chalk.bold("Sign-in:")}    ${
          info.dashboard.devLoginEnabled
            ? chalk.yellow(
                `dev-login (no Google client): GET ${info.dashboard.publicUrl}${info.basePath}/auth/dev-login?email=<you@${info.dashboard.allowedDomains[0] ?? "example.com"}>`,
              )
            : chalk.green(
                `Google · domains ${info.dashboard.allowedDomains.join(", ") || "(none)"}${info.dashboard.allowedEmails.length > 0 ? ` · ${info.dashboard.allowedEmails.length} listed email(s)` : ""}`,
              )
        }`,
      );
    }
    logger.always(
      `  ${chalk.bold("Listening:")}  ${
        isLoopbackHost(info.host)
          ? chalk.green(`${info.host} (this machine only)`)
          : info.authEnabled
            ? chalk.green(`${info.host} (network; API key required)`)
            : chalk.yellow(
                `${info.host} (network, NO authentication — every route is open to anyone who can reach this port)`,
              )
      }`,
    );
    logger.always(
      `  ${chalk.bold("Framework:")}  ${chalk.cyan(info.framework)}`,
    );
    logger.always(
      `  ${chalk.bold("Base Path:")}  ${chalk.cyan(info.basePath)}`,
    );
    logger.always(`  ${chalk.bold("PID:")}        ${chalk.cyan(info.pid)}`);
    if (info.configFile) {
      logger.always(
        `  ${chalk.bold("Config:")}     ${chalk.cyan(info.configFile)}`,
      );
    }
    logger.always("");

    logger.always(chalk.bold("Middleware:"));
    logger.always(
      `  CORS:        ${
        !info.corsEnabled
          ? chalk.yellow("disabled")
          : info.corsWildcard
            ? info.authEnabled
              ? chalk.green("enabled (any origin; API key required)")
              : chalk.yellow(
                  "enabled for ANY origin and no API key — any web page can call this server; set " +
                    SERVER_API_KEY_ENV,
                )
            : info.corsNoOrigins
              ? chalk.yellow(
                  "enabled, no origins listed — browsers cannot call this server; pass --cors-origin or set cors.origins",
                )
              : chalk.green("enabled (listed origins)")
      }`,
    );
    logger.always(
      `  Rate Limit:  ${info.rateLimitEnabled ? chalk.green(`enabled (${info.rateLimitValue} req/15min)`) : chalk.yellow("disabled")}`,
    );
    logger.always(
      `  Swagger:     ${info.swaggerEnabled ? chalk.green("enabled") : chalk.yellow("disabled")}`,
    );
    if (info.watchEnabled) {
      logger.always(`  Watch Mode:  ${chalk.green("enabled")}`);
    }
    logger.always(
      `  API Key:     ${
        info.authEnabled
          ? chalk.green("required (health probes exempt)")
          : info.dashboard
            ? chalk.green(
                "not set; the dashboard session guards every API route (health probes exempt)",
              )
            : chalk.yellow(
                `disabled — set ${SERVER_API_KEY_ENV} before exposing this server`,
              )
      }`,
    );
    if (!info.authEnabled && !info.dashboard) {
      logger.always(
        `  Tool/MCP:    ${
          info.allowUnauthenticated
            ? chalk.yellow("execution routes OPEN (--allow-unauthenticated)")
            : chalk.green("execution routes answer 403 until a key is set")
        }`,
      );
    }
    logger.always(
      `  Built-in:    ${
        info.builtinToolsEnabled
          ? chalk.yellow(
              "tools enabled (file reads/writes under the working directory)",
            )
          : chalk.green("tools disabled (--enable-builtin-tools to allow)")
      }`,
    );
    logger.always("");

    logger.always(chalk.bold("Available Endpoints:"));
    logger.always(chalk.gray("  Health & Monitoring:"));
    logger.always(`    ${chalk.green("GET")}  ${info.basePath}/health`);
    logger.always(`    ${chalk.green("GET")}  ${info.basePath}/ready`);
    logger.always(`    ${chalk.green("GET")}  ${info.basePath}/metrics`);
    logger.always("");
    logger.always(chalk.gray("  Agent API:"));
    logger.always(`    ${chalk.blue("POST")} ${info.basePath}/agent/execute`);
    logger.always(`    ${chalk.blue("POST")} ${info.basePath}/agent/stream`);
    logger.always(
      `    ${chalk.green("GET")}  ${info.basePath}/agent/providers`,
    );
    logger.always("");
    logger.always(chalk.gray("  Tools & MCP:"));
    logger.always(`    ${chalk.green("GET")}  ${info.basePath}/tools`);
    logger.always(
      `    ${chalk.blue("POST")} ${info.basePath}/tools/:name/execute`,
    );
    logger.always(`    ${chalk.green("GET")}  ${info.basePath}/mcp/servers`);
    logger.always("");
    logger.always(chalk.gray("  Memory:"));
    logger.always(
      `    ${chalk.green("GET")}  ${info.basePath}/memory/sessions`,
    );
    logger.always(
      `    ${chalk.green("GET")}  ${info.basePath}/memory/sessions/:id`,
    );
    if (info.dashboard) {
      logger.always("");
      logger.always(chalk.gray("  Dashboard:"));
      logger.always(`    ${chalk.green("GET")}  ${info.basePath}/auth/google`);
      logger.always(`    ${chalk.green("GET")}  ${info.basePath}/auth/me`);
      logger.always(`    ${chalk.blue("POST")} ${info.basePath}/auth/logout`);
      logger.always(
        `    ${chalk.green("GET")}  ${info.basePath}/dashboard/catalog`,
      );
      logger.always(
        `    ${chalk.green("GET")}  ${info.basePath}/dashboard/agents`,
      );
      logger.always(
        `    ${chalk.green("GET")}  ${info.basePath}/dashboard/keys`,
      );
      logger.always(
        `    ${chalk.green("GET")}  ${info.basePath}/dashboard/usage`,
      );
    }

    if (info.swaggerEnabled) {
      logger.always("");
      logger.always(chalk.gray("  OpenAPI Documentation:"));
      logger.always(`    ${chalk.green("GET")}  ${info.basePath}/openapi.json`);
      logger.always(
        `    ${chalk.cyan("INFO")} Swagger UI available at ${info.url}${info.basePath}/docs`,
      );
    }
    logger.always("");

    logger.always(chalk.gray("Press Ctrl+C to stop the server"));
    logger.always("");
  }

  /**
   * Set up watch mode if enabled. Returns the stop-watcher function, or null if not enabled.
   */
  private static setupWatchMode(
    argv: ServeCommandArgs,
    ctx: {
      serverRef: {
        current: ServerInstance;
        dashboard?: ServerDashboardRuntime;
      };
      framework: string;
      serverConfig: ServerAdapterConfig;
      basePath: string;
      port: number;
      host: string;
      hardening: ServerServeHardeningArgs;
    },
  ): (() => void) | null {
    if (!argv.watch) {
      return null;
    }

    const restartServer = async () => {
      try {
        // Stop current server with timeout
        await withTimeout(
          ctx.serverRef.current.stop(),
          30000,
          new ServerStartError(
            "Server stop timed out during restart",
            undefined,
            ctx.port,
            ctx.host,
          ),
        );

        // Re-import server module with cache busting for watch mode
        const timestamp = Date.now();
        const {
          createServer: createNewServer,
          registerAllRoutes: registerNewRoutes,
        } = await import(`../../lib/server/index.js?t=${timestamp}`);

        // Create new server
        const newNeurolink = ServeCommandFactory.createServerNeuroLink(
          ctx.hardening,
        );
        const newServer = await createNewServer(newNeurolink, {
          framework: ctx.framework as ServerFramework,
          config: ctx.serverConfig,
        });

        await ServeCommandFactory.wireServer(
          newServer,
          {
            basePath: ctx.basePath,
            hardening: ctx.hardening,
            enableSwagger: ctx.serverConfig.enableSwagger === true,
          },
          registerNewRoutes,
          ctx.serverRef.dashboard,
        );

        // Initialize and start with timeouts
        await withTimeout(
          newServer.initialize(),
          30000,
          new ServerStartError(
            "Server initialization timed out during restart",
            undefined,
            ctx.port,
            ctx.host,
          ),
        );
        await withTimeout(
          newServer.start(),
          30000,
          new ServerStartError(
            "Server startup timed out during restart",
            undefined,
            ctx.port,
            ctx.host,
          ),
        );

        // The upgrade handler lives on the old adapter's http.Server; the
        // restarted one needs its own, or the stream route is gone after the
        // first file change.
        await attachTranscriptionWebSocket(
          newServer,
          newNeurolink,
          ctx.serverConfig,
          ctx.hardening,
          ctx.serverRef.dashboard,
        );

        // Update the reference so signal handlers use the new server instance
        ctx.serverRef.current = newServer;

        logger.always(chalk.green("Server restarted successfully"));
      } catch (restartError) {
        logger.error(
          chalk.red(
            `Error restarting server: ${restartError instanceof Error ? restartError.message : String(restartError)}`,
          ),
        );
      }
    };

    const stopWatcher = createFileWatcher(restartServer, argv.quiet ?? false);
    logger.always(chalk.gray("Watching for file changes in src/ and lib/..."));
    logger.always("");

    return stopWatcher;
  }

  /**
   * Register SIGINT and SIGTERM handlers for graceful shutdown.
   */
  private static registerSignalHandlers(
    serverRef: { current: ServerInstance; dashboard?: ServerDashboardRuntime },
    stopWatcher: (() => void) | null,
  ): void {
    process.on("SIGINT", async () => {
      logger.always("");
      logger.always(chalk.yellow("Shutting down server..."));
      try {
        if (stopWatcher) {
          stopWatcher();
        }
        await serverRef.current.stop();
        await serverRef.dashboard?.close();
        clearServeState();
        logger.always(chalk.green("Server stopped gracefully"));
        process.exit(0);
      } catch (error) {
        logger.error(
          chalk.red(
            `Error stopping server: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        process.exit(1);
      }
    });

    process.on("SIGTERM", async () => {
      try {
        if (stopWatcher) {
          stopWatcher();
        }
        await withTimeout(
          serverRef.current.stop(),
          30000,
          new Error("Server stop timed out during SIGTERM"),
        );
        await serverRef.dashboard?.close();
        clearServeState();
        process.exit(0);
      } catch (error) {
        logger.error(
          chalk.red(
            `Error stopping server: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        clearServeState();
        process.exit(1);
      }
    });
  }

  /**
   * Handle errors during server startup: print error, troubleshooting tips, and exit.
   */
  private static handleStartupError(
    error: unknown,
    argv: ServeCommandArgs,
    spinner: ReturnType<typeof ora> | null,
  ): never {
    if (spinner) {
      spinner.fail(chalk.red("Failed to start server"));
    }
    logger.error(
      chalk.red(
        `Error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );

    if (argv.debug && error instanceof Error && error.stack) {
      logger.error(chalk.gray(error.stack));
    }

    logger.always("");
    logger.always(chalk.bold("Troubleshooting:"));
    logger.always("  1. Check if the port is already in use");
    logger.always(
      "  2. Verify the framework is installed (npm install hono/express/fastify/koa)",
    );
    logger.always("  3. Check your config file format if using --config");
    logger.always("  4. Run with --debug for more information");
    logger.always("");

    process.exit(1);
  }

  private static async executeStatus(argv: ServeCommandArgs): Promise<void> {
    try {
      const state = loadServeState();

      const status = {
        running: false,
        pid: null as number | null,
        port: null as number | null,
        host: null as string | null,
        framework: null as string | null,
        basePath: null as string | null,
        uptime: null as number | null,
        startTime: null as string | null,
        configFile: null as string | null,
        url: null as string | null,
      };

      if (state && isProcessRunning(state.pid)) {
        status.running = true;
        status.pid = state.pid;
        status.port = state.port;
        status.host = state.host;
        status.framework = state.framework;
        status.basePath = state.basePath;
        status.startTime = state.startTime;
        status.uptime = Date.now() - new Date(state.startTime).getTime();
        status.configFile = state.configFile ?? null;
        status.url = `http://${state.host === "0.0.0.0" || state.host === "::" ? "localhost" : state.host}:${state.port}`;
      }

      if (argv.format === "json") {
        logger.always(JSON.stringify(status, null, 2));
        return;
      }

      // Text format
      logger.always("");
      logger.always(chalk.bold.cyan("NeuroLink Server Status"));
      logger.always(chalk.gray("=".repeat(50)));
      logger.always("");

      if (status.running) {
        logger.always(
          `  ${chalk.bold("Status:")}     ${chalk.green("RUNNING")}`,
        );
        logger.always(
          `  ${chalk.bold("PID:")}        ${chalk.cyan(status.pid)}`,
        );
        logger.always(
          `  ${chalk.bold("URL:")}        ${chalk.cyan(status.url)}`,
        );
        logger.always(
          `  ${chalk.bold("Framework:")}  ${chalk.cyan(status.framework)}`,
        );
        logger.always(
          `  ${chalk.bold("Base Path:")}  ${chalk.cyan(status.basePath)}`,
        );
        logger.always(
          `  ${chalk.bold("Started:")}    ${chalk.cyan(status.startTime)}`,
        );
        logger.always(
          `  ${chalk.bold("Uptime:")}     ${chalk.cyan(formatUptime(status.uptime ?? 0))}`,
        );
        if (status.configFile) {
          logger.always(
            `  ${chalk.bold("Config:")}     ${chalk.cyan(status.configFile)}`,
          );
        }
      } else {
        logger.always(
          `  ${chalk.bold("Status:")}     ${chalk.yellow("NOT RUNNING")}`,
        );
        logger.always("");
        logger.always(chalk.gray("  Start the server with: neurolink serve"));
        logger.always(
          chalk.gray(
            "  Or with custom options: neurolink serve --port 8080 --framework express",
          ),
        );
      }

      logger.always("");
    } catch (error) {
      logger.error(
        chalk.red(
          `Error: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
  }
}

export default ServeCommandFactory;
