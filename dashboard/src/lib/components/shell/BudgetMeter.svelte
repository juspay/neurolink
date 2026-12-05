<script lang="ts">
  import { session } from "$lib/state/session.svelte";
  import { budgetUsedPercent, hasDailyLimit } from "$lib/utils/budget";
  import { formatUsd } from "$lib/utils/format";

  const budget = $derived(session.budget);
  const limited = $derived(hasDailyLimit(budget));
  const used = $derived(budgetUsedPercent(budget) ?? 0);
  const tone = $derived(used >= 100 ? "err" : used >= 80 ? "warn" : "ok");
</script>

{#if budget && hasDailyLimit(budget)}
  <a
    class="meter meter--{tone}"
    href="/usage"
    title="House-key spend today, {formatUsd(budget.spentUsd, true)} of {formatUsd(
      budget.dailyLimitUsd,
    )}; resets at 00:00 UTC. Own keys are not counted."
  >
    <span class="meter__label">Today</span>
    <span
      class="meter__bar"
      role="progressbar"
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow={used}
      aria-label="Daily budget used"
    >
      <i style:width="{used}%"></i>
    </span>
    <span class="meter__value"
      ><b>{formatUsd(budget.spentUsd)}</b> of {formatUsd(budget.dailyLimitUsd)}</span
    >
  </a>
{:else if budget && !limited}
  <a
    class="meter meter--spend"
    href="/usage"
    title="House-key spend today, {formatUsd(
      budget.spentUsd,
      true,
    )}, since 00:00 UTC. Own keys are not counted."
  >
    <span class="meter__label">Today</span>
    <span class="meter__value"><b>{formatUsd(budget.spentUsd)}</b> spent</span>
  </a>
{/if}

<style>
  .meter {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-2);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    text-decoration: none;
    white-space: nowrap;
  }
  .meter:hover {
    text-decoration: none;
    color: var(--nl-ink);
  }
  .meter__bar {
    width: 88px;
    height: 6px;
    border-radius: var(--nl-radius-pill);
    background: var(--nl-surface-2);
    border: 1px solid var(--nl-line);
    overflow: hidden;
  }
  .meter__bar i {
    display: block;
    height: 100%;
    background: var(--fill);
    transition: width var(--nl-dur-slow) var(--nl-ease-out);
  }
  .meter--ok {
    --fill: var(--nl-accent);
  }
  .meter--warn {
    --fill: var(--nl-warn);
  }
  .meter--err {
    --fill: var(--nl-err);
  }
  .meter__value b {
    color: var(--nl-ink);
    font-weight: var(--nl-weight-semibold);
  }
  @media (max-width: 640px) {
    .meter__label,
    .meter__value {
      display: none;
    }
    /* With no limit there is no bar, so the figure itself stays. */
    .meter--spend .meter__value {
      display: inline;
    }
  }
</style>
