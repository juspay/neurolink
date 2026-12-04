<script lang="ts">
  import type { DashboardUsageSummary } from "@nl-types";
  import { Shimmer, StatCard } from "@juspay/svelte-ui-components";
  import { budgetUsedPercent, hasDailyLimit } from "$lib/utils/budget";
  import { formatCount, formatTokens, formatUsd } from "$lib/utils/format";

  /**
   * The range's totals and today's budget, four tiles wide; the budget tile changes colour as it fills.
   * With no daily limit the fourth tile is today's house-key spend, with no percentage.
   */
  type Props = { usage: DashboardUsageSummary | null; loading: boolean; rangeLabel: string };
  let { usage, loading, rangeLabel }: Props = $props();

  const totals = $derived(usage?.totals ?? null);
  const budget = $derived(usage?.budget ?? null);
  const limited = $derived(hasDailyLimit(budget));
  const used = $derived(budgetUsedPercent(budget) ?? 0);
  const perRequest = $derived(
    totals && totals.requests > 0 ? totals.costUsd / totals.requests : null,
  );
  const ownKeys = $derived(budget?.ownKeyProviders.length ?? 0);
  const ownKeyNote = $derived(
    ownKeys ? ` · ${ownKeys} own key${ownKeys > 1 ? "s" : ""} not counted` : "",
  );

  /** "in 3 h" / "in 42 min" for the next UTC midnight; the server's `resetsAt` is authoritative. */
  function formatUntil(iso: string): string {
    const ms = new Date(iso).getTime() - Date.now();
    if (Number.isNaN(ms) || ms <= 0) {
      return "now";
    }
    const min = Math.round(ms / 60_000);
    if (min < 60) {
      return `in ${min} min`;
    }
    const h = Math.floor(min / 60);
    const rest = min % 60;
    return rest >= 15 && h < 6 ? `in ${h} h ${rest} min` : `in ${h} h`;
  }
</script>

<div
  class="stats"
  class:stats--warn={limited && used >= 80 && used < 100}
  class:stats--over={limited && used >= 100}
  aria-busy={loading}
>
  {#if !usage}
    {#each [0, 1, 2, 3] as i (i)}
      <div class="tile"><Shimmer /><Shimmer /></div>
    {/each}
  {:else}
    <StatCard
      title="Cost"
      value={formatUsd(totals?.costUsd ?? 0, true)}
      subtitle={`${rangeLabel} · house and own keys`}
    />
    <StatCard
      title="Requests"
      value={formatCount(totals?.requests ?? 0)}
      subtitle={perRequest === null
        ? "no calls in range"
        : `${formatUsd(perRequest, true)} per request`}
    />
    <StatCard
      title="Tokens"
      value={formatTokens((totals?.tokensIn ?? 0) + (totals?.tokensOut ?? 0))}
      subtitle={`${formatTokens(totals?.tokensIn ?? 0)} in · ${formatTokens(totals?.tokensOut ?? 0)} out`}
    />
    <div class="budget">
      {#if budget && hasDailyLimit(budget)}
        <StatCard
          title="Budget used today"
          value={`${used}%`}
          subtitle={`${formatUsd(budget.spentUsd)} of ${formatUsd(budget.dailyLimitUsd)} · resets ${formatUntil(budget.resetsAt)}${ownKeyNote}`}
        />
      {:else if budget}
        <StatCard
          title="Spent today"
          value={formatUsd(budget.spentUsd, true)}
          subtitle={`house keys since 00:00 UTC${ownKeyNote}`}
        />
      {:else}
        <StatCard title="Budget used today" value="—" subtitle="Budget unavailable" />
      {/if}
    </div>
  {/if}
</div>

<style>
  .stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: var(--nl-space-4);
    --statcard-value-font-size: var(--nl-text-2xl);
    --statcard-value-font-weight: var(--nl-weight-semibold);
    --statcard-padding: var(--nl-space-4) var(--nl-space-5);
  }
  /* The budget tile carries its state in colour: amber from 80 %, red when the allowance is spent. */
  .stats--warn .budget {
    --statcard-value-color: var(--nl-warn);
  }
  .stats--over .budget {
    --statcard-value-color: var(--nl-err);
  }
  .budget {
    display: contents;
  }
  .tile {
    display: grid;
    gap: var(--nl-space-3);
    align-content: start;
    min-height: 88px;
    padding: var(--nl-space-4) var(--nl-space-5);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
    --shimmer-height: 14px;
    --shimmer-width: 50%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  @media (max-width: 1100px) {
    .stats {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  @media (max-width: 480px) {
    .stats {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
