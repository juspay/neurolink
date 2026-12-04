<script lang="ts" generics="T">
  import type { Snippet } from "svelte";
  import { Shimmer } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import LoadMore from "$lib/components/common/LoadMore.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import type { PagedList } from "$lib/state/paged.svelte";

  /**
   * The analytics tables' shell: a header row, the rows of a `PagedList`, "Load more" while the server
   * has more, and the loading / empty / error states. It scrolls sideways inside its panel on a phone,
   * so the page itself never does.
   */
  type Props = {
    list: PagedList<T>;
    caption: string;
    head: Snippet;
    row: Snippet<[T, number]>;
    noun: string;
    emptyTitle: string;
    emptyBody?: string;
  };
  let { list, caption, head, row, noun, emptyTitle, emptyBody }: Props = $props();
</script>

{#if list.error && !list.loaded}
  <div class="pad"><Notice tone="err" title="Couldn't load this table.">{list.error}</Notice></div>
{:else if !list.loaded}
  <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /></div>
{:else if list.items.length === 0}
  <EmptyPanel icon="usage" title={emptyTitle} body={emptyBody} />
{:else}
  <div class="scroll" aria-busy={list.loading}>
    <table>
      <caption class="sr-only">{caption}</caption>
      <thead>{@render head()}</thead>
      <tbody>
        {#each list.items as item, index (index)}
          {@render row(item, index)}
        {/each}
      </tbody>
    </table>
  </div>
  <LoadMore
    shown={list.items.length}
    hasMore={list.hasMore}
    loading={list.loadingMore}
    error={list.moreError}
    {noun}
    onmore={() => void list.more()}
  />
{/if}

<style>
  .pad {
    padding: 0 var(--nl-space-5) var(--nl-space-4);
  }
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
    vertical-align: top;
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
  .scroll :global(.sub) {
    display: block;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-3);
    padding: var(--nl-space-3) var(--nl-space-5);
    --shimmer-height: 14px;
    --shimmer-border-radius: var(--nl-radius-sm);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
</style>
