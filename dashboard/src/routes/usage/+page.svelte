<script lang="ts">
  import type {
    DashboardAnalyticsRange,
    DashboardAnalyticsUserActivity,
    DashboardUsageSummary,
  } from "@nl-types";
  import { onMount } from "svelte";
  import { Button, Select } from "@juspay/svelte-ui-components";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import SourceLinks from "$lib/components/common/SourceLinks.svelte";
  import ActivityCards from "$lib/components/analytics/ActivityCards.svelte";
  import CostByDayChart from "$lib/components/usage/CostByDayChart.svelte";
  import CostByProviderChart from "$lib/components/usage/CostByProviderChart.svelte";
  import ProviderTable from "$lib/components/usage/ProviderTable.svelte";
  import UsageStats from "$lib/components/usage/UsageStats.svelte";
  import { seriesIndexByProvider } from "$lib/components/usage/series";
  import { describeError, usage as usageApi } from "$lib/api";
  import { analytics } from "$lib/api/analytics";
  import { session } from "$lib/state/session.svelte";

  /**
   * Usage: what the range cost, from the usage ledger behind `GET /api/dashboard/usage`. Individual
   * requests, spans and logs are not shown here: they live in the server's telemetry store
   * (OpenObserve) and the evaluation Langfuse project. An operator gets their own activity,
   * aggregated, and links straight to those records; the server-wide picture is /analytics.
   */
  const RANGES = [
    { id: "1", label: "Today" },
    { id: "7", label: "7 days" },
    { id: "30", label: "30 days" },
  ];
  let days = $state(7);
  const rangeLabel = $derived(days === 1 ? "today" : `last ${days} days`);
  const analyticsRange = $derived<DashboardAnalyticsRange>(
    days === 1 ? "24h" : days === 30 ? "30d" : "7d",
  );
  const operator = $derived(session.user?.operator === true);

  let usage = $state<DashboardUsageSummary | null>(null);
  let usageLoading = $state(true);
  let usageError = $state<string | null>(null);
  let usageRequest = 0;

  async function loadUsage(): Promise<void> {
    const n = ++usageRequest;
    usageLoading = true;
    usageError = null;
    try {
      const next = await usageApi.summary(days);
      if (n === usageRequest) {
        usage = next;
      }
    } catch (e) {
      if (n === usageRequest) {
        usageError = describeError(e);
      }
    } finally {
      if (n === usageRequest) {
        usageLoading = false;
      }
    }
  }

  /** An operator's own activity, aggregated by the analytics routes (with links to the raw records). */
  let activity = $state<DashboardAnalyticsUserActivity | null>(null);
  let activityLoading = $state(false);
  let activityRequest = 0;
  async function loadActivity(): Promise<void> {
    const self = session.user?.id;
    if (!operator || !self) return;
    const n = ++activityRequest;
    activityLoading = true;
    try {
      const next = await analytics.user(self, analyticsRange);
      if (n === activityRequest) activity = next;
    } catch {
      if (n === activityRequest) activity = null;
    } finally {
      if (n === activityRequest) activityLoading = false;
    }
  }

  function setRange(value: string[]): void {
    const next = Number(value[0]);
    days = next === 1 || next === 30 ? next : 7;
    void loadUsage();
    void loadActivity();
  }

  onMount(() => {
    void loadUsage();
    void loadActivity();
  });

  const byProvider = $derived(usage?.byProvider ?? []);
  /** Series colours follow cost rank, so the most expensive provider is series 1 in the chart and the table. */
  const seriesOf = $derived(
    seriesIndexByProvider(
      [...byProvider].sort((a, b) => b.costUsd - a.costUsd).map((r) => r.provider),
    ),
  );

  const sdkCode = `import { NeuroLink } from "@juspay/neurolink";

const neurolink = new NeuroLink();

// The charts and the provider table: cost and tokens grouped by provider and model
const cost = await neurolink.getCostAnalysis({ groupBy: ["provider", "model"] });`;
  const cliCode =
    $derived(`# Token spend read from the installed CLIs' own session logs (not this server's ledger)
neurolink usage local --since ${days}
neurolink usage local --since ${days} --json`);
</script>

<svelte:head>
  <title>Usage · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Usage"
    lead="What your calls cost: cost and tokens per provider and model, from the usage ledger. Request logs and traces are kept in the server's telemetry store."
  >
    {#snippet actions()}
      <div class="range">
        <Select items={RANGES} value={[String(days)]} onchange={setRange} ariaLabel="Range" />
      </div>
      <ShowAsCode sdk={sdkCode} cli={cliCode} />
    {/snippet}
  </PageHeader>

  {#if usageError}
    <Notice tone="err" title="Couldn't load usage.">
      {usageError}
      {#snippet action()}
        <Button text="Retry" variant="ghost" size="sm" onclick={() => void loadUsage()} />
      {/snippet}
    </Notice>
  {/if}

  <UsageStats {usage} loading={usageLoading} {rangeLabel} />

  <div class="charts">
    <Panel title="Cost by day" hint={rangeLabel}>
      <CostByDayChart byDay={usage?.byDay ?? []} loading={usageLoading} />
    </Panel>
    <Panel title="Cost by provider · model" hint={rangeLabel}>
      <CostByProviderChart rows={byProvider} {seriesOf} loading={usageLoading} />
    </Panel>
  </div>

  <ProviderTable rows={byProvider} {seriesOf} loading={usageLoading} {rangeLabel} />

  {#if operator}
    <Panel title="Your activity" hint={`${rangeLabel} · aggregated from the telemetry store`}>
      {#snippet actions()}
        <Button text="Server-wide analytics" variant="ghost" size="sm" href="/analytics" />
      {/snippet}
      <ActivityCards {activity} loading={activityLoading} />
      {#if activity}
        <div class="sources">
          <span class="sources__label">Raw records</span>
          <SourceLinks links={activity.links} />
        </div>
      {/if}
    </Panel>
  {:else}
    <Notice tone="info" title="Looking for individual requests?">
      Each request's log lines and traces are kept in this server's telemetry store, which its
      operators can open. The figures above are your totals from the usage ledger.
    </Notice>
  {/if}
</div>

<style>
  .range {
    --select-width: 140px;
  }
  .charts {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--nl-space-4);
  }
  .sources {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2) var(--nl-space-3);
    margin-top: var(--nl-space-4);
  }
  .sources__label {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  @media (max-width: 900px) {
    .charts {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
