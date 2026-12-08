<script lang="ts">
  import type { DashboardAgent } from "@nl-types";
  import { onMount } from "svelte";
  import { Button, Input, Shimmer, Table, type TableRow } from "@juspay/svelte-ui-components";
  import { goto } from "$app/navigation";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import LoadMore from "$lib/components/common/LoadMore.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import { agents as agentsApi } from "$lib/api";
  import { catalog } from "$lib/state/catalog.svelte";
  import { PagedList } from "$lib/state/paged.svelte";
  import { formatRelative } from "$lib/utils/format";

  /** Saved agents a page at a time, most recently updated first; the search runs on the server. */
  let query = $state("");
  const list = new PagedList<DashboardAgent>((cursor) =>
    agentsApi.list({ cursor, q: query.trim() || undefined }),
  );
  const agents = $derived(list.items);
  const loading = $derived(list.loading || !list.loaded);
  const error = $derived(list.loaded ? null : list.error);
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  function search(next: string): void {
    query = next;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void list.reload(), 250);
  }

  async function load(): Promise<void> {
    await list.reload();
  }

  onMount(() => {
    void load();
    void catalog.load();
  });

  const rows = $derived<TableRow[]>(
    agents.map((a) => {
      const provider = catalog.byId(a.provider);
      return {
        id: a.id,
        name: a.name,
        model: `${provider?.name ?? a.provider} · ${a.model ?? provider?.defaultModel ?? "default"}`,
        tools: a.tools.length,
        mcp: a.mcpServers.length,
        runs: a.runs,
        updated: formatRelative(a.updatedAt) || "—",
        updatedAt: new Date(a.updatedAt).getTime() || 0,
      };
    }),
  );

  function open(originalIndex: number): void {
    const a = agents[originalIndex];
    if (a) void goto(`/agents/${encodeURIComponent(a.id)}`);
  }
</script>

<svelte:head>
  <title>Agents · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Agents"
    lead="A system prompt, a model, tools and MCP servers — saved as one runnable thing."
  >
    {#snippet actions()}
      <Button text="New agent" href="/agents/new" />
    {/snippet}
  </PageHeader>

  {#if error}
    <Notice tone="err" title="Couldn't load your agents."
      >{error}
      {#snippet action()}<Button
          text="Retry"
          variant="ghost"
          size="sm"
          onclick={() => void load()}
        />{/snippet}
    </Notice>
  {:else if loading}
    <Panel flush={true}>
      <ul class="skeleton" aria-busy="true" aria-label="Loading agents">
        {#each [0, 1, 2, 3] as i (i)}
          <li class="skeleton__row"><Shimmer /><Shimmer /><Shimmer /></li>
        {/each}
      </ul>
    </Panel>
  {:else if agents.length === 0 && !query.trim()}
    <Panel>
      <EmptyPanel
        icon="agents"
        title="No agents yet"
        body="Save a system prompt, a model and the tools it may call, then run it here or from the SDK and CLI."
      >
        {#snippet action()}
          <Button text="New agent" href="/agents/new" />
        {/snippet}
      </EmptyPanel>
    </Panel>
  {:else}
    {#snippet nameCell(row: TableRow)}
      <a class="name" href="/agents/{encodeURIComponent(String(row.id))}">{row.name}</a>
    {/snippet}
    <Panel
      title="Saved agents"
      hint="{agents.length}{list.hasMore ? '+' : ''} {query.trim()
        ? 'matching'
        : 'saved'} · click a row to edit and run"
      flush={true}
    >
      <div class="toolbar">
        <Input
          value={query}
          placeholder="Search by name or description"
          ariaLabel="Search agents"
          maxLength={200}
          oninput={(v: string) => search(v)}
        >
          {#snippet leftIcon()}<AppIcon name="search" size={16} />{/snippet}
        </Input>
      </div>
      {#if agents.length === 0}
        <EmptyPanel
          icon="search"
          title={`No agent matches “${query.trim()}”`}
          body="The search looks at names and descriptions."
        />
      {/if}
      <div class="table">
        <Table
          columns={[
            {
              id: "name",
              label: "Name",
              type: "custom",
              cell: nameCell,
              getSortValue: (row) => String(row.name ?? ""),
            },
            { id: "model", label: "Provider · model" },
            { id: "tools", label: "Tools", align: "right" },
            { id: "mcp", label: "MCP", align: "right" },
            { id: "runs", label: "Runs", align: "right" },
            { id: "updated", label: "Updated", getSortValue: (row) => Number(row.updatedAt ?? 0) },
          ]}
          {rows}
          caption="Saved agents"
          onrowclick={(_rowIndex: number, _rowData: unknown, originalIndex: number) =>
            open(originalIndex)}
        />
      </div>
      <LoadMore
        shown={agents.length}
        hasMore={list.hasMore}
        loading={list.loadingMore}
        error={list.moreError}
        noun="agents"
        onmore={() => void list.more()}
      />
    </Panel>
  {/if}
</div>

<style>
  .toolbar {
    padding: 0 var(--nl-space-5) var(--nl-space-3);
    max-width: 420px;
    --input-width: 100%;
    --input-container-width: 100%;
  }
  .table {
    --table-border: 0;
    --table-header-font-size: var(--nl-text-xs);
    --table-content-font-size: var(--nl-text-sm);
  }
  .table :global(tbody tr) {
    cursor: pointer;
  }
  /* Every cell is short (a name, a model id, a count, a relative time): one line each, and the panel scrolls sideways on a phone. */
  .table :global(th),
  .table :global(td) {
    white-space: nowrap;
  }
  .name {
    color: var(--nl-ink);
    font-weight: var(--nl-weight-medium);
  }
  .name:hover {
    color: var(--nl-accent);
  }
  .skeleton {
    list-style: none;
    display: grid;
    margin: 0;
    padding: var(--nl-space-2) 0;
    --shimmer-height: 14px;
    --shimmer-border-radius: var(--nl-radius-sm);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  .skeleton__row {
    display: grid;
    grid-template-columns: 2fr 3fr 1fr;
    gap: var(--nl-space-6);
    align-items: center;
    min-height: var(--nl-row-h);
    padding: 0 var(--nl-space-5);
  }
  .skeleton__row + .skeleton__row {
    border-top: 1px solid var(--nl-line);
  }
</style>
