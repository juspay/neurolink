<script lang="ts">
  import { Button, Checkbox, Input, Progress, Slider } from "@juspay/svelte-ui-components";
  import type { DashboardKnowledgeQueryRequest, DashboardKnowledgeQueryResponse } from "@nl-types";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import { formatMs } from "$lib/utils/format";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * "Test retrieval": the query a model would ask the `search_knowledge_base` tool, and the ranked
   * chunks it would get back with their scores. Retrieval only, no generation — what you see is exactly
   * the context the model would read. Developer mode adds hybrid / rerank / graph (`QueryOptions`).
   */
  type Props = {
    request: DashboardKnowledgeQueryRequest;
    result: DashboardKnowledgeQueryResponse | null;
    running: boolean;
    error: string | null;
    disabled?: boolean;
    onchange: (next: DashboardKnowledgeQueryRequest) => void;
    onrun: () => void;
  };
  let { request, result, running, error, disabled = false, onchange, onrun }: Props = $props();

  const topK = $derived(request.topK ?? 5);
  const canRun = $derived(!running && !disabled && request.query.trim().length > 0);

  function set<K extends keyof DashboardKnowledgeQueryRequest>(
    key: K,
    value: DashboardKnowledgeQueryRequest[K],
  ): void {
    onchange({ ...request, [key]: value });
  }

  /** The chunk text with the query's words marked, so the score is visibly earned. */
  function fragments(text: string): Array<{ text: string; hit: boolean }> {
    const terms = request.query
      .toLowerCase()
      .split(/\W+/)
      .filter((t) => t.length > 2);
    if (!terms.length) return [{ text, hit: false }];
    const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const pattern = new RegExp(`(${escaped.join("|")})`, "gi");
    return text
      .split(pattern)
      .filter((part) => part.length > 0)
      .map((part) => ({ text: part, hit: terms.includes(part.toLowerCase()) }));
  }
</script>

<div class="retrieval">
  <form
    class="query"
    onsubmit={(e) => {
      e.preventDefault();
      if (canRun) onrun();
    }}
  >
    <div class="query__input">
      <Input
        label="Query"
        value={request.query}
        placeholder="What a user would ask — e.g. is a second partial refund allowed?"
        maxLength={2000}
        oninput={(v: string) => set("query", v)}
        onkeydown={(e: KeyboardEvent) => {
          if (e.key === "Enter" && canRun) {
            e.preventDefault();
            onrun();
          }
        }}
        disable={disabled || running}
      />
    </div>
    <div class="query__controls">
      <div class="field">
        <span class="field__label">Top K <span class="field__value">{topK}</span></span>
        <Slider
          value={topK}
          min={1}
          max={20}
          step={1}
          ariaLabel="Chunks to retrieve"
          onchange={(v: number) => set("topK", v)}
          disabled={disabled || running}
        />
      </div>
      {#if preferences.developerMode}
        <div class="flags" role="group" aria-label="Retrieval options">
          <Checkbox
            text="Hybrid (vector + BM25)"
            checked={request.hybrid ?? false}
            onclick={(on: boolean) => set("hybrid", on || undefined)}
            disabled={disabled || running}
          />
          <Checkbox
            text="Rerank"
            checked={request.rerank ?? false}
            onclick={(on: boolean) => set("rerank", on || undefined)}
            disabled={disabled || running}
          />
          <Checkbox
            text="Graph RAG"
            checked={request.graph ?? false}
            onclick={(on: boolean) => set("graph", on || undefined)}
            disabled={disabled || running}
          />
        </div>
      {/if}
      <Button
        text={running ? "Searching…" : "Search"}
        variant="primary"
        loading={running}
        disabled={!canRun}
        onclick={onrun}
      />
    </div>
  </form>

  <div class="results" aria-live="polite" aria-busy={running}>
    {#if error}
      <Notice tone="err" title="Retrieval failed.">{error}</Notice>
    {/if}
    {#if result}
      <div class="results__meta">
        <span>{result.chunksRetrieved} {result.chunksRetrieved === 1 ? "chunk" : "chunks"}</span>
        <span>·</span>
        <span>{result.retrievalMethod}{result.reranked ? " · reranked" : ""}</span>
        <span>·</span>
        <span>{formatMs(result.queryTime)}</span>
      </div>
      {#if result.hits.length === 0}
        <EmptyPanel
          icon="search"
          title="Nothing matched"
          body="No chunk scored above the store's floor for this query. Try other words, or raise Top K."
        />
      {:else}
        <ol class="hits">
          {#each result.hits as hit, i (hit.id)}
            <li class="hit">
              <div class="hit__head">
                <span class="hit__rank">#{i + 1}</span>
                <span class="hit__source">
                  {hit.source ?? hit.documentId}
                  <span class="hit__dim"> · chunk {hit.chunkIndex}</span>
                  {#if hit.header}<span class="hit__dim"> · {hit.header}</span>{/if}
                </span>
                <span class="hit__score">{hit.score.toFixed(3)}</span>
              </div>
              <div class="hit__bar">
                <Progress
                  value={Math.round(hit.score * 100)}
                  ariaLabel="Score {hit.score.toFixed(3)}"
                />
              </div>
              <p class="hit__text">
                {#each fragments(hit.text) as part, j (j)}{#if part.hit}<mark>{part.text}</mark
                    >{:else}{part.text}{/if}{/each}
              </p>
            </li>
          {/each}
        </ol>
      {/if}
      {#if preferences.developerMode}
        <div class="raw">
          <RawJson label="query" value={request} />
          <RawJson label="response" value={result} />
        </div>
      {/if}
    {:else if !error}
      <EmptyPanel
        icon="search"
        title={running ? "Searching…" : "No query yet"}
        body={running
          ? "Embedding the query and ranking the collection's chunks."
          : "Type a question and press Search. You get exactly the chunks the search_knowledge_base tool would hand a model, ranked by score."}
      />
    {/if}
  </div>
</div>

<style>
  .retrieval {
    display: grid;
    gap: var(--nl-space-5);
    min-width: 0;
  }
  .query {
    display: grid;
    gap: var(--nl-space-4);
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
    --slider-container-width: 100%;
  }
  .query__controls {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: var(--nl-space-4);
  }
  .field {
    display: grid;
    gap: var(--nl-space-2);
    flex: 1 1 180px;
    max-width: 320px;
  }
  .field__label {
    display: flex;
    justify-content: space-between;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .field__value {
    color: var(--nl-ink);
    font-variant-numeric: tabular-nums;
  }
  .flags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-2) var(--nl-space-4);
    padding-bottom: var(--nl-space-2);
    font-size: var(--nl-text-sm);
  }
  .results {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
  }
  .results__meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
  }
  .hits {
    display: grid;
    gap: var(--nl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .hit {
    display: grid;
    gap: var(--nl-space-2);
    padding: var(--nl-space-3) var(--nl-space-4);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface-2);
    min-width: 0;
  }
  .hit__head {
    display: flex;
    align-items: baseline;
    gap: var(--nl-space-2);
    font-size: var(--nl-text-xs);
    min-width: 0;
  }
  .hit__rank {
    color: var(--nl-accent);
    font-weight: var(--nl-weight-semibold);
    font-variant-numeric: tabular-nums;
  }
  .hit__source {
    flex: 1 1 auto;
    min-width: 0;
    color: var(--nl-ink-2);
    font-weight: var(--nl-weight-medium);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hit__dim {
    color: var(--nl-ink-3);
    font-weight: var(--nl-weight-regular);
  }
  .hit__score {
    color: var(--nl-ink);
    font-family: var(--nl-font-mono);
    font-variant-numeric: tabular-nums;
  }
  .hit__bar {
    --progress-track-height: 4px;
    --progress-track-background: var(--nl-surface-3);
    --progress-bar-background: var(--nl-accent);
    --progress-container-width: 100%;
  }
  .hit__text {
    margin: 0;
    max-width: none;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    line-height: var(--nl-leading-normal);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 6;
    line-clamp: 6;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .hit__text mark {
    background: var(--nl-accent-soft);
    color: var(--nl-accent-soft-ink);
    border-radius: var(--nl-radius-xs);
    padding: 0;
  }
  .raw {
    display: grid;
    gap: var(--nl-space-4);
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
  }
</style>
