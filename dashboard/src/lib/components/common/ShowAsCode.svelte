<script lang="ts">
  import { Snippet as CodeSnippet, Tabs } from "@juspay/svelte-ui-components";
  import AppIcon from "./AppIcon.svelte";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * "Show as code": the SDK call and the CLI command equivalent to what the surface just did.
   * The dashboard doubles as a teaching surface for the package; every action can show this.
   */
  type Props = { sdk: string; cli?: string; label?: string };
  let { sdk, cli, label = "Show as code" }: Props = $props();

  // Developer mode opens it everywhere; a click on this one overrides that until the page reloads.
  let toggled = $state<boolean | null>(null);
  const open = $derived(toggled ?? preferences.developerMode);
  let tab = $state(0);
  const tabs = $derived(cli ? ["SDK", "CLI"] : ["SDK"]);
  const text = $derived(tab === 1 && cli ? cli : sdk);
</script>

<div class="show-code" class:show-code--open={open}>
  <button
    class="show-code__toggle"
    type="button"
    aria-expanded={open}
    onclick={() => (toggled = !open)}
  >
    <AppIcon name="code" size={14} />
    <span>{label}</span>
    <AppIcon name="chevronDown" size={14} classes="show-code__chev" />
  </button>
  {#if open}
    <div class="show-code__body">
      {#if cli}
        <Tabs
          items={tabs}
          activeIndex={tab}
          onchange={(i: number) => (tab = i)}
          ariaLabel="Code form"
        />
      {/if}
      <CodeSnippet {text} prompt={tab === 1 ? "$" : ""} multiline={true} />
    </div>
  {/if}
</div>

<style>
  /* The wrapper contributes no box: toggle and body lay out in the parent's grid/flex (body spans full width). */
  .show-code {
    display: contents;
  }
  .show-code__toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    height: var(--nl-control-h-sm);
    padding: 0 var(--nl-space-2);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
    white-space: nowrap;
    transition: background-color var(--nl-dur-fast) var(--nl-ease-out);
  }
  .show-code__toggle:hover {
    background: var(--nl-surface-2);
    color: var(--nl-ink);
  }
  .show-code__toggle :global(.show-code__chev) {
    transition: transform var(--nl-dur-fast) var(--nl-ease-out);
  }
  .show-code--open .show-code__toggle :global(.show-code__chev) {
    transform: rotate(180deg);
  }
  .show-code__body {
    display: grid;
    gap: var(--nl-space-2);
    grid-column: 1 / -1;
    flex: 1 1 100%;
    margin-top: var(--nl-space-1);
    --snippet-font-family: var(--nl-font-mono);
    --snippet-font-size: var(--nl-text-xs);
    --snippet-background: var(--nl-surface-2);
    --snippet-color: var(--nl-ink);
    --snippet-border-radius: var(--nl-radius-md);
  }
</style>
