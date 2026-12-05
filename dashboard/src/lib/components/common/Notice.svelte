<script lang="ts">
  import type { Snippet } from "svelte";
  import AppIcon from "./AppIcon.svelte";

  /** An inline notice that names what is happening and why. Degradation is visible, never silent. */
  type Props = {
    tone?: "info" | "warn" | "err" | "ok";
    title?: string;
    children: Snippet;
    action?: Snippet;
  };
  let { tone = "info", title, children, action }: Props = $props();
  const icon = $derived(
    tone === "warn" || tone === "err" ? "alert" : tone === "ok" ? "check" : "info",
  );
</script>

<div class="notice notice--{tone}" role={tone === "err" ? "alert" : "status"}>
  <span class="notice__icon"><AppIcon name={icon} size={16} /></span>
  <p class="notice__text">
    {#if title}<strong>{title}</strong>{/if}
    {@render children()}
  </p>
  {#if action}<div class="notice__action">{@render action()}</div>{/if}
</div>

<style>
  .notice {
    display: flex;
    align-items: flex-start;
    gap: var(--nl-space-3);
    padding: var(--nl-space-3) var(--nl-space-4);
    border: 1px solid var(--line);
    border-radius: var(--nl-radius-md);
    background: var(--bg);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .notice--info {
    --bg: var(--nl-accent-soft);
    --line: var(--nl-accent-line);
    --icon: var(--nl-accent);
  }
  .notice--warn {
    --bg: var(--nl-warn-soft);
    --line: var(--nl-warn-line);
    --icon: var(--nl-warn);
  }
  .notice--err {
    --bg: var(--nl-err-soft);
    --line: var(--nl-err-soft);
    --icon: var(--nl-err);
  }
  .notice--ok {
    --bg: var(--nl-ok-soft);
    --line: var(--nl-ok-soft);
    --icon: var(--nl-ok);
  }
  .notice__icon {
    color: var(--icon);
    margin-top: 2px;
  }
  .notice__text {
    max-width: none;
    flex: 1;
  }
  .notice__text strong {
    color: var(--nl-ink);
    font-weight: var(--nl-weight-semibold);
    margin-right: var(--nl-space-1);
  }
  .notice__action {
    margin-left: auto;
    white-space: nowrap;
    font-weight: var(--nl-weight-medium);
  }
  @media (max-width: 640px) {
    .notice {
      flex-wrap: wrap;
    }
    .notice__text {
      flex-basis: calc(100% - var(--nl-space-3) - 16px);
    }
    .notice__action {
      margin-left: calc(16px + var(--nl-space-3));
    }
  }
</style>
