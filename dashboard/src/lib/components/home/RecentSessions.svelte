<script lang="ts">
  import { Table } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import type { MemorySession } from "$lib/api";
  import { formatRelative } from "$lib/utils/format";

  /** Conversation memory, newest first. Rows link into Memory. */
  type Props = { sessions: MemorySession[]; loading: boolean; error: string | null };
  let { sessions, loading, error }: Props = $props();

  const rows = $derived(
    sessions.slice(0, 6).map((s) => {
      const provider = typeof s.metadata?.provider === "string" ? s.metadata.provider : "";
      const model = typeof s.metadata?.model === "string" ? s.metadata.model : "";
      return {
        id: s.id,
        title: s.title ?? s.id,
        provider: [provider, model].filter(Boolean).join(" · "),
        messages: s.messageCount ?? 0,
        when: formatRelative(s.updatedAt ?? s.createdAt),
      };
    }),
  );
  /** The provider column only earns its place when at least one session recorded one. */
  const showProvider = $derived(rows.some((r) => r.provider !== ""));
  const columns = $derived([
    { id: "title", label: "Session", type: "text" as const },
    ...(showProvider ? [{ id: "provider", label: "Provider · model", type: "text" as const }] : []),
    { id: "messages", label: "Messages", type: "text" as const, align: "right" as const },
    { id: "when", label: "When", type: "text" as const },
  ]);
</script>

<Panel title="Recent sessions" hint="your conversation memory" flush={true}>
  {#snippet actions()}
    <a href="/memory">Memory →</a>
  {/snippet}

  {#if error}
    <p class="error">Couldn't load sessions: {error}</p>
  {:else if !loading && rows.length === 0}
    <EmptyPanel
      icon="chat"
      title="No conversations yet"
      body="Open Chat and send a message; every session lands here and in Memory."
    />
  {:else}
    <div class="table" aria-busy={loading}>
      <Table
        {columns}
        rows={rows.map((r) => ({
          id: r.id,
          title: r.title,
          provider: r.provider,
          messages: r.messages,
          when: r.when,
        }))}
        sortable={false}
        caption="Recent conversation sessions"
      />
    </div>
  {/if}
</Panel>

<style>
  .table {
    --table-header-font-size: var(--nl-text-xs);
    --table-content-font-size: var(--nl-text-sm);
    --table-border: 0;
  }
  .error {
    padding: var(--nl-space-4) var(--nl-space-5);
    color: var(--nl-err-ink);
    font-size: var(--nl-text-sm);
  }
</style>
