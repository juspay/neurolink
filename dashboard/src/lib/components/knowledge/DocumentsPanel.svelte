<script lang="ts">
  import { FileInput } from "@juspay/svelte-ui-components";
  import type { DashboardKnowledgeDocument } from "@nl-types";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { formatBytes, formatRelative } from "$lib/utils/format";

  /**
   * The documents of a collection and the drop zone that ingests more. Each row is one ingested file
   * with its chunk count and status; a failed ingestion names its reason rather than vanishing.
   */
  type Props = {
    documents: DashboardKnowledgeDocument[];
    uploading: string[];
    uploadError: string | null;
    disabled?: boolean;
    onfiles: (files: File[]) => void;
  };
  let { documents, uploading, uploadError, disabled = false, onfiles }: Props = $props();

  let dropError = $state<string | null>(null);
  const MAX_BYTES = 20 * 1024 * 1024;

  function tone(status: DashboardKnowledgeDocument["status"]): "ok" | "warn" | "err" {
    return status === "ready" ? "ok" : status === "indexing" ? "warn" : "err";
  }
</script>

<div class="docs">
  <div class="drop">
    <FileInput
      accept=".md,.markdown,.txt,.html,.htm,.json,.csv,.tex,.pdf,text/*,application/json,application/pdf"
      multiple={true}
      maxSizeBytes={MAX_BYTES}
      {disabled}
      onfiles={(files: File[]) => {
        dropError = null;
        onfiles(files);
      }}
      onerror={(message: string) => (dropError = message)}
    >
      {#snippet trigger({ dragOver })}
        <div class="drop__inner" class:drop__inner--over={dragOver}>
          <span class="drop__icon"><AppIcon name="upload" size={22} /></span>
          <span class="drop__heading">Drop documents here, or choose files</span>
          <span class="drop__caption"
            >Markdown, text, HTML, JSON, CSV, LaTeX, PDF · up to 20 MB each · chunked with this
            collection's strategy and indexed into its store</span
          >
        </div>
      {/snippet}
    </FileInput>
    {#if dropError}<Notice tone="err">{dropError}</Notice>{/if}
    {#if uploadError}<Notice tone="err" title="Ingestion failed.">{uploadError}</Notice>{/if}
  </div>

  {#if documents.length === 0 && uploading.length === 0}
    <EmptyPanel
      icon="knowledge"
      title="No documents yet"
      body="Drop a file above. Each one is split with the collection's chunking strategy and embedded; retrieval works as soon as the first is ready."
    />
  {:else}
    <ul class="list" aria-label="Documents">
      {#each uploading as name (name)}
        <li class="row row--pending" aria-busy="true">
          <span class="row__icon"><AppIcon name="upload" size={16} /></span>
          <span class="row__main">
            <span class="row__name">{name}</span>
            <span class="row__meta">reading, chunking and embedding…</span>
          </span>
          <StatusPill tone="live" label="Indexing" pulse={true} />
        </li>
      {/each}
      {#each [...documents].reverse() as doc (doc.id)}
        <li class="row">
          <span class="row__icon"><AppIcon name="knowledge" size={16} /></span>
          <span class="row__main">
            <span class="row__name">{doc.name}</span>
            <span class="row__meta">
              {doc.mimeType} · {formatBytes(doc.size)} · {doc.chunks}
              {doc.chunks === 1 ? "chunk" : "chunks"} · {formatRelative(doc.uploadedAt)}
              {#if doc.error}<span class="row__error"> · {doc.error}</span>{/if}
            </span>
          </span>
          <StatusPill
            tone={tone(doc.status)}
            label={doc.status === "ready"
              ? "Ready"
              : doc.status === "indexing"
                ? "Indexing"
                : "Failed"}
            pulse={doc.status === "indexing"}
          />
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .docs {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
  }
  .drop {
    display: grid;
    gap: var(--nl-space-3);
    --file-input-border: 1.5px dashed var(--nl-line-strong);
    --file-input-radius: var(--nl-radius-lg);
    --file-input-background: var(--nl-surface-2);
    --file-input-dragover-background: var(--nl-accent-soft);
    --file-input-dragover-border-color: var(--nl-accent);
    --file-input-padding: 0;
  }
  .drop__inner {
    display: grid;
    justify-items: center;
    gap: var(--nl-space-2);
    padding: var(--nl-space-6) var(--nl-space-5);
    text-align: center;
  }
  .drop__icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface);
    color: var(--nl-accent);
    border: 1px solid var(--nl-line);
  }
  .drop__heading {
    color: var(--nl-ink);
    font-size: var(--nl-text-base);
    font-weight: var(--nl-weight-semibold);
  }
  .drop__caption {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    max-width: 56ch;
  }
  .list {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
    border-top: 1px solid var(--nl-line);
  }
  .row {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    padding: var(--nl-space-3) 0;
    border-bottom: 1px solid var(--nl-line);
    min-width: 0;
  }
  .row--pending {
    color: var(--nl-ink-2);
  }
  .row__icon {
    display: grid;
    place-items: center;
    flex: none;
    width: 28px;
    height: 28px;
    border-radius: var(--nl-radius-sm);
    background: var(--nl-surface-2);
    color: var(--nl-ink-2);
  }
  .row__main {
    display: grid;
    gap: 2px;
    flex: 1 1 auto;
    min-width: 0;
  }
  .row__name {
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-medium);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row__meta {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
  }
  .row__error {
    color: var(--nl-err-ink);
  }
</style>
