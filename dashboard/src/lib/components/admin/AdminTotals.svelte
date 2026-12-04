<script lang="ts">
  import type { DashboardAdminTotals } from "@nl-types";
  import { Shimmer, StatCard } from "@juspay/svelte-ui-components";
  import { formatCount, formatUsd } from "$lib/utils/format";

  /** The server at a glance: people, activity, requests, cost, dictations and live app tokens. */
  type Props = { totals: DashboardAdminTotals | null; loading: boolean };
  let { totals, loading }: Props = $props();

  const tiles = $derived.by(() => {
    if (!totals) return [];
    return [
      {
        title: "Users",
        value: formatCount(totals.users),
        subtitle: totals.disabledUsers
          ? `${formatCount(totals.disabledUsers)} disabled`
          : "none disabled",
      },
      {
        title: "Active today",
        value: formatCount(totals.activeToday),
        subtitle: `${formatCount(totals.active7d)} in the last 7 days`,
      },
      {
        title: "Requests today",
        value: formatCount(totals.requests.today),
        subtitle: `${formatCount(totals.requests.last7d)} in the last 7 days`,
      },
      {
        title: "Cost today",
        value: formatUsd(totals.costUsd.today, true),
        subtitle: `${formatUsd(totals.costUsd.last7d, true)} in the last 7 days`,
      },
      {
        title: "Dictations today",
        value: formatCount(totals.dictations.today),
        subtitle: `${formatCount(totals.dictations.last7d)} in the last 7 days`,
      },
      {
        title: "App tokens",
        value: formatCount(totals.activeAppTokens),
        subtitle: "signed-in apps, not revoked",
      },
    ];
  });
</script>

<div class="stats" aria-busy={loading}>
  {#if !totals}
    {#each [0, 1, 2, 3, 4, 5] as i (i)}
      <div class="tile"><Shimmer /><Shimmer /></div>
    {/each}
  {:else}
    {#each tiles as tile (tile.title)}
      <StatCard title={tile.title} value={tile.value} subtitle={tile.subtitle} />
    {/each}
  {/if}
</div>

<style>
  .stats {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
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
  @media (max-width: 1300px) {
    .stats {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }
  @media (max-width: 720px) {
    .stats {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  @media (max-width: 420px) {
    .stats {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
