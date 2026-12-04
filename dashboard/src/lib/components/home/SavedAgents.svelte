<script lang="ts">
  import type { DashboardAgent } from "@nl-types";
  import { Button } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Panel from "$lib/components/common/Panel.svelte";

  type Props = { agents: DashboardAgent[]; loading: boolean; error: string | null };
  let { agents, loading, error }: Props = $props();

  function summary(a: DashboardAgent): string {
    const parts = [a.model ?? a.provider];
    if (a.tools.length) parts.push(`${a.tools.length} tool${a.tools.length === 1 ? "" : "s"}`);
    if (a.mcpServers.length) parts.push(`${a.mcpServers.length} MCP`);
    if (a.collections.length)
      parts.push(`${a.collections.length} collection${a.collections.length === 1 ? "" : "s"}`);
    return parts.join(" · ");
  }
</script>

<Panel title="Your agents" hint={agents.length ? "most recently updated" : undefined} flush={true}>
  {#snippet actions()}
    <a href="/agents">All agents →</a>
  {/snippet}

  {#if error}
    <p class="error">Couldn't load agents: {error}</p>
  {:else if !loading && agents.length === 0}
    <EmptyPanel
      icon="agents"
      title="No agents saved"
      body="An agent is a system prompt, a model and the tools it may call — saved, runnable, and exposable as a tool."
    >
      {#snippet action()}
        <Button text="New agent" variant="secondary" href="/agents/new" />
      {/snippet}
    </EmptyPanel>
  {:else}
    <ul class="list" aria-busy={loading}>
      {#each agents.slice(0, 5) as a (a.id)}
        <li>
          <a class="item" href="/agents/{a.id}">
            <span class="item__text">
              <span class="item__name">{a.name}</span>
              <span class="item__meta">{summary(a)}</span>
            </span>
            <span class="item__runs">{a.runs} run{a.runs === 1 ? "" : "s"}</span>
          </a>
        </li>
      {/each}
    </ul>
  {/if}
</Panel>

<style>
  .list {
    list-style: none;
    padding: 0 var(--nl-space-2) var(--nl-space-2);
  }
  .item {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    min-height: var(--nl-row-h);
    padding: var(--nl-space-2) var(--nl-space-3);
    border-radius: var(--nl-radius-md);
    color: inherit;
    text-decoration: none;
  }
  .item:hover {
    background: var(--nl-surface-2);
    text-decoration: none;
  }
  li + li .item {
    border-top: 1px solid var(--nl-line);
    border-radius: 0 0 var(--nl-radius-md) var(--nl-radius-md);
  }
  .item__text {
    display: grid;
    min-width: 0;
  }
  .item__name {
    font-weight: var(--nl-weight-medium);
  }
  .item__meta {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .item__runs {
    margin-left: auto;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .error {
    padding: var(--nl-space-4) var(--nl-space-5);
    color: var(--nl-err-ink);
    font-size: var(--nl-text-sm);
  }
</style>
