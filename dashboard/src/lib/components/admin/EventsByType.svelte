<script lang="ts">
  import type { DashboardAdminTotals } from "@nl-types";
  import { Shimmer } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import { formatCount } from "$lib/utils/format";

  /** App events of the last 7 days by `type`, most frequent first; error and failure types stand out. */
  type Props = { totals: DashboardAdminTotals | null; loading: boolean };
  let { totals, loading }: Props = $props();

  const rows = $derived(
    Object.entries(totals?.eventsByType ?? {})
      .map(([type, count]) => ({ type, count, bad: /error|fail/i.test(type) }))
      .sort((a, b) => b.count - a.count || (a.type < b.type ? -1 : 1)),
  );
  const hint = $derived.by(() => {
    if (!totals) return "last 7 days";
    const errors = totals.errors7d;
    return `last 7 days · ${errors === 0 ? "no errors" : `${formatCount(errors)} error${errors === 1 ? "" : "s"}`}`;
  });
</script>

<Panel title="Events by type" {hint} flush={true}>
  {#if loading && !totals}
    <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /></div>
  {:else if rows.length === 0}
    <EmptyPanel
      icon="info"
      title="No app events in the last 7 days"
      body="Apps that report events (Vaani sends one per dictation step) are counted here by type."
    />
  {:else}
    <ul class="events">
      {#each rows as row (row.type)}
        <li class="events__row" class:events__row--bad={row.bad}>
          <code class="events__type">{row.type}</code>
          <span class="events__count">{formatCount(row.count)}</span>
        </li>
      {/each}
    </ul>
  {/if}
</Panel>

<style>
  .events {
    list-style: none;
    padding: 0 0 var(--nl-space-2);
  }
  .events__row {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    min-height: var(--nl-row-h);
    padding: 0 var(--nl-space-5);
  }
  .events__row + .events__row {
    border-top: 1px solid var(--nl-line);
  }
  .events__type {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--nl-ink);
  }
  .events__row--bad .events__type {
    color: var(--nl-err-ink);
  }
  .events__count {
    margin-left: auto;
    color: var(--nl-ink-2);
    font-variant-numeric: tabular-nums;
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-4);
    padding: var(--nl-space-2) var(--nl-space-5) var(--nl-space-5);
    --shimmer-height: 14px;
    --shimmer-width: 100%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
</style>
