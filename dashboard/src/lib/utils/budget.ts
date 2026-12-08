import type { DashboardBudgetStatus, DashboardUserBudgetOverride } from "@nl-types";
import { formatUsd, percent } from "./format";

/** A budget with a daily limit in force; `dailyLimitUsd: null` means no limit applies at all. */
export type LimitedBudget = DashboardBudgetStatus & { dailyLimitUsd: number };

export function hasDailyLimit(budget: DashboardBudgetStatus | null): budget is LimitedBudget {
  return budget !== null && budget.dailyLimitUsd !== null;
}

/** Percent of today's limit spent, or `null` when no limit applies (nothing to show a meter for). */
export function budgetUsedPercent(budget: DashboardBudgetStatus | null): number | null {
  return hasDailyLimit(budget) ? percent(budget.spentUsd, budget.dailyLimitUsd) : null;
}

/** What is left of today's limit; the server's figure when it sent one. */
export function budgetRemaining(budget: LimitedBudget): number {
  return budget.remainingUsd ?? Math.max(0, budget.dailyLimitUsd - budget.spentUsd);
}

/**
 * The budget column of the admin users table: "No limit", "$2.00/day (default)", "$5.00/day" (set for
 * the user), or "No limit (set per user)" when an operator lifted the default for this one person.
 */
export function describeBudgetLimit(
  budget: DashboardBudgetStatus,
  override?: DashboardUserBudgetOverride,
): string {
  if (budget.dailyLimitUsd === null) {
    return budget.limitSource === "user" || override?.mode === "none"
      ? "No limit (set per user)"
      : "No limit";
  }
  const perDay = `${formatUsd(budget.dailyLimitUsd)}/day`;
  return budget.limitSource === "default" ? `${perDay} (default)` : perDay;
}
