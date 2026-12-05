<script lang="ts">
  import type { DashboardAnalyticsBucket, DashboardAnalyticsPoint } from "@nl-types";
  import { LineChart, type LineChartSeries } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import { seriesVar } from "$lib/components/usage/series";
  import { bucketLabel } from "./format";
  import ChartFrame from "./ChartFrame.svelte";

  /**
   * One or more bucketed series over the window. Buckets are categories (x = 1-based index labelled
   * from `xAxisCategories`), as in the usage cost chart: the library's linear x axis is not
   * calendar-aware, so pre-bucketed categories are the documented way to put one point per bucket on it.
   * Colours are the ordered `--nl-series-*` tokens; each line keeps its colour across ranges.
   */
  type Line = { name: string; points: DashboardAnalyticsPoint[]; series: number };
  type Props = {
    lines: Line[];
    bucket: DashboardAnalyticsBucket;
    format: (value: number) => string;
    ariaLabel: string;
    emptyTitle: string;
    emptyBody?: string;
    loading?: boolean;
  };
  let {
    lines,
    bucket,
    format,
    ariaLabel,
    emptyTitle,
    emptyBody,
    loading = false,
  }: Props = $props();

  const slots = $derived(Math.max(2, ...lines.map((l) => l.points.length)));
  const first = $derived(lines[0]?.points ?? []);
  // Thin the labels on a long axis: every bucket keeps its point, every n-th one its label.
  const every = $derived(slots > 16 ? Math.ceil(slots / 8) : 1);
  const categories = $derived(
    Array.from({ length: slots }, (_, i) =>
      first[i] && i % every === 0 ? bucketLabel(first[i].t, bucket) : "",
    ),
  );
  const series = $derived<LineChartSeries[]>(
    lines.map((line) => ({
      name: line.name,
      color: seriesVar(line.series),
      data: line.points.map((p, i) => ({ x: i + 1, y: p.value, label: bucketLabel(p.t, bucket) })),
    })),
  );
  const peak = $derived(
    lines.reduce((m, l) => l.points.reduce((n, p) => Math.max(n, p.value), m), 0),
  );
  const hasData = $derived(peak > 0);
</script>

<ChartFrame busy={loading}>
  {#if !hasData}
    <EmptyPanel icon="usage" title={emptyTitle} body={emptyBody} />
  {:else}
    <LineChart
      {series}
      curve="monotone"
      showArea={lines.length === 1}
      gradientFill={lines.length === 1}
      fillOpacity={0.16}
      showDots={slots <= 31}
      dotRadius={2.5}
      strokeWidth={2}
      showGridlines={true}
      showLegend={lines.length > 1}
      xAxisCategories={categories}
      xDomain={[1, slots]}
      yDomain={[0, peak * 1.2]}
      yTickFormat={(v) => format(Number(v))}
      aspectRatio={16 / 6}
      minHeight={180}
      maxHeight={260}
      {ariaLabel}
    >
      {#snippet tooltipSnippet(ctx)}
        {#each ctx.points as p (p.name)}
          <span class="tip"><strong>{p.label ?? ""}</strong> {p.name} {format(p.y)}</span>
        {/each}
      {/snippet}
    </LineChart>
  {/if}
</ChartFrame>
