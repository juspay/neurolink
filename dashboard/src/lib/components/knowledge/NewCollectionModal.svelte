<script lang="ts">
  import { Button, Input, Modal, Select, Slider } from "@juspay/svelte-ui-components";
  import type { DashboardKnowledgeCollectionInput } from "@nl-types";
  import Notice from "$lib/components/common/Notice.svelte";
  import {
    collectionProblems,
    MAX_CHUNK_SIZE,
    MIN_CHUNK_SIZE,
    newCollectionInput,
    STRATEGIES,
  } from "./knowledgeMeta";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * "New collection": the `RAGConfig` fields a collection is built with — name, chunking strategy,
   * chunk size and overlap. Developer mode adds the embedding provider and model overrides.
   */
  type Props = {
    creating: boolean;
    error: string | null;
    oncreate: (input: DashboardKnowledgeCollectionInput) => void;
    onclose: () => void;
  };
  let { creating, error, oncreate, onclose }: Props = $props();

  let input = $state<DashboardKnowledgeCollectionInput>(newCollectionInput());
  const problems = $derived(collectionProblems(input));
  const strategy = $derived(STRATEGIES.find((s) => s.id === input.strategy));
  const items = STRATEGIES.map((s) => ({ id: s.id, label: s.label }));
  const sizeUnit = $derived(input.strategy === "token" ? "tokens" : "characters");
  const overlapMax = $derived(Math.max(0, Math.min(1000, input.chunkSize - 50)));

  function set<K extends keyof DashboardKnowledgeCollectionInput>(
    key: K,
    value: DashboardKnowledgeCollectionInput[K],
  ): void {
    input = { ...input, [key]: value };
  }

  function submit(): void {
    if (creating || problems.length) return;
    const trimmed: DashboardKnowledgeCollectionInput = {
      ...input,
      name: input.name.trim(),
      description: input.description?.trim() || undefined,
      embeddingProvider: input.embeddingProvider?.trim() || undefined,
      embeddingModel: input.embeddingModel?.trim() || undefined,
    };
    oncreate(trimmed);
  }
</script>

<Modal
  header={{ text: "New collection" }}
  size="medium"
  ariaLabel="New collection"
  ondismiss={onclose}
  onoverlayclick={onclose}
>
  {#snippet content()}
    <form
      class="form"
      onsubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div class="field">
        <Input
          label="Name"
          value={input.name}
          placeholder="Payments policy"
          maxLength={80}
          autofocus={true}
          oninput={(v: string) => set("name", v)}
          disable={creating}
        />
      </div>
      <div class="field">
        <Input
          label="Description"
          value={input.description ?? ""}
          placeholder="What is in it, for whoever attaches it to an agent (optional)"
          maxLength={240}
          oninput={(v: string) => set("description", v)}
          disable={creating}
        />
      </div>

      <div class="field">
        <span class="field__label" id="new-collection-strategy">Chunking strategy</span>
        <Select
          {items}
          value={[input.strategy]}
          onchange={(v: string[]) => {
            const next = STRATEGIES.find((s) => s.id === v[0]);
            if (next) set("strategy", next.id);
          }}
          ariaLabelledby="new-collection-strategy"
          disabled={creating}
        />
        {#if strategy}<span class="field__hint">{strategy.bestFor}</span>{/if}
      </div>

      <div class="sliders">
        <div class="field">
          <span class="field__label"
            >Chunk size <span class="field__value">{input.chunkSize} {sizeUnit}</span></span
          >
          <Slider
            value={input.chunkSize}
            min={MIN_CHUNK_SIZE}
            max={MAX_CHUNK_SIZE}
            step={50}
            ariaLabel="Chunk size"
            onchange={(v: number) => {
              set("chunkSize", v);
              if (input.chunkOverlap >= v) set("chunkOverlap", Math.max(0, v - 50));
            }}
            disabled={creating}
          />
          <span class="field__hint">SDK default 1000. Smaller chunks retrieve more precisely.</span>
        </div>
        <div class="field">
          <span class="field__label"
            >Overlap <span class="field__value">{input.chunkOverlap} {sizeUnit}</span></span
          >
          <Slider
            value={input.chunkOverlap}
            min={0}
            max={overlapMax}
            step={10}
            ariaLabel="Chunk overlap"
            onchange={(v: number) => set("chunkOverlap", v)}
            disabled={creating}
          />
          <span class="field__hint"
            >SDK default 200. Overlap keeps a sentence whole across a split.</span
          >
        </div>
      </div>

      {#if preferences.developerMode}
        <div class="advanced">
          <span class="advanced__title">Advanced</span>
          <div class="field">
            <Input
              label="Embedding provider"
              value={input.embeddingProvider ?? ""}
              placeholder="server default"
              spellcheck={false}
              maxLength={60}
              oninput={(v: string) => set("embeddingProvider", v)}
              disable={creating}
            />
          </div>
          <div class="field">
            <Input
              label="Embedding model"
              value={input.embeddingModel ?? ""}
              placeholder="the provider's default embedding model"
              spellcheck={false}
              maxLength={120}
              oninput={(v: string) => set("embeddingModel", v)}
              disable={creating}
            />
          </div>
        </div>
      {/if}

      {#if error}
        <Notice tone="err" title="Could not create the collection.">{error}</Notice>
      {/if}
    </form>
  {/snippet}
  {#snippet footerSnippet()}
    <div class="actions">
      {#if problems[0] && input.name}<span class="actions__problem">{problems[0]}</span>{/if}
      <Button text="Cancel" variant="secondary" onclick={onclose} disabled={creating} />
      <Button
        text={creating ? "Creating…" : "Create collection"}
        variant="primary"
        loading={creating}
        disabled={creating || problems.length > 0}
        onclick={submit}
      />
    </div>
  {/snippet}
</Modal>

<style>
  .form {
    display: grid;
    gap: var(--nl-space-4);
    padding: var(--nl-space-5);
    min-width: 0;
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
    --select-width: 100%;
    --slider-container-width: 100%;
  }
  .field {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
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
  .field__hint {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .sliders {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--nl-space-4);
  }
  .advanced {
    display: grid;
    gap: var(--nl-space-3);
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
  }
  .advanced__title {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-medium);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--nl-space-2);
    padding: var(--nl-space-3) var(--nl-space-5);
  }
  .actions__problem {
    flex: 1 1 12ch;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  @media (max-width: 560px) {
    .sliders {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
