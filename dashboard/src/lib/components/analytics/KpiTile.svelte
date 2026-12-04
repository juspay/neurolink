<script lang="ts">
  import type { DashboardAnalyticsLink, DashboardAnalyticsMetric } from "@nl-types";
  import { StatCard } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import { changeIsGood, formatChange } from "./format";

  /**
   * One KPI: its value, the change against the previous period (green when it is good news, so a drop
   * in errors is green), a line of context, a plain sentence saying what the number counts, and a link to
   * the records behind it.
   */
  type Props = {
    title: string;
    value: string;
    metric?: DashboardAnalyticsMetric;
    lowerIsBetter?: boolean;
    subtitle?: string;
    /** What the number counts and where it comes from, for someone who did not build it. */
    hint?: string;
    link?: DashboardAnalyticsLink;
  };
  let { title, value, metric, lowerIsBetter = false, subtitle, hint, link }: Props = $props();

  const delta = $derived(formatChange(metric));
</script>

<div class="kpi">
  <StatCard
    {title}
    {value}
    {delta}
    deltaPositive={changeIsGood(metric, lowerIsBetter)}
    subtitle={subtitle ?? ""}
  >
    {#snippet footer()}
      {#if hint}
        <p class="kpi__hint">{hint}</p>
      {/if}
      {#if link}
        <a class="kpi__link" href={link.href} target="_blank" rel="noopener noreferrer">
          {link.target === "langfuse" ? "Langfuse" : "OpenObserve"}
          <AppIcon name="external" size={12} />
        </a>
      {/if}
    {/snippet}
  </StatCard>
</div>

<style>
  .kpi {
    display: grid;
    min-width: 0;
    --statcard-value-font-size: var(--nl-text-2xl);
    --statcard-value-font-weight: var(--nl-weight-semibold);
    --statcard-padding: var(--nl-space-4) var(--nl-space-5);
    --statcard-height: 100%;
    --statcard-delta-positive-color: var(--nl-ok);
    --statcard-delta-negative-color: var(--nl-err);
    --statcard-delta-na-color: var(--nl-ink-3);
    --statcard-footer-margin-top: var(--nl-space-2);
    --statcard-footer-padding-top: 0;
    --statcard-footer-border-top: 0;
  }
  .kpi__link {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .kpi__hint {
    margin: 0 0 var(--nl-space-1);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    line-height: 1.4;
  }
  .kpi__link:hover {
    color: var(--nl-accent);
  }
</style>
