<script lang="ts">
  import { Button } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import QuestionRow from "./QuestionRow.svelte";
  import { newQuestion, type QuestionDraft } from "./decideDraft";

  /** The map of named typed questions, one row each; the answers come back under the same names. */
  type Props = {
    questions: QuestionDraft[];
    rowProblems: Record<string, string>;
    supportsValue: boolean;
    supportsUnknown: boolean;
    maxQuestions?: number;
    onchange: (next: QuestionDraft[]) => void;
    disabled?: boolean;
  };
  let {
    questions,
    rowProblems,
    supportsValue,
    supportsUnknown,
    maxQuestions,
    onchange,
    disabled = false,
  }: Props = $props();

  const atCap = $derived(maxQuestions !== undefined && questions.length >= maxQuestions);

  function add(): void {
    onchange([...questions, newQuestion()]);
  }
  function update(key: string, next: QuestionDraft): void {
    onchange(questions.map((q) => (q.key === key ? next : q)));
  }
  function remove(key: string): void {
    onchange(questions.filter((q) => q.key !== key));
  }
</script>

<div class="questions">
  {#if questions.length === 0}
    <EmptyPanel
      icon="decide"
      title="No questions yet"
      body="Each question is typed — yes/no, a choice, a score or a value — and gets one calibrated answer."
    >
      {#snippet action()}
        <Button text="Add a question" variant="secondary" size="sm" onclick={add} {disabled} />
      {/snippet}
    </EmptyPanel>
  {:else}
    <div class="questions__list">
      {#each questions as q, i (q.key)}
        <QuestionRow
          draft={q}
          index={i}
          problem={rowProblems[q.key]}
          {supportsValue}
          {supportsUnknown}
          onchange={(next) => update(q.key, next)}
          onremove={() => remove(q.key)}
          {disabled}
        />
      {/each}
    </div>
    <div class="questions__foot">
      <Button
        text="Add question"
        variant="secondary"
        size="sm"
        onclick={add}
        disabled={disabled || atCap}
      >
        {#snippet icon()}<AppIcon name="plus" size={14} />{/snippet}
      </Button>
      <span class="questions__count">
        {questions.length}{#if maxQuestions !== undefined}&nbsp;of {maxQuestions}{/if}
        {questions.length === 1 ? "question" : "questions"}
      </span>
    </div>
  {/if}
</div>

<style>
  .questions {
    display: grid;
    gap: var(--nl-space-3);
    min-width: 0;
  }
  .questions__list {
    display: grid;
    gap: var(--nl-space-3);
  }
  .questions__foot {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    flex-wrap: wrap;
  }
  .questions__count {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
  }
</style>
