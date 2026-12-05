<script lang="ts">
  import { onMount } from "svelte";
  import { Button, Shimmer } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import AddServerForm from "./AddServerForm.svelte";
  import McpServerRow from "./McpServerRow.svelte";
  import { describeError } from "$lib/api";
  import { mcp as mcpApi, type McpServer } from "$lib/api/tools";
  import { session } from "$lib/state/session.svelte";

  /**
   * The MCP servers this NeuroLink instance has registered, with the form that adds another. The servers
   * are shared by everyone on this server, so only an operator may add, reconnect or remove one.
   */
  const canManage = $derived(session.user?.operator === true);
  let servers = $state<McpServer[]>([]);
  let loading = $state(true);
  let error = $state<string | null>(null);
  /** The server's own note when the external server manager is off. */
  let note = $state<string | null>(null);
  let adding = $state(false);
  let added = $state<string | null>(null);

  async function load(): Promise<void> {
    error = null;
    try {
      const response = await mcpApi.servers();
      servers = response.servers;
      note = response.message ?? null;
    } catch (e) {
      error = describeError(e);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void load();
  });

  const connected = $derived(servers.filter((s) => s.status === "connected").length);
  const hint = $derived(
    servers.length
      ? `${connected} connected · ${servers.length - connected} not · ${servers.reduce((n, s) => n + s.toolCount, 0)} tools`
      : undefined,
  );

  async function onadded(name: string): Promise<void> {
    adding = false;
    added = name;
    await load();
  }
</script>

<Panel title="MCP servers" {hint} flush={true}>
  {#snippet actions()}
    {#if canManage}<Button
        text={adding ? "Close form" : "Add server"}
        variant="secondary"
        size="sm"
        ariaExpanded={adding}
        ariaControls="mcp-add"
        onclick={() => (adding = !adding)}
      >
        {#snippet icon()}<AppIcon name={adding ? "x" : "plus"} size={14} />{/snippet}
      </Button>{/if}
  {/snippet}

  {#if adding && canManage}
    <div class="add" id="mcp-add">
      <AddServerForm {onadded} oncancel={() => (adding = false)} />
    </div>
  {/if}

  {#if added}
    <div class="pad">
      <Notice tone="ok" title="Added."
        >{added} is registered; its tools are in the Tools tab now.</Notice
      >
    </div>
  {/if}

  {#if note}
    <div class="pad">
      <Notice tone="warn" title="MCP isn't available on this server.">{note}</Notice>
    </div>
  {/if}

  {#if error}
    <div class="pad">
      <Notice tone="err" title="Couldn't load the servers.">
        {error}
        {#snippet action()}<Button
            text="Retry"
            variant="ghost"
            size="sm"
            onclick={() => void load()}
          />{/snippet}
      </Notice>
    </div>
  {:else if loading}
    <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /></div>
  {:else if servers.length === 0}
    <EmptyPanel
      icon="server"
      title="No MCP servers yet"
      body={canManage
        ? "Add an HTTP, SSE or WebSocket server and every tool it exposes becomes available to chat and agents."
        : "An operator of this server can add MCP servers; their tools then become available to chat and agents."}
    >
      {#snippet action()}
        {#if !adding && canManage}<Button
            text="Add a server"
            size="sm"
            onclick={() => (adding = true)}
          />{/if}
      {/snippet}
    </EmptyPanel>
  {:else}
    <ul class="servers">
      {#each servers as server (server.serverId)}
        <McpServerRow {server} {canManage} onchanged={load} />
      {/each}
    </ul>
  {/if}
</Panel>

<style>
  .add {
    padding: var(--nl-space-2) var(--nl-space-5) var(--nl-space-5);
    border-bottom: 1px solid var(--nl-line);
    margin-bottom: var(--nl-space-3);
  }
  .pad {
    padding: 0 var(--nl-space-5) var(--nl-space-3);
  }
  .servers {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-4);
    padding: var(--nl-space-2) var(--nl-space-5) var(--nl-space-5);
    --shimmer-height: 14px;
    --shimmer-width: 100%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  @media (max-width: 640px) {
    .add,
    .pad,
    .skeleton {
      padding-inline: var(--nl-space-3);
    }
  }
</style>
