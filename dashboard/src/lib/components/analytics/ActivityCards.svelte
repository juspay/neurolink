<script lang="ts">
  import type { DashboardAnalyticsBreakdownRow, DashboardAnalyticsUserActivity } from "@nl-types";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import SourceLinks from "$lib/components/common/SourceLinks.svelte";
  import { formatCount, formatRelative } from "$lib/utils/format";
  import KpiGrid from "./KpiGrid.svelte";
  import KpiTile from "./KpiTile.svelte";
  import PartialNotice from "./PartialNotice.svelte";
  import { formatLatency, formatMinutes } from "./format";

  /**
   * One person's activity in a window, aggregated on the server (`analytics/users/:id`): totals, where
   * their requests went, the apps and systems they used, their app events by type and their most
   * frequent errors. With `full`, the breakdowns and error groups are shown too.
   */
  type Props = {
    activity: DashboardAnalyticsUserActivity | null;
    loading: boolean;
    full?: boolean;
  };
  let { activity, loading, full = false }: Props = $props();

  const n = (v: number | null): string => (v === null ? "—" : formatCount(v));
  const lists = $derived<Array<{ title: string; rows: DashboardAnalyticsBreakdownRow[] }>>(
    activity
      ? [
          { title: "Requests by surface", rows: activity.bySurface },
          { title: "App events by type", rows: activity.eventsByType },
          { title: "Apps", rows: activity.byApp },
          { title: "Operating systems", rows: activity.byOs },
        ]
      : [],
  );
</script>

{#if activity}<PartialNotice unavailable={activity.unavailable} />{/if}

<KpiGrid loading={loading && !activity} count={full ? 6 : 4} columns={full ? 3 : 4}>
  {#if activity}
    <KpiTile title="Requests" value={n(activity.requests)} />
    <KpiTile
      title="Dictations"
      value={n(activity.dictations)}
      subtitle={`${n(activity.transcriptions)} transcriptions`}
    />
    <KpiTile
      title="Audio"
      value={formatMinutes(activity.audioMinutes)}
      subtitle="transcribed by the server"
    />
    <KpiTile title="Errors" value={n(activity.errors)} subtitle="server failures and app errors" />
    {#if full}
      <KpiTile
        title="Latency p50"
        value={formatLatency(activity.latencyMs.p50)}
        subtitle={`p90 ${formatLatency(activity.latencyMs.p90)}`}
      />
      <KpiTile
        title="Latency p99"
        value={formatLatency(activity.latencyMs.p99)}
        subtitle="HTTP transcriptions"
      />
    {/if}
  {/if}
</KpiGrid>

{#if full && activity}
  <div class="lists">
    {#each lists as list (list.title)}
      <div class="list">
        <h3 class="list__title">{list.title}</h3>
        {#if list.rows.length === 0}
          <p class="none">Nothing in this window.</p>
        {:else}
          <ul>
            {#each list.rows.slice(0, 8) as row (row.key)}
              <li>
                <span class="row__label">{row.label}</span>
                <span class="row__bar" aria-hidden="true"
                  ><span style:width={`${Math.max(4, row.share * 100)}%`}></span></span
                >
                <span class="row__count">{formatCount(row.count)}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/each}
  </div>

  <div class="errors">
    <h3 class="list__title">Most frequent errors</h3>
    {#if activity.errorGroups.length === 0}
      <EmptyPanel icon="check" title="No errors in this window" />
    {:else}
      <ul class="groups">
        {#each activity.errorGroups as group (group.id)}
          <li>
            <span class="groups__title">{group.title}</span>
            <span class="groups__meta"
              >{formatCount(group.count)}× · last {group.lastSeen
                ? formatRelative(group.lastSeen)
                : "—"}</span
            >
            <SourceLinks links={group.links} compact={true} />
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{/if}

<style>
  .lists {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--nl-space-4) var(--nl-space-6);
    margin-top: var(--nl-space-5);
  }
  .list ul,
  .groups {
    list-style: none;
    padding: 0;
    display: grid;
    gap: var(--nl-space-2);
  }
  .list__title {
    margin-bottom: var(--nl-space-2);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .list li {
    display: grid;
    grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--nl-space-3);
    font-size: var(--nl-text-sm);
  }
  .row__label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row__bar {
    display: block;
    height: 6px;
    background: var(--nl-surface-2);
    border-radius: var(--nl-radius-pill);
    overflow: hidden;
  }
  .row__bar span {
    display: block;
    height: 100%;
    background: var(--nl-series-1);
    border-radius: var(--nl-radius-pill);
  }
  .row__count {
    color: var(--nl-ink-2);
    font-variant-numeric: tabular-nums;
  }
  .errors {
    margin-top: var(--nl-space-5);
  }
  .groups li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-1) var(--nl-space-3);
    padding: var(--nl-space-2) 0;
    border-top: 1px solid var(--nl-line);
  }
  .groups__title {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-xs);
    overflow-wrap: anywhere;
  }
  .groups__meta {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .none {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  @media (max-width: 700px) {
    .lists {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
