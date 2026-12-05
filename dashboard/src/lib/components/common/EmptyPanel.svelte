<script lang="ts">
  import type { Snippet } from "svelte";
  import AppIcon from "./AppIcon.svelte";
  import type { IconName } from "$lib/icons";

  /** An empty state that says what belongs here and offers the first step. */
  type Props = { icon?: IconName; title: string; body?: string; action?: Snippet };
  let { icon = "spark", title, body, action }: Props = $props();
</script>

<div class="empty">
  <span class="empty__icon"><AppIcon name={icon} size={22} /></span>
  <h3 class="empty__title">{title}</h3>
  {#if body}<p class="empty__body">{body}</p>{/if}
  {#if action}<div class="empty__action">{@render action()}</div>{/if}
</div>

<style>
  .empty {
    display: grid;
    justify-items: center;
    text-align: center;
    gap: var(--nl-space-2);
    padding: var(--nl-space-10) var(--nl-space-6);
  }
  .empty__icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface-2);
    color: var(--nl-ink-2);
    margin-bottom: var(--nl-space-1);
  }
  .empty__title {
    font-size: var(--nl-text-md);
  }
  .empty__body {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    max-width: 44ch;
  }
  .empty__action {
    margin-top: var(--nl-space-2);
  }
</style>
