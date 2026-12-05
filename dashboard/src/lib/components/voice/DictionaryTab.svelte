<script lang="ts">
  /**
   * Dictionary — names, products and jargon spelled your way (Vaani's DictionaryView). Each term
   * carries how it gets misheard and, optionally, what it means; every dictation sends the list as
   * `dictionary` (`{ term, heardAs, meaning }`), and the server's decision model checks each match.
   * Limits are the server's: ≤500 terms, ≤64 heard-as each. Import and export are plain JSON.
   */
  import { Button, ChipInput, FileInput, Input } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import { dictation } from "$lib/state/dictation.svelte";
  import { downloadBlob } from "./audio";
  import { dictWire, MAX_HEARD_AS, MAX_TERMS, type DictEntry } from "./vaani";

  let editing = $state<string | null>(null);
  let term = $state("");
  let heard = $state<string[]>([]);
  let meaning = $state("");
  let error = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let filter = $state("");

  const decision = $derived(dictation.caps?.correction.decision ?? null);
  const entries = $derived.by(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return dictation.dictionary;
    return dictation.dictionary.filter(
      (e) =>
        e.term.toLowerCase().includes(q) ||
        e.meaning.toLowerCase().includes(q) ||
        e.heardAs.some((h) => h.toLowerCase().includes(q)),
    );
  });

  function reset(): void {
    editing = null;
    term = "";
    heard = [];
    meaning = "";
    error = null;
  }

  function save(): void {
    notice = null;
    error = dictation.saveTerm({ id: editing ?? undefined, term, heardAs: heard, meaning });
    if (!error) reset();
  }

  function edit(e: DictEntry): void {
    editing = e.id;
    term = e.term;
    heard = [...e.heardAs];
    meaning = e.meaning;
    error = null;
  }

  function exportJson(): void {
    const body = JSON.stringify(dictation.dictionary.map(dictWire), null, 2);
    downloadBlob("vaani-dictionary.json", new Blob([body], { type: "application/json" }));
  }

  async function importJson(files: File[]): Promise<void> {
    error = null;
    notice = null;
    const file = files[0];
    if (!file) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      error = `${file.name} is not valid JSON.`;
      return;
    }
    const result = dictation.importDictionary(parsed);
    if (typeof result === "string") {
      error = result;
      return;
    }
    notice = `${result.added} added, ${result.updated} updated${result.skipped ? `, ${result.skipped} skipped (the dictionary is full at ${MAX_TERMS})` : ""}.`;
  }

  function onkey(e: KeyboardEvent): void {
    if (e.key === "Enter" && term.trim()) {
      e.preventDefault();
      save();
    }
  }
</script>

<div class="dict">
  <p class="lead">
    Names, products and jargon the engine should spell your way. Add how they get misheard. A
    decision model checks each match, so "a mark on the page" stays "mark" while "send it to mark"
    becomes "Mark".
  </p>

  {#if dictation.capsState === "ok" && !decision}
    <Notice tone="warn" title="No decision model on this server.">
      The dictionary is applied as is — every heard-as match becomes the term, with no check for the
      ordinary word.
    </Notice>
  {/if}

  <Panel title={editing ? "Edit term" : "Add a term"}>
    <div class="form">
      <label class="field">
        <span>Term</span>
        <Input
          bind:value={term}
          placeholder="Acme"
          ariaLabel="Term"
          maxLength={200}
          onkeydown={onkey}
        />
      </label>
      <div class="field field--wide">
        <span id="heard-label">Heard as</span>
        <ChipInput
          bind:values={heard}
          ariaLabel="Heard as"
          placeholder="just pay, jus pay — Enter adds one"
        />
        <small>{heard.length} of {MAX_HEARD_AS}</small>
      </div>
      <label class="field">
        <span>Meaning (optional)</span>
        <Input
          bind:value={meaning}
          placeholder="our company"
          ariaLabel="Meaning"
          maxLength={2000}
          onkeydown={onkey}
        />
      </label>
      <div class="form__actions">
        <Button
          variant="primary"
          text={editing ? "Save" : "Add"}
          disabled={!term.trim() || (!editing && dictation.dictionary.length >= MAX_TERMS)}
          onclick={save}
          testId="dict-add"
        />
        {#if editing}<Button variant="ghost" text="Cancel" onclick={reset} />{/if}
      </div>
    </div>
    {#if error}<div class="msg"><Notice tone="err">{error}</Notice></div>{/if}
    {#if notice}<div class="msg"><Notice tone="ok" title="Imported.">{notice}</Notice></div>{/if}
  </Panel>

  <div class="bar">
    <div class="filter">
      <Input bind:value={filter} placeholder="Find a term" ariaLabel="Find a term" />
    </div>
    <span class="count">{dictation.dictionary.length} of {MAX_TERMS} terms</span>
    <FileInput
      activation="trigger"
      accept="application/json,.json"
      onfiles={(f) => void importJson(f)}
    >
      {#snippet trigger({ openFilePicker })}
        <Button variant="ghost" size="sm" text="Import JSON" onclick={openFilePicker}>
          {#snippet icon()}<AppIcon name="upload" size={14} />{/snippet}
        </Button>
      {/snippet}
    </FileInput>
    <Button
      variant="ghost"
      size="sm"
      text="Export JSON"
      disabled={!dictation.dictionary.length}
      onclick={exportJson}
    >
      {#snippet icon()}<AppIcon name="download" size={14} />{/snippet}
    </Button>
  </div>

  {#if !dictation.dictionary.length}
    <div class="empty">
      <EmptyPanel
        icon="edit"
        title="No terms yet"
        body="Add a name or a word the engine keeps getting wrong, with how it comes out instead."
      />
    </div>
  {:else if !entries.length}
    <div class="empty">
      <EmptyPanel icon="search" title="No match" body={`No term matches "${filter.trim()}".`} />
    </div>
  {:else}
    <ul class="cards">
      {#each entries as e (e.id)}
        <li class="card" class:card--editing={editing === e.id}>
          <div class="card__head">
            <strong>{e.term}</strong>
            <span class="card__tools">
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                ariaLabel={`Edit ${e.term}`}
                title="Edit"
                onclick={() => edit(e)}
              >
                {#snippet icon()}<AppIcon name="edit" size={14} />{/snippet}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                ariaLabel={`Remove ${e.term}`}
                title="Remove"
                onclick={() => dictation.removeTerm(e.id)}
              >
                {#snippet icon()}<AppIcon name="trash" size={14} />{/snippet}
              </Button>
            </span>
          </div>
          {#if e.heardAs.length}
            <ul class="chips" aria-label={`${e.term} is heard as`}>
              {#each e.heardAs as h (h)}<li>{h}</li>{/each}
            </ul>
          {/if}
          {#if e.meaning}<p class="meaning">{e.meaning}</p>{/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .dict {
    display: grid;
    gap: var(--nl-space-5);
  }
  .lead {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .form {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr) minmax(0, 1fr) auto;
    gap: var(--nl-space-3);
    align-items: end;
  }
  .field {
    display: grid;
    gap: var(--nl-space-1);
    min-width: 0;
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
  }
  .field > span {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
  }
  .field small {
    font-size: var(--nl-text-2xs);
    color: var(--nl-ink-3);
  }
  .form__actions {
    display: flex;
    gap: var(--nl-space-2);
    padding-bottom: var(--nl-space-1);
  }
  .msg {
    margin-top: var(--nl-space-3);
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2) var(--nl-space-3);
  }
  .filter {
    flex: 1 1 220px;
    max-width: 320px;
    --input-width: 100%;
    --input-margin: 0;
  }
  .count {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
    margin-left: auto;
  }
  .empty {
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
  }
  .cards {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
    gap: var(--nl-space-3);
  }
  .card {
    display: grid;
    gap: var(--nl-space-2);
    align-content: start;
    padding: var(--nl-space-3) var(--nl-space-4);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    min-width: 0;
  }
  .card--editing {
    border-color: var(--nl-accent);
  }
  .card__head {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
  }
  .card__head strong {
    font-size: var(--nl-text-md);
    overflow-wrap: anywhere;
  }
  .card__tools {
    margin-left: auto;
    display: inline-flex;
  }
  .chips {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-1);
  }
  .chips li {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-2);
    padding: 1px var(--nl-space-2);
    border-radius: var(--nl-radius-pill);
    background: var(--nl-surface-2);
  }
  .meaning {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-2);
  }
  @media (max-width: 900px) {
    .form {
      grid-template-columns: minmax(0, 1fr);
      align-items: stretch;
    }
    .count {
      margin-left: 0;
    }
  }
</style>
