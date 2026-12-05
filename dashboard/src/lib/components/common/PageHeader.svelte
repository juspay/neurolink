<script lang="ts">
  import type { Snippet } from "svelte";

  /** Every route starts with one: the title, one line of help in Explorer mode, and the primary actions. */
  type Props = { title: string; lead?: string; actions?: Snippet };
  let { title, lead, actions }: Props = $props();
</script>

<header class="page-header">
  <div class="page-header__text">
    <h1>{title}</h1>
    {#if lead}<p class="page-header__lead">{lead}</p>{/if}
  </div>
  {#if actions}<div class="page-header__actions">{@render actions()}</div>{/if}
</header>

<style>
  .page-header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: var(--nl-space-3) var(--nl-space-6);
  }
  .page-header__lead {
    margin-top: var(--nl-space-1);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-md);
  }
  :global([data-density="compact"]) .page-header__lead {
    display: none;
  }
  .page-header__actions {
    display: flex;
    gap: var(--nl-space-2);
    align-items: center;
  }
</style>
