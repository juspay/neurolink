<script lang="ts">
  import type { DashboardAnalyticsErrors, DashboardAnalyticsRange } from "@nl-types";
  import Panel from "$lib/components/common/Panel.svelte";
  import SourceLinks from "$lib/components/common/SourceLinks.svelte";
  import { formatCount } from "$lib/utils/format";
  import BreakdownChart from "./BreakdownChart.svelte";
  import ErrorGroupsTable from "./ErrorGroupsTable.svelte";
  import KpiGrid from "./KpiGrid.svelte";
  import KpiTile from "./KpiTile.svelte";
  import SeriesChart from "./SeriesChart.svelte";
  import { formatMetricCount, linkMatching, previousLabel } from "./format";

  /** What failed, how often, and for how many people — each group opens its records in OpenObserve. */
  type Props = {
    data: DashboardAnalyticsErrors | null;
    loading: boolean;
    range: DashboardAnalyticsRange;
  };
  let { data, loading, range }: Props = $props();

  const bucket = $derived(data?.window.bucket ?? (range === "24h" ? "hour" : "day"));
</script>

<KpiGrid loading={loading && !data} count={3} columns={3}>
  {#if data}
    <KpiTile
      title="Errors"
      value={formatMetricCount(data.total)}
      metric={data.total}
      lowerIsBetter={true}
      subtitle={previousLabel(range)}
      link={linkMatching(data.links, /^Server errors/)}
    />
    <KpiTile
      title="People affected"
      value={data.affectedUsers === null ? "—" : formatCount(data.affectedUsers)}
      subtitle="hit at least one error"
    />
    <KpiTile
      title="App errors"
      value={formatCount(
        data.byKind.filter((k) => k.key !== "http").reduce((n, k) => n + k.count, 0),
      )}
      subtitle="error events and error logs from apps"
      link={linkMatching(data.links, /^App errors/)}
    />
  {/if}
</KpiGrid>

<div class="grid2">
  <Panel title="Errors over time" hint="server vs app">
    {#snippet actions()}<SourceLinks links={data?.links ?? []} compact={true} />{/snippet}
    <SeriesChart
      lines={[
        { name: "Server", points: data?.series.http ?? [], series: 3 },
        { name: "App", points: data?.series.app ?? [], series: 4 },
      ]}
      {bucket}
      format={formatCount}
      ariaLabel="Server and app errors per bucket"
      emptyTitle="No errors in this window"
      {loading}
    />
  </Panel>
  <Panel title="By kind">
    <BreakdownChart
      rows={data?.byKind ?? []}
      series={3}
      ariaLabel="Errors by kind"
      emptyTitle="No errors in this window"
    />
  </Panel>
</div>

<Panel title="Error groups" hint="most frequent first" flush={true}>
  <ErrorGroupsTable {range} />
</Panel>

<style>
  .grid2 {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
    gap: var(--nl-space-4);
  }
  @media (max-width: 900px) {
    .grid2 {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
