<script lang="ts">
  import type { Snippet } from "svelte";

  /** A surface with an optional header row. The one container the dashboard uses; never nested. */
  type Props = {
    title?: string;
    hint?: string;
    /** Right-aligned header content (a link, a button). */
    actions?: Snippet;
    children: Snippet;
    /** Remove the body padding when the content supplies its own (tables, lists). */
    flush?: boolean;
    classes?: string;
  };
  let { title, hint, actions, children, flush = false, classes }: Props = $props();
</script>

<section class="panel {classes ?? ''}">
  {#if title || actions}
    <header class="panel__head">
      {#if title}<h2 class="panel__title">{title}</h2>{/if}
      {#if hint}<span class="panel__hint">{hint}</span>{/if}
      {#if actions}<div class="panel__actions">{@render actions()}</div>{/if}
    </header>
  {/if}
  <div class="panel__body" class:panel__body--flush={flush}>
    {@render children()}
  </div>
</section>

<style>
  .panel {
    display: flex;
    flex-direction: column;
    min-width: 0;
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
  }
  .panel__head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--nl-space-1) var(--nl-space-3);
    padding: var(--nl-space-4) var(--nl-space-5) 0;
  }
  .panel__title {
    white-space: nowrap;
  }
  .panel__hint {
    flex: 1 1 auto;
    min-width: 0;
  }
  .panel__actions {
    white-space: nowrap;
  }
  .panel__title {
    font-size: var(--nl-text-md);
    font-weight: var(--nl-weight-semibold);
  }
  .panel__hint {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  .panel__actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-medium);
  }
  .panel__body {
    padding: var(--nl-space-4) var(--nl-space-5) var(--nl-space-5);
    min-width: 0;
  }
  .panel__body--flush {
    padding: 0;
  }
  .panel__head + .panel__body--flush {
    padding-top: var(--nl-space-3);
  }
</style>
