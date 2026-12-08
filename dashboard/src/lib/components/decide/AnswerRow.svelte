<script lang="ts">
  import { Progress, Snippet as CodeSnippet } from "@juspay/svelte-ui-components";
  import type { DashboardDecideAnswer, DashboardDecideQuestion } from "@nl-types";

  /**
   * One calibrated answer, drawn by its type: a yes/no as the probability on a bar, a choice as the
   * whole distribution with the winner marked, a score as a level on a segmented 1–N bar, a value as
   * the extracted text. The number is always shown — calibration is the point of the surface.
   */
  type Props = { name: string; question?: DashboardDecideQuestion; answer: DashboardDecideAnswer };
  let { name, question, answer }: Props = $props();

  const pct = (p: number): string => `${Math.round(p * 100)}%`;

  const ranked = $derived.by(() => {
    if (answer.type !== "choice") return [];
    return Object.entries(answer.probabilities)
      .map(([option, p]) => ({ option, p }))
      .sort((a, b) => b.p - a.p);
  });

  const levels = $derived.by(() => {
    if (answer.type !== "score") return [];
    return Object.keys(answer.legend)
      .map(Number)
      .sort((a, b) => a - b)
      .map((i) => ({
        index: i,
        label: answer.legend[String(i)] ?? String(i + 1),
        p: answer.probabilities[String(i)] ?? 0,
      }));
  });
  const nearest = $derived(
    answer.type === "score" ? (levels[Math.round(answer.score)] ?? levels[0]) : undefined,
  );
</script>

<div class="answer">
  <div class="answer__head">
    <span class="answer__name">{name}</span>
    <span class="answer__type">{answer.type}</span>
    {#if question}<span class="answer__q">{question.question}</span>{/if}
  </div>

  {#if answer.type === "boolean"}
    <div
      class="answer__body answer__body--boolean"
      class:answer__body--no={answer.probability < 0.5}
    >
      <Progress
        value={answer.probability * 100}
        max={100}
        ariaLabel={`${name}: ${pct(answer.probability)} probability of yes`}
      >
        {#snippet leadingLabel()}
          <strong class="verdict">{answer.probability >= 0.5 ? "Yes" : "No"}</strong>
        {/snippet}
        {#snippet trailingLabel()}
          <span class="num">{pct(answer.probability)}</span>
        {/snippet}
      </Progress>
      <span class="answer__note">probability the statement is true</span>
    </div>
  {:else if answer.type === "choice"}
    <div class="answer__body answer__body--choice">
      {#each ranked as row (row.option)}
        <div class="option" class:option--winner={row.option === answer.choice}>
          <Progress value={row.p * 100} max={100} ariaLabel={`${row.option}: ${pct(row.p)}`}>
            {#snippet leadingLabel()}
              <span class="option__name">
                {row.option}{#if row.option === answer.choice}<span class="option__win">
                    chosen</span
                  >{/if}
              </span>
            {/snippet}
            {#snippet trailingLabel()}
              <span class="num">{pct(row.p)}</span>
            {/snippet}
          </Progress>
        </div>
      {/each}
      <span class="answer__note">
        confidence {pct(answer.confidence)}{#if answer.unknown}&nbsp;· the model picked unknown{/if}
      </span>
    </div>
  {:else if answer.type === "score"}
    <div class="answer__body answer__body--score">
      <Progress
        value={answer.score + 1}
        max={levels.length}
        segments={levels.length}
        ariaLabel={`${name}: level ${(answer.score + 1).toFixed(1)} of ${levels.length}`}
      >
        {#snippet leadingLabel()}
          <strong class="verdict">{nearest?.label ?? "—"}</strong>
        {/snippet}
        {#snippet trailingLabel()}
          <span class="num">{(answer.score + 1).toFixed(1)} / {levels.length}</span>
        {/snippet}
      </Progress>
      <div class="legend">
        {#each levels as level (level.index)}
          <span class="legend__item" class:legend__item--near={level.index === nearest?.index}>
            <span class="legend__label">{level.label}</span>
            <span class="num">{pct(level.p)}</span>
          </span>
        {/each}
      </div>
      <span class="answer__note">confidence {pct(answer.confidence)} · lowest level first</span>
    </div>
  {:else}
    <div class="answer__body answer__body--value">
      {#if answer.value === null}
        <span class="verdict verdict--muted">no value found</span>
      {:else}
        <CodeSnippet text={String(answer.value)} prompt="" multiline={false} />
      {/if}
      <span class="answer__note">
        confidence {pct(answer.confidence)}{#if answer.value !== null}&nbsp;· {typeof answer.value}{/if}
      </span>
    </div>
  {/if}
</div>

<style>
  .answer {
    display: grid;
    gap: var(--nl-space-3);
    padding: var(--nl-space-4) 0;
    border-top: 1px solid var(--nl-line);
    min-width: 0;
    --progress-container-width: 100%;
    --progress-track-background: var(--nl-surface-3);
    --progress-bar-background: var(--nl-accent);
    --progress-label-color: var(--nl-ink-2);
    --progress-label-font-size: var(--nl-text-sm);
    --snippet-font-family: var(--nl-font-mono);
    --snippet-font-size: var(--nl-text-code);
    --snippet-background: var(--nl-surface-2);
  }
  .answer:first-child {
    border-top: 0;
    padding-top: 0;
  }
  .answer__head {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: var(--nl-space-1) var(--nl-space-2);
    min-width: 0;
  }
  .answer__name {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-code);
    font-weight: var(--nl-weight-semibold);
    color: var(--nl-ink);
  }
  .answer__type {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-medium);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .answer__q {
    flex-basis: 100%;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .answer__body {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .answer__body--no {
    --progress-bar-background: var(--nl-ink-3);
  }
  .answer__note {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .verdict {
    color: var(--nl-ink);
    font-weight: var(--nl-weight-semibold);
  }
  .verdict--muted {
    color: var(--nl-ink-3);
    font-weight: var(--nl-weight-regular);
    font-style: italic;
  }
  .num {
    color: var(--nl-ink-2);
    font-variant-numeric: tabular-nums;
  }
  .option {
    --progress-bar-background: var(--nl-ink-3);
  }
  .option--winner {
    --progress-bar-background: var(--nl-accent);
  }
  .option__name {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-2);
    color: var(--nl-ink-2);
  }
  .option--winner .option__name {
    color: var(--nl-ink);
    font-weight: var(--nl-weight-semibold);
  }
  .option__win {
    padding: 0 var(--nl-space-2);
    border-radius: var(--nl-radius-pill);
    background: var(--nl-accent-soft);
    color: var(--nl-accent-soft-ink);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-medium);
    line-height: 1.6;
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-1) var(--nl-space-3);
  }
  .legend__item {
    display: inline-flex;
    gap: var(--nl-space-1);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .legend__item--near .legend__label {
    color: var(--nl-ink);
    font-weight: var(--nl-weight-medium);
  }
</style>
