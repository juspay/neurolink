<script lang="ts">
  import type { Snippet } from "svelte";

  /** A short fixed table (engines, engine pairs, providers): scrolls inside its panel on a phone. */
  type Props = { caption: string; head: Snippet; children: Snippet };
  let { caption, head, children }: Props = $props();
</script>

<div class="scroll">
  <table>
    <caption class="sr-only">{caption}</caption>
    <thead>{@render head()}</thead>
    <tbody>{@render children()}</tbody>
  </table>
</div>

<style>
  .scroll {
    overflow-x: auto;
    max-width: 100%;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--nl-text-sm);
  }
  .scroll :global(th) {
    padding: var(--nl-space-2) var(--nl-space-3);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
    text-align: left;
    white-space: nowrap;
    border-bottom: 1px solid var(--nl-line);
  }
  .scroll :global(td) {
    padding: var(--nl-space-2) var(--nl-space-3);
    border-bottom: 1px solid var(--nl-line);
    white-space: nowrap;
  }
  .scroll :global(tr:last-child td) {
    border-bottom: 0;
  }
  .scroll :global(th:first-child),
  .scroll :global(td:first-child) {
    padding-left: var(--nl-space-5);
  }
  .scroll :global(th:last-child),
  .scroll :global(td:last-child) {
    padding-right: var(--nl-space-5);
  }
  .scroll :global(.num) {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
</style>
