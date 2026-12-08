<script lang="ts">
  import type { DashboardAnalyticsBreakdownRow } from "@nl-types";
  import { BarChart, type BarChartDataPoint } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import { seriesVar } from "$lib/components/usage/series";
  import { formatCount } from "$lib/utils/format";
  import ChartFrame from "./ChartFrame.svelte";
  import { formatRate } from "./format";

  /**
   * A breakdown as horizontal bars, largest first, one colour (a breakdown is one series; colour would
   * otherwise imply categories mean something across charts). A bar whose row carries a link opens the
   * raw records behind it in a new tab.
   */
  type Props = {
    rows: DashboardAnalyticsBreakdownRow[];
    ariaLabel: string;
    emptyTitle: string;
    emptyBody?: string;
    series?: number;
    max?: number;
  };
  let { rows, ariaLabel, emptyTitle, emptyBody, series = 0, max = 8 }: Props = $props();

  const shown = $derived(rows.slice(0, max));
  const data = $derived<BarChartDataPoint[]>(
    shown.map((r) => ({
      label: r.label,
      value: r.count,
      color: seriesVar(series),
      valueLabel: formatCount(r.count),
    })),
  );
  const linked = $derived(shown.some((r) => r.link));
  const aspect = $derived(
    shown.length <= 1
      ? 7
      : shown.length <= 3
        ? 4.5
        : shown.length <= 5
          ? 3
          : shown.length <= 7
            ? 2.2
            : 1.8,
  );

  function open(index: number): void {
    const href = shown[index]?.link?.href;
    if (href) window.open(href, "_blank", "noopener");
  }
</script>

<ChartFrame>
  {#if shown.length === 0}
    <EmptyPanel icon="usage" title={emptyTitle} body={emptyBody} />
  {:else}
    <BarChart
      {data}
      orientation="horizontal"
      showValues={true}
      valueFormat={(v) => formatCount(v)}
      showGridlines={false}
      showXAxis={false}
      barRadius={4}
      barPadding={0.3}
      aspectRatio={aspect}
      {ariaLabel}
      onbarclick={(event) => open(event.index)}
    >
      {#snippet tooltipSnippet(_point, index)}
        {@const r = shown[index]}
        {#if r}
          <span class="tip"
            ><strong>{r.label}</strong>
            {formatCount(r.count)} · {formatRate(r.share)}{r.link ? " · click to open" : ""}</span
          >
        {/if}
      {/snippet}
    </BarChart>
    {#if linked}<p class="hint">Click a bar to open its records in OpenObserve.</p>{/if}
  {/if}
</ChartFrame>

<style>
  .hint {
    margin-top: var(--nl-space-2);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
</style>
