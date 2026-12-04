/**
 * Dashboard Routes
 *
 * The login flow (`<basePath>/auth/*`) and the dashboard's own API
 * (`<basePath>/dashboard/*`). Every `/dashboard/*` route answers about the
 * signed-in person alone: `ctx.user` as the dashboard authentication
 * middleware set it from the session cookie. A caller the server admitted
 * through a shared API key has no per-user identity here and is answered 401,
 * and another user's agent is a 404, never a 403, so ids cannot be probed.
 *
 * Success bodies are plain data (the adapter wraps them in `{ data, metadata }`);
 * failures use the shared error-response helper with `DashboardApiErrorCode`
 * codes. Redirects (the login flow) return web `Response` objects, which the
 * adapters pass through as-is.
 */

import type {
  DashboardAgent,
  DashboardAgentInput,
  DashboardApiErrorCode,
  DashboardBudgetStatus,
  DashboardCustomEndpoint,
  DashboardDecisionProviderInfo,
  DashboardProviderModels,
  DashboardIdentity,
  DashboardSessionInfo,
  DashboardTracesPage,
  DashboardPage,
  DashboardTtsProviderSpec,
  DashboardTtsServerVoice,
  DashboardTtsSpeechFormat,
  DashboardTtsVoicesResponse,
  DashboardUsageByProvider,
  DashboardUsageSummary,
  DashboardUser,
  DashboardUserKey,
  DecisionResult,
  ErrorResponse,
  NeurolinkCredentials,
  ProviderDescriptor,
  RouteGroup,
  ServerContext,
  ServerDashboardRuntime,
  TTSHandler,
  TTSOptions,
  TTSResult,
} from "../../types/index.js";
import {
  DECISION_PROVIDERS,
  describeDecisionProviderKeys,
  isDecisionProviderConfigured,
  resolveDefaultDecisionProvider,
} from "../../factories/providerDescriptors.js";
import { unsupportedDecisionQuestion } from "../../utils/decisionLimits.js";
import { isLoopbackAddress } from "../utils/clientAddress.js";
import { logger } from "../../utils/logger.js";
import { calculateCost } from "../../utils/pricing.js";
import { TTSProcessor } from "../../utils/ttsProcessor.js";
import { ProviderFactory } from "../../factories/providerFactory.js";
import { buildCatalog, isHouseConfigured } from "../dashboard/catalog.js";
import {
  CUSTOM_PROVIDER_PREFIX,
  customSlugOf,
  slugifyEndpointName,
} from "../dashboard/credentialsResolver.js";
import { listProviderModels } from "../dashboard/providerModels.js";
import { ownKeyRefusal } from "../dashboard/ownKeyPolicy.js";
import { checkUserBaseUrl } from "../dashboard/urlSafety.js";
import { dashboardPackageVersion } from "../dashboard/config.js";
import {
  classifyDecisionFailure,
  describeProviderConfiguration,
  listDecisionProviders,
  resolveDecisionDescriptor,
  toDashboardDecideResponse,
  toDecisionQuestions,
} from "../dashboard/decide.js";
import {
  DashboardOidcError,
  decideAllowlist,
  safeReturnPath,
} from "../dashboard/googleOidc.js";
import { utcDay } from "../dashboard/store/repositories.js";
import { findUserTrace, listUserTraces } from "../dashboard/traces.js";
import {
  decodeCursor,
  paginate,
  parsePageLimit,
} from "../dashboard/pagination.js";
import {
  classifyTtsFailure,
  DASHBOARD_TTS_PROVIDERS,
  describeTtsConfiguration,
  describeTtsProviderConfiguration,
  ensureTtsHandlersRegistered,
  finalizeSpeechAudio,
  houseTtsHandler,
  listHandlerVoices,
  listTtsProviders,
  ownKeyTtsHandler,
  preflightSpeechText,
  resolveTtsProvider,
  toDashboardTtsVoices,
  toTtsAudioFormat,
} from "../dashboard/tts.js";
import {
  createErrorResponse,
  DashboardAgentInputSchema,
  DashboardCustomEndpointInputSchema,
  DashboardDecideRequestSchema,
  DashboardSpeechRequestSchema,
  DashboardTracesQuerySchema,
  DashboardUsageQuerySchema,
  DashboardUserKeyInputSchema,
  DashboardVoicesQuerySchema,
  validateRequest,
} from "../utils/validation.js";
/** Headers a reverse proxy or tunnel adds; their presence means the caller is not the loopback peer. */
const DEV_LOGIN_FORWARD_HEADERS = [
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "cf-connecting-ip",
  "true-client-ip",
];

const STATUS_OF: Record<DashboardApiErrorCode, number> = {
  DASHBOARD_UNAUTHENTICATED: 401,
  DASHBOARD_FORBIDDEN: 403,
  DASHBOARD_NOT_ALLOWLISTED: 403,
  DASHBOARD_BUDGET_EXCEEDED: 402,
  DASHBOARD_VALIDATION: 400,
  DASHBOARD_NOT_FOUND: 404,
  DASHBOARD_PROVIDER_UNAVAILABLE: 503,
  DASHBOARD_ENDPOINT_REFUSED: 400,
  DASHBOARD_CSRF: 403,
  DASHBOARD_USER_DISABLED: 403,
};

/** Where the SPA shows a sign-in failure; the reason is a fixed token, never provider text. */
const LOGIN_PATH = "/login";
const DEFAULT_USAGE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function dashboardError(
  ctx: ServerContext,
  code: DashboardApiErrorCode,
  message: string,
  details?: unknown,
): ErrorResponse {
  return createErrorResponse(
    code,
    message,
    details,
    ctx.requestId,
    STATUS_OF[code],
  );
}

/** A 302 with any cookies the step sets; `cache-control: no-store` so no proxy keeps it. */
export function redirect(
  location: string,
  setCookies: readonly string[] = [],
): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of setCookies) {
    headers.append("set-cookie", cookie);
  }
  return new Response(null, { status: 302, headers });
}

function loginFailure(
  reason: "oidc" | "not_allowlisted" | "disabled",
  setCookies: readonly string[] = [],
): Response {
  return redirect(`${LOGIN_PATH}?error=${reason}`, setCookies);
}

/**
 * The signed-in person, or the 401 to answer with. A shared identity (an API
 * key) is not a person: the dashboard's per-user data has no owner for it.
 */
export function sessionUser(ctx: ServerContext): DashboardUser | ErrorResponse {
  const user = ctx.user;
  if (
    !user ||
    user.shared === true ||
    typeof user.id !== "string" ||
    user.id.length === 0
  ) {
    return dashboardError(
      ctx,
      "DASHBOARD_UNAUTHENTICATED",
      "A dashboard session is required; sign in at /api/auth/google.",
    );
  }
  const email = user.email ?? "";
  return {
    id: user.id,
    email,
    name: user.name ?? (email || user.id),
    operator: user.operator === true,
  };
}

/** A path parameter, percent-decoded once when the adapter left it encoded. */
function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function isErrorResult(value: unknown): value is ErrorResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    "httpStatus" in value
  );
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

async function usageSummary(
  deps: ServerDashboardRuntime,
  userId: string,
  days: number,
  budget: DashboardBudgetStatus,
): Promise<DashboardUsageSummary> {
  const rows = await deps.store.usage.rows(userId, days);
  const now = Date.now();
  const to = utcDay(new Date(now));
  const from = utcDay(new Date(now - (days - 1) * DAY_MS));

  const byDayMap = new Map<
    string,
    { requests: number; costUsd: number; tokensIn: number; tokensOut: number }
  >();
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    byDayMap.set(utcDay(new Date(now - offset * DAY_MS)), {
      requests: 0,
      costUsd: 0,
      tokensIn: 0,
      tokensOut: 0,
    });
  }
  const byProviderMap = new Map<string, DashboardUsageByProvider>();
  const totals = { requests: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 };

  for (const row of rows) {
    const day = byDayMap.get(row.day) ?? {
      requests: 0,
      costUsd: 0,
      tokensIn: 0,
      tokensOut: 0,
    };
    day.requests += row.requests;
    day.costUsd += row.costUsd;
    day.tokensIn += row.tokensIn;
    day.tokensOut += row.tokensOut;
    byDayMap.set(row.day, day);

    const key = `${row.provider}\u0000${row.model}\u0000${row.ownKey ? 1 : 0}`;
    const entry = byProviderMap.get(key) ?? {
      provider: row.provider,
      model: row.model,
      requests: 0,
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      ownKey: row.ownKey,
    };
    entry.requests += row.requests;
    entry.tokensIn += row.tokensIn;
    entry.tokensOut += row.tokensOut;
    entry.costUsd += row.costUsd;
    byProviderMap.set(key, entry);

    totals.requests += row.requests;
    totals.tokensIn += row.tokensIn;
    totals.tokensOut += row.tokensOut;
    totals.costUsd += row.costUsd;
  }

  return {
    from,
    to,
    totals: { ...totals, costUsd: roundUsd(totals.costUsd) },
    byDay: [...byDayMap.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([day, value]) => ({
        day,
        ...value,
        costUsd: roundUsd(value.costUsd),
      })),
    byProvider: [...byProviderMap.values()].map((entry) => ({
      ...entry,
      costUsd: roundUsd(entry.costUsd),
    })),
    budget,
  };
}

/** The login flow and session routes' handlers, bound to one runtime. */
function createAuthHandlers(deps: ServerDashboardRuntime) {
  const { config, oidc, sessions, store, budget } = deps;

  /** Finish a sign-in: allowlist, user row, session cookie, redirect. */
  async function admit(
    ctx: ServerContext,
    identity: DashboardIdentity,
    returnTo: string | undefined,
    extraCookies: readonly string[],
  ): Promise<Response> {
    const decision = decideAllowlist(identity, config);
    if (!decision.allowed) {
      logger.info("[Dashboard] sign-in refused by the allowlist", {
        requestId: ctx.requestId,
        domain: identity.email.slice(identity.email.lastIndexOf("@") + 1),
      });
      return loginFailure("not_allowlisted", extraCookies);
    }
    const record = await store.users.upsert({
      id: identity.id,
      email: identity.email,
      name: identity.name,
      ...(identity.picture ? { picture: identity.picture } : {}),
      ...(identity.hd ? { hd: identity.hd } : {}),
    });
    if (record.disabled) {
      logger.info("[Dashboard] sign-in refused: the account is disabled", {
        requestId: ctx.requestId,
      });
      return loginFailure("disabled", extraCookies);
    }
    const session = await sessions.create(
      {
        id: identity.id,
        email: identity.email,
        name: identity.name,
        ...(identity.picture ? { picture: identity.picture } : {}),
      },
      {
        ...(ctx.remoteAddress ? { ipAddress: ctx.remoteAddress } : {}),
        ...(ctx.headers["user-agent"]
          ? { userAgent: ctx.headers["user-agent"] }
          : {}),
      },
    );
    logger.debug("[Dashboard] session created", {
      requestId: ctx.requestId,
      matchedBy: decision.matchedBy,
    });
    return redirect(safeReturnPath(returnTo) ?? "/", [
      session.setCookie,
      ...extraCookies,
    ]);
  }

  async function handleBeginLogin(ctx: ServerContext): Promise<Response> {
    try {
      const { location, setCookie } = await oidc.beginLogin(
        ctx.query.return_to,
      );
      return redirect(location, [setCookie]);
    } catch (error) {
      logger.error("[Dashboard] could not start the sign-in", {
        requestId: ctx.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      return loginFailure("oidc");
    }
  }

  async function handleCallback(ctx: ServerContext): Promise<Response> {
    const clearState = oidc.clearStateCookie();
    try {
      const { identity, returnTo } = await oidc.completeLogin(
        ctx.query,
        ctx.headers["cookie"],
      );
      return await admit(ctx, identity, returnTo, [clearState]);
    } catch (error) {
      if (error instanceof DashboardOidcError) {
        logger.warn("[Dashboard] sign-in failed", {
          requestId: ctx.requestId,
          reason: error.reason,
          error: error.message,
        });
      } else {
        logger.error("[Dashboard] sign-in failed", {
          requestId: ctx.requestId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return loginFailure("oidc", [clearState]);
    }
  }

  /** Loopback development only: a session for `?email=` with no identity provider. */
  async function handleDevLogin(ctx: ServerContext): Promise<unknown> {
    // Ids carry no ":" — the memory routes refuse one under perUserAuth (it would collide in Redis keys).
    // The route exists only on a loopback bind, but a reverse proxy or tunnel on this host would make every
    // caller look local. Admit only a direct loopback peer with no forwarding header, so a proxied request
    // can never mint a session.
    const forwarded = DEV_LOGIN_FORWARD_HEADERS.some(
      (name) => ctx.headers[name] !== undefined,
    );
    if (forwarded || !isLoopbackAddress(ctx.remoteAddress)) {
      return dashboardError(
        ctx,
        "DASHBOARD_FORBIDDEN",
        "Development sign-in is only available to a direct loopback client.",
      );
    }
    const email = ctx.query.email?.trim().toLowerCase() ?? "";
    if (!EMAIL_PATTERN.test(email) || email.length > 254) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "Pass ?email=<address> to mint a development session.",
      );
    }
    const localPart = email.slice(0, email.indexOf("@"));
    return admit(
      ctx,
      // Stands in for a Workspace account of the address's own domain (loopback only).
      {
        id: `dev-${email}`,
        email,
        name: localPart,
        hd: email.slice(email.indexOf("@") + 1),
      },
      ctx.query.return_to,
      [],
    );
  }

  async function handleMe(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const info: DashboardSessionInfo = {
      user,
      budget: await budget.status(user.id),
      server: {
        version: dashboardPackageVersion(),
        ownKeysEnabled: true,
        stdioMcpAllowed: user.operator,
      },
    };
    return info;
  }

  async function handleLogout(ctx: ServerContext): Promise<unknown> {
    const clearCookie = await sessions.revoke(ctx.headers["cookie"]);
    ctx.responseHeaders = {
      ...(ctx.responseHeaders ?? {}),
      "Set-Cookie": clearCookie,
      "Cache-Control": "no-store",
    };
    return { signedOut: true };
  }

  return {
    handleBeginLogin,
    handleCallback,
    handleDevLogin,
    handleMe,
    handleLogout,
  };
}

/** The per-user data routes' handlers (catalog, agents, keys, usage, budget), bound to one runtime. */
function createDataHandlers(deps: ServerDashboardRuntime) {
  const { store, budget } = deps;

  async function handleCatalog(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    return buildCatalog(ctx.neurolink, user.id, store);
  }

  function parseAgentInput(
    ctx: ServerContext,
  ): DashboardAgentInput | ErrorResponse {
    const validation = validateRequest(
      DashboardAgentInputSchema,
      ctx.body ?? {},
      ctx.requestId,
    );
    if (!validation.success) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "Invalid agent definition",
        validation.error.error.details,
      );
    }
    return validation.data;
  }

  const agentNotFound = (ctx: ServerContext): ErrorResponse =>
    dashboardError(ctx, "DASHBOARD_NOT_FOUND", "No such agent");

  /** `{ items, nextCursor }`, most recently updated first; `?q=` matches name and description. */
  async function handleListAgents(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const cursor = decodeCursor(ctx.query.cursor);
    if (cursor === null) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "cursor is not one this server issued; start again without it.",
      );
    }
    const search = (ctx.query.q ?? "").trim().toLowerCase();
    const agents = (await store.agents.list(user.id)).filter(
      (agent) =>
        search === "" ||
        agent.name.toLowerCase().includes(search) ||
        (agent.description ?? "").toLowerCase().includes(search),
    );
    const page: DashboardPage<DashboardAgent> = paginate(
      agents,
      (agent) => [agent.updatedAt, agent.id],
      ["desc", "asc"],
      parsePageLimit(ctx.query.limit),
      cursor,
    );
    return page;
  }

  async function handleCreateAgent(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const input = parseAgentInput(ctx);
    if (isErrorResult(input)) {
      return input;
    }
    return store.agents.create(user.id, input);
  }

  async function handleGetAgent(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const agent = await store.agents.get(user.id, ctx.params.id ?? "");
    return agent ?? agentNotFound(ctx);
  }

  async function handleUpdateAgent(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const input = parseAgentInput(ctx);
    if (isErrorResult(input)) {
      return input;
    }
    const agent = await store.agents.update(
      user.id,
      ctx.params.id ?? "",
      input,
    );
    return agent ?? agentNotFound(ctx);
  }

  async function handleDeleteAgent(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const id = ctx.params.id ?? "";
    const deleted = await store.agents.delete(user.id, id);
    return deleted ? { id, deleted: true } : agentNotFound(ctx);
  }

  async function handleListKeys(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const keys: DashboardUserKey[] = await store.keys.list(user.id);
    return keys;
  }

  async function handlePutKey(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const provider = deps.credentials.canonicalProvider(
      ctx.params.provider ?? "",
    );
    if (!provider) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "Unknown provider; use a name from the catalog.",
      );
    }
    const validation = validateRequest(
      DashboardUserKeyInputSchema,
      ctx.body ?? {},
      ctx.requestId,
    );
    if (!validation.success) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "Invalid key",
        validation.error.error.details,
      );
    }
    const extra: Record<string, string> = { ...validation.data.extra };
    const rawBaseUrl = extra.baseURL ?? extra.baseUrl;
    delete extra.baseUrl;
    delete extra.name;
    if (rawBaseUrl !== undefined && rawBaseUrl.trim().length > 0) {
      const check = await checkUserBaseUrl(rawBaseUrl, {
        operator: user.operator,
      });
      if (!check.ok) {
        return dashboardError(
          ctx,
          "DASHBOARD_ENDPOINT_REFUSED",
          `That base URL cannot be used: ${check.reason}.`,
        );
      }
      extra.baseURL = check.baseURL;
    } else {
      delete extra.baseURL;
    }
    const refusal = ownKeyRefusal(
      provider,
      ProviderFactory.getDescriptor(provider),
      validation.data.apiKey ?? "",
      extra,
    );
    if (refusal !== undefined) {
      return dashboardError(ctx, "DASHBOARD_VALIDATION", "Invalid key", [
        { path: "apiKey", message: refusal },
      ]);
    }
    const stored: DashboardUserKey = await store.keys.put(
      user.id,
      provider,
      validation.data.apiKey ?? "",
      extra,
    );
    return stored;
  }

  async function handleDeleteKey(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const raw = ctx.params.provider ?? "";
    const provider = deps.credentials.canonicalProvider(raw) ?? raw;
    const deleted = await store.keys.delete(user.id, provider);
    return deleted
      ? { provider, deleted: true }
      : dashboardError(
          ctx,
          "DASHBOARD_NOT_FOUND",
          "No stored key for that provider",
        );
  }

  async function handleUsage(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const query = DashboardUsageQuerySchema.safeParse(ctx.query);
    if (!query.success) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "days must be a whole number from 1 to 366",
      );
    }
    const days = query.data.days ?? DEFAULT_USAGE_DAYS;
    return usageSummary(deps, user.id, days, await budget.status(user.id));
  }

  async function handleBudget(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    return budget.status(user.id);
  }

  return {
    handleCatalog,
    handleListAgents,
    handleCreateAgent,
    handleGetAgent,
    handleUpdateAgent,
    handleDeleteAgent,
    handleListKeys,
    handlePutKey,
    handleDeleteKey,
    handleUsage,
    handleBudget,
  };
}

/** Custom endpoints and live model listings, bound to one runtime. */
function createProviderHandlers(deps: ServerDashboardRuntime) {
  const { store } = deps;

  async function handleListEndpoints(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const endpoints: DashboardCustomEndpoint[] =
      await deps.credentials.customEndpoints(user.id);
    return endpoints;
  }

  async function handlePutEndpoint(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const validation = validateRequest(
      DashboardCustomEndpointInputSchema,
      ctx.body ?? {},
      ctx.requestId,
    );
    if (!validation.success) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "Invalid endpoint",
        validation.error.error.details,
      );
    }
    const input = validation.data;
    const slug = slugifyEndpointName(input.name);
    if (!slug) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "The name needs at least one letter or digit.",
      );
    }
    const check = await checkUserBaseUrl(input.baseURL, {
      operator: user.operator,
    });
    if (!check.ok) {
      return dashboardError(
        ctx,
        "DASHBOARD_ENDPOINT_REFUSED",
        `That base URL cannot be used: ${check.reason}.`,
      );
    }
    const id = `${CUSTOM_PROVIDER_PREFIX}${slug}`;
    const stored = await store.keys.put(user.id, id, input.apiKey ?? "", {
      name: input.name,
      baseURL: check.baseURL,
    });
    const endpoint: DashboardCustomEndpoint = {
      id,
      slug,
      name: input.name,
      baseURL: check.baseURL,
      last4: stored.last4,
      createdAt: stored.createdAt,
    };
    return endpoint;
  }

  async function handleDeleteEndpoint(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const raw = decodeParam(ctx.params.slug ?? "");
    const id = raw.startsWith(CUSTOM_PROVIDER_PREFIX)
      ? raw
      : `${CUSTOM_PROVIDER_PREFIX}${raw}`;
    const deleted = customSlugOf(id)
      ? await store.keys.delete(user.id, id)
      : false;
    return deleted
      ? { id, deleted: true }
      : dashboardError(ctx, "DASHBOARD_NOT_FOUND", "No such endpoint");
  }

  async function handleProviderModels(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const id = decodeParam(ctx.params.id ?? "");
    let result: DashboardProviderModels;
    if (id.startsWith(CUSTOM_PROVIDER_PREFIX)) {
      const endpoint = await deps.credentials.customEndpoint(user.id, id);
      if (!endpoint) {
        return dashboardError(ctx, "DASHBOARD_NOT_FOUND", "No such endpoint");
      }
      result = await listProviderModels({
        providerId: id,
        own: {
          baseURL: endpoint.baseURL,
          ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
        },
        operator: user.operator,
      });
      return result;
    }
    const descriptor = ProviderFactory.getDescriptor(id);
    if (!descriptor) {
      return dashboardError(
        ctx,
        "DASHBOARD_NOT_FOUND",
        "Unknown provider; use an id from the catalog.",
      );
    }
    const own = await deps.credentials.ownSlice(user.id, descriptor.name);
    if (!own && !isHouseConfigured(descriptor)) {
      result = {
        models: [],
        source: "none",
        available: false,
        verified: false,
        reason: `${descriptor.name} is not set up on this server; add your own key for it in Settings`,
      };
      return result;
    }
    result = await listProviderModels({
      providerId: descriptor.name,
      descriptor,
      ...(own ? { own } : {}),
      operator: user.operator,
    });
    return result;
  }

  return {
    handleListEndpoints,
    handlePutEndpoint,
    handleDeleteEndpoint,
    handleProviderModels,
  };
}

/**
 * The Decide surface's handlers, bound to one runtime. A decision runs on the
 * user's own key for the provider when they stored one (no budget), else on
 * the house key behind the daily budget, exactly as a chat turn does; the
 * call carries `context.userId` so its span is attributed to the person.
 */
function createDecideHandlers(deps: ServerDashboardRuntime) {
  const { budget, credentials, store } = deps;

  /** The user's own keys for every decision provider they stored, as per-call credentials. */
  async function decisionCredentials(
    userId: string,
  ): Promise<NeurolinkCredentials | undefined> {
    const stored = new Set(await store.keys.providers(userId));
    const slices: Record<string, Record<string, string>> = {};
    for (const descriptor of DECISION_PROVIDERS) {
      if (!stored.has(descriptor.name)) {
        continue;
      }
      const resolution = await credentials.resolve(userId, descriptor.name);
      if (resolution.source === "own") {
        Object.assign(slices, resolution.credentials);
      }
    }
    return Object.keys(slices).length > 0
      ? (slices as NeurolinkCredentials)
      : undefined;
  }

  async function handleDecisionProviders(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const providers: DashboardDecisionProviderInfo[] = listDecisionProviders(
      await decisionCredentials(user.id),
    );
    return providers;
  }

  async function handleDecide(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const validation = validateRequest(
      DashboardDecideRequestSchema,
      ctx.body ?? {},
      ctx.requestId,
    );
    if (!validation.success) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "Invalid decide request",
        validation.error.error.details,
      );
    }
    const request = validation.data;
    const ownCredentials = await decisionCredentials(user.id);

    let descriptor: ProviderDescriptor | undefined;
    if (request.provider !== undefined) {
      descriptor = resolveDecisionDescriptor(request.provider);
      if (!descriptor) {
        return dashboardError(
          ctx,
          "DASHBOARD_VALIDATION",
          "Unknown decision provider; use an id from GET /api/dashboard/decide/providers.",
        );
      }
      if (!isDecisionProviderConfigured(descriptor, ownCredentials)) {
        return dashboardError(
          ctx,
          "DASHBOARD_VALIDATION",
          `${descriptor.name} is not configured on this server: set ${describeProviderConfiguration(descriptor)} and restart, or add your own key for it in Settings.`,
          { provider: descriptor.name },
        );
      }
    } else {
      const defaultName = resolveDefaultDecisionProvider(ownCredentials);
      descriptor = defaultName
        ? resolveDecisionDescriptor(defaultName)
        : undefined;
      if (!descriptor) {
        return dashboardError(
          ctx,
          "DASHBOARD_VALIDATION",
          `No decision provider is configured on this server. Set ${describeDecisionProviderKeys()}, or add your own key for one in Settings.`,
        );
      }
    }
    const provider = descriptor.name;

    const resolution = await credentials.resolveForCall(user.id, provider);
    const ownKey = resolution.source === "own";
    if (ownKey) {
      // The base URL was checked when it was saved; DNS can have changed since.
      const ownBaseUrl = (await credentials.ownSlice(user.id, provider))
        ?.baseURL;
      if (ownBaseUrl) {
        const urlCheck = await checkUserBaseUrl(ownBaseUrl, {
          operator: user.operator,
        });
        if (!urlCheck.ok) {
          return dashboardError(
            ctx,
            "DASHBOARD_ENDPOINT_REFUSED",
            `Your ${provider} base URL cannot be used: ${urlCheck.reason}.`,
          );
        }
      }
    } else {
      const check = await budget.check(user.id);
      if (!check.allowed) {
        return dashboardError(
          ctx,
          "DASHBOARD_BUDGET_EXCEEDED",
          `Today's house-key allowance of $${check.status.dailyLimitUsd} is used up; it resets at ${check.status.resetsAt}. Add your own key for ${provider} in Settings to keep going.`,
          check.status,
        );
      }
    }

    // A question the provider cannot read is refused here, before any request,
    // with the question named; the SDK would refuse the whole map without one.
    const questions = toDecisionQuestions(request.questions);
    const limits = ctx.neurolink.decisionLimits({
      provider,
      ...(request.model ? { model: request.model } : {}),
      ...(resolution.credentials
        ? { credentials: resolution.credentials }
        : {}),
    });
    for (const [name, question] of Object.entries(questions)) {
      const reason = unsupportedDecisionQuestion(question, limits);
      if (reason !== undefined) {
        return dashboardError(
          ctx,
          "DASHBOARD_VALIDATION",
          `${provider} cannot answer question "${name}": ${reason}.`,
          { question: name },
        );
      }
    }

    let result: DecisionResult;
    try {
      result = await ctx.neurolink.decide({
        state: request.state,
        questions,
        provider,
        ...(request.model ? { model: request.model } : {}),
        ...(resolution.credentials
          ? { credentials: resolution.credentials }
          : {}),
        context: {
          userId: user.id,
          requestId: ctx.requestId,
          ...(ctx.session?.id ? { sessionId: ctx.session.id } : {}),
        },
      });
    } catch (error) {
      const failure = classifyDecisionFailure(error);
      logger.warn("[Dashboard] decide failed", {
        requestId: ctx.requestId,
        provider,
        code: failure.code,
      });
      return dashboardError(
        ctx,
        failure.code,
        failure.message,
        failure.details,
      );
    }

    const usage = {
      input: result.usage.inputTokens,
      output: result.usage.outputTokens,
    };
    await budget.record(
      user.id,
      provider,
      result.model,
      usage,
      ownKey,
      calculateCost(provider, result.model, {
        ...usage,
        total: usage.input + usage.output,
      }),
    );
    return toDashboardDecideResponse(
      result,
      provider,
      ctx.neurolink.decisionLimits({ provider, model: result.model }),
    );
  }

  return { handleDecisionProviders, handleDecide };
}

/**
 * The Voice surface's Speak tab: `GET /v1/audio/voices` and
 * `POST /v1/audio/speech` over the SDK's text-to-speech handlers. A request
 * runs on the user's own key for the provider when they stored one (no
 * budget), else on the house registration behind the daily budget, exactly as
 * a chat turn does. Both paths sit under `/v1`, which the dashboard
 * middleware guards: 401 without a session, 403 for a cookie mutation from a
 * foreign origin. There is no TTS row in the pricing table, so a speech
 * request is recorded on the ledger at a cost of zero.
 */
function createVoiceHandlers(deps: ServerDashboardRuntime) {
  const { budget, credentials } = deps;

  /** The TTS providers the user stored a usable own key for. */
  async function ownKeyTtsProviders(userId: string): Promise<Set<string>> {
    const stored = await credentials.ownKeyProviders(userId);
    return new Set(
      stored.filter((name) => resolveTtsProvider(name)?.id === name),
    );
  }

  /** The handler a request runs on: one built from the user's own key, else the house registration. */
  async function resolveTtsHandler(
    userId: string,
    spec: DashboardTtsProviderSpec,
  ): Promise<{ handler: TTSHandler; ownKey: boolean } | undefined> {
    const resolution = await credentials.resolve(userId, spec.id);
    if (resolution.source === "own") {
      const handler = await ownKeyTtsHandler(
        spec,
        resolution.credentials[spec.id] ?? {},
      );
      if (handler) {
        return { handler, ownKey: true };
      }
    }
    const house = houseTtsHandler(spec);
    return house ? { handler: house, ownKey: false } : undefined;
  }

  function notConfigured(
    ctx: ServerContext,
    spec: DashboardTtsProviderSpec,
  ): ErrorResponse {
    return dashboardError(
      ctx,
      "DASHBOARD_VALIDATION",
      `${spec.id} is not configured on this server: set ${describeTtsProviderConfiguration(spec)} and restart${
        spec.ownKeyCapable ? ", or add your own key for it in Settings" : ""
      }.`,
      { provider: spec.id },
    );
  }

  function nothingConfigured(ctx: ServerContext): ErrorResponse {
    return dashboardError(
      ctx,
      "DASHBOARD_VALIDATION",
      `No text-to-speech provider is configured on this server. Set ${describeTtsConfiguration()}, or add your own key for one in Settings.`,
    );
  }

  async function handleVoices(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const query = DashboardVoicesQuerySchema.safeParse(ctx.query);
    if (!query.success) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "provider must name a text-to-speech provider and language a BCP-47 tag",
      );
    }
    await ensureTtsHandlersRegistered();
    const providers = listTtsProviders(await ownKeyTtsProviders(user.id));

    let specs: DashboardTtsProviderSpec[];
    if (query.data.provider !== undefined) {
      const spec = resolveTtsProvider(query.data.provider);
      if (!spec) {
        return dashboardError(
          ctx,
          "DASHBOARD_VALIDATION",
          "Unknown text-to-speech provider; use an id from providers[].",
        );
      }
      if (
        !providers.some((entry) => entry.id === spec.id && entry.configured)
      ) {
        return notConfigured(ctx, spec);
      }
      specs = [spec];
    } else {
      const configured = new Set(
        providers.filter((entry) => entry.configured).map((entry) => entry.id),
      );
      specs = DASHBOARD_TTS_PROVIDERS.filter((spec) => configured.has(spec.id));
    }

    const voices: DashboardTtsServerVoice[] = [];
    const notes: string[] = [];
    for (const spec of specs) {
      const resolved = await resolveTtsHandler(user.id, spec);
      if (!resolved) {
        notes.push(`${spec.id} is no longer configured.`);
        continue;
      }
      try {
        const listed = await listHandlerVoices(
          resolved.handler,
          query.data.language,
        );
        if (listed === undefined) {
          notes.push(
            `${spec.id} does not list its voices; pass one of its voice ids as voice.`,
          );
          continue;
        }
        voices.push(...toDashboardTtsVoices(listed, spec.id));
      } catch (error) {
        const failure = classifyTtsFailure(error, spec.id);
        logger.warn("[Dashboard] TTS voice listing failed", {
          requestId: ctx.requestId,
          provider: spec.id,
          code: failure.code,
        });
        notes.push(`${spec.id} could not list its voices right now.`);
      }
    }
    if (specs.length === 0) {
      notes.push(
        `No text-to-speech provider is configured on this server. Set ${describeTtsConfiguration()}, or add your own key for one in Settings.`,
      );
    }
    const response: DashboardTtsVoicesResponse = {
      providers,
      voices,
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    };
    return response;
  }

  async function handleSpeech(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const validation = validateRequest(
      DashboardSpeechRequestSchema,
      ctx.body ?? {},
      ctx.requestId,
    );
    if (!validation.success) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "Invalid speech request",
        validation.error.error.details,
      );
    }
    const request = validation.data;
    await ensureTtsHandlersRegistered();

    let spec: DashboardTtsProviderSpec | undefined;
    if (request.provider !== undefined) {
      spec = resolveTtsProvider(request.provider);
      if (!spec) {
        return dashboardError(
          ctx,
          "DASHBOARD_VALIDATION",
          "Unknown text-to-speech provider; use an id from GET /v1/audio/voices.",
        );
      }
    } else {
      const roster = listTtsProviders(await ownKeyTtsProviders(user.id));
      const chosen = roster.find((entry) => entry.default);
      spec = chosen ? resolveTtsProvider(chosen.id) : undefined;
      if (!spec) {
        return nothingConfigured(ctx);
      }
    }
    const provider = spec.id;

    const resolved = await resolveTtsHandler(user.id, spec);
    if (!resolved) {
      return notConfigured(ctx, spec);
    }
    if (!resolved.ownKey) {
      const check = await budget.check(user.id);
      if (!check.allowed) {
        return dashboardError(
          ctx,
          "DASHBOARD_BUDGET_EXCEEDED",
          `Today's house-key allowance of $${check.status.dailyLimitUsd} is used up; it resets at ${check.status.resetsAt}. Add your own key for ${provider} in Settings to keep going.`,
          check.status,
        );
      }
    }

    const format: DashboardTtsSpeechFormat =
      request.format ?? request.response_format ?? "mp3";
    // `model` is not on `TTSOptions`; the handlers that take one (ElevenLabs,
    // Cartesia) read it off their own option type, so it rides along here.
    const options: TTSOptions & { model?: string } = {
      voice: request.voice,
      format: toTtsAudioFormat(format),
      ...(request.speed !== undefined ? { speed: request.speed } : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
    };

    let result: TTSResult;
    try {
      if (resolved.ownKey) {
        // A handler built for this request is not in the registry, so the
        // processor's preflight (blank text, the handler's cap) runs here.
        const text = preflightSpeechText(
          request.input,
          resolved.handler,
          provider,
        );
        if (typeof text !== "string") {
          return dashboardError(ctx, text.code, text.message, text.details);
        }
        result = await resolved.handler.synthesize(text, options);
      } else {
        result = await TTSProcessor.synthesize(
          request.input,
          provider,
          options,
        );
      }
    } catch (error) {
      const failure = classifyTtsFailure(error, provider);
      logger.warn("[Dashboard] speech synthesis failed", {
        requestId: ctx.requestId,
        provider,
        code: failure.code,
      });
      return dashboardError(
        ctx,
        failure.code,
        failure.message,
        failure.details,
      );
    }

    const output = finalizeSpeechAudio(result, format);
    const reportedModel = result.metadata?.model;
    const model =
      request.model ??
      (typeof reportedModel === "string" && reportedModel.length > 0
        ? reportedModel
        : "default");
    // No TTS row in the pricing table: the request is recorded, at a cost of
    // zero and with no tokens, so the usage page still counts it.
    await budget.record(
      user.id,
      provider,
      model,
      { input: 0, output: 0 },
      resolved.ownKey,
      0,
    );
    return new Response(new Uint8Array(output.bytes), {
      status: 200,
      headers: {
        "content-type": output.contentType,
        "content-length": String(output.bytes.byteLength),
        "cache-control": "no-store",
        "x-neurolink-tts-provider": provider,
        "x-neurolink-tts-format": output.providerFormat,
      },
    });
  }

  return { handleVoices, handleSpeech };
}

/** The Usage & traces surface's read-only handlers over the runtime's in-process spans. */
function createTraceHandlers() {
  async function handleListTraces(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const query = DashboardTracesQuerySchema.safeParse(ctx.query);
    if (!query.success || decodeCursor(query.data.cursor) === null) {
      return dashboardError(
        ctx,
        "DASHBOARD_VALIDATION",
        "limit must be a whole number of at least 1 (at most 200 are returned), status ok or error, and cursor one this server issued",
      );
    }
    const response: DashboardTracesPage = listUserTraces(
      ctx.neurolink.getTraces(),
      user.id,
      query.data,
    );
    return response;
  }

  async function handleGetTrace(ctx: ServerContext): Promise<unknown> {
    const user = sessionUser(ctx);
    if (isErrorResult(user)) {
      return user;
    }
    const trace = findUserTrace(
      ctx.neurolink.getTraces(),
      user.id,
      ctx.params.traceId ?? "",
    );
    return trace ?? dashboardError(ctx, "DASHBOARD_NOT_FOUND", "No such trace");
  }

  return { handleListTraces, handleGetTrace };
}

/**
 * Create the dashboard route group. `deps` is the runtime from
 * `createDashboardRuntime()`; the same instance must back the dashboard
 * authentication middleware, or the session a login creates is one the
 * middleware never finds.
 */

export function createDashboardRoutes(
  basePath: string = "/api",
  deps: ServerDashboardRuntime,
): RouteGroup {
  const base = basePath.replace(/\/+$/, "");
  const { config } = deps;
  const {
    handleBeginLogin,
    handleCallback,
    handleDevLogin,
    handleMe,
    handleLogout,
  } = createAuthHandlers(deps);
  const {
    handleCatalog,
    handleListAgents,
    handleCreateAgent,
    handleGetAgent,
    handleUpdateAgent,
    handleDeleteAgent,
    handleListKeys,
    handlePutKey,
    handleDeleteKey,
    handleUsage,
    handleBudget,
  } = createDataHandlers(deps);
  const {
    handleListEndpoints,
    handlePutEndpoint,
    handleDeleteEndpoint,
    handleProviderModels,
  } = createProviderHandlers(deps);
  const { handleDecisionProviders, handleDecide } = createDecideHandlers(deps);
  const { handleListTraces, handleGetTrace } = createTraceHandlers();

  const auth = `${base}/auth`;
  const dash = `${base}/dashboard`;

  return {
    prefix: base,
    routes: [
      {
        method: "GET",
        path: `${auth}/google`,
        handler: handleBeginLogin,
        description:
          "Start Google sign-in (redirects to the identity provider)",
        tags: ["dashboard", "auth"],
      },
      {
        method: "GET",
        path: `${auth}/google/callback`,
        handler: handleCallback,
        description: "Finish Google sign-in and set the session cookie",
        tags: ["dashboard", "auth"],
      },
      ...(config.devLoginEnabled
        ? [
            {
              method: "GET" as const,
              path: `${auth}/dev-login`,
              handler: handleDevLogin,
              description:
                "Loopback development only: mint a session for ?email= without Google",
              tags: ["dashboard", "auth"],
            },
          ]
        : []),
      {
        method: "GET",
        path: `${auth}/me`,
        handler: handleMe,
        description: "The signed-in user, their budget and server flags",
        tags: ["dashboard", "auth"],
      },
      {
        method: "POST",
        path: `${auth}/logout`,
        handler: handleLogout,
        description: "End the session and clear its cookie",
        tags: ["dashboard", "auth"],
      },
      {
        method: "GET",
        path: `${dash}/catalog`,
        handler: handleCatalog,
        description: "Providers, models, health, decision and STT providers",
        tags: ["dashboard"],
      },
      {
        method: "GET",
        path: `${dash}/providers/:id/models`,
        handler: handleProviderModels,
        description:
          "The models a provider serves for the key a call would use: live from the provider, else the package's list",
        tags: ["dashboard"],
      },
      {
        method: "GET",
        path: `${dash}/endpoints`,
        handler: handleListEndpoints,
        description:
          "The user's custom OpenAI-compatible endpoints (name, base URL, last4)",
        tags: ["dashboard", "keys"],
      },
      {
        method: "POST",
        path: `${dash}/endpoints`,
        handler: handlePutEndpoint,
        description:
          "Save (or replace) a custom OpenAI-compatible endpoint: { name, baseURL, apiKey? }",
        tags: ["dashboard", "keys"],
      },
      {
        method: "DELETE",
        path: `${dash}/endpoints/:slug`,
        handler: handleDeleteEndpoint,
        description: "Remove a custom endpoint",
        tags: ["dashboard", "keys"],
      },
      {
        method: "GET",
        path: `${dash}/agents`,
        handler: handleListAgents,
        description:
          "The signed-in user's saved agents, a page at a time: { items, nextCursor } (?limit=50&cursor=&q=)",
        tags: ["dashboard", "agents"],
      },
      {
        method: "POST",
        path: `${dash}/agents`,
        handler: handleCreateAgent,
        description: "Save a new agent",
        tags: ["dashboard", "agents"],
      },
      {
        method: "GET",
        path: `${dash}/agents/:id`,
        handler: handleGetAgent,
        description: "One saved agent",
        tags: ["dashboard", "agents"],
      },
      {
        method: "PUT",
        path: `${dash}/agents/:id`,
        handler: handleUpdateAgent,
        description: "Replace a saved agent's definition",
        tags: ["dashboard", "agents"],
      },
      {
        method: "DELETE",
        path: `${dash}/agents/:id`,
        handler: handleDeleteAgent,
        description: "Delete a saved agent",
        tags: ["dashboard", "agents"],
      },
      {
        method: "GET",
        path: `${dash}/keys`,
        handler: handleListKeys,
        description:
          "The user's own provider keys (provider, last4, createdAt)",
        tags: ["dashboard", "keys"],
      },
      {
        method: "PUT",
        path: `${dash}/keys/:provider`,
        handler: handlePutKey,
        description: "Store (or replace) the user's own key for a provider",
        tags: ["dashboard", "keys"],
      },
      {
        method: "DELETE",
        path: `${dash}/keys/:provider`,
        handler: handleDeleteKey,
        description: "Remove the user's own key for a provider",
        tags: ["dashboard", "keys"],
      },
      {
        method: "GET",
        path: `${dash}/usage`,
        handler: handleUsage,
        description: "Usage and cost over the last N UTC days (?days=7)",
        tags: ["dashboard", "usage"],
      },
      {
        method: "GET",
        path: `${dash}/languages`,
        handler: async (ctx: ServerContext) => {
          const user = sessionUser(ctx);
          if (isErrorResult(user)) {
            return user;
          }
          return deps.languages.myLanguages(user.id);
        },
        description:
          "The languages learned for the signed-in person from their dictations, and the preferences their transcriptions are weighted by (read-only)",
        tags: ["dashboard", "transcribe"],
      },
      {
        method: "GET",
        path: `${dash}/budget`,
        handler: handleBudget,
        description: "Today's house-key budget standing",
        tags: ["dashboard", "usage"],
      },
      {
        method: "GET",
        path: `${dash}/decide/providers`,
        handler: handleDecisionProviders,
        description:
          "The decision providers in precedence order, with configuration, default and limits",
        tags: ["dashboard", "decide"],
      },
      {
        method: "POST",
        path: `${dash}/decide`,
        handler: handleDecide,
        description: "Ask a decision model typed questions about a state",
        tags: ["dashboard", "decide"],
      },
      {
        method: "GET",
        path: `${dash}/traces`,
        handler: handleListTraces,
        description:
          "The signed-in user's recent traces, newest first (?limit=50&provider=&status=&cursor=)",
        tags: ["dashboard", "traces"],
      },
      {
        method: "GET",
        path: `${dash}/traces/:traceId`,
        handler: handleGetTrace,
        description: "One of the signed-in user's traces, with every span",
        tags: ["dashboard", "traces"],
      },
    ],
  };
}

/**
 * The Speak tab's two routes, as their own group. They live at the
 * OpenAI-compatible paths outside the base path, as `/v1/audio/transcriptions`
 * does, so the group's prefix is empty: a group with prefix `/api` would mount
 * them at `/api/v1/…`. The dashboard middleware guards `/v1` the same way it
 * guards the API, and `registerAllRoutes({ dashboard })` mounts this group
 * next to `createDashboardRoutes()` on the same runtime.
 */
export function createDashboardVoiceRoutes(
  deps: ServerDashboardRuntime,
): RouteGroup {
  const { handleVoices, handleSpeech } = createVoiceHandlers(deps);
  return {
    prefix: "",
    routes: [
      {
        method: "GET",
        path: "/v1/audio/voices",
        handler: handleVoices,
        description:
          "The text-to-speech providers, and the voices the configured ones offer (?provider=&language=)",
        tags: ["dashboard", "voice"],
      },
      {
        method: "POST",
        path: "/v1/audio/speech",
        handler: handleSpeech,
        description:
          "Synthesize speech from { input, voice, provider?, model?, response_format? } and answer with the audio bytes",
        tags: ["dashboard", "voice"],
      },
    ],
  };
}
