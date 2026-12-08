<script lang="ts">
  import type { Snippet } from "svelte";

  /** The chart library's chrome bridged to tokens, once for every analytics chart. */
  type Props = { children: Snippet; busy?: boolean };
  let { children, busy = false }: Props = $props();
</script>

<div class="chart" aria-busy={busy}>
  {@render children()}
</div>

<style>
  .chart {
    min-width: 0;
    --chart-background: transparent;
    --chart-font-family: var(--nl-font-sans);
    --chart-axis-color: var(--nl-line-strong);
    --chart-axis-stroke-width: 1;
    --chart-axis-label-color: var(--nl-ink-3);
    --chart-axis-font-size: var(--nl-text-xs);
    --chart-axis-label-font-size: var(--nl-text-xs);
    --chart-gridline-color: var(--nl-line);
    --chart-gridline-opacity: 1;
    --chart-tooltip-background: var(--nl-ink);
    --chart-tooltip-color: var(--nl-ink-inverse);
    --chart-tooltip-font-size: var(--nl-text-xs);
    --chart-tooltip-border-radius: var(--nl-radius-sm);
    --chart-tooltip-shadow: var(--nl-shadow-2);
    --chart-tooltip-z-index: var(--nl-z-dropdown);
    --chart-legend-color: var(--nl-ink-2);
    --chart-legend-font-size: var(--nl-text-xs);
    --chart-empty-color: var(--nl-ink-3);
    --chart-transition-duration: var(--nl-dur);
    --linechart-hover-line-color: var(--nl-line-strong);
    --linechart-highlight-ring-color: var(--nl-surface);
    --linechart-value-color: var(--nl-ink-2);
    --chart-dot-stroke: var(--nl-surface);
    --barchart-value-color: var(--nl-ink-2);
    --barchart-value-font-size: var(--nl-text-xs);
  }
  .chart :global(.tip) {
    display: inline-flex;
    gap: var(--nl-space-1);
    white-space: nowrap;
  }
</style>
