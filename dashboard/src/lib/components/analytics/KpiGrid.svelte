<script lang="ts">
  import type { Snippet } from "svelte";
  import { Shimmer } from "@juspay/svelte-ui-components";

  /** A responsive grid of KPI tiles; shimmers while the first answer is on its way. */
  type Props = { loading: boolean; count?: number; columns?: number; children: Snippet };
  let { loading, count = 4, columns = 4, children }: Props = $props();
</script>

<div class="kpis" style:--kpi-columns={columns} aria-busy={loading}>
  {#if loading}
    {#each Array.from({ length: count }, (_, i) => i) as i (i)}
      <div class="tile"><Shimmer /><Shimmer /></div>
    {/each}
  {:else}
    {@render children()}
  {/if}
</div>

<style>
  .kpis {
    display: grid;
    grid-template-columns: repeat(var(--kpi-columns), minmax(0, 1fr));
    gap: var(--nl-space-3);
  }
  .tile {
    display: grid;
    gap: var(--nl-space-3);
    align-content: start;
    min-height: 96px;
    padding: var(--nl-space-4) var(--nl-space-5);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    --shimmer-height: 14px;
    --shimmer-width: 55%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  @media (max-width: 1100px) {
    .kpis {
      grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    }
  }
  @media (max-width: 760px) {
    .kpis {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
</style>
