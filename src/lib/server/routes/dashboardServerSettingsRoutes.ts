/**
 * The operators' control panel for the live voice server,
 * `/api/dashboard/admin/server/*` (the dashboard's "Voice server" page). Every
 * route answers 401 to an anonymous caller (the authentication middleware) and
 * 403 `DASHBOARD_FORBIDDEN` to anyone not listed in
 * `NEUROLINK_DASHBOARD_OPERATORS`; a cookie-authenticated mutation must come
 * from the dashboard's own origin (the middleware's CSRF check).
 *
 *   GET    admin/server/settings          every allowlisted setting: value, source, class, last change
 *   PUT    admin/server/settings/:key     { value, model? }: set an operator override
 *   DELETE admin/server/settings/:key     remove it: back to the value the process started with
 *   GET    admin/server/audit             the change log, newest first (?limit=&cursor=)
 *   GET    admin/server/status            STT endpoint health, default engine, decision provider, writer
 *   POST   admin/server/correction/test   one sample rewrite through the running (or a named) writer
 *   POST   admin/server/restart           { confirm: true }: exit 75 so systemd starts the server again
 *
 * How a value takes effect is `dashboard/serverSettings.ts`'s business; no
 * response carries the value of a read-only (secret or infrastructure)
 * setting.
 */

import type {
  DashboardPage,
  DashboardServerEngineHealth,
  DashboardServerRestartResult,
  DashboardServerRewriteTestInput,
  DashboardServerRewriteTestResult,
  DashboardServerSettingAuditEntry,
  DashboardServerSettingInput,
  DashboardServerStatus,
  ErrorResponse,
  RouteGroup,
  ServerContext,
  ServerDashboardRuntime,
  STTEndpointConfig,
  TraceView,
} from "../../types/index.js";
import { SpanStatus, SpanType } from "../../types/index.js";
import {
  DECISION_PROVIDERS,
  isDecisionProviderConfigured,
  resolveDefaultDecisionProvider,
} from "../../factories/providerDescriptors.js";
import { ProviderFactory } from "../../factories/providerFactory.js";
import {
  resolveDefaultSTTProvider,
  resolveSTTEndpoints,
} from "../../factories/sttDescriptors.js";
import { logger } from "../../utils/logger.js";
import { rewriteTranscript } from "../../voice/correction/rewrite.js";
import {
  decodeCursor,
  encodeCursor,
  parsePageLimit,
} from "../dashboard/pagination.js";
import {
  availableWriters,
  serverSettingDefinition,
} from "../dashboard/serverSettings.js";
import { requireDashboardOperator } from "./dashboardAdminRoutes.js";
import { dashboardError, isErrorResult } from "./dashboardRoutes.js";

const PROBE_TIMEOUT_MS = 3_000;
const REWRITE_TEST_TIMEOUT_MS = 12_000;
const MAX_TEST_TEXT = 2_000;
/** The exit code `POST restart` leaves with: non-zero, so `Restart=on-failure` applies. */
export const DASHBOARD_RESTART_EXIT_CODE = 75;
const RESTART_DELAY_MS = 300;
const SAMPLE_TEXT =
  "um so first we deploy the dashboard then uh check the logs and and tell the team if anything is off";

function decodeKey(raw: string | undefined): string {
  try {
    return decodeURIComponent(raw ?? "");
  } catch {
    return raw ?? "";
  }
}

/** `GET <baseURL>/models` per distinct base URL; one result per endpoint. */
async function probeEndpoints(
  endpoints: Record<string, STTEndpointConfig>,
): Promise<DashboardServerEngineHealth[]> {
  const byBase = new Map<
    string,
    Promise<{
      ok: boolean;
      status?: number;
      latencyMs?: number;
      models: string[];
      error?: string;
    }>
  >();
  const probe = async (endpoint: STTEndpointConfig) => {
    const url = `${endpoint.baseURL.replace(/\/+$/, "")}/models`;
    const started = Date.now();
    try {
      const response = await fetch(url, {
        headers: endpoint.apiKey
          ? { authorization: `Bearer ${endpoint.apiKey}` }
          : {},
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        redirect: "manual",
      });
      const latencyMs = Date.now() - started;
      let models: string[] = [];
      try {
        const body: unknown = await response.json();
        const data =
          typeof body === "object" && body !== null && "data" in body
            ? body.data
            : undefined;
        if (Array.isArray(data)) {
          models = data
            .map((entry: unknown) =>
              typeof entry === "object" && entry !== null && "id" in entry
                ? String(entry.id)
                : "",
            )
            .filter((id) => id.length > 0);
        }
      } catch {
        models = [];
      }
      return {
        ok: response.ok,
        status: response.status,
        latencyMs,
        models,
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        models: [],
        error:
          error instanceof Error && error.name === "TimeoutError"
            ? `no answer within ${PROBE_TIMEOUT_MS / 1000} s`
            : "unreachable",
      };
    }
  };
  const names = Object.keys(endpoints).sort();
  for (const name of names) {
    const endpoint = endpoints[name];
    const base = endpoint.baseURL.replace(/\/+$/, "");
    if (!byBase.has(base)) {
      byBase.set(base, probe(endpoint));
    }
  }
  return Promise.all(
    names.map(async (name): Promise<DashboardServerEngineHealth> => {
      const endpoint = endpoints[name];
      const result = await byBase.get(endpoint.baseURL.replace(/\/+$/, ""));
      return {
        name,
        baseURL: endpoint.baseURL,
        ...(endpoint.model ? { model: endpoint.model } : {}),
        ok: result?.ok === true,
        ...(result?.latencyMs !== undefined
          ? { latencyMs: result.latencyMs }
          : {}),
        ...(result?.status !== undefined ? { status: result.status } : {}),
        ...(endpoint.model && result && result.models.length > 0
          ? { modelListed: result.models.includes(endpoint.model) }
          : {}),
        ...(result?.error ? { error: result.error } : {}),
      };
    }),
  );
}

/** The newest generation span on `provider` (and `model`, when set) the in-process trace store holds. */
function lastWriterCall(
  traces: TraceView[],
  provider: string | null,
  model: string | null,
): DashboardServerStatus["writer"]["lastCall"] {
  if (!provider) {
    return undefined;
  }
  let best: DashboardServerStatus["writer"]["lastCall"];
  for (const trace of traces) {
    for (const span of [trace.rootSpan, ...trace.childSpans]) {
      if (span.type !== SpanType.MODEL_GENERATION) {
        continue;
      }
      const attributes = span.attributes as Record<string, unknown>;
      if (
        attributes["ai.provider"] !== provider ||
        (model && attributes["ai.model"] !== model)
      ) {
        continue;
      }
      const at = span.endTime ?? span.startTime;
      if (best && best.at >= at) {
        continue;
      }
      const latencyMs =
        span.durationMs ??
        (span.endTime
          ? Date.parse(span.endTime) - Date.parse(span.startTime)
          : undefined);
      if (latencyMs === undefined || !Number.isFinite(latencyMs)) {
        continue;
      }
      best = { at, latencyMs, ok: span.status !== SpanStatus.ERROR };
    }
  }
  return best;
}

/** One rewrite of a sample sentence through the correction layer's own prompt and drop guard. */
async function runRewriteTest(
  ctx: ServerContext,
  deps: ServerDashboardRuntime,
  operatorId: string,
): Promise<unknown> {
  const { serverSettings, budget } = deps;
  const refused = (reason: string): ErrorResponse =>
    dashboardError(ctx, "DASHBOARD_VALIDATION", reason);
  const body = (ctx.body ?? {}) as Partial<
    Record<keyof DashboardServerRewriteTestInput, unknown>
  >;
  if (
    (body.provider !== undefined && typeof body.provider !== "string") ||
    (body.model !== undefined && typeof body.model !== "string") ||
    (body.text !== undefined && typeof body.text !== "string")
  ) {
    return refused("Send { provider?, model?, text? } as text.");
  }
  const named = typeof body.provider === "string" && body.provider.trim();
  const provider = named
    ? body.provider?.trim()
    : process.env.NEUROLINK_STT_REWRITE_PROVIDER?.trim();
  if (!provider || provider.toLowerCase() === "none") {
    return refused(
      "The second pass is off; turn it on or name a provider to test.",
    );
  }
  const descriptor = ProviderFactory.getDescriptor(provider);
  if (!descriptor || !availableWriters().includes(descriptor.name)) {
    return refused(
      `"${provider}" is not a text provider this server has credentials for.`,
    );
  }
  const model = named
    ? (typeof body.model === "string" && body.model.trim()) || undefined
    : process.env.NEUROLINK_STT_REWRITE_MODEL?.trim() || undefined;
  if (model) {
    const definition = serverSettingDefinition("NEUROLINK_STT_REWRITE_MODEL");
    const check = definition
      ? await serverSettings.checkValue(definition, model, descriptor.name)
      : { ok: false as const, reason: "no model setting" };
    if (!check.ok) {
      return refused(`model: ${check.reason}.`);
    }
  }
  const text = (
    typeof body.text === "string" && body.text.trim()
      ? body.text.trim()
      : SAMPLE_TEXT
  ).slice(0, MAX_TEST_TEXT);
  const started = Date.now();
  let usage = { input: 0, output: 0 };
  let resultModel = model ?? "";
  let failure: string | undefined;
  const outcome = await rewriteTranscript(
    {
      primary: text,
      // What a dictation into a notes app asks for: full punctuation, fillers dropped.
      options: {
        cleanup: "clean",
        format: { target: "notes" },
        rewrite: {
          provider: descriptor.name,
          ...(model ? { model } : {}),
          timeoutMs: REWRITE_TEST_TIMEOUT_MS,
        },
      },
    },
    async (o) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), o.timeoutMs);
      try {
        const generated = await ctx.neurolink.generate({
          input: { text: o.user },
          systemPrompt: o.system,
          provider: descriptor.name,
          ...(model ? { model } : {}),
          maxTokens: o.maxTokens,
          temperature: 0,
          disableTools: true,
          memory: { enabled: false },
          abortSignal: controller.signal,
          context: { userId: operatorId },
        });
        usage = {
          input: generated.usage?.input ?? 0,
          output: generated.usage?.output ?? 0,
        };
        resultModel = generated.model ?? resultModel;
        return generated.content ?? "";
      } catch (error) {
        failure = (error instanceof Error ? error.message : String(error))
          .replace(/\s+/g, " ")
          .slice(0, 300);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  );
  const latencyMs = Date.now() - started;
  try {
    await budget.record(
      operatorId,
      descriptor.name,
      resultModel || "unknown",
      usage,
      false,
    );
  } catch {
    // The ledger is a record; a failed write never hides the result.
  }
  const result: DashboardServerRewriteTestResult = {
    provider: descriptor.name,
    model: resultModel || null,
    status: outcome.status,
    latencyMs,
    input: text,
    output: outcome.text,
    ...(outcome.status === "error" && failure ? { error: failure } : {}),
  };
  return result;
}

export function createDashboardServerSettingsRoutes(
  basePath: string,
  deps: ServerDashboardRuntime,
): RouteGroup {
  const base = basePath.replace(/\/+$/, "");
  const server = `${base}/dashboard/admin/server`;
  const { serverSettings } = deps;

  function refused(ctx: ServerContext, reason: string): ErrorResponse {
    return dashboardError(ctx, "DASHBOARD_VALIDATION", reason);
  }

  async function handleSettings(ctx: ServerContext): Promise<unknown> {
    const operator = requireDashboardOperator(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    return serverSettings.describe();
  }

  async function handlePut(ctx: ServerContext): Promise<unknown> {
    const operator = requireDashboardOperator(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    const key = decodeKey(ctx.params.key);
    if (!serverSettingDefinition(key)) {
      return dashboardError(
        ctx,
        "DASHBOARD_NOT_FOUND",
        "Not a setting this page controls.",
      );
    }
    const body = (ctx.body ?? {}) as Partial<
      Record<keyof DashboardServerSettingInput, unknown>
    >;
    if (
      typeof body.value !== "string" ||
      (body.model !== undefined && typeof body.model !== "string")
    ) {
      return refused(ctx, "Send { value: <text>, model?: <text> }.");
    }
    const result = await serverSettings.set(
      key,
      {
        value: body.value,
        ...(typeof body.model === "string" ? { model: body.model } : {}),
      },
      operator.email || operator.id,
    );
    if (!result.ok) {
      return refused(ctx, `${key} was not changed: ${result.reason}.`);
    }
    logger.info("[Dashboard] an operator changed a server setting", {
      requestId: ctx.requestId,
      key,
    });
    return serverSettings.describe();
  }

  async function handleDelete(ctx: ServerContext): Promise<unknown> {
    const operator = requireDashboardOperator(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    const key = decodeKey(ctx.params.key);
    const result = await serverSettings.reset(
      key,
      operator.email || operator.id,
    );
    if (!result.ok) {
      return dashboardError(ctx, "DASHBOARD_NOT_FOUND", `${result.reason}.`);
    }
    logger.info("[Dashboard] an operator reset a server setting", {
      requestId: ctx.requestId,
      key,
    });
    return serverSettings.describe();
  }

  async function handleAudit(ctx: ServerContext): Promise<unknown> {
    const operator = requireDashboardOperator(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    const cursor = decodeCursor(ctx.query.cursor);
    if (
      cursor === null ||
      (cursor !== undefined &&
        (cursor.length !== 1 || typeof cursor[0] !== "number"))
    ) {
      return refused(
        ctx,
        "cursor is not one this server issued; start again without it.",
      );
    }
    const limit = parsePageLimit(ctx.query.limit);
    const fetched = await deps.store.serverSettings.audit(
      limit + 1,
      cursor ? Number(cursor[0]) : undefined,
    );
    const items = fetched.slice(0, limit);
    const last = items[items.length - 1];
    const page: DashboardPage<DashboardServerSettingAuditEntry> = {
      items,
      ...(fetched.length > limit && last
        ? { nextCursor: encodeCursor([last.id]) }
        : {}),
    };
    return page;
  }

  async function handleStatus(ctx: ServerContext): Promise<unknown> {
    const operator = requireDashboardOperator(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    const rewriteProvider =
      process.env.NEUROLINK_STT_REWRITE_PROVIDER?.trim() || null;
    const rewriteModel =
      process.env.NEUROLINK_STT_REWRITE_MODEL?.trim() || null;
    const fallback =
      process.env.NEUROLINK_STT_FALLBACK_PROVIDER?.trim() || null;
    const decision = ctx.neurolink.decisionLimits();
    const status: DashboardServerStatus = {
      checkedAt: new Date().toISOString(),
      defaultEngine: resolveDefaultSTTProvider(),
      fallbackEngine: fallback && fallback !== "none" ? fallback : null,
      engines: await probeEndpoints(resolveSTTEndpoints()),
      decision: {
        provider: resolveDefaultDecisionProvider() ?? null,
        model: decision?.model ?? null,
        configured: DECISION_PROVIDERS.filter((descriptor) =>
          isDecisionProviderConfigured(descriptor, undefined),
        ).map((descriptor) => descriptor.name),
      },
      writer: {
        enabled: rewriteProvider?.toLowerCase() !== "none",
        provider: rewriteProvider,
        model: rewriteModel,
      },
    };
    const lastCall = status.writer.enabled
      ? lastWriterCall(ctx.neurolink.getTraces(), rewriteProvider, rewriteModel)
      : undefined;
    if (lastCall) {
      status.writer.lastCall = lastCall;
    }
    return status;
  }

  async function handleRewriteTest(ctx: ServerContext): Promise<unknown> {
    const operator = requireDashboardOperator(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    return runRewriteTest(ctx, deps, operator.id);
  }

  async function handleRestart(ctx: ServerContext): Promise<unknown> {
    const operator = requireDashboardOperator(ctx);
    if (isErrorResult(operator)) {
      return operator;
    }
    const body = (ctx.body ?? {}) as { confirm?: unknown };
    if (body.confirm !== true) {
      return refused(ctx, "Send { confirm: true } to restart the server.");
    }
    const support = serverSettings.restartSupport();
    if (!support.supported) {
      return refused(
        ctx,
        `The server cannot restart itself: ${support.reason}.`,
      );
    }
    await serverSettings.recordRestart(operator.email || operator.id);
    logger.warn(
      "[Dashboard] an operator restarted the server; exiting so systemd starts it again",
      { requestId: ctx.requestId, exitCode: DASHBOARD_RESTART_EXIT_CODE },
    );
    // After the response is on the wire: close the store so pglite flushes,
    // then leave with a failure code, which a `Restart=on-failure` unit
    // restarts after its `RestartSec`.
    setTimeout(() => {
      void deps
        .close()
        .catch(() => undefined)
        .finally(() => process.exit(DASHBOARD_RESTART_EXIT_CODE));
    }, RESTART_DELAY_MS);
    const result: DashboardServerRestartResult = {
      restarting: true,
      backInSeconds: [10, 20],
      message:
        "The server is restarting and should answer again in about 10–20 seconds.",
    };
    return result;
  }

  return {
    prefix: base,
    routes: [
      {
        method: "GET",
        path: `${server}/settings`,
        handler: handleSettings,
        description:
          "Operators: every voice-server setting, its running value, source, class and last change (secrets: set or not only)",
        tags: ["dashboard", "admin"],
      },
      {
        method: "PUT",
        path: `${server}/settings/:key`,
        handler: handlePut,
        description:
          "Operators: override one voice-server setting, { value, model? }; checked against its key before it applies",
        tags: ["dashboard", "admin"],
      },
      {
        method: "DELETE",
        path: `${server}/settings/:key`,
        handler: handleDelete,
        description:
          "Operators: remove the override; the setting returns to the value the server started with",
        tags: ["dashboard", "admin"],
      },
      {
        method: "GET",
        path: `${server}/audit`,
        handler: handleAudit,
        description:
          "Operators: every change to the voice-server settings, newest first: { items, nextCursor } (?limit=50&cursor=)",
        tags: ["dashboard", "admin"],
      },
      {
        method: "GET",
        path: `${server}/status`,
        handler: handleStatus,
        description:
          "Operators: STT endpoint health and latency, default and fallback engine, decision provider, correction writer",
        tags: ["dashboard", "admin"],
      },
      {
        method: "POST",
        path: `${server}/correction/test`,
        handler: handleRewriteTest,
        description:
          "Operators: one sample rewrite through the running writer, or { provider, model }; returns latency and output",
        tags: ["dashboard", "admin"],
      },
      {
        method: "POST",
        path: `${server}/restart`,
        handler: handleRestart,
        description:
          "Operators: { confirm: true } restarts the server under systemd (back in about 10–20 s)",
        tags: ["dashboard", "admin"],
      },
    ],
  };
}
