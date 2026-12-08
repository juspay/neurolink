/**
 * What a dashboard session's `POST /api/agent/execute` and `/stream` run on.
 * The agent routes call this through `ServerAgentRouteOptions.resolveCall`
 * before every call; the request body can never carry `credentials`.
 *
 * - `custom:<slug>`: the user's saved OpenAI-compatible endpoint, as
 *   `openai-compatible` with `credentials.openaiCompatible = { apiKey,
 *   baseURL }`. Its base URL is checked again here (DNS can change since it was
 *   saved), unless the user is an operator. A model is required: an endpoint
 *   has no default.
 * - A provider the user stored their own key for: that key (and its base URL,
 *   checked the same way) as the provider's credentials slice.
 * - Anything else: the house key, refused once today's budget is spent.
 *
 * A signed-in person is held to these rules whether the request came with
 * the session cookie or with an app access token (`nla~…`). A caller admitted
 * through a server API key is a shared identity, not a person; its request
 * goes to the SDK as it came.
 */

import type {
  ServerAgentCallResolution,
  ServerAgentCallResolver,
  ServerAgentCallTarget,
  ServerAgentCallUsage,
  ServerContext,
  ServerDashboardRuntime,
} from "../../types/index.js";
import { ProviderFactory } from "../../factories/providerFactory.js";
import { calculateCost } from "../../utils/pricing.js";
import type { DashboardBudget } from "./budget.js";
import { isDashboardPersonUser } from "./dashboardAuthMiddleware.js";
import { customSlugOf } from "./credentialsResolver.js";
import {
  credentialIdentity,
  recordCallOutcome,
} from "./providerAvailability.js";
import { callCredentialsOf } from "./providerModels.js";
import { checkUserBaseUrl } from "./urlSafety.js";

/** A `report` that remembers a refusal on (and clears it from) one credential identity. */
function reporterFor(
  provider: string,
  credentials: { baseURL?: string; apiKey?: string },
): (outcome: { ok: true } | { ok: false; code: string }) => void {
  const identity = credentialIdentity(provider, credentials);
  return (outcome) => recordCallOutcome(identity, outcome);
}

/**
 * A `record` that puts a finished call on the user's ledger, priced the way
 * the decide route prices one: the pricing table's figure for the provider
 * that served it. `ledgerProvider` names the row (a custom endpoint's id);
 * `pricedAs` is the provider the price is looked up under. Either falls back
 * to the provider the result names when the call did not fix one.
 */
/**
 * USD per million tokens charged to the allowance for a house-key call whose
 * model has no price in the table: a mid-tier rate, so an unpriced model is
 * never free to use. Own-key calls are recorded at the table price (often 0).
 */
const UNPRICED_HOUSE_RATE_PER_MILLION = { input: 3, output: 15 } as const;

function recorderFor(
  budget: DashboardBudget,
  userId: string,
  ownKey: boolean,
  fixed: { ledgerProvider?: string; pricedAs?: string; model?: string },
): (usage: ServerAgentCallUsage) => Promise<void> {
  return async (usage) => {
    const served = usage.provider ?? fixed.pricedAs ?? fixed.ledgerProvider;
    const provider = fixed.ledgerProvider ?? served ?? "unknown";
    const model = usage.model ?? fixed.model ?? "";
    const tokens = { input: usage.inputTokens, output: usage.outputTokens };
    const priced = calculateCost(fixed.pricedAs ?? served ?? provider, model, {
      ...tokens,
      total: tokens.input + tokens.output,
    });
    const cost =
      !ownKey && priced === 0 && tokens.input + tokens.output > 0
        ? (tokens.input * UNPRICED_HOUSE_RATE_PER_MILLION.input +
            tokens.output * UNPRICED_HOUSE_RATE_PER_MILLION.output) /
          1_000_000
        : priced;
    await budget.record(userId, provider, model, tokens, ownKey, cost);
  };
}

function refused(
  code: string,
  message: string,
  status: number,
): ServerAgentCallResolution {
  return { ok: false, code, message, status };
}

export function createDashboardAgentCallResolver(
  runtime: ServerDashboardRuntime,
): ServerAgentCallResolver {
  const { budget, credentials } = runtime;

  return async (
    ctx: ServerContext,
    target: ServerAgentCallTarget,
  ): Promise<ServerAgentCallResolution> => {
    const user = ctx.user;
    if (!user || !isDashboardPersonUser(ctx)) {
      return { ok: true };
    }
    const operator = user.operator === true;
    const provider = target.provider?.trim();

    if (provider?.startsWith("custom:")) {
      const endpoint = customSlugOf(provider)
        ? await credentials.customEndpoint(user.id, provider)
        : undefined;
      if (!endpoint) {
        return refused(
          "DASHBOARD_NOT_FOUND",
          "No saved endpoint by that id; add it in Settings → Own keys.",
          404,
        );
      }
      if (!target.model) {
        return refused(
          "DASHBOARD_VALIDATION",
          `Pick a model for ${endpoint.name}: a custom endpoint has no default model.`,
          400,
        );
      }
      const check = await checkUserBaseUrl(endpoint.baseURL, { operator });
      if (!check.ok) {
        return refused(
          "DASHBOARD_ENDPOINT_REFUSED",
          `${endpoint.name} cannot be used: ${check.reason}.`,
          400,
        );
      }
      return {
        ok: true,
        provider: "openai-compatible",
        model: target.model,
        label: endpoint.name,
        ownKey: true,
        record: recorderFor(budget, user.id, true, {
          ledgerProvider: endpoint.id,
          pricedAs: "openai-compatible",
          model: target.model,
        }),
        report: reporterFor(
          endpoint.id,
          callCredentialsOf({
            providerId: endpoint.id,
            own: {
              baseURL: endpoint.baseURL,
              ...(endpoint.apiKey ? { apiKey: endpoint.apiKey } : {}),
            },
            operator,
          }),
        ),
        credentials: {
          openaiCompatible: {
            baseURL: check.baseURL,
            // The OpenAI-compatible client needs a key to send; a keyless
            // endpoint ignores it, and the environment's key must never go
            // to a URL the user chose.
            apiKey: endpoint.apiKey ?? "not-needed",
          },
        },
      };
    }

    const descriptor = provider
      ? ProviderFactory.getDescriptor(provider)
      : undefined;
    if (provider) {
      const canonical = credentials.canonicalProvider(provider) ?? provider;
      const resolution = await credentials.resolveForCall(user.id, canonical);
      if (resolution.source === "own" && resolution.credentials) {
        const slice = await credentials.ownSlice(user.id, canonical);
        if (slice?.baseURL) {
          const check = await checkUserBaseUrl(slice.baseURL, { operator });
          if (!check.ok) {
            return refused(
              "DASHBOARD_ENDPOINT_REFUSED",
              `Your ${canonical} base URL cannot be used: ${check.reason}.`,
              400,
            );
          }
        }
        return {
          ok: true,
          provider: canonical,
          ...(target.model ? { model: target.model } : {}),
          credentials: resolution.credentials,
          ownKey: true,
          record: recorderFor(budget, user.id, true, {
            ledgerProvider: canonical,
            pricedAs: canonical,
            ...(target.model ? { model: target.model } : {}),
          }),
          report: reporterFor(
            canonical,
            callCredentialsOf({
              providerId: canonical,
              ...(descriptor ? { descriptor } : {}),
              ...(slice ? { own: slice } : {}),
              operator,
            }),
          ),
        };
      }
    }

    const check = await budget.check(user.id);
    if (!check.allowed) {
      return refused(
        "DASHBOARD_BUDGET_EXCEEDED",
        `Today's house-key allowance of $${check.status.dailyLimitUsd} is used up; it resets at ${check.status.resetsAt}. Add your own key in Settings to keep going.`,
        402,
      );
    }
    // The provider the result names, when the request named none (the
    // server's default) or named one under an alias.
    const record = recorderFor(budget, user.id, false, {
      ...(descriptor ? { pricedAs: descriptor.name } : {}),
      ...(target.model ? { model: target.model } : {}),
    });
    if (!descriptor) {
      return { ok: true, record, ownKey: false };
    }
    return {
      ok: true,
      record,
      ownKey: false,
      report: reporterFor(
        descriptor.name,
        callCredentialsOf({
          providerId: descriptor.name,
          descriptor,
          operator,
        }),
      ),
    };
  };
}
