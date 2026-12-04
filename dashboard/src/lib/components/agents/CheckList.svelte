<script lang="ts">
  import { Checkbox, Shimmer } from "@juspay/svelte-ui-components";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { toggle, type CheckItem } from "./agentDraft";

  /**
   * A titled list of checkboxes backed by a remote list. While it loads it shimmers; if it fails, it says so
   * and keeps the saved selections visible, so nothing is dropped silently.
   */
  type Props = {
    title: string;
    lead?: string;
    items: CheckItem[];
    selected: string[];
    loading: boolean;
    error: string | null;
    emptyText: string;
    disabled?: boolean;
    onchange: (next: string[]) => void;
  };
  let {
    title,
    lead,
    items,
    selected,
    loading,
    error,
    emptyText,
    disabled = false,
    onchange,
  }: Props = $props();
</script>

<fieldset class="list" {disabled}>
  <legend class="list__title">
    <span>{title}</span>
    <span class="list__count">{selected.length} selected</span>
  </legend>
  {#if lead}<p class="list__lead">{lead}</p>{/if}

  {#if error}
    <p class="list__note list__note--err">
      Couldn't load this list ({error}). What the agent already has is kept.
    </p>
  {/if}

  {#if loading}
    <ul class="list__items" aria-busy="true">
      {#each [0, 1, 2] as i (i)}
        <li class="list__item list__item--skeleton"><Shimmer /></li>
      {/each}
    </ul>
  {:else if items.length === 0}
    <p class="list__note">{emptyText}</p>
  {:else}
    <ul class="list__items">
      {#each items as item (item.id)}
        <li class="list__item" class:list__item--missing={item.missing}>
          <Checkbox
            text={item.label}
            checked={selected.includes(item.id)}
            {disabled}
            onclick={(on: boolean) => onchange(toggle(selected, item.id, on))}
          />
          {#if item.status}<StatusPill tone={item.status.tone} label={item.status.label} />{/if}
          {#if item.hint}<span class="list__hint">{item.hint}</span>{/if}
        </li>
      {/each}
    </ul>
  {/if}
</fieldset>

<style>
  .list {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
    /* Checkbox family bridged to tokens. */
    --checkbox-size: 16px;
    --checkbox-border: 1px solid var(--nl-line-strong);
    --checkbox-border-radius: var(--nl-radius-xs);
    --checkbox-background: var(--nl-surface);
    --checkbox-checked-background: var(--nl-accent);
    --checkbox-checked-border: 1px solid var(--nl-accent);
    --checkbox-checkmark-color: var(--nl-accent-ink);
    --checkbox-hover-border-color: var(--nl-ink-3);
    --checkbox-focus-ring: 0 0 0 2px var(--nl-surface), 0 0 0 4px var(--nl-focus-ring);
    --checkbox-label-color: var(--nl-ink);
    --checkbox-label-font-size: var(--nl-text-sm);
    --checkbox-label-font-weight: var(--nl-weight-medium);
    --checkbox-container-gap: var(--nl-space-2);
    --shimmer-height: 18px;
    --shimmer-width: 60%;
    --shimmer-border-radius: var(--nl-radius-sm);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  .list__title {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: var(--nl-space-2);
    width: 100%;
    padding: 0;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .list__count {
    color: var(--nl-ink-3);
    font-weight: var(--nl-weight-regular);
    font-variant-numeric: tabular-nums;
  }
  .list__lead {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  :global([data-density="compact"]) .list__lead {
    display: none;
  }
  .list__items {
    /* Block, not grid: a grid with a max-height squeezes its auto rows to their min-height once it overflows. */
    list-style: none;
    display: block;
    margin: 0;
    padding: 0;
    max-height: 288px;
    overflow-y: auto;
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface);
  }
  /* A grid, not a wrapping flex row: Chrome sizes a wrapped flex container inside a grid row as if it were one line. */
  .list__item {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--nl-space-1) var(--nl-space-2);
    min-height: var(--nl-row-h);
    padding: var(--nl-space-2) var(--nl-space-3);
  }
  .list__item + .list__item {
    border-top: 1px solid var(--nl-line);
  }
  .list__item--missing {
    background: var(--nl-warn-soft);
  }
  .list__hint {
    grid-column: 1 / -1;
    padding-left: calc(var(--checkbox-size) + var(--checkbox-container-gap));
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    line-height: var(--nl-leading-snug);
  }
  .list__note {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  .list__note--err {
    color: var(--nl-err-ink);
  }
</style>
