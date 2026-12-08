<script lang="ts">
  import { Table, type TableColumn, type TableRow } from "@juspay/svelte-ui-components";
  import type { DashboardKnowledgeCollection } from "@nl-types";
  import { strategyLabel } from "./knowledgeMeta";
  import { formatCount, formatRelative } from "$lib/utils/format";

  /** The collections list: name, strategy, documents, chunks, last update. A row opens the detail. */
  type Props = {
    collections: DashboardKnowledgeCollection[];
    onopen: (id: string) => void;
  };
  let { collections, onopen }: Props = $props();

  const columns: TableColumn[] = [
    { id: "name", label: "Collection", type: "two-line-text" },
    { id: "strategy", label: "Strategy", type: "text" },
    { id: "documents", label: "Documents", type: "text", align: "right" },
    { id: "chunks", label: "Chunks", type: "text", align: "right" },
    { id: "updated", label: "Updated", type: "text" },
  ];

  const rows = $derived<TableRow[]>(
    collections.map((c) => ({
      name: { text1: c.name, text2: c.description ?? c.indexName },
      strategy: `${strategyLabel(c.strategy)} · ${c.chunkSize}/${c.chunkOverlap}`,
      documents: formatCount(c.documents),
      chunks: formatCount(c.chunks),
      updated: formatRelative(c.updatedAt),
    })),
  );
</script>

<div class="table">
  <Table
    {columns}
    {rows}
    sortable={false}
    caption="Knowledge collections"
    mobileCardLayout={true}
    onrowclick={(_rowIndex: number, _rowData: unknown, originalIndex: number) => {
      const c = collections[originalIndex];
      if (c) onopen(c.id);
    }}
  />
</div>

<style>
  .table {
    --table-border: 0;
    --table-border-radius: 0;
  }
  .table :global(tbody tr) {
    cursor: pointer;
  }
</style>
