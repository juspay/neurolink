<script lang="ts">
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
  import { sessionIdOf, type MemorySessionSummary } from "$lib/api/memory";
  import { formatRelative } from "$lib/utils/format";

  /** The person's sessions, newest first, filtered as they type; a row opens the transcript. */
  type Props = {
    sessions: MemorySessionSummary[];
    loading: boolean;
    error: string | null;
    /** The server's note when its memory manager cannot list sessions per user. */
    note?: string | null;
    onopen: (id: string) => void;
    onretry: () => void;
  };
  let { sessions, loading, error, note = null, onopen, onretry }: Props = $props();

  let query = $state("");

  function metaString(session: MemorySessionSummary, key: string): string {
    const value = session.metadata?.[key];
    return typeof value === "string" ? value : "";
  }

  const sorted = $derived(
    [...sessions].sort((a, b) =>
      (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""),
    ),
  );

  const visible = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return sorted;
    }
    return sorted.filter(
      (s) => (s.title ?? "").toLowerCase().includes(q) || sessionIdOf(s).toLowerCase().includes(q),
    );
  });

  const rows = $derived<TableRow[]>(
    visible.map((s) => {
      const id = sessionIdOf(s);
      const provider = [metaString(s, "provider"), metaString(s, "model")]
        .filter(Boolean)
        .join(" · ");
      return {
        session: { text1: s.title || id, text2: s.title ? id : "" },
        provider,
        messages: s.messageCount ?? s.messages?.length ?? "—",
        updated: formatRelative(s.updatedAt ?? s.createdAt) || "—",
      };
    }),
  );
  const showProvider = $derived(rows.some((r) => r.provider !== ""));

  const columns = $derived<TableColumn[]>([
    { id: "session", label: "Session", type: "two-line-text" },
    ...(showProvider
      ? [{ id: "provider", label: "Provider · model", type: "text" as const, width: "200px" }]
      : []),
    { id: "messages", label: "Messages", type: "text", align: "right", width: "110px" },
    { id: "updated", label: "Updated", type: "text", width: "140px" },
  ]);

  function open(index: number): void {
    const s = visible[index];
    if (s) {
      onopen(sessionIdOf(s));
    }
  }
</script>

<Panel title="Sessions" hint={loading ? undefined : `${sessions.length} kept for you`} flush={true}>
  <div class="toolbar">
    <div class="search">
      <Input
        value={query}
        placeholder="Filter by title or session id"
        ariaLabel="Filter sessions"
        maxLength={200}
        oninput={(v: string) => (query = v)}
      >
        {#snippet leftIcon()}<AppIcon name="search" size={16} />{/snippet}
      </Input>
    </div>
    {#if query.trim()}
      <span class="count" aria-live="polite">{visible.length} of {sessions.length}</span>
    {/if}
  </div>

  {#if error}
    <div class="pad">
      <Notice tone="err" title="Couldn't load your sessions.">
        {error}
        {#snippet action()}<Button
            text="Retry"
            variant="ghost"
            size="sm"
            onclick={onretry}
          />{/snippet}
      </Notice>
    </div>
  {:else if loading}
    <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /><Shimmer /></div>
  {:else if rows.length === 0}
    {#if query.trim()}
      <EmptyPanel
        icon="search"
        title={`Nothing matches “${query.trim()}”`}
        body="The filter looks at titles and session ids."
      />
    {:else if note}
      <EmptyPanel icon="memory" title="This server can't list your sessions" body={note} />
    {:else}
      <EmptyPanel
        icon="chat"
        title="No sessions yet"
        body="Send a message in Chat; the conversation is kept here under its session id."
      >
        {#snippet action()}<Button
            text="Open Chat"
            variant="secondary"
            size="sm"
            href="/chat"
          />{/snippet}
      </EmptyPanel>
    {/if}
  {:else}
    <div class="table">
      <Table
        {columns}
        {rows}
        sortable={false}
        caption="Your conversation sessions"
        onrowclick={(_rowIndex: number, _rowData: unknown, originalIndex: number) =>
          open(originalIndex)}
      />
    </div>
  {/if}
</Panel>

<style>
  .toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2) var(--nl-space-4);
    padding: 0 var(--nl-space-5) var(--nl-space-3);
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
  }
  .search {
    flex: 1 1 260px;
    min-width: 0;
  }
  .count {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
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
  @media (max-width: 640px) {
    .toolbar,
    .pad,
    .skeleton {
      padding-inline: var(--nl-space-3);
    }
    /* Titles stay on one or two lines; the panel scrolls sideways to the counts (the library's scroll shell). */
    .table :global(table) {
      min-width: 520px;
    }
  }
</style>
