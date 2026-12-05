<script lang="ts">
  import type { DashboardUsageSummary } from "@nl-types";
  import { StatCard } from "@juspay/svelte-ui-components";
  import Panel from "$lib/components/common/Panel.svelte";
  import { session } from "$lib/state/session.svelte";
  import { budgetUsedPercent, hasDailyLimit } from "$lib/utils/budget";
  import { formatCount, formatTokens, formatUsd } from "$lib/utils/format";

  /**
   * Today's house-key spend — the one monumental figure on Home — against the daily limit when one
   * applies, and the day's counts. With no limit there is no allowance to measure against: spend only.
   */
  type Props = { usage: DashboardUsageSummary | null; loading: boolean };
  let { usage, loading }: Props = $props();

  const budget = $derived(session.budget);
  const used = $derived(budgetUsedPercent(budget));
  const totals = $derived(usage?.totals);
  const ownKeyCount = $derived(budget?.ownKeyProviders.length ?? 0);
  const ownKeyNote = $derived(
    ownKeyCount ? ` · ${ownKeyCount} own key${ownKeyCount > 1 ? "s" : ""} not counted` : "",
  );
  const subtitle = $derived.by(() => {
    if (!budget) return "Budget unavailable";
    if (hasDailyLimit(budget)) {
      return `of ${formatUsd(budget.dailyLimitUsd)} · ${used ?? 0}% of your daily allowance${ownKeyNote}`;
    }
    return `spent today on house keys${ownKeyNote}`;
  });
</script>

<Panel title="Today" hint="resets 00:00 UTC">
  {#snippet actions()}
    <a href="/usage">Usage →</a>
  {/snippet}

  <div class="today" aria-busy={loading}>
    <div class="lead">
      <StatCard
        title="Cost · house keys"
        value={budget ? formatUsd(budget.spentUsd) : "—"}
        {subtitle}
      />
    </div>
    <StatCard
      rowsDirection="row"
      rows={[
        { heading: "Requests", value: totals ? formatCount(totals.requests) : "—" },
        {
          heading: "Tokens",
          value: totals ? formatTokens(totals.tokensIn + totals.tokensOut) : "—",
          subtitle: totals
            ? `${formatTokens(totals.tokensIn)} in · ${formatTokens(totals.tokensOut)} out`
            : undefined,
        },
      ]}
    />
  </div>
</Panel>

<style>
  .today {
    display: grid;
    gap: var(--nl-space-3);
    /* StatCard bridged to tokens: no card chrome inside the panel, the monumental figure, quiet rows. */
    --statcard-background: transparent;
    --statcard-border: 0;
    --statcard-box-shadow: none;
    --statcard-padding: 0;
    --statcard-title-color: var(--nl-ink-2);
    --statcard-title-font-size: var(--nl-text-xs);
    --statcard-title-font-weight: var(--nl-weight-medium);
    --statcard-value-color: var(--nl-ink);
    --statcard-value-font-size: var(--nl-text-2xl);
    --statcard-value-font-weight: var(--nl-weight-semibold);
    --statcard-subtitle-color: var(--nl-ink-3);
    --statcard-subtitle-font-size: var(--nl-text-xs);
    --statcard-row-heading-color: var(--nl-ink-2);
    --statcard-row-heading-font-size: var(--nl-text-xs);
    --statcard-row-value-color: var(--nl-ink);
    --statcard-row-value-font-size: var(--nl-text-xl);
    --statcard-row-value-font-weight: var(--nl-weight-semibold);
    --statcard-row-subtitle-color: var(--nl-ink-3);
    --statcard-row-subtitle-font-size: var(--nl-text-xs);
    --statcard-row-divider-color: var(--nl-line);
  }
  .lead {
    padding-bottom: var(--nl-space-3);
    border-bottom: 1px solid var(--nl-line);
    --statcard-value-font-size: var(--nl-text-display);
    --statcard-value-line-height: 1.05;
  }
</style>
