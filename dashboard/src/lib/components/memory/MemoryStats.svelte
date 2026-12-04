<script lang="ts">
  import { Shimmer, StatCard } from "@juspay/svelte-ui-components";
  import { storeLabel, type MemoryStatsResponse } from "$lib/api/memory";
  import { formatCount } from "$lib/utils/format";

  /**
   * Memory at a glance. `GET /api/memory/stats` is admin-only under per-user auth, so when it is refused the
   * tiles fall back to what the person's own session list shows — and the caller says so in a Notice.
   */
  type Props = {
    stats: MemoryStatsResponse | null;
    loading: boolean;
    /** Counted from the signed-in person's own listing; used when the stats route is unavailable. */
    ownSessions: number;
    ownMessages: number;
    /** `GET /api/memory/health` type, so the store is named even without stats. */
    storeType?: string;
  };
  let { stats, loading, ownSessions, ownMessages, storeType }: Props = $props();

  const fromServer = $derived(stats !== null && typeof stats.stats.totalSessions === "number");
  const sessions = $derived(fromServer ? (stats?.stats.totalSessions ?? 0) : ownSessions);
  const turns = $derived(fromServer ? (stats?.stats.totalTurns ?? 0) : ownMessages);
  const store = $derived(storeLabel(stats?.type ?? storeType));
</script>

<div class="stats" aria-busy={loading}>
  {#if loading}
    <div class="tile"><Shimmer /><Shimmer /></div>
    <div class="tile"><Shimmer /><Shimmer /></div>
    <div class="tile"><Shimmer /><Shimmer /></div>
  {:else}
    <StatCard
      title="Sessions"
      value={formatCount(sessions)}
      subtitle={fromServer ? "across every user" : "yours"}
    />
    <StatCard
      title={fromServer ? "Turns" : "Messages"}
      value={formatCount(turns)}
      subtitle={fromServer ? "user and assistant messages" : "in your sessions"}
    />
    <StatCard
      title="Store"
      value={store}
      subtitle={store === "none" ? "conversation memory is off" : "conversation memory"}
    />
  {/if}
</div>

<style>
  .stats {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--nl-space-4);
    --statcard-value-font-size: var(--nl-text-2xl);
    --statcard-value-font-weight: var(--nl-weight-semibold);
    --statcard-padding: var(--nl-space-4) var(--nl-space-5);
  }
  .tile {
    display: grid;
    gap: var(--nl-space-3);
    align-content: start;
    min-height: 88px;
    padding: var(--nl-space-4) var(--nl-space-5);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
    --shimmer-height: 14px;
    --shimmer-width: 50%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  @media (max-width: 640px) {
    .stats {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
