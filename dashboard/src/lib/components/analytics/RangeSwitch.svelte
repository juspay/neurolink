<script lang="ts">
  import type { DashboardAnalyticsRange } from "@nl-types";
  import { ANALYTICS_RANGES } from "$lib/api/analytics";

  /** The window every analytics figure covers: a segmented control of 24 h / 7 d / 30 d. */
  type Props = {
    value: DashboardAnalyticsRange;
    onchange: (range: DashboardAnalyticsRange) => void;
  };
  let { value, onchange }: Props = $props();
</script>

<div class="range" role="radiogroup" aria-label="Range">
  {#each ANALYTICS_RANGES as option (option.id)}
    <button
      type="button"
      role="radio"
      aria-checked={value === option.id}
      class="range__option"
      class:range__option--on={value === option.id}
      onclick={() => onchange(option.id)}
    >
      {option.label}
    </button>
  {/each}
</div>

<style>
  .range {
    display: inline-flex;
    padding: var(--nl-space-1);
    gap: var(--nl-space-1);
    background: var(--nl-surface-2);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
  }
  .range__option {
    padding: var(--nl-space-1) var(--nl-space-3);
    border: 0;
    border-radius: var(--nl-radius-sm);
    background: transparent;
    color: var(--nl-ink-2);
    font: inherit;
    font-size: var(--nl-text-sm);
    cursor: pointer;
    white-space: nowrap;
  }
  .range__option:hover {
    color: var(--nl-ink);
  }
  .range__option--on {
    background: var(--nl-surface);
    color: var(--nl-ink);
    font-weight: var(--nl-weight-medium);
    box-shadow: var(--nl-shadow-1);
  }
  .range__option:focus-visible {
    outline: 2px solid var(--nl-focus-ring);
    outline-offset: 1px;
  }
</style>
