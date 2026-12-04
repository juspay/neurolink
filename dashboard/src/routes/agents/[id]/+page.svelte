<script lang="ts">
  import type { DashboardAgent } from "@nl-types";
  import { untrack } from "svelte";
  import { Button, Shimmer } from "@juspay/svelte-ui-components";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import AgentEditor from "$lib/components/agents/AgentEditor.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import { agents as agentsApi, ApiError, describeError } from "$lib/api";

  let agent = $state<DashboardAgent | null>(null);
  let loading = $state(true);
  let notFound = $state(false);
  let error = $state<string | null>(null);

  const id = $derived(page.params.id ?? "");

  async function load(agentId: string): Promise<void> {
    loading = true;
    notFound = false;
    error = null;
    agent = null;
    try {
      agent = await agentsApi.get(agentId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) notFound = true;
      else error = describeError(e);
    } finally {
      loading = false;
    }
  }

  // Re-fetch when the route's id changes (moving from one agent to another without leaving the surface).
  $effect(() => {
    const current = id;
    untrack(() => void load(current));
  });
</script>

<svelte:head>
  <title>{agent ? `${agent.name} · Agents` : "Agent"} · NeuroLink Dashboard</title>
</svelte:head>

{#if loading}
  <div class="nl-page" aria-busy="true">
    <div class="skeleton skeleton--header">
      <Shimmer />
      <Shimmer />
    </div>
    <div class="skeleton skeleton--body">
      <Panel>
        <div class="skeleton skeleton--form">
          {#each [0, 1, 2, 3, 4] as i (i)}<Shimmer />{/each}
        </div>
      </Panel>
      <Panel>
        <div class="skeleton skeleton--run"><Shimmer /></div>
      </Panel>
    </div>
    <span class="sr-only">Loading the agent</span>
  </div>
{:else if notFound}
  <div class="nl-page">
    <PageHeader title="Agent not found" />
    <Panel>
      <Notice tone="warn" title="No agent with id “{id}”.">
        It may have been deleted, or the link belongs to another account.
        {#snippet action()}<a href="/agents">All agents →</a>{/snippet}
      </Notice>
    </Panel>
  </div>
{:else if error}
  <div class="nl-page">
    <PageHeader title="Agent" />
    <Notice tone="err" title="Couldn't load this agent."
      >{error}
      {#snippet action()}<Button
          text="Retry"
          variant="ghost"
          size="sm"
          onclick={() => void load(id)}
        />{/snippet}
    </Notice>
  </div>
{:else if agent}
  {#key agent.id}
    <AgentEditor
      {agent}
      onsaved={(saved) => (agent = saved)}
      ondeleted={() => void goto("/agents")}
    />
  {/key}
{/if}

<style>
  .skeleton {
    display: grid;
    gap: var(--nl-space-3);
    --shimmer-border-radius: var(--nl-radius-sm);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  .skeleton--header {
    --shimmer-height: 22px;
    --shimmer-width: 240px;
  }
  .skeleton--body {
    grid-template-columns: minmax(0, 1fr) minmax(340px, 440px);
    align-items: start;
    gap: var(--nl-space-4);
  }
  .skeleton--form {
    --shimmer-height: 36px;
    --shimmer-width: 100%;
  }
  .skeleton--run {
    --shimmer-height: 420px;
    --shimmer-width: 100%;
  }
  @media (max-width: 1100px) {
    .skeleton--body {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
