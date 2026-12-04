<script lang="ts">
  import type { DashboardServerSettingAuditEntry } from "@nl-types";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import LoadMore from "$lib/components/common/LoadMore.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { formatDateTime, formatRelative } from "$lib/utils/format";

  /** The append-only change log: who changed which setting, when, from what to what; newest first. */
  type Props = {
    items: DashboardServerSettingAuditEntry[];
    loading: boolean;
    error: string | null;
    hasMore: boolean;
    loadingMore: boolean;
    moreError: string | null;
    labelOf: (key: string) => string;
    onmore: () => void;
  };
  let { items, loading, error, hasMore, loadingMore, moreError, labelOf, onmore }: Props = $props();

  const shorten = (value: string | null): string =>
    value === null || value === "" ? "unset" : value.length > 60 ? `${value.slice(0, 57)}…` : value;
</script>

<Panel title="Activity" hint="every change, newest first">
  {#if error}
    <Notice tone="err" title="Couldn't load the activity.">{error}</Notice>
  {:else if loading && items.length === 0}
    <StatusPill tone="live" pulse={true} label="Loading…" />
  {:else if items.length === 0}
    <EmptyPanel
      icon="server"
      title="No changes yet"
      body="Every change an operator makes here is listed, with who made it and when."
    />
  {:else}
    <ol class="log">
      {#each items as item (item.id)}
        <li class="log__item">
          <div class="log__what">
            {#if item.action === "restart"}
              <strong>Restarted the server</strong>
            {:else}
              <strong>{labelOf(item.key)}</strong>
              {#if item.action === "reset"}<StatusPill tone="neutral" label="Reset" />{/if}
              <span class="log__change">
                <span class="log__old">{shorten(item.oldValue)}</span>
                <span aria-hidden="true">→</span>
                <span class="log__new">{shorten(item.newValue)}</span>
              </span>
            {/if}
          </div>
          <div class="log__who">
            {item.by} ·
            <time datetime={item.at} title={formatDateTime(item.at)}>{formatRelative(item.at)}</time
            >
          </div>
        </li>
      {/each}
    </ol>
    <LoadMore
      shown={items.length}
      {hasMore}
      loading={loadingMore}
      error={moreError}
      noun="changes"
      {onmore}
    />
  {/if}
</Panel>

<style>
  .log {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
  }
  .log__item {
    display: grid;
    gap: var(--nl-space-1);
    padding: var(--nl-space-3) 0;
    border-top: 1px solid var(--nl-line);
    min-width: 0;
  }
  .log__item:first-child {
    border-top: 0;
    padding-top: 0;
  }
  .log__what {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
    font-size: var(--nl-text-sm);
  }
  .log__what strong {
    font-weight: var(--nl-weight-semibold);
  }
  .log__change {
    display: inline-flex;
    flex-wrap: wrap;
    gap: var(--nl-space-1);
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-2xs);
    color: var(--nl-ink-2);
    overflow-wrap: anywhere;
    min-width: 0;
  }
  .log__old {
    color: var(--nl-ink-3);
    text-decoration: line-through;
  }
  .log__new {
    color: var(--nl-ink);
  }
  .log__who {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
</style>
