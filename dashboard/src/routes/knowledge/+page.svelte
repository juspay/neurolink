<script lang="ts">
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { Button, Shimmer } from "@juspay/svelte-ui-components";
  import type { DashboardKnowledgeCollection, DashboardKnowledgeCollectionInput } from "@nl-types";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import CollectionsTable from "$lib/components/knowledge/CollectionsTable.svelte";
  import NewCollectionModal from "$lib/components/knowledge/NewCollectionModal.svelte";
  import { describeError, isRouteMissing } from "$lib/api";
  import NotOnServer from "$lib/components/common/NotOnServer.svelte";
  import { knowledge as knowledgeApi } from "$lib/api/knowledge";
  import { ragCliCode, ragGenerateSdkCode } from "$lib/components/knowledge/knowledgeCode";
  import { DEFAULT_TOP_K } from "$lib/components/knowledge/knowledgeMeta";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * Knowledge: per-user RAG collections — files chunked with a named strategy and embedded into the
   * server's vector store, attachable to Chat and Agents as a `search_knowledge_base` tool.
   */
  let collections = $state<DashboardKnowledgeCollection[]>([]);
  let loading = $state(true);
  let error = $state<string | null>(null);
  /** The server has no route for this feature yet. */
  let unavailable = $state(false);

  let creatingOpen = $state(false);
  let creating = $state(false);
  let createError = $state<string | null>(null);

  const totals = $derived({
    documents: collections.reduce((n, c) => n + c.documents, 0),
    chunks: collections.reduce((n, c) => n + c.chunks, 0),
  });

  /** Code for the first collection, or a sketch when there is none yet. */
  const sample = $derived(
    collections[0] ?? {
      name: "docs",
      strategy: "markdown" as const,
      chunkSize: 1000,
      chunkOverlap: 200,
    },
  );
  const sdk = $derived(ragGenerateSdkCode(sample, DEFAULT_TOP_K));
  const cli = $derived(
    ragCliCode(sample, {
      query: "What does the policy say about partial refunds?",
      topK: DEFAULT_TOP_K,
    }),
  );

  async function load(): Promise<void> {
    loading = true;
    error = null;
    try {
      collections = await knowledgeApi.list();
    } catch (e) {
      if (isRouteMissing(e)) unavailable = true;
      error = describeError(e);
    } finally {
      loading = false;
    }
  }

  onMount(() => void load());

  async function create(input: DashboardKnowledgeCollectionInput): Promise<void> {
    if (creating) return;
    creating = true;
    createError = null;
    try {
      const created = await knowledgeApi.create(input);
      collections = [created, ...collections];
      creatingOpen = false;
      await goto(`/knowledge/${encodeURIComponent(created.id)}`);
    } catch (e) {
      createError = describeError(e);
    } finally {
      creating = false;
    }
  }
</script>

<svelte:head>
  <title>Knowledge · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Knowledge"
    lead="Collections of your documents, chunked with a strategy you choose and embedded into the server's store. Attach one to Chat or an Agent and the model gets a search_knowledge_base tool over it."
  >
    {#snippet actions()}
      <Button
        text="New collection"
        variant="primary"
        size="sm"
        onclick={() => {
          createError = null;
          creatingOpen = true;
        }}
      />
    {/snippet}
  </PageHeader>
  {#if unavailable}
    <NotOnServer feature="Knowledge" />
  {:else}
    <Panel
      title="Collections"
      hint={loading
        ? ""
        : collections.length
          ? `${collections.length} · ${totals.documents} documents · ${totals.chunks} chunks`
          : undefined}
      flush={true}
    >
      {#snippet actions()}
        <ShowAsCode {sdk} {cli} />
      {/snippet}
      {#if loading}
        <div class="skeleton" aria-busy="true">
          <Shimmer />
          <Shimmer />
          <Shimmer />
        </div>
      {:else if error}
        <div class="pad">
          <Notice tone="err" title="Could not load collections.">
            {error}
            {#snippet action()}
              <Button text="Retry" variant="ghost" size="sm" onclick={() => void load()} />
            {/snippet}
          </Notice>
        </div>
      {:else if collections.length === 0}
        <EmptyPanel
          icon="knowledge"
          title="No collections yet"
          body="Create one, drop in Markdown, text, HTML, JSON or PDF files, and test what a query retrieves before any model reads it."
        >
          {#snippet action()}
            <Button
              text="New collection"
              variant="primary"
              onclick={() => {
                createError = null;
                creatingOpen = true;
              }}
            />
          {/snippet}
        </EmptyPanel>
      {:else}
        <CollectionsTable
          {collections}
          onopen={(id) => void goto(`/knowledge/${encodeURIComponent(id)}`)}
        />
      {/if}
    </Panel>

    <Notice tone="info" title="Attaching a collection.">
      In Chat, open Request settings and pick the collection under Knowledge; in Agents, tick it in
      the agent's Knowledge list. Either way the model gets one <code>search_knowledge_base</code>
      tool over the collection and cites the chunks it used. The same happens in code with
      <code>generate(&#123; rag: &#123; files, strategy, chunkSize, topK &#125; &#125;)</code>.
    </Notice>

    {#if preferences.developerMode && collections.length}
      <Panel title="Raw" hint="as the server lists them">
        <RawJson label="collections" value={collections} />
      </Panel>
    {/if}

    {#if creatingOpen}
      <NewCollectionModal
        {creating}
        error={createError}
        oncreate={(input) => void create(input)}
        onclose={() => {
          if (!creating) creatingOpen = false;
        }}
      />
    {/if}
  {/if}
</div>

<style>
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
  .pad {
    padding: 0 var(--nl-space-5) var(--nl-space-5);
  }
  code {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-code);
  }
</style>
