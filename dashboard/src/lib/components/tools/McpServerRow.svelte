<script lang="ts">
  import { Button, KeyValue, Modal, Shimmer } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { describeError } from "$lib/api";
  import { mcp as mcpApi, type McpServer, type McpServerTool } from "$lib/api/tools";
  import { preferences } from "$lib/state/preferences.svelte";
  import { formatRelative } from "$lib/utils/format";

  /**
   * One registered MCP server: status, tool count, Reconnect and Remove, and an expandable panel listing its
   * tools (fetched the first time it opens). The expander is a native disclosure button because the row's own
   * action buttons cannot live inside a trigger.
   */
  type Props = {
    server: McpServer;
    /** Reconnect and Remove are an operator's: the servers are shared by everyone on this server. */
    canManage: boolean;
    onchanged: () => Promise<void> | void;
  };
  let { server, canManage, onchanged }: Props = $props();

  let open = $state(false);
  let tools = $state<McpServerTool[] | null>(null);
  let toolsLoading = $state(false);
  let toolsError = $state<string | null>(null);

  let busy = $state<"reconnect" | "remove" | null>(null);
  let actionError = $state<string | null>(null);
  let actionNote = $state<string | null>(null);
  let confirmRemove = $state(false);

  const panelId = $derived(`mcp-${server.name.replace(/[^a-z0-9_-]/gi, "-")}`);
  const connected = $derived(server.status === "connected");

  type Pill = { tone: "ok" | "warn" | "err" | "live" | "neutral"; label: string; pulse?: boolean };
  const pill = $derived.by<Pill>(() => {
    switch (server.status) {
      case "connected":
        return { tone: "ok", label: "Connected" };
      case "connecting":
      case "initializing":
      case "restarting":
        return {
          tone: "live",
          label: server.status[0]?.toUpperCase() + server.status.slice(1),
          pulse: true,
        };
      case "failed":
        return { tone: "err", label: "Failed" };
      case "disconnected":
        return { tone: "err", label: "Disconnected" };
      default:
        return { tone: "neutral", label: server.status[0]?.toUpperCase() + server.status.slice(1) };
    }
  });

  async function toggle(): Promise<void> {
    open = !open;
    if (open && tools === null) {
      await loadTools();
    }
  }

  async function loadTools(): Promise<void> {
    toolsLoading = true;
    toolsError = null;
    try {
      tools = (await mcpApi.tools(server.name)).tools;
    } catch (e) {
      toolsError = describeError(e);
    } finally {
      toolsLoading = false;
    }
  }

  async function reconnect(): Promise<void> {
    busy = "reconnect";
    actionError = null;
    actionNote = null;
    try {
      const response = await mcpApi.reconnect(server.name);
      actionNote = response.message ?? null;
      tools = null;
      await onchanged();
      if (open) {
        await loadTools();
      }
    } catch (e) {
      actionError = describeError(e);
    } finally {
      busy = null;
    }
  }

  async function remove(): Promise<void> {
    busy = "remove";
    actionError = null;
    try {
      await mcpApi.remove(server.name);
      confirmRemove = false;
      await onchanged();
    } catch (e) {
      actionError = describeError(e);
      confirmRemove = false;
    } finally {
      busy = null;
    }
  }

  const facts = $derived([
    { label: "Status", value: server.status },
    { label: "Transport", value: server.transport ?? null },
    { label: "Tools", value: String(server.toolCount) },
    {
      label: "Last health check",
      value: server.lastHealthCheck ? formatRelative(server.lastHealthCheck) : null,
    },
  ]);
</script>

<li class="server" class:server--open={open}>
  <div class="server__row">
    <button
      class="server__toggle"
      type="button"
      aria-expanded={open}
      aria-controls={panelId}
      onclick={() => void toggle()}
    >
      <AppIcon name="chevronRight" size={16} classes="server__chev" />
      <span class="server__name">{server.name}</span>
      {#if server.transport}<span class="server__transport">{server.transport}</span>{/if}
    </button>
    <StatusPill tone={pill.tone} label={pill.label} pulse={pill.pulse} />
    <span class="server__count">{server.toolCount} {server.toolCount === 1 ? "tool" : "tools"}</span
    >
    {#if canManage}<div class="server__actions">
        <Button
          text="Reconnect"
          variant="secondary"
          size="sm"
          loading={busy === "reconnect"}
          disabled={busy !== null}
          onclick={() => void reconnect()}
        />
        <Button
          text="Remove"
          variant="ghost"
          size="sm"
          disabled={busy !== null}
          onclick={() => (confirmRemove = true)}
        />
      </div>{/if}
  </div>

  {#if server.error && !open}
    <p class="server__error" title={server.error}>{server.error}</p>
  {/if}
  {#if actionError}
    <div class="server__notice">
      <Notice tone="err" title="That didn't work.">{actionError}</Notice>
    </div>
  {/if}
  {#if actionNote}
    <div class="server__notice"><Notice tone="info">{actionNote}</Notice></div>
  {/if}

  {#if open}
    <div class="server__panel" id={panelId}>
      {#if server.error}
        <Notice tone="err" title="Last error.">{server.error}</Notice>
      {/if}
      <KeyValue items={facts} columns={4} size="sm" />

      <div class="tools">
        <span class="tools__title">Tools</span>
        {#if toolsLoading}
          <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /></div>
        {:else if toolsError}
          <Notice tone="err" title="Couldn't list its tools.">{toolsError}</Notice>
        {:else if !tools || tools.length === 0}
          <p class="muted">
            {connected
              ? "This server exposes no tools (it may serve resources or prompts only)."
              : "Tools appear once the server is connected."}
          </p>
        {:else}
          <ul class="tools__list">
            {#each tools as t (t.name)}
              <li class="tool">
                <code class="tool__name">{t.name}</code>
                {#if t.description}<span class="tool__desc">{t.description}</span>{/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      {#if preferences.developerMode}
        <RawJson label={`server ${server.name}`} value={server} />
      {/if}
    </div>
  {/if}

  {#if confirmRemove}
    <Modal
      header={{ text: `Remove ${server.name}?` }}
      role="alertdialog"
      ariaLabel={`Remove ${server.name}`}
      ondismiss={() => (confirmRemove = false)}
      onoverlayclick={() => (confirmRemove = false)}
    >
      {#snippet content()}
        <p class="modal__text">
          Its {server.toolCount}
          {server.toolCount === 1 ? "tool disappears" : "tools disappear"} from every chat and agent on
          this server. The server's own process or endpoint isn't touched, and you can add it again.
        </p>
      {/snippet}
      {#snippet footerSnippet()}
        <div class="modal__actions">
          <Button text="Cancel" variant="secondary" onclick={() => (confirmRemove = false)} />
          <Button
            text="Remove server"
            variant="destructive"
            loading={busy === "remove"}
            disabled={busy !== null}
            onclick={() => void remove()}
          />
        </div>
      {/snippet}
    </Modal>
  {/if}
</li>

<style>
  .server {
    list-style: none;
    border-top: 1px solid var(--nl-line);
  }
  .server__row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2) var(--nl-space-3);
    min-height: var(--nl-row-h);
    padding: var(--nl-space-2) var(--nl-space-3) var(--nl-space-2) var(--nl-space-2);
  }
  .server__toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-2);
    flex: 1 1 200px;
    min-width: 0;
    min-height: var(--nl-control-h-sm);
    padding: 0 var(--nl-space-2);
    border: 0;
    border-radius: var(--nl-radius-sm);
    background: transparent;
    color: var(--nl-ink);
    text-align: left;
  }
  .server__toggle:hover {
    background: var(--nl-surface-2);
  }
  .server__toggle :global(.server__chev) {
    color: var(--nl-ink-3);
    transition: transform var(--nl-dur-fast) var(--nl-ease-out);
  }
  .server--open .server__toggle :global(.server__chev) {
    transform: rotate(90deg);
  }
  .server__name {
    font-weight: var(--nl-weight-medium);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .server__transport {
    color: var(--nl-ink-3);
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-xs);
  }
  .server__count {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .server__actions {
    display: flex;
    gap: var(--nl-space-2);
    margin-left: auto;
  }
  .server__error {
    padding: 0 var(--nl-space-4) var(--nl-space-3)
      calc(var(--nl-space-4) + 16px + var(--nl-space-2));
    color: var(--nl-err-ink);
    font-size: var(--nl-text-xs);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .server__notice {
    padding: 0 var(--nl-space-4) var(--nl-space-3);
  }
  .server__panel {
    display: grid;
    gap: var(--nl-space-4);
    padding: var(--nl-space-2) var(--nl-space-4) var(--nl-space-5)
      calc(var(--nl-space-4) + 16px + var(--nl-space-2));
    --keyvalue-value-font-family: var(--nl-font-mono);
    --keyvalue-value-size: var(--nl-text-sm);
  }
  .tools {
    display: grid;
    gap: var(--nl-space-2);
  }
  .tools__title {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .tools__list {
    list-style: none;
    padding: 0;
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
  }
  .tool {
    display: grid;
    grid-template-columns: minmax(140px, 220px) minmax(0, 1fr);
    gap: var(--nl-space-1) var(--nl-space-4);
    padding: var(--nl-space-2) var(--nl-space-3);
    font-size: var(--nl-text-sm);
  }
  .tool + .tool {
    border-top: 1px solid var(--nl-line);
  }
  .tool__name {
    overflow-wrap: anywhere;
  }
  .tool__desc {
    color: var(--nl-ink-2);
  }
  .muted {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-3);
    --shimmer-height: 12px;
    --shimmer-width: 70%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  .modal__text {
    padding: var(--nl-space-2) var(--nl-space-5) var(--nl-space-4);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .modal__actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--nl-space-2);
    padding: var(--nl-space-3) var(--nl-space-5) var(--nl-space-5);
  }
  @media (max-width: 640px) {
    .server__actions {
      flex-basis: 100%;
      margin-left: 0;
      padding-left: var(--nl-space-2);
    }
    .server__panel,
    .server__error {
      padding-left: var(--nl-space-3);
    }
    .tool {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
