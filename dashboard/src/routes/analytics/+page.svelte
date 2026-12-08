<script lang="ts">
  import type { DashboardAnalyticsRange, DashboardAnalyticsSource } from "@nl-types";
  import { onMount } from "svelte";
  import { replaceState } from "$app/navigation";
  import { page } from "$app/state";
  import { Button } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import OperatorsOnly from "$lib/components/admin/OperatorsOnly.svelte";
  import ErrorsSection from "$lib/components/analytics/ErrorsSection.svelte";
  import OverviewTiles from "$lib/components/analytics/OverviewTiles.svelte";
  import PartialNotice from "$lib/components/analytics/PartialNotice.svelte";
  import QualitySection from "$lib/components/analytics/QualitySection.svelte";
  import RangeSwitch from "$lib/components/analytics/RangeSwitch.svelte";
  import SectionError from "$lib/components/analytics/SectionError.svelte";
  import UsageSection from "$lib/components/analytics/UsageSection.svelte";
  import VoiceSection from "$lib/components/analytics/VoiceSection.svelte";
  import { analytics } from "$lib/api/analytics";
  import { Resource } from "$lib/state/resource.svelte";
  import { session } from "$lib/state/session.svelte";
  import { formatRelative } from "$lib/utils/format";

  /**
   * Operator analytics: the server's consolidated picture — how many people use it and who most,
   * traffic, voice latency and outcomes, STT evaluation quality, and errors — over 24 h, 7 d or 30 d
   * against the period before. Only aggregates come to the browser; every figure links to the raw
   * records in OpenObserve (logs, traces) or Langfuse (evaluations). `?range=` is kept in the address.
   */
  const operator = $derived(session.user?.operator === true);
  const RANGES: readonly DashboardAnalyticsRange[] = ["24h", "7d", "30d"];

  let range = $state<DashboardAnalyticsRange>("7d");

  const overview = new Resource((r: DashboardAnalyticsRange) => analytics.overview(r));
  const usage = new Resource((r: DashboardAnalyticsRange) => analytics.usage(r));
  const voice = new Resource((r: DashboardAnalyticsRange) => analytics.voice(r));
  const quality = new Resource((r: DashboardAnalyticsRange) => analytics.quality(r));
  const errors = new Resource((r: DashboardAnalyticsRange) => analytics.errors(r));
  const all = [overview, usage, voice, quality, errors];

  const forbidden = $derived(!operator || all.some((r) => r.forbidden));
  const loading = $derived(all.some((r) => r.loading));
  const unavailable = $derived<DashboardAnalyticsSource[]>([
    ...new Set(all.flatMap((r) => r.data?.unavailable ?? [])),
  ]);
  const generatedAt = $derived(overview.data?.generatedAt);

  function load(): void {
    for (const resource of all) void resource.load(range);
  }

  function setRange(next: DashboardAnalyticsRange): void {
    if (next === range) return;
    range = next;
    replaceState(`${page.url.pathname}?range=${next}`, {});
    load();
  }

  onMount(() => {
    const asked = page.url.searchParams.get("range");
    if (asked && (RANGES as readonly string[]).includes(asked)) {
      range = asked as DashboardAnalyticsRange;
    }
    if (operator) load();
  });

  const SECTIONS = [
    { id: "usage", label: "Usage" },
    { id: "voice", label: "Voice" },
    { id: "quality", label: "Quality" },
    { id: "errors", label: "Errors" },
  ];
</script>

<svelte:head>
  <title>Analytics · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Analytics"
    lead="Who uses this server and how: traffic, voice, STT quality and errors, against the period before. Raw logs and traces stay in OpenObserve and Langfuse — every figure links there."
  >
    {#snippet actions()}
      {#if !forbidden}
        <RangeSwitch value={range} onchange={setRange} />
        <Button
          text="Refresh"
          variant="secondary"
          size="sm"
          disabled={loading}
          ariaLabel="Refresh the figures"
          onclick={load}
        >
          {#snippet icon()}<AppIcon name="refresh" size={14} />{/snippet}
        </Button>
      {/if}
    {/snippet}
  </PageHeader>

  {#if forbidden}
    <OperatorsOnly />
  {:else}
    <PartialNotice {unavailable} />

    <section class="block" aria-labelledby="a-overview">
      <div class="block__head">
        <h2 id="a-overview">Overview</h2>
        {#if generatedAt}
          <span class="block__meta"
            >computed {formatRelative(generatedAt)} · cached for a minute</span
          >
        {/if}
      </div>
      {#if overview.error}
        <SectionError
          what="the overview"
          error={overview.error}
          onretry={() => void overview.load(range)}
        />
      {/if}
      <OverviewTiles data={overview.data} loading={overview.loading} {range} />
      <nav class="jump" aria-label="Sections">
        {#each SECTIONS as section (section.id)}
          <a href="#a-{section.id}">{section.label}</a>
        {/each}
      </nav>
    </section>

    <section class="block" aria-labelledby="a-usage">
      <div class="block__head"><h2 id="a-usage">Usage</h2></div>
      {#if usage.error}
        <SectionError what="usage" error={usage.error} onretry={() => void usage.load(range)} />
      {/if}
      <UsageSection data={usage.data} loading={usage.loading} {range} />
    </section>

    <section class="block" aria-labelledby="a-voice">
      <div class="block__head"><h2 id="a-voice">Voice</h2></div>
      {#if voice.error}
        <SectionError what="voice" error={voice.error} onretry={() => void voice.load(range)} />
      {/if}
      <VoiceSection data={voice.data} loading={voice.loading} {range} />
    </section>

    <section class="block" aria-labelledby="a-quality">
      <div class="block__head"><h2 id="a-quality">Quality</h2></div>
      {#if quality.error}
        <SectionError
          what="evaluation quality"
          error={quality.error}
          onretry={() => void quality.load(range)}
        />
      {/if}
      <QualitySection data={quality.data} loading={quality.loading} {range} />
    </section>

    <section class="block" aria-labelledby="a-errors">
      <div class="block__head"><h2 id="a-errors">Errors</h2></div>
      {#if errors.error}
        <SectionError what="errors" error={errors.error} onretry={() => void errors.load(range)} />
      {/if}
      <ErrorsSection data={errors.data} loading={errors.loading} {range} />
    </section>
  {/if}
</div>

<style>
  .block {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
    scroll-margin-top: var(--nl-space-6);
  }
  .block__head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--nl-space-2) var(--nl-space-4);
  }
  .block__head h2 {
    font-size: var(--nl-text-lg);
    font-weight: var(--nl-weight-semibold);
  }
  .block__meta {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .jump {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
  }
  .jump a {
    padding: var(--nl-space-1) var(--nl-space-3);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-pill);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
  }
  .jump a:hover {
    color: var(--nl-accent);
    border-color: var(--nl-accent);
  }
</style>
