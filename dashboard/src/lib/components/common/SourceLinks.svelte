<script lang="ts">
  import type { DashboardAnalyticsLink } from "@nl-types";
  import { Button } from "@juspay/svelte-ui-components";
  import AppIcon from "./AppIcon.svelte";

  /**
   * "Open in OpenObserve" / "Open in Langfuse": where the raw records behind a figure live. Every link
   * opens in a new tab; the targets are operator tools, so only operators are ever handed these links.
   * `compact` renders small inline links for table rows and panel headers; otherwise buttons.
   */
  type Props = { links: readonly DashboardAnalyticsLink[]; size?: "sm" | "md"; compact?: boolean };
  let { links, size = "sm", compact = false }: Props = $props();

  /** In a row, the target is enough: "Requests in OpenObserve" → "OpenObserve" when the column says what. */
  function short(link: DashboardAnalyticsLink): string {
    return link.target === "langfuse" ? "Langfuse" : "OpenObserve";
  }
</script>

{#if links.length > 0}
  {#if compact}
    <span class="inline">
      {#each links as link (link.href + link.label)}
        <a
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          title={link.label}
          aria-label={`${link.label} (opens in a new tab)`}
          >{links.length > 1 ? short(link) : link.label}<AppIcon name="external" size={12} /></a
        >
      {/each}
    </span>
  {:else}
    <div class="links">
      {#each links as link (link.href + link.label)}
        <Button
          text={link.label}
          variant="secondary"
          {size}
          href={link.href}
          target="_blank"
          rel="noopener noreferrer"
          ariaLabel={`${link.label} (opens in a new tab)`}
        >
          {#snippet icon()}<AppIcon name="external" size={14} />{/snippet}
        </Button>
      {/each}
    </div>
  {/if}
{/if}

<style>
  .links {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
  }
  .inline {
    display: inline-flex;
    flex-wrap: wrap;
    gap: var(--nl-space-1) var(--nl-space-3);
  }
  .inline a {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    white-space: nowrap;
  }
  .inline a:hover {
    color: var(--nl-accent);
  }
</style>
