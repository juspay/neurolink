<script lang="ts">
  import { Button } from "@juspay/svelte-ui-components";
  import Notice from "./Notice.svelte";

  /**
   * The one "Load more" control under every paginated list: how many are shown, a button while the
   * server has more, and the reason when a further page failed. Renders nothing for a list that fit
   * on one page.
   */
  type Props = {
    shown: number;
    hasMore: boolean;
    loading: boolean;
    error?: string | null;
    /** Plural noun for the count line, e.g. "users". */
    noun?: string;
    onmore: () => void;
  };
  let { shown, hasMore, loading, error = null, noun = "items", onmore }: Props = $props();
</script>

{#if hasMore || error}
  <div class="more">
    {#if error}
      <Notice tone="err" title="Couldn't load more.">
        {error}
      </Notice>
    {/if}
    <span class="more__count">{shown} {noun} shown</span>
    {#if hasMore}
      <Button
        text={loading ? "Loading…" : "Load more"}
        variant="secondary"
        size="sm"
        {loading}
        disabled={loading}
        onclick={onmore}
      />
    {/if}
  </div>
{/if}

<style>
  .more {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: var(--nl-space-3);
    padding: var(--nl-space-3) var(--nl-space-4);
  }
  .more :global(.notice) {
    flex-basis: 100%;
  }
  .more__count {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
</style>
