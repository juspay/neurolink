<script lang="ts">
  import type { DashboardUsageSummary } from "@nl-types";
  import { LineChart, type LineChartSeries } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import { formatUsd } from "$lib/utils/format";
  import { seriesVar } from "./series";

  /**
   * Cost per UTC day across the range. Days are categories (x = 1-based index, labelled from
   * `xAxisCategories`): the library's x axis is a linear scale whose ticks are not calendar-aware, so
   * pre-bucketed categories are the documented way to put one point per day on it.
   */
  type Props = { byDay: DashboardUsageSummary["byDay"]; loading: boolean };
  let { byDay, loading }: Props = $props();

  const days = $derived([...byDay].sort((a, b) => a.day.localeCompare(b.day)));
  const monthDay = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  const shortDay = (day: string): string => {
    const d = new Date(`${day}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? day : monthDay.format(d);
  };
  // A single-day range still gets a two-slot axis so the one point is not drawn on a degenerate domain.
  const slots = $derived(Math.max(2, days.length));
  const categories = $derived(
    Array.from({ length: slots }, (_, i) => (days[i] ? shortDay(days[i].day) : "")),
  );
  const series = $derived<LineChartSeries[]>([
    {
      name: "Cost",
      color: seriesVar(0),
      data: days.map((d, i) => ({ x: i + 1, y: d.costUsd, label: shortDay(d.day) })),
    },
  ]);
  const peak = $derived(days.reduce((m, d) => Math.max(m, d.costUsd), 0));
  const yTop = $derived(peak > 0 ? peak * 1.2 : 1);
  const hasCost = $derived(days.some((d) => d.costUsd > 0 || d.requests > 0));
  // One day is a point, not a trend: drawing a line or area through it would read as a constant spend.
  const trend = $derived(days.length > 1);
</script>

<div class="chart" aria-busy={loading}>
  {#if !hasCost}
    <EmptyPanel
      icon="usage"
      title="Nothing spent in this range"
      body="Costs appear here per UTC day as soon as a call is made through the house keys or your own."
    />
  {:else}
    <LineChart
      {series}
      curve="monotone"
      showArea={trend}
      gradientFill={trend}
      fillOpacity={0.18}
      showDots={true}
      dotRadius={trend ? 3 : 5}
      strokeWidth={trend ? 2 : 0}
      showGridlines={true}
      xAxisCategories={categories}
      xDomain={[1, slots]}
      yDomain={[0, yTop]}
      yTickFormat={(v) => formatUsd(Number(v), true)}
      aspectRatio={16 / 7}
      minHeight={200}
      maxHeight={280}
      ariaLabel="Cost per day in US dollars"
    >
      {#snippet tooltipSnippet(ctx)}
        {#each ctx.points as p (p.name)}
          <span class="tip"><strong>{p.label ?? ""}</strong> {formatUsd(p.y, true)}</span>
        {/each}
      {/snippet}
    </LineChart>
  {/if}
</div>

<style>
  .chart {
    min-width: 0;
    /* The library's chart chrome, bridged to tokens; the series colour rides in on the `color` prop. */
    --chart-background: transparent;
    --chart-font-family: var(--nl-font-sans);
    --chart-axis-color: var(--nl-line-strong);
    --chart-axis-stroke-width: 1;
    --chart-axis-label-color: var(--nl-ink-3);
    --chart-axis-font-size: var(--nl-text-xs);
    --chart-axis-label-font-size: var(--nl-text-xs);
    --chart-gridline-color: var(--nl-line);
    --chart-gridline-opacity: 1;
    --chart-tooltip-background: var(--nl-ink);
    --chart-tooltip-color: var(--nl-ink-inverse);
    --chart-tooltip-font-size: var(--nl-text-xs);
    --chart-tooltip-border-radius: var(--nl-radius-sm);
    --chart-tooltip-shadow: var(--nl-shadow-2);
    --chart-tooltip-z-index: var(--nl-z-dropdown);
    --chart-legend-color: var(--nl-ink-2);
    --chart-legend-font-size: var(--nl-text-xs);
    --chart-empty-color: var(--nl-ink-3);
    --chart-transition-duration: var(--nl-dur);
    --linechart-hover-line-color: var(--nl-line-strong);
    --linechart-highlight-ring-color: var(--nl-surface);
    --linechart-value-color: var(--nl-ink-2);
    --chart-dot-stroke: var(--nl-surface);
  }
  .tip {
    display: inline-flex;
    gap: var(--nl-space-1);
    white-space: nowrap;
  }
</style>
