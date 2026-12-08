/**
 * The per-user daily allowance for calls made on the house keys. `check()`
 * runs before such a call and `record()` after it; a call on the user's own
 * key is recorded too (for the usage page) but never counts. The day is the
 * UTC day and the allowance resets at the next UTC midnight.
 *
 * There is no limit unless an operator sets one: the server-wide default
 * (`NEUROLINK_DASHBOARD_DAILY_BUDGET_USD`) or a per-user budget from the
 * dashboard's Admin page, which wins over the default (including "no limit").
 * Without either, `check()` always allows and spend is still recorded.
 */

import type {
  DashboardBudgetCheck,
  DashboardBudgetLimitSource,
  DashboardBudgetStatus,
  DashboardUsageTokens,
} from "../../types/index.js";
import { calculateCost } from "../../utils/pricing.js";
import { usableOwnKeyProviders } from "./credentialsResolver.js";
import type { DashboardStore } from "./store/dashboardStore.js";
import { utcDay } from "./store/repositories.js";

/** ISO timestamp of the next UTC midnight after `now`. */
export function nextUtcMidnight(now: Date = new Date()): string {
  const next = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      0,
      0,
      0,
    ),
  );
  return next.toISOString();
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export class DashboardBudget {
  constructor(
    private readonly store: DashboardStore,
    private defaultDailyLimitUsd: number | null,
  ) {}

  /** The server-wide default, as an operator's override on the Voice server page sets it. */
  get defaultDailyLimit(): number | null {
    return this.defaultDailyLimitUsd;
  }

  setDefaultDailyLimit(limitUsd: number | null): void {
    this.defaultDailyLimitUsd = limitUsd;
  }

  /** The limit that applies to `userId` today, and where it comes from. */
  async limitFor(
    userId: string,
  ): Promise<{ limit: number | null; source: DashboardBudgetLimitSource }> {
    const user = await this.store.users.get(userId);
    if (user?.budget) {
      return user.budget.mode === "limit"
        ? { limit: user.budget.dailyUsd, source: "user" }
        : { limit: null, source: "user" };
    }
    return this.defaultDailyLimitUsd === null
      ? { limit: null, source: "none" }
      : { limit: this.defaultDailyLimitUsd, source: "default" };
  }

  /** Today's standing: spent, remaining (when limited), when it resets, and which providers bypass it. */
  async status(userId: string): Promise<DashboardBudgetStatus> {
    const [spent, ownKeyProviders, applied] = await Promise.all([
      this.store.usage.spentOnHouseKey(userId, utcDay()),
      usableOwnKeyProviders(this.store, userId),
      this.limitFor(userId),
    ]);
    return {
      dailyLimitUsd: applied.limit,
      limitSource: applied.source,
      spentUsd: roundUsd(spent),
      remainingUsd:
        applied.limit === null
          ? null
          : roundUsd(Math.max(0, applied.limit - spent)),
      resetsAt: nextUtcMidnight(),
      ownKeyProviders,
    };
  }

  /** Whether a house-key call may start. No limit allows everything; a zero limit allows nothing. */
  async check(userId: string): Promise<DashboardBudgetCheck> {
    const status = await this.status(userId);
    return {
      allowed:
        status.dailyLimitUsd === null || status.spentUsd < status.dailyLimitUsd,
      status,
    };
  }

  /**
   * Record a finished call. `costUsd` defaults to the pricing table's figure
   * for the provider and model; a result that carried no usage records a
   * request with zero tokens so the count still moves.
   */
  async record(
    userId: string,
    provider: string,
    model: string,
    usage: DashboardUsageTokens | undefined,
    ownKey: boolean,
    costUsd?: number,
  ): Promise<void> {
    const tokens: DashboardUsageTokens = {
      input: usage?.input ?? 0,
      output: usage?.output ?? 0,
    };
    const cost =
      costUsd ??
      calculateCost(provider, model, {
        input: tokens.input,
        output: tokens.output,
        total: tokens.input + tokens.output,
      });
    await this.store.usage.record({
      userId,
      day: utcDay(),
      provider,
      model: model || "unknown",
      usage: tokens,
      costUsd: cost,
      ownKey,
    });
  }
}
