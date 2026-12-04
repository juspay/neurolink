<script lang="ts">
  import { Button, ChipInput, Input, Select, Slider, Toggle } from "@juspay/svelte-ui-components";
  import type { DashboardDecideQuestionType, DashboardDecideValueType } from "@nl-types";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import {
    MAX_LEVELS,
    MIN_LEVELS,
    QUESTION_TYPES,
    resizeLevels,
    VALUE_TYPES,
    type QuestionDraft,
  } from "./decideDraft";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * One typed question: its id, its type, the question itself, and the fields that type needs —
   * options for a choice, levels for a score, the parsed type for a value. Every control is a field of
   * the SDK's `DecisionQuestion`.
   */
  type Props = {
    draft: QuestionDraft;
    index: number;
    problem?: string;
    /** Whether the chosen provider reads `value` questions / `choice` with `unknown`. */
    supportsValue: boolean;
    supportsUnknown: boolean;
    onchange: (next: QuestionDraft) => void;
    onremove: () => void;
    disabled?: boolean;
  };
  let {
    draft,
    index,
    problem,
    supportsValue,
    supportsUnknown,
    onchange,
    onremove,
    disabled = false,
  }: Props = $props();

  const typeItems = $derived(
    QUESTION_TYPES.map((t) => ({
      id: t.id,
      label: t.id === "value" && !supportsValue ? `${t.label} · not on this provider` : t.label,
    })),
  );
  const valueTypeItems = VALUE_TYPES.map((t) => ({ id: t.id, label: t.label }));
  const levelCount = $derived(draft.levels.length);

  function set<K extends keyof QuestionDraft>(key: K, value: QuestionDraft[K]): void {
    onchange({ ...draft, [key]: value });
  }
</script>

<div class="row" class:row--problem={Boolean(problem)}>
  <div class="row__head">
    <span class="row__index" aria-hidden="true">{index + 1}</span>
    <div class="row__name">
      <Input
        value={draft.name}
        placeholder="name, e.g. eligible"
        ariaLabel={`Question ${index + 1} name`}
        maxLength={64}
        spellcheck={false}
        oninput={(v: string) => set("name", v)}
        disable={disabled}
      />
    </div>
    <div class="row__type">
      <Select
        items={typeItems}
        value={[draft.type]}
        onchange={(v: string[]) => set("type", (v[0] ?? "boolean") as DashboardDecideQuestionType)}
        ariaLabel={`Question ${index + 1} type`}
        {disabled}
      />
    </div>
    <div class="row__remove">
      <Button
        variant="ghost"
        size="sm"
        iconOnly={true}
        ariaLabel={`Remove question ${index + 1}`}
        title="Remove"
        onclick={onremove}
        {disabled}
      >
        {#snippet icon()}<AppIcon name="trash" size={16} />{/snippet}
      </Button>
    </div>
  </div>

  <div class="row__question">
    <Input
      value={draft.question}
      placeholder={draft.type === "boolean"
        ? "A statement the model answers yes or no, e.g. Is the customer eligible for a refund?"
        : draft.type === "choice"
          ? "What to pick between the options, e.g. What should the agent do next?"
          : draft.type === "score"
            ? "What to rate against the levels, e.g. How severe is the defect?"
            : "What to extract, e.g. What amount is being disputed?"}
      useTextArea={true}
      rows={1}
      autoResize={true}
      maxRows={6}
      maxLength={4000}
      ariaLabel={`Question ${index + 1}`}
      oninput={(v: string) => set("question", v)}
      disable={disabled}
    />
  </div>

  {#if draft.type === "choice"}
    <div class="row__extra">
      <span class="row__label" id="options-{draft.key}">Options</span>
      <ChipInput
        values={draft.options}
        placeholder="Type an option, Enter to add"
        ariaLabel="Options"
        editable={true}
        onchange={(values: string[]) => set("options", values)}
        {disabled}
      />
      <div class="row__inline">
        <Toggle
          checked={draft.unknown}
          text="Allow unknown"
          inputRole="switch"
          onclick={(on: boolean) => set("unknown", on)}
          disabled={disabled || !supportsUnknown}
        />
        <span class="row__hint">
          {#if supportsUnknown}
            adds an option the model picks when none fits
          {:else}
            this provider does not take an unknown option
          {/if}
        </span>
      </div>
    </div>
  {:else if draft.type === "score"}
    <div class="row__extra">
      <span class="row__label">
        Levels <span class="row__value">{levelCount}</span>
      </span>
      <Slider
        value={levelCount}
        min={MIN_LEVELS}
        max={MAX_LEVELS}
        step={1}
        ariaLabel="Number of levels"
        onchange={(n: number) => set("levels", resizeLevels(draft.levels, n))}
        oninput={(n: number) => set("levels", resizeLevels(draft.levels, n))}
        {disabled}
      />
      {#if preferences.developerMode}
        <ChipInput
          values={draft.levels}
          placeholder="Level label"
          ariaLabel="Level labels, lowest first"
          editable={true}
          onchange={(values: string[]) =>
            set("levels", values.length >= MIN_LEVELS ? values.slice(0, MAX_LEVELS) : draft.levels)}
          {disabled}
        />
      {:else}
        <span class="row__hint"
          >{draft.levels.join(" · ")} — lowest first; the answer is a level.</span
        >
      {/if}
    </div>
  {:else if draft.type === "value"}
    <div class="row__extra row__extra--inline">
      <span class="row__label" id="vtype-{draft.key}">Parse as</span>
      <div class="row__vtype">
        <Select
          items={valueTypeItems}
          value={[draft.valueType]}
          onchange={(v: string[]) =>
            set("valueType", (v[0] ?? "string") as DashboardDecideValueType)}
          ariaLabelledby="vtype-{draft.key}"
          {disabled}
        />
      </div>
    </div>
  {/if}

  {#if problem}
    <p class="row__problem" role="status">{problem}</p>
  {/if}
</div>

<style>
  .row {
    display: grid;
    gap: var(--nl-space-3);
    padding: var(--nl-space-4);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface);
    min-width: 0;
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
    --select-width: 100%;
    --chip-input-width: 100%;
  }
  .row--problem {
    border-color: var(--nl-warn-line);
  }
  .row__head {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) minmax(0, 150px) auto;
    align-items: center;
    gap: var(--nl-space-2);
  }
  .row__index {
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--nl-surface-2);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-semibold);
    font-variant-numeric: tabular-nums;
  }
  .row__name,
  .row__type {
    min-width: 0;
  }
  .row__extra {
    display: grid;
    gap: var(--nl-space-2);
    padding-top: var(--nl-space-2);
    border-top: 1px dashed var(--nl-line);
  }
  .row__extra--inline {
    grid-template-columns: auto minmax(0, 200px);
    align-items: center;
  }
  .row__vtype {
    min-width: 0;
  }
  .row__label {
    display: flex;
    justify-content: space-between;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .row__value {
    color: var(--nl-ink);
    font-variant-numeric: tabular-nums;
  }
  .row__inline {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2) var(--nl-space-3);
  }
  .row__hint {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .row__problem {
    color: var(--nl-warn-ink);
    font-size: var(--nl-text-xs);
    max-width: none;
  }
  @media (max-width: 640px) {
    .row__head {
      grid-template-columns: auto minmax(0, 1fr) auto;
    }
    .row__type {
      grid-column: 2 / 3;
      grid-row: 2;
    }
    .row__extra--inline {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
