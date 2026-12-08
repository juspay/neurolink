<script lang="ts">
  import type { DashboardAnalyticsQuality, DashboardAnalyticsRange } from "@nl-types";
  import { BarChart, type BarChartDataPoint } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import SourceLinks from "$lib/components/common/SourceLinks.svelte";
  import { seriesVar } from "$lib/components/usage/series";
  import { formatCount } from "$lib/utils/format";
  import ChartFrame from "./ChartFrame.svelte";
  import EvalCallsTable from "./EvalCallsTable.svelte";
  import KpiGrid from "./KpiGrid.svelte";
  import KpiTile from "./KpiTile.svelte";
  import SmallTable from "./SmallTable.svelte";
  import SortHeader from "./SortHeader.svelte";
  import { sortRows, TableSort } from "./sort.svelte";
  import { formatRate } from "./format";

  /**
   * STT evaluation: how far the shadow engine's words were from the primary's, per dictation. Neither
   * side is ground truth; 0% means both wrote the same words. Transcripts stay in Langfuse.
   */
  type Props = {
    data: DashboardAnalyticsQuality | null;
    loading: boolean;
    range: DashboardAnalyticsRange;
  };
  let { data, loading, range }: Props = $props();

  const bins = $derived<BarChartDataPoint[]>(
    (data?.disagreement.histogram ?? []).map((bin, i, all) => ({
      label:
        i === all.length - 1
          ? `${Math.round(bin.from * 100)}%+`
          : `${Math.round(bin.from * 100)}–${Math.round(bin.to * 100)}%`,
      value: bin.count,
      color: seriesVar(2),
      valueLabel: formatCount(bin.count),
    })),
  );
  const hasBins = $derived(bins.some((b) => b.value > 0));
  const evalTraces = $derived(data?.evalTraces.projectUrl);

  const pairSort = new TableSort("calls", "desc");
  const pairs = $derived(
    sortRows(data?.byEnginePair ?? [], pairSort, {
      name: (pair) => `${pair.primary} → ${pair.shadow}`.toLowerCase(),
      calls: (pair) => pair.calls,
      mean: (pair) => pair.meanDisagreement,
    }),
  );
  const languageSort = new TableSort("calls", "desc");
  const languages = $derived(
    sortRows(data?.byLanguage ?? [], languageSort, {
      name: (lang) => lang.language,
      calls: (lang) => lang.calls,
      mean: (lang) => lang.meanDisagreement,
    }),
  );
</script>

<KpiGrid loading={loading && !data} count={6} columns={6}>
  {#if data}
    <KpiTile
      title="Calls evaluated"
      value={formatCount(data.callsEvaluated)}
      subtitle={`${formatCount(data.callsCollected)} collected · ${formatCount(data.callsWithoutShadow)} without a shadow`}
      hint="Dictations where two engines transcribed the same audio (usually Wispr Flow, and Vaani in the background) and both reports reached the server."
      link={data.links[0]}
    />
    <KpiTile
      title="Average disagreement"
      value={formatRate(data.disagreement.mean)}
      subtitle="words that differ between the two engines"
      hint="Word edits needed to turn the first engine's text into the second's, divided by the first's word count. Not an accuracy score: the first engine (usually Wispr Flow) is not ground truth."
    />
    <KpiTile
      title="Typical dictation"
      value={formatRate(data.disagreement.p50)}
      subtitle="median disagreement"
      hint="Half of the compared dictations differ by less than this. A few long, messy dictations pull the average up."
    />
    <KpiTile
      title="Worst 10%"
      value={formatRate(data.disagreement.p90)}
      subtitle="p90 disagreement"
      hint="1 in 10 compared dictations differs by more than this. The worst calls are listed below."
    />
    <KpiTile
      title="Vaani wrote nothing"
      value={formatRate(data.shadowMissingRate)}
      subtitle="the background engine returned no text"
      hint="Compared dictations where the first engine wrote words but the background engine wrote none."
    />
    <KpiTile
      title="Ending lost vs Wispr"
      value={formatRate(data.tailLossVsWispr.shareLosing2Plus)}
      subtitle={data.tailLossVsWispr.calls === 0
        ? "no call had Wispr as the primary"
        : `of ${formatCount(data.tailLossVsWispr.calls)} calls lost 2+ final words · mean ${(data.tailLossVsWispr.meanWordsLost ?? 0).toFixed(1)} words`}
      hint="Dictations where Vaani's text is missing the last words Wispr Flow wrote: speech cut off at the end."
    />
  {/if}
</KpiGrid>

{#if data && !data.evalTraces.configured}
  <p class="note">
    The evaluation Langfuse project is not configured on this server, so calls have no trace links.
  </p>
{/if}

<div class="grid2">
  <Panel title="Disagreement per dictation" hint="how many compared dictations differ by how much">
    {#snippet actions()}
      {#if evalTraces}
        <SourceLinks
          links={[{ label: "Langfuse", href: evalTraces, target: "langfuse" }]}
          compact={true}
        />
      {/if}
    {/snippet}
    <ChartFrame busy={loading}>
      {#if !hasBins}
        <EmptyPanel
          icon="evaluate"
          title="No evaluated calls in this window"
          body="A call is evaluated when a shadow engine runs alongside the primary."
        />
      {:else}
        <BarChart
          data={bins}
          showValues={true}
          valueFormat={(v) => formatCount(v)}
          showGridlines={true}
          barRadius={3}
          barPadding={0.15}
          aspectRatio={16 / 7}
          ariaLabel="Number of calls by disagreement"
        />
      {/if}
    </ChartFrame>
  </Panel>
  <Panel title="By engine pair and language" flush={true}>
    {#if (data?.byEnginePair.length ?? 0) === 0}
      <p class="none">No call ran a shadow engine in this window.</p>
    {:else}
      <SmallTable caption="Average disagreement by engine pair (first engine → second)">
        {#snippet head()}
          <tr>
            <SortHeader sort={pairSort} key="name" label="First engine → background engine" />
            <SortHeader sort={pairSort} key="calls" label="Dictations" numeric />
            <SortHeader sort={pairSort} key="mean" label="Average" numeric />
          </tr>
        {/snippet}
        {#each pairs as pair (pair.primary + pair.shadow)}
          <tr>
            <td>{pair.primary} → {pair.shadow}</td>
            <td class="num">{formatCount(pair.calls)}</td>
            <td class="num">{formatRate(pair.meanDisagreement)}</td>
          </tr>
        {/each}
      </SmallTable>
      <SmallTable caption="Average disagreement by language">
        {#snippet head()}
          <tr>
            <SortHeader sort={languageSort} key="name" label="Language" />
            <SortHeader sort={languageSort} key="calls" label="Dictations" numeric />
            <SortHeader sort={languageSort} key="mean" label="Average" numeric />
          </tr>
        {/snippet}
        {#each languages as lang (lang.language)}
          <tr>
            <td>{lang.language}</td>
            <td class="num">{formatCount(lang.calls)}</td>
            <td class="num">{formatRate(lang.meanDisagreement)}</td>
          </tr>
        {/each}
      </SmallTable>
    {/if}
  </Panel>
</div>

<Panel title="Worst calls" hint="highest disagreement first · no transcript text" flush={true}>
  <EvalCallsTable {range} />
</Panel>

<style>
  .grid2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--nl-space-4);
  }
  .none,
  .note {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  .none {
    padding: var(--nl-space-4) var(--nl-space-5);
  }
  @media (max-width: 900px) {
    .grid2 {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
