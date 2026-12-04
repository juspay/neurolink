<script lang="ts">
  import type { DashboardAnalyticsRange, DashboardAnalyticsUsage } from "@nl-types";
  import Panel from "$lib/components/common/Panel.svelte";
  import SourceLinks from "$lib/components/common/SourceLinks.svelte";
  import { formatCount, formatTokens, formatUsd } from "$lib/utils/format";
  import BreakdownChart from "./BreakdownChart.svelte";
  import SeriesChart from "./SeriesChart.svelte";
  import SmallTable from "./SmallTable.svelte";
  import SortHeader from "./SortHeader.svelte";
  import { sortRows, TableSort } from "./sort.svelte";
  import TopUsersTable from "./TopUsersTable.svelte";

  /** Traffic over time, who drives it, and what it runs on. */
  type Props = {
    data: DashboardAnalyticsUsage | null;
    loading: boolean;
    range: DashboardAnalyticsRange;
  };
  let { data, loading, range }: Props = $props();

  const bucket = $derived(data?.window.bucket ?? (range === "24h" ? "hour" : "day"));
  const per = $derived(bucket === "hour" ? "per hour" : "per day");

  const providerSort = new TableSort("requests", "desc");
  const providers = $derived(
    sortRows(data?.byProvider ?? [], providerSort, {
      name: (row) => `${row.provider} · ${row.model}`.toLowerCase(),
      requests: (row) => row.requests,
      tokens: (row) => row.tokensIn + row.tokensOut,
      cost: (row) => row.costUsd,
    }),
  );
</script>

<div class="grid2">
  <Panel
    title="API requests and dictations"
    hint={`${per} · live dictation streams are not API requests`}
  >
    {#snippet actions()}<SourceLinks links={data?.links ?? []} compact={true} />{/snippet}
    <SeriesChart
      lines={[
        { name: "Requests", points: data?.series.requests ?? [], series: 0 },
        { name: "Dictations", points: data?.series.dictations ?? [], series: 1 },
      ]}
      {bucket}
      format={formatCount}
      ariaLabel="Requests and dictations per bucket"
      emptyTitle="No traffic in this window"
      emptyBody="Requests come from the server's access log; dictations from the apps' events."
      {loading}
    />
  </Panel>
  <Panel title="Active users" hint={`distinct people ${per}`}>
    <SeriesChart
      lines={[{ name: "Active users", points: data?.series.activeUsers ?? [], series: 2 }]}
      {bucket}
      format={formatCount}
      ariaLabel="Distinct active users per bucket"
      emptyTitle="Nobody was active in this window"
      emptyBody="A person counts once per bucket they made a request, dictated or sent telemetry in."
      {loading}
    />
  </Panel>
</div>

<Panel
  title="Who uses it most"
  hint="per person in the window; hover a column for what it counts"
  flush={true}
>
  <TopUsersTable {range} />
</Panel>

<div class="grid2">
  <Panel
    title="API requests by surface"
    hint="what the server was called for (the monitor excluded)"
  >
    <BreakdownChart
      rows={data?.bySurface ?? []}
      ariaLabel="Requests by surface"
      emptyTitle="No requests by surface"
    />
  </Panel>
  <Panel
    title="By provider · model"
    hint="usage ledger; speech engines are free (stt:*)"
    flush={true}
  >
    {#if (data?.byProvider.length ?? 0) === 0}
      <p class="none">No provider calls on the ledger in this window.</p>
    {:else}
      <SmallTable caption="Requests, tokens and cost by provider and model">
        {#snippet head()}
          <tr>
            <SortHeader sort={providerSort} key="name" label="Provider · model" />
            <SortHeader sort={providerSort} key="requests" label="Requests" numeric />
            <SortHeader sort={providerSort} key="tokens" label="Tokens" numeric />
            <SortHeader sort={providerSort} key="cost" label="Cost" numeric />
          </tr>
        {/snippet}
        {#each providers as row (row.provider + row.model)}
          <tr>
            <td>{row.provider} · {row.model}</td>
            <td class="num">{formatCount(row.requests)}</td>
            <td class="num">{formatTokens(row.tokensIn + row.tokensOut)}</td>
            <td class="num">{formatUsd(row.costUsd, true)}</td>
          </tr>
        {/each}
      </SmallTable>
    {/if}
  </Panel>
</div>

<div class="grid2">
  <Panel title="By app and version" hint="distinct installs">
    <BreakdownChart
      rows={data?.byApp ?? []}
      series={3}
      ariaLabel="Installs by app and version"
      emptyTitle="No app telemetry in this window"
      emptyBody="Apps that send OpenTelemetry through this server appear here by version."
    />
  </Panel>
  <Panel title="By operating system" hint="distinct installs">
    <BreakdownChart
      rows={data?.byOs ?? []}
      series={4}
      ariaLabel="Installs by operating system"
      emptyTitle="No app telemetry in this window"
    />
  </Panel>
</div>

<style>
  .grid2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--nl-space-4);
  }
  .none {
    padding: var(--nl-space-4) var(--nl-space-5);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  @media (max-width: 900px) {
    .grid2 {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
