<script lang="ts">
  import type { TableSort } from "./sort.svelte";

  /**
   * A column header that sorts its table: a button inside the `th`, with the
   * direction shown and announced (`aria-sort`). Numbers start biggest first,
   * text A to Z.
   */
  type Props = {
    sort: TableSort;
    key: string;
    label: string;
    /** What the column counts, shown on hover. */
    title?: string;
    numeric?: boolean;
  };
  let { sort, key, label, title, numeric = false }: Props = $props();

  const active = $derived(sort.key === key);
  const ariaSort = $derived(active ? (sort.order === "asc" ? "ascending" : "descending") : "none");
</script>

<th class:num={numeric} aria-sort={ariaSort} {title}>
  <button
    type="button"
    class="sort"
    class:sort--active={active}
    onclick={() => sort.toggle(key, numeric ? "desc" : "asc")}
  >
    <span>{label}</span>
    <span class="sort__arrow" aria-hidden="true">
      {#if active}{sort.order === "asc" ? "▲" : "▼"}{:else}↕{/if}
    </span>
  </button>
</th>

<style>
  .sort {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
    white-space: nowrap;
  }
  .num .sort {
    flex-direction: row-reverse;
  }
  .sort:hover,
  .sort--active {
    color: var(--nl-ink);
  }
  .sort:focus-visible {
    outline: 2px solid var(--nl-accent);
    outline-offset: 2px;
    border-radius: var(--nl-radius-sm);
  }
  .sort__arrow {
    font-size: var(--nl-text-xs);
    opacity: 0.5;
  }
  .sort--active .sort__arrow {
    opacity: 1;
  }
</style>
