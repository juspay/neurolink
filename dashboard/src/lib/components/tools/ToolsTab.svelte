<script lang="ts">
  import { onMount } from "svelte";
  import {
    Button,
    Input,
    Shimmer,
    Table,
    type TableColumn,
    type TableRow,
  } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import ToolDetail from "./ToolDetail.svelte";
  import { describeError } from "$lib/api";
  import {
    tools as toolsApi,
    type ToolDetail as ToolDetailData,
    type ToolSummary,
  } from "$lib/api/tools";

  /**
   * Every tool the server's registry exposes — built-ins and every connected MCP server's — searchable, with a
   * detail panel beside the table (a drawer under 1100px) that runs the tool for real.
   */
  let all = $state<ToolDetailData[]>([]);
  let loading = $state(true);
  let error = $state<string | null>(null);

  let query = $state("");
  /** `null` while no search is active; otherwise the server's matches. */
  let hits = $state<ToolSummary[] | null>(null);
  let searching = $state(false);
  let searchError = $state<string | null>(null);

  let selected = $state<string | null>(null);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;

  async function load(): Promise<void> {
    loading = true;
    error = null;
    try {
      all = (await toolsApi.list()).tools;
    } catch (e) {
      error = describeError(e);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void load();
    return () => {
      clearTimeout(timer);
      controller?.abort();
    };
  });

  function onQuery(value: string): void {
    query = value;
    clearTimeout(timer);
    const q = value.trim();
    if (!q) {
      controller?.abort();
      hits = null;
      searching = false;
      searchError = null;
      return;
    }
    timer = setTimeout(() => void search(q), 250);
  }

  async function search(q: string): Promise<void> {
    controller?.abort();
    controller = new AbortController();
    searching = true;
    searchError = null;
    try {
      const response = await toolsApi.search(q, controller.signal);
      if (query.trim() === q) {
        hits = response.tools;
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        searchError = describeError(e);
      }
    } finally {
      if (query.trim() === q) {
        searching = false;
      }
    }
  }

  /** Search rows carry no schema; join them back to the full list so the parameter count and detail stay available. */
  const visible = $derived<Array<ToolDetailData | ToolSummary>>(
    hits === null ? all : hits.map((h) => all.find((t) => t.name === h.name) ?? h),
  );

  function paramCount(tool: ToolDetailData | ToolSummary): number | null {
    if ("inputSchema" in tool && tool.inputSchema?.properties) {
      return Object.keys(tool.inputSchema.properties).length;
    }
    return null;
  }

  const columns: TableColumn[] = [
    { id: "name", label: "Tool", type: "text", width: "28%" },
    { id: "description", label: "What it does", type: "text" },
    { id: "source", label: "Source", type: "text", width: "150px" },
    { id: "params", label: "Parameters", type: "text", align: "right", width: "110px" },
  ];

  const rows = $derived<TableRow[]>(
    visible.map((t) => {
      const n = paramCount(t);
      return {
        name: t.name,
        description: t.description ?? "",
        source: t.source === "built-in" ? "Built-in" : t.source,
        params: n === null ? "—" : n,
      };
    }),
  );

  const selectedTool = $derived(
    selected
      ? (all.find((t) => t.name === selected) ?? visible.find((t) => t.name === selected))
      : undefined,
  );

  const countLabel = $derived.by(() => {
    if (loading) {
      return "";
    }
    if (hits !== null) {
      return searching ? "searching…" : `${hits.length} of ${all.length} match`;
    }
    const servers = all
      .map((t) => t.source)
      .filter((s, i, arr) => s !== "built-in" && arr.indexOf(s) === i);
    return `${all.length} tools · ${all.filter((t) => t.source === "built-in").length} built-in · ${servers.length} MCP ${servers.length === 1 ? "server" : "servers"}`;
  });

  function open(index: number): void {
    const tool = visible[index];
    if (tool) {
      selected = tool.name;
    }
  }
  function close(): void {
    selected = null;
  }
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && selected !== null && close()} />

<div class="tools" class:tools--detail={selected !== null}>
  <Panel flush={true} classes="tools__list">
    <div class="toolbar">
      <div class="search">
        <Input
          value={query}
          placeholder="Search tools by name or description"
          ariaLabel="Search tools"
          maxLength={200}
          oninput={onQuery}
        >
          {#snippet leftIcon()}<AppIcon name="search" size={16} />{/snippet}
        </Input>
      </div>
      <span class="count" aria-live="polite">{countLabel}</span>
    </div>

    {#if error}
      <div class="pad">
        <Notice tone="err" title="Couldn't load the tools.">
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
      <div class="skeleton" aria-busy="true">
        <Shimmer /><Shimmer /><Shimmer /><Shimmer /><Shimmer />
      </div>
    {:else if searchError}
      <div class="pad">
        <Notice tone="err" title="Search failed.">{searchError}</Notice>
      </div>
    {:else if rows.length === 0}
      {#if hits !== null}
        <EmptyPanel
          icon="search"
          title={`Nothing matches “${query.trim()}”`}
          body="Search covers tool names and descriptions. Try a shorter word."
        />
      {:else}
        <EmptyPanel
          icon="tools"
          title="No tools registered"
          body="Built-in tools are off for this server and no MCP server is connected. Add one under MCP servers and its tools appear here."
        />
      {/if}
    {:else}
      <div class="table" aria-busy={searching}>
        <Table
          {columns}
          {rows}
          sortable={false}
          caption="Tools available to models"
          onrowclick={(_rowIndex: number, _rowData: unknown, originalIndex: number) =>
            open(originalIndex)}
        />
      </div>
    {/if}
  </Panel>

  <aside class="tools__aside" aria-label="Tool details" hidden={selected === null}>
    {#if selected}
      {#key selected}
        <ToolDetail name={selected} initial={selectedTool} onclose={close} />
      {/key}
    {/if}
  </aside>
  <button
    class="tools__backdrop"
    type="button"
    tabindex="-1"
    aria-label="Close tool details"
    onclick={close}
  ></button>
</div>

<style>
  .tools {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--nl-space-4);
    align-items: start;
  }
  .tools--detail {
    grid-template-columns: minmax(0, 1fr) minmax(340px, 420px);
  }
  .toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2) var(--nl-space-4);
    padding: var(--nl-space-4) var(--nl-space-5) var(--nl-space-3);
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
  }
  .search {
    flex: 1 1 280px;
    min-width: 0;
  }
  .count {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .pad {
    padding: 0 var(--nl-space-5) var(--nl-space-5);
  }
  .table {
    --table-border: 0;
    --table-border-radius: 0;
  }
  .table :global(tbody tr) {
    cursor: pointer;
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
  .tools__aside {
    position: sticky;
    top: calc(var(--nl-topbar-h) + var(--nl-space-4));
    max-height: calc(100dvh - var(--nl-topbar-h) - var(--nl-space-8));
    overflow-y: auto;
    padding: var(--nl-space-4) var(--nl-space-5) var(--nl-space-5);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
  }
  .tools__backdrop {
    display: none;
  }
  @media (max-width: 1100px) {
    .tools--detail {
      grid-template-columns: minmax(0, 1fr);
    }
    .tools__aside {
      position: fixed;
      inset: 0 0 0 auto;
      width: min(440px, 94vw);
      max-height: none;
      border-radius: 0;
      transform: translateX(100%);
      transition: transform var(--nl-dur) var(--nl-ease-out);
      z-index: var(--nl-z-sheet);
    }
    .tools--detail .tools__aside {
      transform: none;
      box-shadow: var(--nl-shadow-3);
    }
    .tools__backdrop {
      display: block;
      position: fixed;
      inset: 0;
      border: 0;
      padding: 0;
      background: var(--nl-overlay);
      opacity: 0;
      pointer-events: none;
      transition: opacity var(--nl-dur) var(--nl-ease-out);
      z-index: calc(var(--nl-z-sheet) - 1);
    }
    .tools--detail .tools__backdrop {
      opacity: 1;
      pointer-events: auto;
    }
  }
  @media (max-width: 640px) {
    .toolbar {
      padding: var(--nl-space-3) var(--nl-space-3) var(--nl-space-2);
    }
    .pad,
    .skeleton {
      padding-inline: var(--nl-space-3);
    }
    /* On a phone the table keeps a readable measure for the description and scrolls sideways inside the
       panel (the library's scroll shell), rather than squeezing every column to a word per line. */
    .table :global(table) {
      min-width: 640px;
    }
  }
</style>
