/**
 * Agent Routes
 * Endpoints for agent execution and streaming
 */

import { SpanStatusCode } from "@opentelemetry/api";
import { ProviderFactory } from "../../factories/providerFactory.js";
import type {
  AgentExecuteRequest,
  AgentExecuteResponse,
  GenerateOptions,
  EmbedManyRequest,
  EmbedManyResponse,
  EmbedRequest,
  EmbedResponse,
  RouteGroup,
  ServerAgentCallOutcome,
  ServerAgentCallRecorder,
  ServerAgentCallResolution,
  ServerAgentCallUsage,
  ServerAgentResolvedInput,
  ServerAgentRouteOptions,
  ServerContext,
  TokenUsage,
} from "../../types/index.js";
import { withSpan } from "../../telemetry/withSpan.js";
import { tracers } from "../../telemetry/tracers.js";
import { logger } from "../../utils/logger.js";
import { estimateTokens } from "../../utils/tokenEstimation.js";
import { jsonSchema } from "../../utils/tool.js";
import { isContextCarried } from "../utils/carriedContextMark.js";

/**
 * Resolve `request.tools` (an array of tool NAMES shared by the execute and
 * stream endpoints) into a `toolFilter` whitelist. The field was previously
 * accepted and silently ignored, so entries are validated against registered
 * names and the whole field fails open (undefined — keep all tools) when
 * nothing matches: existing clients sending unknown names must not lose
 * their tool set.
 */
async function resolveRequestToolFilter(
  ctx: ServerContext,
  requestedTools: unknown,
): Promise<string[] | undefined> {
  if (!Array.isArray(requestedTools) || requestedTools.length === 0) {
    return undefined;
  }
  const registered = new Set(
    (await ctx.neurolink.getAllAvailableTools()).map((t) => t.name),
  );
  const known = requestedTools.filter(
    (name): name is string => typeof name === "string" && registered.has(name),
  );
  if (known.length > 0) {
    return known;
  }
  logger.warn(
    "[agentRoutes] Ignoring request.tools — no entries match registered tool names (legacy fail-open)",
    { requested: requestedTools },
  );
  return undefined;
}
import { AgentInputError, resolveAgentInput } from "../utils/agentInput.js";
import {
  clientFacingError,
  ServerProviderCallError,
  shapeRouteError,
} from "../utils/clientError.js";
import { createStreamRedactor } from "../utils/redaction.js";

/** The route's error response for an exception: a fixed message, the detail logged. */
function agentFailure(
  ctx: ServerContext,
  error: unknown,
  code = "EXECUTION_FAILED",
): ReturnType<typeof createErrorResponse> {
  const shaped = shapeRouteError("agentRoutes", ctx.requestId, error);
  return createError(
    shaped.status === 500 ? code : shaped.code,
    shaped.message,
    undefined,
    ctx.requestId,
    shaped.status,
  );
}
import {
  AgentExecuteRequestSchema,
  type createErrorResponse,
  createErrorResponse as createError,
  EmbedManyRequestSchema,
  EmbedRequestSchema,
  SkillCreateRequestSchema,
  SkillUpdateRequestSchema,
  validateRequest,
} from "../utils/validation.js";
import type { SkillsManager } from "../../skills/skillsManager.js";

/**
 * Resolve the skills manager from the server's NeuroLink instance, or a
 * 503 error response when skills are not configured on this server.
 */
function resolveSkillsManager(
  ctx: ServerContext,
): SkillsManager | ReturnType<typeof createErrorResponse> {
  const manager = ctx.neurolink.getSkillsManager();
  if (!manager) {
    return createError(
      "SKILLS_UNAVAILABLE",
      "Skills are not enabled on this server — construct NeuroLink with a `skills` config.",
      undefined,
      ctx.requestId,
    );
  }
  return manager;
}

/**
 * Resolve the skills manager for a *mutating* route, or an error response when
 * skills aren't configured (503) or mutations are disabled (allowMutations is
 * not true). The LLM tools are already registration-gated; this applies the
 * same switch to the REST create/update/delete endpoints.
 */
function resolveMutableSkillsManager(
  ctx: ServerContext,
): SkillsManager | ReturnType<typeof createErrorResponse> {
  const manager = resolveSkillsManager(ctx);
  if ("error" in manager) {
    return manager;
  }
  if (!manager.mutationsAllowed) {
    return createError(
      "SKILLS_MUTATIONS_DISABLED",
      "Skill mutations are disabled on this server \u2014 construct NeuroLink with `skills.allowMutations: true` to enable create/update/delete.",
      undefined,
      ctx.requestId,
    );
  }
  return manager;
}

/**
 * The request's `input` with its attachments vetted (see `agentInput.ts`), or
 * the error response for the first one the server refuses.
 */
async function resolveRequestInput(
  ctx: ServerContext,
  requestInput: AgentExecuteRequest["input"],
  options: ServerAgentRouteOptions | undefined,
): Promise<ServerAgentResolvedInput | ReturnType<typeof createErrorResponse>> {
  if (typeof requestInput === "string") {
    return { text: requestInput };
  }
  try {
    return await resolveAgentInput(requestInput, options);
  } catch (error) {
    if (error instanceof AgentInputError) {
      return createError(
        error.code,
        error.message,
        undefined,
        ctx.requestId,
        error.status,
      );
    }
    throw error;
  }
}

/**
 * Create agent routes
 *
 * `options.perUserAuth` decides where a request's identity comes from; see
 * `ServerAgentRouteOptions`. Authentication middleware that sets `ctx.user`
 * does not change that on its own: one shared API key sets the same user for
 * every caller, so trusting it as a person would give every client the same
 * userId and no conversation memory. The converse is the operator's to act on:
 * a server whose authentication identifies individual people must set
 * `perUserAuth`, or any authenticated caller can name another userId and
 * sessionId in the body.
 *
 * Unset, identity resolves as it did before the adapters carried `ctx.user` to
 * the handler: the body's `userId` and `sessionId`, with one exception. On
 * Hono, a request whose client sent its own `X-Request-ID` header reached the
 * handler with the middleware's context, so an authenticated `ctx.user` (and
 * `ctx.session`) won over the body there, and still does. A context the
 * built-in adapters did not hand the carry to also keeps that rule: a custom
 * adapter that sets `ctx.user` itself, or a handler called directly with a
 * context the caller built. Only `perUserAuth` (with the server carrying
 * middleware state) makes these routes take the user from `ctx.user`, and
 * ignore the body's `userId`, on every built-in adapter and for every request.
 *
 * `perUserAuth` needs the user in the handler, which an adapter hands over on
 * every request only when the server carries middleware state.
 * `registerAllRoutes()` turns that on for the server when it is given
 * `perUserAuth`. A caller that registers these routes itself with `perUserAuth`
 * must create the server with `carryMiddlewareState: true`. Without it, a
 * request has a user only on Hono when the client sent its own `X-Request-ID`
 * (Hono then hands the handler the middleware's context regardless); every
 * other request (Hono without that header, Express, Fastify, Koa) runs as
 * anonymous, with no `userId` and no session.
 *
 * Without `perUserAuth`, and when the server carries middleware state, the
 * routes log one warning per instance the first time a request whose body names
 * a different `userId` than its `ctx.user` is served from the body, unless that
 * user is marked `shared: true` (an identity for every holder of one
 * credential, which the CLI's API-key middleware sets). Such a request is
 * served from the body; the warning only tells the operator that per-person
 * authentication is running without the flag that makes it hold. With the
 * carry off the handler has no `ctx.user` on those requests, so there is
 * nothing to compare and no warning. A request where `ctx.user` already won has
 * nothing to warn about.
 *
 * @param options - Limits for `input.images` / `input.files`:
 *   `allowedInputRoots` (default: none, every local-path attachment is
 *   refused), `maxInputBytes` per attachment (default 50 MiB),
 *   `maxInputAttachments` per request (default 20, images and files together)
 *   and `maxInputTotalBytes` per request (default 100 MiB, one budget shared by
 *   images and files); and `perUserAuth` (described above).
 */
/** How long a finished stream's usage is waited for when the result has none yet. */
const STREAM_USAGE_WAIT_MS = 1_500;

/**
 * A stream's usage once it has been drained or abandoned: the result's own
 * figure, else its analytics' (which some providers resolve only after the
 * stream ends), waited for briefly. `undefined` when neither is known.
 */
async function drainedUsageOf(result: {
  usage?: TokenUsage;
  analytics?: unknown;
}): Promise<TokenUsage | undefined> {
  if (result.usage) {
    return result.usage;
  }
  if (result.analytics === undefined) {
    return undefined;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const analytics: unknown = await Promise.race([
      Promise.resolve(result.analytics),
      new Promise<undefined>((resolveWait) => {
        timer = setTimeout(() => resolveWait(undefined), STREAM_USAGE_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    const tokenUsage =
      typeof analytics === "object" && analytics !== null
        ? (analytics as { tokenUsage?: TokenUsage }).tokenUsage
        : undefined;
    return tokenUsage && typeof tokenUsage.input === "number"
      ? tokenUsage
      : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/** A finished call's spend, in the terms `ServerAgentCallResolution.record` takes. */
function spendOf(
  result: { provider?: string; model?: string; usage?: TokenUsage },
  target: { provider?: string; model?: string },
  usage: TokenUsage | undefined = result.usage,
): ServerAgentCallUsage {
  const provider = result.provider || target.provider;
  const model = result.model || target.model;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    inputTokens: usage?.input ?? 0,
    outputTokens: usage?.output ?? 0,
  };
}

export function createAgentRoutes(
  basePath: string = "/api",
  options?: ServerAgentRouteOptions,
): RouteGroup {
  // Truthiness, not `=== true`: a JavaScript caller passing "true" or 1 must get
  // the strict mode, not silently the permissive one.
  const perUser = Boolean(options?.perUserAuth);
  // Without perUserAuth the body's userId wins (except where ctx.user already
  // did), so an authenticated person who names someone else is acting as them.
  // That is expected under one shared key (marked `shared`), where the body is
  // how callers keep separate memory, and a misconfiguration under per-person
  // authentication: say so, once, with no request values in the message.
  // alwaysStderr, not warn: logger.warn is dropped unless debug logging is on,
  // which would hide a security notice from the operator it is for.
  let warnedNamingAnotherUser = false;
  const warnIfNamingAnotherUser = (
    ctx: ServerContext,
    request: AgentExecuteRequest,
  ): void => {
    if (
      warnedNamingAnotherUser ||
      !ctx.user ||
      ctx.user.shared === true ||
      !isContextCarried(ctx) ||
      typeof request.userId !== "string" ||
      request.userId === ctx.user.id
    ) {
      return;
    }
    warnedNamingAnotherUser = true;
    logger.alwaysStderr(
      "[agentRoutes] An authenticated user named a different userId in the request body, and the body's userId was used. " +
        "Per-person authentication without perUserAuth lets a caller name another user. " +
        "Set perUserAuth: true, or mark an identity that stands for a shared credential with shared: true. " +
        "This warning is logged once per server.",
    );
  };
  // Who a skill mutation is attributed to. With perUserAuth the authenticated
  // user wins and a caller-supplied name is never trusted. Otherwise the body's
  // `requestedBy` is used, since a shared key's `ctx.user` names no person, for
  // a context that received the adapters' carry; a context that did not (Hono
  // with the caller's X-Request-ID, a custom adapter, a direct call) lets the
  // authenticated user win, as it did before.
  const skillRequester = (
    ctx: ServerContext,
    bodyRequestedBy: string | undefined,
  ): string | undefined => {
    if (perUser) {
      return ctx.user?.id;
    }
    return isContextCarried(ctx)
      ? bodyRequestedBy
      : (ctx.user?.id ?? bodyRequestedBy);
  };
  // The identity generate() and stream() run under.
  //
  // perUserAuth: the middleware identifies individual people, so userId, email,
  // roles and the session come only from ctx.user / ctx.session and the body's
  // are ignored (no caller-supplied impersonation). The session is the
  // authenticated user's: a request with no ctx.user gets none, even if a
  // session middleware named one, because with optional authentication every
  // anonymous caller that sends the same session id would otherwise share one
  // conversation.
  //
  // Otherwise the body keeps choosing userId and sessionId, which is what every
  // adapter did before it carried ctx.user to the handler: a context that
  // received the adapters' carry is treated as the fresh one it used to be. The
  // exceptions are the contexts that did not get the carry, where an
  // authenticated ctx.user wins over the body, as it did, and so does the
  // session: Hono with the caller's own X-Request-ID, a custom adapter that sets
  // ctx.user itself, a handler called directly. Per-person authentication
  // without perUserAuth therefore does not stop a caller naming someone else on
  // the other requests.
  // The request's per-call options, in the SDK's terms. `fallback` becomes a
  // providerFallback that walks the listed providers once, in order.
  const requestCallOptions = (
    request: AgentExecuteRequest,
    steps: NonNullable<AgentExecuteRequest["fallback"]> = request.fallback ??
      [],
  ): Pick<
    GenerateOptions,
    | "thinkingConfig"
    | "schema"
    | "maxSteps"
    | "toolChoice"
    | "timeout"
    | "skills"
    | "providerFallback"
  > => {
    const chain = [...steps];
    return {
      ...(request.thinkingConfig
        ? { thinkingConfig: request.thinkingConfig }
        : {}),
      ...(request.schema ? { schema: jsonSchema(request.schema) } : {}),
      ...(request.maxSteps !== undefined ? { maxSteps: request.maxSteps } : {}),
      ...(request.toolChoice ? { toolChoice: request.toolChoice } : {}),
      ...(request.timeout !== undefined ? { timeout: request.timeout } : {}),
      ...(request.skills?.preload?.length
        ? { skills: { preload: request.skills.preload } }
        : {}),
      ...(chain.length > 0
        ? {
            providerFallback: async () => {
              const next = chain.shift();
              return next
                ? {
                    provider: next.provider,
                    ...(next.model ? { model: next.model } : {}),
                  }
                : null;
            },
          }
        : {}),
    };
  };

  // The provider, model and per-call credentials a request runs on: the
  // body's, unless `resolveCall` (the dashboard) decides otherwise. A refusal
  // is answered as the route's error response, before any call.
  const resolveCallTarget = async (
    ctx: ServerContext,
    request: AgentExecuteRequest,
  ): Promise<
    | {
        provider?: string;
        model?: string;
        credentials?: GenerateOptions["credentials"];
        names: { provider?: string; model?: string };
        report: (outcome: ServerAgentCallOutcome) => void;
        fail: (error: unknown) => ServerProviderCallError;
        recorders: ServerAgentCallRecorder[];
      }
    | ReturnType<typeof createErrorResponse>
  > => {
    const resolution: ServerAgentCallResolution = options?.resolveCall
      ? await options.resolveCall(ctx, {
          provider: request.provider,
          model: request.model,
        })
      : { ok: true };
    if (!resolution.ok) {
      return createError(
        resolution.code,
        resolution.message,
        undefined,
        ctx.requestId,
        resolution.status,
      );
    }
    const provider = resolution.provider ?? request.provider;
    const model = resolution.model ?? request.model;
    const report = resolution.report;
    return {
      report: (outcome: ServerAgentCallOutcome): void => {
        try {
          report?.(outcome);
        } catch (error) {
          logger.debug("[agentRoutes] resolveCall report failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
      // The client-facing code of a failure, which is what `report` hears.
      fail: (error: unknown): ServerProviderCallError => {
        const wrapped =
          error instanceof ServerProviderCallError
            ? error
            : new ServerProviderCallError(error, {
                provider: resolution.label ?? provider,
                model,
              });
        report?.({ ok: false, code: clientFacingError(wrapped).code });
        return wrapped;
      },
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(resolution.credentials
        ? { credentials: resolution.credentials }
        : {}),
      names: { provider: resolution.label ?? provider, model },
      recorders: resolution.record
        ? [
            {
              ...(provider ? { provider } : {}),
              ...(resolution.ownKey !== undefined
                ? { ownKey: resolution.ownKey }
                : {}),
              record: resolution.record,
            },
          ]
        : [],
    };
  };

  // The fallback steps a call may take, and the credentials they need. With a
  // `resolveCall`, each step passes the same checks as the primary target
  // (allowance, own keys, saved endpoints); a step it refuses, or one whose
  // credentials would replace a slice the call already carries, is dropped.
  const resolveFallbackSteps = async (
    ctx: ServerContext,
    request: AgentExecuteRequest,
    credentials: GenerateOptions["credentials"],
  ): Promise<{
    steps: NonNullable<AgentExecuteRequest["fallback"]>;
    credentials: GenerateOptions["credentials"];
    recorders: ServerAgentCallRecorder[];
  }> => {
    const requested = request.fallback ?? [];
    if (!options?.resolveCall || requested.length === 0) {
      return { steps: requested, credentials, recorders: [] };
    }
    const steps: NonNullable<AgentExecuteRequest["fallback"]> = [];
    const recorders: ServerAgentCallRecorder[] = [];
    let merged = credentials;
    for (const step of requested) {
      const resolution = await options.resolveCall(ctx, {
        provider: step.provider,
        model: step.model,
      });
      if (!resolution.ok) {
        continue;
      }
      const slices = resolution.credentials ?? {};
      const overlaps = Object.keys(slices).some(
        (key) => merged !== undefined && key in merged,
      );
      if (overlaps) {
        continue;
      }
      merged = { ...merged, ...slices };
      const provider = resolution.provider ?? step.provider;
      const model = resolution.model ?? step.model;
      steps.push({ provider, ...(model ? { model } : {}) });
      if (resolution.record) {
        recorders.push({
          provider,
          ...(resolution.ownKey !== undefined
            ? { ownKey: resolution.ownKey }
            : {}),
          record: resolution.record,
        });
      }
    }
    return { steps, credentials: merged, recorders };
  };

  // Puts what a finished call spent on the ledger of the step that served it
  // (the primary when no step names the provider the result names). A failure
  // to record is logged and never reaches the caller.
  const recordSpend = async (
    recorders: readonly ServerAgentCallRecorder[],
    usage: ServerAgentCallUsage,
  ): Promise<void> => {
    // The step that served the call, by the provider the result names. When
    // that is ambiguous (two steps on one provider) or unknown, the spend goes
    // on a step the allowance counts, never silently on an own key.
    const matching = recorders.filter(
      (candidate) =>
        candidate.provider !== undefined &&
        candidate.provider === usage.provider,
    );
    const counted = (list: readonly ServerAgentCallRecorder[]) =>
      list.find((candidate) => candidate.ownKey !== true);
    const recorder =
      matching.length === 1
        ? matching[0]
        : (counted(matching) ??
          matching[0] ??
          counted(recorders) ??
          recorders[0]);
    if (!recorder) {
      return;
    }
    try {
      await recorder.record(usage);
    } catch (error) {
      logger.warn("[agentRoutes] recording a call's spend failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const callerContext = (
    ctx: ServerContext,
    request: AgentExecuteRequest,
  ): Record<string, unknown> => {
    if (perUser) {
      return {
        sessionId: ctx.user ? ctx.session?.id : undefined,
        userId: ctx.user?.id,
        userEmail: ctx.user?.email,
        userRoles: ctx.user?.roles,
        requestId: ctx.requestId,
      };
    }
    if (!isContextCarried(ctx)) {
      return {
        sessionId: ctx.user
          ? ctx.session?.id
          : (ctx.session?.id ?? request.sessionId),
        userId: ctx.user ? ctx.user.id : request.userId,
        userEmail: ctx.user?.email,
        userRoles: ctx.user?.roles,
        requestId: ctx.requestId,
      };
    }
    warnIfNamingAnotherUser(ctx, request);
    return {
      sessionId: request.sessionId,
      userId: request.userId,
      userEmail: undefined,
      userRoles: undefined,
      requestId: ctx.requestId,
    };
  };
  return {
    prefix: `${basePath}/agent`,
    routes: [
      {
        method: "POST",
        path: `${basePath}/agent/execute`,
        handler: async (
          ctx: ServerContext,
        ): Promise<
          AgentExecuteResponse | ReturnType<typeof createErrorResponse>
        > => {
          // Validate request body
          const validation = validateRequest(
            AgentExecuteRequestSchema,
            ctx.body,
            ctx.requestId,
          );

          if (!validation.success) {
            return validation.error;
          }

          const request = validation.data as AgentExecuteRequest;

          return withSpan(
            {
              name: "http.execute",
              tracer: tracers.http,
              attributes: {
                "http.route": "/api/agent/execute",
                "ai.provider": request.provider || "default",
                "ai.model": request.model || "default",
              },
            },
            async () => {
              const input = await resolveRequestInput(
                ctx,
                request.input,
                options,
              );
              if ("error" in input) {
                return input;
              }

              const target = await resolveCallTarget(ctx, request);
              if ("error" in target) {
                return target;
              }

              const requestToolFilter = await resolveRequestToolFilter(
                ctx,
                request.tools,
              );
              const fallback = await resolveFallbackSteps(
                ctx,
                request,
                target.credentials,
              );

              // The adapter's signal: the client went away, or the request
              // ran past the server's timeout. Either stops the generation
              // instead of leaving it running for nobody.
              let result: Awaited<ReturnType<typeof ctx.neurolink.generate>>;
              try {
                result = await ctx.neurolink.generate({
                  input,
                  provider: target.provider,
                  model: target.model,
                  ...(fallback.credentials
                    ? { credentials: fallback.credentials }
                    : {}),
                  systemPrompt: request.systemPrompt,
                  temperature: request.temperature,
                  maxTokens: request.maxTokens,
                  ...requestCallOptions(request, fallback.steps),
                  ...(requestToolFilter
                    ? { toolFilter: requestToolFilter }
                    : {}),
                  ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
                  context: callerContext(ctx, request),
                });
              } catch (error) {
                // The adapter shapes it; the wrapper lets the response name
                // the provider and model this server sent the call to.
                throw target.fail(error);
              }
              target.report({ ok: true });
              await recordSpend(
                [...target.recorders, ...fallback.recorders],
                spendOf(result, target),
              );

              // Map tool calls from SDK format to API format
              const toolCalls = result.toolCalls?.map(
                (tc: {
                  toolCallId: string;
                  toolName: string;
                  args: Record<string, unknown>;
                }) => ({
                  name: tc.toolName,
                  arguments: tc.args,
                }),
              );

              return {
                content: result.content || "",
                provider: result.provider || target.provider || "unknown",
                model: result.model || target.model || "unknown",
                usage: result.usage,
                toolCalls,
              };
            },
          ); // end withSpan
        },
        description: "Execute agent with prompt",
        tags: ["agent"],
      },
      {
        method: "POST",
        path: `${basePath}/agent/stream`,
        streaming: { enabled: true, contentType: "text/event-stream" },
        handler: async (ctx: ServerContext) => {
          // Validate request body
          const validation = validateRequest(
            AgentExecuteRequestSchema,
            ctx.body,
            ctx.requestId,
          );

          if (!validation.success) {
            return validation.error;
          }

          const request = validation.data as AgentExecuteRequest;

          const input = await resolveRequestInput(ctx, request.input, options);
          if ("error" in input) {
            return input;
          }

          const resolved = await resolveCallTarget(ctx, request);
          if ("error" in resolved) {
            return resolved;
          }
          const target = resolved;

          const streamToolFilter = await resolveRequestToolFilter(
            ctx,
            request.tools,
          );
          const fallback = await resolveFallbackSteps(
            ctx,
            request,
            target.credentials,
          );

          let result: Awaited<ReturnType<typeof ctx.neurolink.stream>>;
          try {
            result = await ctx.neurolink.stream({
              input,
              provider: target.provider,
              model: target.model,
              ...(fallback.credentials
                ? { credentials: fallback.credentials }
                : {}),
              systemPrompt: request.systemPrompt,
              temperature: request.temperature,
              maxTokens: request.maxTokens,
              ...requestCallOptions(request, fallback.steps),
              ...(streamToolFilter ? { toolFilter: streamToolFilter } : {}),
              ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
              context: callerContext(ctx, request),
            });
          } catch (error) {
            throw target.fail(error);
          }

          // Create redactor (no-op if redaction is not enabled)
          const redactor = createStreamRedactor(ctx.redaction);

          // Wrap stream with a span that stays open for the full consumption
          // lifetime, not just the generator creation.
          async function* redactedStream(): AsyncIterable<unknown> {
            const streamSpan = tracers.http.startSpan("http.stream", {
              attributes: {
                "http.route": "/api/agent/stream",
                "ai.provider": target.provider || "default",
                "ai.model": target.model || "default",
              },
            });
            let completed = false;
            let streamedChars = 0;
            try {
              for await (const chunk of result.stream) {
                const content = (chunk as { content?: unknown } | null)
                  ?.content;
                if (typeof content === "string") {
                  streamedChars += content.length;
                }
                yield redactor(chunk);
              }
              completed = true;
              target.report({ ok: true });
              streamSpan.setStatus({ code: SpanStatusCode.OK });
            } catch (err) {
              streamSpan.recordException(
                err instanceof Error ? err : new Error(String(err)),
              );
              streamSpan.setStatus({
                code: SpanStatusCode.ERROR,
                message: err instanceof Error ? err.message : String(err),
              });
              throw target.fail(err);
            } finally {
              streamSpan.end();
              // Once, however the stream ended: a completed stream always, a
              // failed or abandoned one when its usage is known by now.
              // A stream cut off before its usage arrived is charged an
              // estimate of what it read and wrote, never nothing.
              const recorders = [...target.recorders, ...fallback.recorders];
              if (recorders.length > 0) {
                const usage = await drainedUsageOf(result);
                if (usage || completed) {
                  await recordSpend(recorders, spendOf(result, target, usage));
                } else {
                  await recordSpend(recorders, {
                    ...spendOf(result, target, {
                      input: estimateTokens(
                        `${request.systemPrompt ?? ""}${JSON.stringify(input)}`,
                      ),
                      output: Math.ceil(streamedChars / 4),
                      total: 0,
                    }),
                    estimated: true,
                  });
                }
              }
            }
          }

          return redactedStream();
        },
        description: "Stream agent response",
        tags: ["agent", "streaming"],
      },
      {
        method: "GET",
        path: `${basePath}/agent/providers`,
        handler: async () => {
          // Get available providers dynamically from ProviderFactory
          const providers = ProviderFactory.getAvailableProviders();

          return {
            providers,
            total: providers.length,
          };
        },
        description: "List available AI providers",
        tags: ["agent", "providers"],
      },
      {
        method: "POST",
        path: `${basePath}/agent/embed`,
        handler: async (
          ctx: ServerContext,
        ): Promise<EmbedResponse | ReturnType<typeof createErrorResponse>> => {
          const validation = validateRequest(
            EmbedRequestSchema,
            ctx.body,
            ctx.requestId,
          );

          if (!validation.success) {
            return validation.error;
          }

          const request = validation.data as EmbedRequest;

          try {
            const providerName = request.provider || "openai";
            return await withSpan(
              {
                name: "http.embed",
                tracer: tracers.http,
                attributes: {
                  "http.route": "/api/agent/embed",
                  "ai.provider": providerName,
                  "ai.model": request.model || "default",
                },
              },
              async () => {
                const provider = await ProviderFactory.createProvider(
                  providerName,
                  request.model,
                );
                const embedding = await provider.embed(
                  request.text,
                  request.model,
                );
                return {
                  embedding,
                  provider: providerName,
                  model: request.model || "default",
                  dimension: embedding.length,
                };
              },
            );
          } catch (error) {
            return agentFailure(ctx, error);
          }
        },
        description: "Generate embedding for a single text",
        tags: ["agent", "embeddings"],
      },
      {
        method: "POST",
        path: `${basePath}/agent/embed-many`,
        handler: async (
          ctx: ServerContext,
        ): Promise<
          EmbedManyResponse | ReturnType<typeof createErrorResponse>
        > => {
          const validation = validateRequest(
            EmbedManyRequestSchema,
            ctx.body,
            ctx.requestId,
          );

          if (!validation.success) {
            return validation.error;
          }

          const request = validation.data as EmbedManyRequest;

          try {
            const providerName = request.provider || "openai";
            return await withSpan(
              {
                name: "http.embedMany",
                tracer: tracers.http,
                attributes: {
                  "http.route": "/api/agent/embed-many",
                  "ai.provider": providerName,
                  "ai.model": request.model || "default",
                  "ai.embed.count": request.texts.length,
                },
              },
              async () => {
                const provider = await ProviderFactory.createProvider(
                  providerName,
                  request.model,
                );

                const embeddings = await provider.embedMany(
                  request.texts,
                  request.model,
                );

                return {
                  embeddings,
                  provider: providerName,
                  model: request.model || "default",
                  count: embeddings.length,
                  dimension: embeddings[0]?.length ?? 0,
                };
              },
            );
          } catch (error) {
            return agentFailure(ctx, error);
          }
        },
        description: "Generate embeddings for multiple texts in a batch",
        tags: ["agent", "embeddings"],
      },
      {
        method: "GET",
        path: `${basePath}/agent/skills`,
        handler: async (ctx: ServerContext) => {
          const manager = resolveSkillsManager(ctx);
          if ("error" in manager) {
            return manager;
          }
          try {
            const skills = await manager.list(ctx.query.scopeId);
            return { skills, count: skills.length };
          } catch (error) {
            return agentFailure(ctx, error);
          }
        },
        description:
          "List active skills (index only — no instructions). Optional ?scopeId= filter.",
        tags: ["agent", "skills"],
      },
      {
        method: "GET",
        path: `${basePath}/agent/skills/:id`,
        handler: async (ctx: ServerContext) => {
          const manager = resolveSkillsManager(ctx);
          if ("error" in manager) {
            return manager;
          }
          try {
            const skill = await manager.get(ctx.params.id);
            if (!skill) {
              return createError(
                "NOT_FOUND",
                `Skill "${ctx.params.id}" not found`,
                undefined,
                ctx.requestId,
              );
            }
            return skill;
          } catch (error) {
            return agentFailure(ctx, error);
          }
        },
        description: "Fetch one skill (by id or exact name) with instructions",
        tags: ["agent", "skills"],
      },
      {
        method: "POST",
        path: `${basePath}/agent/skills`,
        handler: async (ctx: ServerContext) => {
          const manager = resolveMutableSkillsManager(ctx);
          if ("error" in manager) {
            return manager;
          }
          const validation = validateRequest(
            SkillCreateRequestSchema,
            ctx.body,
            ctx.requestId,
          );
          if (!validation.success) {
            return validation.error;
          }
          const { requestedBy, ...skill } = validation.data;
          const requester = skillRequester(ctx, requestedBy);
          try {
            const result = await manager.requestMutation({
              type: "create",
              skill,
              ...(requester ? { requestedBy: requester } : {}),
            });
            return result;
          } catch (error) {
            return agentFailure(ctx, error);
          }
        },
        description:
          "Create a skill (routed through the host's onMutationRequest gate when configured)",
        tags: ["agent", "skills"],
      },
      {
        method: "PATCH",
        path: `${basePath}/agent/skills/:id`,
        handler: async (ctx: ServerContext) => {
          const manager = resolveMutableSkillsManager(ctx);
          if ("error" in manager) {
            return manager;
          }
          const validation = validateRequest(
            SkillUpdateRequestSchema,
            ctx.body,
            ctx.requestId,
          );
          if (!validation.success) {
            return validation.error;
          }
          const { requestedBy, ...patch } = validation.data;
          const requester = skillRequester(ctx, requestedBy);
          try {
            const result = await manager.requestMutation({
              type: "update",
              skillId: ctx.params.id,
              patch,
              ...(requester ? { requestedBy: requester } : {}),
            });
            return result;
          } catch (error) {
            // "not found" is this server's own wording for an unknown id, so
            // it may be said; anything else is reduced to its category.
            const message =
              error instanceof Error ? error.message : "Skill update failed";
            return message.includes("not found")
              ? createError(
                  "NOT_FOUND",
                  `Skill "${ctx.params.id}" not found`,
                  undefined,
                  ctx.requestId,
                )
              : agentFailure(ctx, error);
          }
        },
        description: "Update a skill (patch semantics; version is bumped)",
        tags: ["agent", "skills"],
      },
      {
        method: "DELETE",
        path: `${basePath}/agent/skills/:id`,
        handler: async (ctx: ServerContext) => {
          const manager = resolveMutableSkillsManager(ctx);
          if ("error" in manager) {
            return manager;
          }
          const requester = skillRequester(ctx, undefined);
          try {
            const result = await manager.requestMutation({
              type: "delete",
              skillId: ctx.params.id,
              ...(requester ? { requestedBy: requester } : {}),
            });
            return result;
          } catch (error) {
            const message =
              error instanceof Error ? error.message : "Skill delete failed";
            return message.includes("not found")
              ? createError(
                  "NOT_FOUND",
                  `Skill "${ctx.params.id}" not found`,
                  undefined,
                  ctx.requestId,
                )
              : agentFailure(ctx, error);
          }
        },
        description: "Soft-delete (deprecate) a skill",
        tags: ["agent", "skills"],
      },
    ],
  };
}
