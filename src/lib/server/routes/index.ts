/**
 * Route Builders
 * Pre-built route definitions for common NeuroLink endpoints
 */

import type {
  CreateRoutesOptions,
  ProxyInboundAuthOptions,
  RouteDefinition,
  RouteGroup,
  ServerSensitiveRouteOptions,
  ServerSTTEvalReaderSlot,
} from "../../types/index.js";
import { createDashboardAgentCallResolver } from "../dashboard/agentCalls.js";
import { createAgentRoutes } from "./agentRoutes.js";
import { createClaudeProxyRoutes } from "./claudeProxyRoutes.js";
// ClaudeProxyDeps removed
import { createGeminiProxyRoutes } from "./geminiProxyRoutes.js";
import { createHealthRoutes } from "./healthRoutes.js";
import { createOpenAIProxyRoutes } from "./openaiProxyRoutes.js";
import { createCodexProxyRoutes } from "./codexProxyRoutes.js";
import {
  createDashboardRoutes,
  createDashboardVoiceRoutes,
} from "./dashboardRoutes.js";
import { createMCPRoutes } from "./mcpRoutes.js";
import { createMemoryRoutes } from "./memoryRoutes.js";
import { createOpenApiRoutes } from "./openApiRoutes.js";
import { createToolRoutes } from "./toolRoutes.js";
import { createTelemetryRoutes } from "./telemetryRoutes.js";
import { createTranscribeRoutes } from "./transcribeRoutes.js";
import { createDashboardAdminRoutes } from "./dashboardAdminRoutes.js";
import { createDashboardServerSettingsRoutes } from "./dashboardServerSettingsRoutes.js";
import { createDashboardAnalyticsRoutes } from "./dashboardAnalyticsRoutes.js";
import { createDashboardAppRoutes } from "./dashboardAppRoutes.js";
import { createDashboardDownloadRoutes } from "./dashboardDownloadRoutes.js";
import { createDashboardMonitorRoutes } from "./dashboardMonitorRoutes.js";

// Re-export route builders from individual files
export { createAgentRoutes } from "./agentRoutes.js";
export { createClaudeProxyRoutes } from "./claudeProxyRoutes.js";
// ClaudeProxyDeps removed
export { createHealthRoutes } from "./healthRoutes.js";
export { createOpenAIProxyRoutes } from "./openaiProxyRoutes.js";
export { createCodexProxyRoutes } from "./codexProxyRoutes.js";
export {
  createDashboardRoutes,
  createDashboardVoiceRoutes,
} from "./dashboardRoutes.js";
export { createGeminiProxyRoutes } from "./geminiProxyRoutes.js";
export { createMCPRoutes } from "./mcpRoutes.js";
export { createMemoryRoutes } from "./memoryRoutes.js";
export { createOpenApiRoutes } from "./openApiRoutes.js";
export { createToolRoutes } from "./toolRoutes.js";
export { createTranscribeRoutes } from "./transcribeRoutes.js";
export { createTelemetryRoutes } from "./telemetryRoutes.js";
export { createDashboardAppRoutes } from "./dashboardAppRoutes.js";
export { createDashboardDownloadRoutes } from "./dashboardDownloadRoutes.js";
export { createDashboardMonitorRoutes } from "./dashboardMonitorRoutes.js";
export { createDashboardAdminRoutes } from "./dashboardAdminRoutes.js";
export { createDashboardServerSettingsRoutes } from "./dashboardServerSettingsRoutes.js";
export { createDashboardAnalyticsRoutes } from "./dashboardAnalyticsRoutes.js";

/**
 * Create all standard routes
 * Convenience method that combines all route groups
 *
 * NOTE on the Codex outbound fallback's `anthropic` target: this function
 * does not thread `loopbackPort`/`internalDispatch` into
 * `createCodexProxyRoutes`, so that target cannot dispatch when the feature
 * is enabled through `options.runtimeConfigProvider` here — only the CLI
 * proxy command wires the in-process loopback directly. Route creation logs
 * one warning when this gap applies; see `CreateRoutesOptions.runtimeConfigProvider`
 * and docs/features/codex-proxy-support.md.
 */
export function createAllRoutes(
  basePath: string = "/api",
  rawOptions?: CreateRoutesOptions,
): RouteGroup[] {
  const options = withDashboardDefaults(rawOptions);
  // The STT evaluation collector's operator read side, for the analytics routes.
  const evalReaderSlot: ServerSTTEvalReaderSlot =
    options?.transcribe?.evalReaderSlot ?? {};
  // The tool and MCP execution routes act on the host. They refuse callers
  // the server has not authenticated, when they can tell: registerAllRoutes()
  // tells them through `hasAuthentication`; an explicit opt-out, by option or
  // by NEUROLINK_SERVER_ALLOW_UNAUTHENTICATED=1, opens them regardless.
  const sensitive: ServerSensitiveRouteOptions = {
    allowUnauthenticated:
      options?.allowUnauthenticated === true || allowUnauthenticatedFromEnv(),
    hasAuthentication: options?.hasAuthentication,
  };
  // The proxy doors spend pooled subscriptions; their inbound token defaults to
  // NEUROLINK_PROXY_INBOUND_TOKEN and the factories warn loudly without one.
  const proxyAuth: ProxyInboundAuthOptions = {
    ...options?.proxyAuth,
    allowUnauthenticated:
      options?.proxyAuth?.allowUnauthenticated ??
      options?.allowUnauthenticated === true,
  };
  const routes: RouteGroup[] = [
    createAgentRoutes(basePath, {
      ...options?.agent,
      perUserAuth: options?.perUserAuth,
      // A dashboard session's chat runs on the person's own key or saved
      // endpoint, or on the house key behind the daily budget.
      ...(options?.dashboard
        ? {
            resolveCall: createDashboardAgentCallResolver(options.dashboard),
          }
        : {}),
    }),
    ...(options?.tools === false
      ? []
      : [createToolRoutes(basePath, sensitive)]),
    createMCPRoutes(basePath, sensitive),
    createMemoryRoutes(basePath, {
      ...options?.memory,
      perUserAuth: options?.perUserAuth,
    }),
    createHealthRoutes(basePath),
    createTranscribeRoutes(basePath, {
      ...transcribeOptionsOf(options),
      evalReaderSlot,
    }),
    createTelemetryRoutes(options?.telemetry),
  ];

  // The dashboard's login flow and per-user data. Its routes read the user the
  // dashboard authentication middleware set, which is why `perUserAuth` is
  // forced on above: without it the agent and memory routes would serve every
  // signed-in person one shared history.
  if (options?.dashboard) {
    routes.push(
      createDashboardRoutes(basePath, options.dashboard),
      // App sign-in for native apps, and the operator's admin views.
      createDashboardAppRoutes(basePath, options.dashboard),
      createDashboardDownloadRoutes(basePath, options.dashboard),
      createDashboardAdminRoutes(basePath, options.dashboard),
      // The summary an external monitor polls (monitor token on a direct connection, or an operator).
      createDashboardMonitorRoutes(basePath, options.dashboard),
      // The operators' control panel for the voice server's settings.
      createDashboardServerSettingsRoutes(basePath, options.dashboard),
      // The operator's analytics: aggregates over the telemetry store, the ledger and the evaluations.
      createDashboardAnalyticsRoutes(
        basePath,
        options.dashboard,
        evalReaderSlot,
      ),
      // The Speak tab's `/v1/audio/*` routes: their own group, with no prefix,
      // because a path outside `/api` would otherwise be mounted under it.
      createDashboardVoiceRoutes(options.dashboard),
    );
  }

  // Conditionally add OpenAPI/Swagger routes
  if (options?.enableSwagger) {
    routes.push(createOpenApiRoutes(basePath, options.getRoutes));
  }

  // Unified proxy flag enables every door. Codex was omitted here for long
  // enough that it became reachable only from `neurolink proxy start`; a
  // consumer opting into proxying means all of it, not a subset.
  // Legacy per-format flags are still supported for backward compatibility.
  const enableClaudeProxy = options?.proxy || options?.claudeProxy;
  const enableOpenAIProxy = options?.proxy || options?.openaiProxy;
  const enableCodexProxy = options?.proxy || options?.codexProxy;
  const enableGeminiProxy = options?.proxy || options?.geminiProxy;

  if (enableClaudeProxy) {
    routes.push(
      createClaudeProxyRoutes(
        undefined,
        basePath,
        "fill-first",
        false,
        undefined,
        { inboundAuth: proxyAuth },
      ),
    );
  }

  if (enableOpenAIProxy) {
    routes.push(createOpenAIProxyRoutes(undefined, basePath));
  }

  if (enableCodexProxy) {
    routes.push(
      createCodexProxyRoutes(
        basePath,
        options?.runtimeConfigProvider,
        undefined,
        undefined,
        proxyAuth,
      ),
    );
  }

  if (enableGeminiProxy) {
    routes.push(createGeminiProxyRoutes(undefined, basePath));
  }

  return routes;
}

/**
 * Register all routes with a server adapter
 *
 * With `options.perUserAuth` this also turns on the adapter's
 * `carryMiddlewareState` (`enableMiddlewareStateCarry()`): the agent routes can
 * only take identity from `ctx.user` if the adapter hands the handler what
 * authentication middleware set. An adapter without that method must carry
 * state itself; otherwise the routes see a user only where the adapter happens
 * to share its context (Hono, when the client sent its own `X-Request-ID`), and
 * every other request runs as anonymous.
 */
export function registerAllRoutes(
  adapter: {
    registerRouteGroup: (group: RouteGroup) => void;
    listRoutes?: () => RouteDefinition[];
    enableMiddlewareStateCarry?: () => void;
    hasAuthenticationMiddleware?: () => boolean;
    noteSensitiveRoutes?: (options?: {
      allowUnauthenticated?: boolean;
    }) => void;
  },
  basePath: string = "/api",
  rawOptions?: CreateRoutesOptions,
): void {
  const options = withDashboardDefaults(rawOptions);
  if (options?.perUserAuth) {
    adapter.enableMiddlewareStateCarry?.();
  }
  const allowUnauthenticated =
    options?.allowUnauthenticated === true || allowUnauthenticatedFromEnv();
  // The adapter knows whether authentication middleware is registered, and is
  // asked on every request, so authentication registered after the routes
  // counts. It also warns at start() when the routes that act on the host are
  // mounted with no such middleware (see BaseServerAdapter).
  adapter.noteSensitiveRoutes?.({ allowUnauthenticated });
  // If adapter has listRoutes and getRoutes not provided, use adapter's listRoutes
  const routeOptions: CreateRoutesOptions = {
    ...options,
    getRoutes: options?.getRoutes ?? adapter.listRoutes?.bind(adapter),
    hasAuthentication:
      options?.hasAuthentication ??
      (adapter.hasAuthenticationMiddleware
        ? () => adapter.hasAuthenticationMiddleware?.() === true
        : undefined),
  };
  const routeGroups = createAllRoutes(basePath, routeOptions);
  for (const group of routeGroups) {
    adapter.registerRouteGroup(group);
  }
}

/**
 * With the dashboard, app events go to its pglite store and every HTTP
 * transcription counts as a request on the caller's ledger (provider
 * `stt:<engine>`, no cost), which is what the admin page's dictation counts read.
 */
function transcribeOptionsOf(
  options: CreateRoutesOptions | undefined,
): CreateRoutesOptions["transcribe"] {
  const dashboard = options?.dashboard;
  if (!dashboard) {
    return options?.transcribe;
  }
  return {
    ...options?.transcribe,
    eventStore: options?.transcribe?.eventStore ?? dashboard.store.appEvents,
    languagePreferences:
      options?.transcribe?.languagePreferences ?? dashboard.languages,
    onTranscribed: (ctx, info) => {
      options?.transcribe?.onTranscribed?.(ctx, info);
      const user = ctx.user;
      if (user && user.shared !== true && typeof user.id === "string") {
        void dashboard.budget
          .record(
            user.id,
            `stt:${info.provider}`,
            info.model ?? "default",
            undefined,
            false,
            0,
          )
          .catch(() => undefined);
      }
    },
  };
}

/** Mounting the dashboard implies per-user scoping of the agent and memory routes. */
function withDashboardDefaults(
  options: CreateRoutesOptions | undefined,
): CreateRoutesOptions | undefined {
  return options?.dashboard ? { ...options, perUserAuth: true } : options;
}

/** `NEUROLINK_SERVER_ALLOW_UNAUTHENTICATED=1`: the operator's opt-out, read when routes are built. */
function allowUnauthenticatedFromEnv(): boolean {
  return process.env.NEUROLINK_SERVER_ALLOW_UNAUTHENTICATED?.trim() === "1";
}
