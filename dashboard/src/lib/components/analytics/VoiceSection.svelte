<script lang="ts">
  import type {
    DashboardAnalyticsBreakdownRow,
    DashboardAnalyticsRange,
    DashboardAnalyticsVoice,
  } from "@nl-types";
  import Panel from "$lib/components/common/Panel.svelte";
  import SourceLinks from "$lib/components/common/SourceLinks.svelte";
  import { formatCount } from "$lib/utils/format";
  import BreakdownChart from "./BreakdownChart.svelte";
  import KpiGrid from "./KpiGrid.svelte";
  import KpiTile from "./KpiTile.svelte";
  import SeriesChart from "./SeriesChart.svelte";
  import SmallTable from "./SmallTable.svelte";
  import SortHeader from "./SortHeader.svelte";
  import { sortRows, TableSort } from "./sort.svelte";
  import {
    formatLatency,
    formatMetricCount,
    formatMinutes,
    formatRate,
    linkMatching,
  } from "./format";

  /**
   * Dictation from the apps' side (events) and the server's (STT spans): volume, how dictations ended,
   * where their time goes step by step, and the server's engines, languages and outcomes.
   */
  type Props = {
    data: DashboardAnalyticsVoice | null;
    loading: boolean;
    range: DashboardAnalyticsRange;
  };
  let { data, loading, range }: Props = $props();

  const bucket = $derived(data?.window.bucket ?? (range === "24h" ? "hour" : "day"));
  const step = (key: string) => data?.dictationLatency.find((s) => s.key === key);
  const firstText = $derived(step("firstText"));
  const releaseToTyped = $derived(step("releaseToTyped"));
  const outcomes = $derived(data?.dictationOutcomes);
  const previousWord = $derived(
    range === "24h" ? "previous 24 h" : range === "7d" ? "previous 7 days" : "previous 30 days",
  );
  const inserted = $derived(
    data ? data.inserts.landed + data.inserts.notLanded + data.inserts.unknown : 0,
  );
  const insertRows = $derived<DashboardAnalyticsBreakdownRow[]>(
    data && inserted > 0
      ? [
          {
            key: "landed",
            label: "Landed",
            count: data.inserts.landed,
            share: data.inserts.landed / inserted,
          },
          {
            key: "not",
            label: "Did not land (e.g. no permission)",
            count: data.inserts.notLanded,
            share: data.inserts.notLanded / inserted,
          },
          {
            key: "unknown",
            label: "Pasted, could not check",
            count: data.inserts.unknown,
            share: data.inserts.unknown / inserted,
          },
        ].filter((r) => r.count > 0)
      : [],
  );

  const engineSort = new TableSort("transcriptions", "desc");
  const engines = $derived(
    sortRows(data?.byEngine ?? [], engineSort, {
      engine: (row) => row.engine,
      transcriptions: (row) => row.transcriptions,
      audio: (row) => row.audioMinutes,
      errors: (row) => row.errors,
      p50: (row) => row.latencyMs.p50,
      p90: (row) => row.latencyMs.p90,
      p99: (row) => row.latencyMs.p99,
    }),
  );
</script>

<KpiGrid loading={loading && !data} count={6} columns={3}>
  {#if data}
    <KpiTile
      title="Dictations"
      value={formatMetricCount(data.dictations)}
      metric={data.dictations}
      subtitle={outcomes
        ? `${formatCount(outcomes.finished)} typed · ${formatCount(outcomes.empty)} empty · ${formatCount(outcomes.cancelled)} cancelled · ${formatCount(outcomes.lost)} lost`
        : ""}
      hint="Shortcut presses in Vaani. Empty: nothing was heard. Lost: the live stream and the upload fallback both failed, so the text never arrived."
      link={linkMatching(data.links, /^Dictation/)}
    />
    <KpiTile
      title="Time to first text"
      value={formatLatency(firstText?.p50)}
      subtitle={`p90 ${formatLatency(firstText?.p90)} · ${formatCount(firstText?.n ?? 0)} dictations`}
      hint="From pressing the shortcut until the first live words appear on screen. Typical (p50); 1 in 10 dictations is slower than p90."
    />
    <KpiTile
      title="Release to typed"
      value={formatLatency(releaseToTyped?.p50)}
      subtitle={`p90 ${formatLatency(releaseToTyped?.p90)}`}
      hint="From letting go of the shortcut until the final text is in the app: the wait the person actually feels."
    />
    <KpiTile
      title="Audio transcribed"
      value={formatMinutes(data.audioMinutes.value)}
      metric={data.audioMinutes}
      subtitle={`${formatMetricCount(data.transcriptions)} server transcriptions`}
      hint="Audio the server turned into text: live dictation streams, uploads and meetings. The monitor's test recordings are not counted."
      link={linkMatching(data.links, /^Transcriptions/)}
    />
    <KpiTile
      title="Stream dropped → upload"
      value={formatRate(data.streamFallbackRate)}
      subtitle={`engine fallback ${formatRate(data.fallbackRate)}`}
      hint="Dictations whose live stream failed, so the app sent the recording as an upload instead. Engine fallback: the server switched from the chosen engine to its fallback."
    />
    <KpiTile
      title="Text landed"
      value={inserted > 0 ? formatRate(data.inserts.landed / inserted) : "—"}
      subtitle={inserted > 0 ? `${formatCount(inserted)} checked` : "no insert checks sent"}
      hint="After typing, the app checks that the text really appeared in the target app's field."
    />
  {/if}
</KpiGrid>

<Panel
  title="Where a dictation's time goes"
  hint="per step, from the timings the app reports with each finished dictation"
  flush={true}
>
  {#if (data?.dictationLatency ?? []).every((s) => s.n === 0)}
    <p class="none">No finished dictations reported timings in this window.</p>
  {:else}
    <SmallTable caption="Dictation latency by step">
      {#snippet head()}
        <tr>
          <th>Step</th>
          <th class="num">Typical (p50)</th>
          <th class="num">Slow (p90)</th>
          <th class="num">{`p50 / p90, ${previousWord}`}</th>
          <th class="num">Dictations</th>
          <th>What it measures</th>
        </tr>
      {/snippet}
      {#each data?.dictationLatency ?? [] as row (row.key)}
        <tr>
          <td>{row.label}</td>
          <td class="num">{formatLatency(row.p50)}</td>
          <td class="num">{formatLatency(row.p90)}</td>
          <td class="num">{formatLatency(row.previousP50)} / {formatLatency(row.previousP90)}</td>
          <td class="num">{formatCount(row.n)}</td>
          <td class="desc">{row.description}</td>
        </tr>
      {/each}
    </SmallTable>
  {/if}
</Panel>

<div class="grid2">
  <Panel title="Dictations and transcriptions" hint={bucket === "hour" ? "per hour" : "per day"}>
    {#snippet actions()}<SourceLinks links={data?.links ?? []} compact={true} />{/snippet}
    <SeriesChart
      lines={[
        { name: "Dictations", points: data?.series.dictations ?? [], series: 1 },
        { name: "Transcriptions", points: data?.series.transcriptions ?? [], series: 0 },
      ]}
      {bucket}
      format={formatCount}
      ariaLabel="Dictations and transcriptions per bucket"
      emptyTitle="No dictation in this window"
      {loading}
    />
  </Panel>
  <Panel
    title="Upload transcription time, p90"
    hint="whole-recording uploads only; live streams are timed in the table above"
  >
    <SeriesChart
      lines={[{ name: "p90", points: data?.series.latencyP90 ?? [], series: 3 }]}
      {bucket}
      format={formatLatency}
      ariaLabel="Transcription latency, 90th percentile, per bucket"
      emptyTitle="No timed transcriptions in this window"
      emptyBody="Latency is read from the server's stt.transcribe spans."
      {loading}
    />
  </Panel>
</div>

<Panel title="By engine" hint="time columns cover uploads only; live streams show —" flush={true}>
  {#if (data?.byEngine.length ?? 0) === 0}
    <p class="none">No server transcriptions in this window.</p>
  {:else}
    <SmallTable caption="Transcriptions, audio, errors and latency by engine">
      {#snippet head()}
        <tr>
          <SortHeader sort={engineSort} key="engine" label="Engine" />
          <SortHeader sort={engineSort} key="transcriptions" label="Transcriptions" numeric />
          <SortHeader sort={engineSort} key="audio" label="Audio" numeric />
          <SortHeader sort={engineSort} key="errors" label="Errors" numeric />
          <SortHeader sort={engineSort} key="p50" label="p50" numeric />
          <SortHeader sort={engineSort} key="p90" label="p90" numeric />
          <SortHeader sort={engineSort} key="p99" label="p99" numeric />
          <th>Raw data</th>
        </tr>
      {/snippet}
      {#each engines as row (row.engine)}
        <tr>
          <td>{row.engine}</td>
          <td class="num">{formatCount(row.transcriptions)}</td>
          <td class="num">{formatMinutes(row.audioMinutes)}</td>
          <td class="num">{formatCount(row.errors)}</td>
          <td class="num">{formatLatency(row.latencyMs.p50)}</td>
          <td class="num">{formatLatency(row.latencyMs.p90)}</td>
          <td class="num">{formatLatency(row.latencyMs.p99)}</td>
          <td><SourceLinks links={row.link ? [row.link] : []} compact={true} /></td>
        </tr>
      {/each}
    </SmallTable>
  {/if}
</Panel>

<div class="grid3">
  <Panel
    title="By language"
    hint={data && data.languageUnknown > 0
      ? `${formatCount(data.languageUnknown)} more without a language (live streams do not report one)`
      : "transcriptions with a known language"}
  >
    <BreakdownChart
      rows={data?.byLanguage ?? []}
      series={2}
      ariaLabel="Transcriptions by language"
      emptyTitle="No languages reported"
    />
  </Panel>
  <Panel title="Outcomes" hint="the server's result for each transcription">
    <BreakdownChart
      rows={data?.outcomes ?? []}
      series={0}
      ariaLabel="Transcription outcomes"
      emptyTitle="No outcomes reported"
    />
  </Panel>
  <Panel title="Text landed" hint="did the typed text reach the app's field">
    <BreakdownChart
      rows={insertRows}
      series={1}
      ariaLabel="Insert verdicts"
      emptyTitle="No insert verdicts"
      emptyBody="Apps report dictation.insert or dictation.inserted events with a verdict."
    />
  </Panel>
</div>

<style>
  .grid2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--nl-space-4);
  }
  .grid3 {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--nl-space-4);
  }
  .desc {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    white-space: normal;
    min-width: 16rem;
  }
  .none {
    padding: var(--nl-space-4) var(--nl-space-5);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  @media (max-width: 1100px) {
    .grid3 {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  @media (max-width: 900px) {
    .grid2 {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
