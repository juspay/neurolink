<script lang="ts">
  import type { DashboardUsageByProvider } from "@nl-types";
  import { BarChart, type BarChartDataPoint } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import { formatUsd } from "$lib/utils/format";
  import { seriesVar } from "./series";

  /**
   * Cost per provider · model, most expensive first. A bar is labelled by its model; the provider is its
   * colour (the same series index the table's swatch uses) and is spelled out in the tooltip, so the long
   * `provider · model` pair never has to fit the axis margin. Colour means "which provider", never decoration.
   */
  type Props = {
    rows: DashboardUsageByProvider[];
    seriesOf: Record<string, number>;
    loading: boolean;
  };
  let { rows, seriesOf, loading }: Props = $props();

  const sorted = $derived([...rows].sort((a, b) => b.costUsd - a.costUsd));
  const data = $derived<BarChartDataPoint[]>(
    sorted.map((r) => ({
      label: r.model ?? r.provider,
      value: r.costUsd,
      color: seriesVar(seriesOf[r.provider] ?? 5),
      valueLabel: formatUsd(r.costUsd, true),
    })),
  );
  const hasCost = $derived(sorted.some((r) => r.costUsd > 0));
  // Horizontal bars: the chart's height follows the row count instead of a fixed aspect.
  const aspect = $derived(
    sorted.length <= 2 ? 4 : sorted.length <= 4 ? 2.6 : sorted.length <= 7 ? 1.8 : 1.3,
  );
</script>

<div class="chart" aria-busy={loading}>
  {#if !hasCost}
    <EmptyPanel
      icon="usage"
      title="No cost by provider yet"
      body={rows.length
        ? "Calls ran but cost nothing — a decision provider, or a model priced at zero."
        : "Each provider and model you call in this range gets a bar."}
    />
  {:else}
    <BarChart
      {data}
      orientation="horizontal"
      showValues={true}
      valueFormat={(v) => formatUsd(v, true)}
      showGridlines={false}
      showXAxis={false}
      barRadius={4}
      barPadding={0.3}
      aspectRatio={aspect}
      ariaLabel="Cost per provider and model in US dollars"
    >
      {#snippet tooltipSnippet(_point, index)}
        {@const r = sorted[index]}
        {#if r}
          <span class="tip"
            ><strong>{r.provider} · {r.model ?? "default"}</strong>
            {formatUsd(r.costUsd, true)}</span
          >
        {/if}
      {/snippet}
    </BarChart>
  {/if}
</div>

<style>
  .chart {
    min-width: 0;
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
    --barchart-value-color: var(--nl-ink-2);
    --barchart-value-font-size: var(--nl-text-xs);
    --barchart-value-font-weight: var(--nl-weight-medium);
    --barchart-bar-hover-opacity: 0.85;
  }
  .tip {
    display: inline-flex;
    gap: var(--nl-space-1);
    white-space: nowrap;
  }
</style>
