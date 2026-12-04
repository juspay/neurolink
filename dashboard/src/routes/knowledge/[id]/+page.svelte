<script lang="ts">
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { Button, KeyValue, Modal, Shimmer } from "@juspay/svelte-ui-components";
  import type {
    DashboardKnowledgeCollectionDetail,
    DashboardKnowledgeDocument,
    DashboardKnowledgeQueryRequest,
    DashboardKnowledgeQueryResponse,
  } from "@nl-types";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import LoadMore from "$lib/components/common/LoadMore.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import DocumentsPanel from "$lib/components/knowledge/DocumentsPanel.svelte";
  import RetrievalTest from "$lib/components/knowledge/RetrievalTest.svelte";
  import { ApiError, describeError } from "$lib/api";
  import { knowledge as knowledgeApi, readUploadFile } from "$lib/api/knowledge";
  import { ragCliCode, ragPipelineSdkCode } from "$lib/components/knowledge/knowledgeCode";
  import { DEFAULT_TOP_K, strategyLabel } from "$lib/components/knowledge/knowledgeMeta";
  import { PagedList } from "$lib/state/paged.svelte";
  import { preferences } from "$lib/state/preferences.svelte";
  import { formatRelative } from "$lib/utils/format";

  /**
   * One collection: its chunking facts, the documents in it (and a drop zone for more), and a
   * retrieval test that shows exactly which chunks a query would hand the model. The last query is
   * kept per collection in localStorage so a tuning session survives a reload.
   */
  const id = $derived(page.params.id ?? "");
  const QUERY_KEY = $derived(`nl.knowledge.query.${id}`);

  let detail = $state<DashboardKnowledgeCollectionDetail | null>(null);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let notFound = $state(false);

  /** Documents a page at a time; until the first page answers, the detail's own list stands in. */
  const docs = new PagedList<DashboardKnowledgeDocument>((cursor) =>
    knowledgeApi.documents(id, { cursor }),
  );
  const documents = $derived(docs.loaded ? docs.items : (detail?.documentList ?? []));

  let uploading = $state<string[]>([]);
  let uploadError = $state<string | null>(null);
  let uploadController: AbortController | null = null;

  let query = $state<DashboardKnowledgeQueryRequest>({ query: "", topK: DEFAULT_TOP_K });
  let queryResult = $state<DashboardKnowledgeQueryResponse | null>(null);
  let querying = $state(false);
  let queryError = $state<string | null>(null);
  let queryController: AbortController | null = null;

  let confirmDelete = $state(false);
  let deleting = $state(false);
  let deleteError = $state<string | null>(null);

  const facts = $derived(
    detail
      ? [
          { label: "Strategy", value: strategyLabel(detail.strategy) },
          {
            label: "Chunk size",
            value: `${detail.chunkSize}${detail.strategy === "token" ? " tokens" : " chars"} · ${detail.chunkOverlap} overlap`,
          },
          { label: "Documents", value: `${detail.documents} · ${detail.chunks} chunks` },
          {
            label: "Embeddings",
            value: detail.embeddingModel ?? detail.embeddingProvider ?? "server default",
          },
          { label: "Index", value: detail.indexName },
          { label: "Updated", value: formatRelative(detail.updatedAt) },
        ]
      : [],
  );

  const codeCollection = $derived(
    detail
      ? { ...detail, documentNames: detail.documentList.map((d) => d.name) }
      : {
          name: "docs",
          strategy: "recursive" as const,
          chunkSize: 1000,
          chunkOverlap: 200,
          documentNames: [] as string[],
        },
  );
  const sdk = $derived(ragPipelineSdkCode(codeCollection, query));
  const cli = $derived(ragCliCode(codeCollection, query));

  async function load(collectionId: string): Promise<void> {
    loading = true;
    error = null;
    notFound = false;
    try {
      detail = await knowledgeApi.get(collectionId);
      void docs.reload();
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) notFound = true;
      else error = describeError(e);
    } finally {
      loading = false;
    }
  }

  function restoreQuery(): void {
    try {
      const raw = localStorage.getItem(QUERY_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<DashboardKnowledgeQueryRequest>;
      query = {
        query: typeof saved.query === "string" ? saved.query : "",
        topK: typeof saved.topK === "number" ? saved.topK : DEFAULT_TOP_K,
        ...(saved.hybrid ? { hybrid: true } : {}),
        ...(saved.rerank ? { rerank: true } : {}),
        ...(saved.graph ? { graph: true } : {}),
      };
    } catch {
      /* a stale draft starts fresh */
    }
  }

  function persistQuery(): void {
    try {
      localStorage.setItem(QUERY_KEY, JSON.stringify(query));
    } catch {
      /* private mode */
    }
  }

  onMount(() => {
    restoreQuery();
    void load(id);
    return () => {
      uploadController?.abort();
      queryController?.abort();
    };
  });

  async function upload(files: File[]): Promise<void> {
    if (!detail || files.length === 0) return;
    uploadError = null;
    uploading = [...uploading, ...files.map((f) => f.name)];
    const own = new AbortController();
    uploadController = own;
    try {
      const read = await Promise.all(files.map((f) => readUploadFile(f)));
      detail = await knowledgeApi.upload(detail.id, { files: read }, own.signal);
      void docs.reload();
    } catch (e) {
      if (!own.signal.aborted) uploadError = describeError(e);
    } finally {
      const names = new Set(files.map((f) => f.name));
      uploading = uploading.filter((n) => !names.has(n));
    }
  }

  async function runQuery(): Promise<void> {
    if (!detail || querying || !query.query.trim()) return;
    queryController?.abort();
    const own = new AbortController();
    queryController = own;
    querying = true;
    queryError = null;
    persistQuery();
    try {
      queryResult = await knowledgeApi.query(
        detail.id,
        { ...query, query: query.query.trim() },
        own.signal,
      );
    } catch (e) {
      if (!own.signal.aborted) queryError = describeError(e);
    } finally {
      if (queryController === own) querying = false;
    }
  }

  async function remove(): Promise<void> {
    if (!detail || deleting) return;
    deleting = true;
    deleteError = null;
    try {
      await knowledgeApi.remove(detail.id);
      await goto("/knowledge");
    } catch (e) {
      deleteError = describeError(e);
    } finally {
      deleting = false;
    }
  }
</script>

<svelte:head>
  <title>{detail?.name ?? "Collection"} · Knowledge · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <a class="back" href="/knowledge"><AppIcon name="chevronsLeft" size={14} /> All collections</a>

  {#if loading}
    <PageHeader title="Loading…" />
    <Panel>
      <div class="skeleton" aria-busy="true">
        <Shimmer />
        <Shimmer />
        <Shimmer />
      </div>
    </Panel>
  {:else if notFound}
    <PageHeader title="Collection not found" />
    <Panel>
      <EmptyPanel
        icon="knowledge"
        title="There is no collection with this id"
        body="It may have been deleted. The list has everything that still exists."
      >
        {#snippet action()}
          <Button text="Back to Knowledge" variant="secondary" href="/knowledge" />
        {/snippet}
      </EmptyPanel>
    </Panel>
  {:else if error || !detail}
    <PageHeader title="Collection" />
    <Notice tone="err" title="Could not load the collection.">
      {error}
      {#snippet action()}
        <Button text="Retry" variant="ghost" size="sm" onclick={() => void load(id)} />
      {/snippet}
    </Notice>
  {:else}
    <PageHeader title={detail.name} lead={detail.description}>
      {#snippet actions()}
        <ShowAsCode {sdk} {cli} />
        <Button
          text="Delete"
          variant="ghost"
          size="sm"
          onclick={() => {
            deleteError = null;
            confirmDelete = true;
          }}
        />
      {/snippet}
    </PageHeader>

    <Panel title="Collection" hint="the RAGConfig it was built with">
      <KeyValue items={facts} columns={3} size="sm" />
    </Panel>

    <div class="columns">
      <Panel title="Documents" hint="chunked with the collection's strategy">
        <DocumentsPanel
          {documents}
          {uploading}
          {uploadError}
          disabled={deleting}
          onfiles={(files) => void upload(files)}
        />
        <LoadMore
          shown={documents.length}
          hasMore={docs.hasMore}
          loading={docs.loadingMore}
          error={docs.moreError}
          noun="documents"
          onmore={() => void docs.more()}
        />
      </Panel>

      <Panel title="Test retrieval" hint="what a model would read, before it reads it">
        {#if detail.documents === 0 && uploading.length === 0}
          <Notice tone="info" title="Nothing to search yet.">
            Upload a document; retrieval runs over the chunks it produces.
          </Notice>
        {/if}
        <RetrievalTest
          request={query}
          result={queryResult}
          running={querying}
          error={queryError}
          disabled={detail.documents === 0}
          onchange={(next) => {
            query = next;
            persistQuery();
          }}
          onrun={() => void runQuery()}
        />
      </Panel>
    </div>

    <Notice tone="info" title="Use it from Chat or an Agent.">
      Pick <strong>{detail.name}</strong> under Knowledge in Chat's Request settings, or tick it in
      an agent's Knowledge list: the model gets a <code>search_knowledge_base</code> tool over these
      {detail.chunks} chunks with Top K {query.topK ?? DEFAULT_TOP_K}.
    </Notice>

    {#if preferences.developerMode}
      <Panel title="Raw" hint="as the server sent it">
        <RawJson label="collection" value={detail} />
      </Panel>
    {/if}
  {/if}

  {#if confirmDelete && detail}
    <Modal
      header={{ text: "Delete this collection?" }}
      role="alertdialog"
      ariaLabel="Delete this collection"
      ondismiss={() => (confirmDelete = false)}
      onoverlayclick={() => (confirmDelete = false)}
    >
      {#snippet content()}
        <div class="modal__body">
          <p class="modal__text">
            <strong>{detail?.name}</strong> and its {detail?.chunks ?? 0} embedded chunks are removed
            from the store. Any agent that attached it loses the tool. This can't be undone.
          </p>
          {#if deleteError}<Notice tone="err">{deleteError}</Notice>{/if}
        </div>
      {/snippet}
      {#snippet footerSnippet()}
        <div class="modal__actions">
          <Button text="Cancel" variant="secondary" onclick={() => (confirmDelete = false)} />
          <Button
            text="Delete collection"
            variant="destructive"
            loading={deleting}
            disabled={deleting}
            onclick={() => void remove()}
          />
        </div>
      {/snippet}
    </Modal>
  {/if}
</div>

<style>
  .back {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    justify-self: start;
    margin-bottom: calc(-1 * var(--nl-space-3));
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .back:hover {
    color: var(--nl-accent);
  }
  .columns {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--nl-space-5);
    align-items: start;
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-4);
    --shimmer-height: 14px;
    --shimmer-width: 100%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  code {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-code);
  }
  .modal__body {
    display: grid;
    gap: var(--nl-space-3);
    padding: var(--nl-space-5);
  }
  .modal__text {
    max-width: none;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .modal__actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--nl-space-2);
    padding: var(--nl-space-3) var(--nl-space-5);
  }
  @media (max-width: 1100px) {
    .columns {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
