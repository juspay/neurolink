<script lang="ts">
  import { untrack } from "svelte";
  import { Tabs } from "@juspay/svelte-ui-components";
  import { page } from "$app/state";
  import { replaceState } from "$app/navigation";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import McpTab from "$lib/components/tools/McpTab.svelte";
  import ToolsTab from "$lib/components/tools/ToolsTab.svelte";

  const TABS = ["Tools", "MCP servers"];
  const fromHash = (hash: string): number => (hash === "#mcp" ? 1 : 0);

  // `/tools#mcp` opens the servers tab, so Home and Agents can link straight to it. Read at init so the
  // tab bar mounts on the right item (no indicator slide after mount); the effect follows a later
  // hash-only navigation to the same route.
  let tab = $state(fromHash(page.url.hash));
  $effect(() => {
    const next = fromHash(page.url.hash);
    untrack(() => {
      if (next !== tab) {
        tab = next;
      }
    });
  });

  function change(index: number): void {
    tab = index;
    replaceState(index === 1 ? "#mcp" : "#tools", {});
  }
</script>

<svelte:head>
  <title>Tools & MCP · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Tools & MCP"
    lead="Everything a model can call on this server: built-in tools and the MCP servers that add more. Run any of them here, for real."
  />

  <div class="tabs">
    <Tabs items={TABS} activeIndex={tab} onchange={change} ariaLabel="Tools and MCP servers" />
  </div>

  {#if tab === 0}
    <ToolsTab />
  {:else}
    <McpTab />
  {/if}
</div>

<style>
  .tabs {
    margin-top: calc(-1 * var(--nl-space-2));
  }
</style>
