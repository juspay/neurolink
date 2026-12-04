<script lang="ts">
  import { Progress, StatCard } from "@juspay/svelte-ui-components";
  import type { DashboardEvaluateRequest, DashboardEvaluateResponse } from "@nl-types";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { formatMs, formatTokens } from "$lib/utils/format";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * The result of an evaluation: the overall score against the pass threshold, then one row per
   * scorer — name, the 0–1 score as a bar, the judge's or the rule's reasoning, and any error in the
   * pipeline's own words. Developer mode adds the wire objects.
   */
  type Props = {
    request: DashboardEvaluateRequest | null;
    response: DashboardEvaluateResponse | null;
    error: string | null;
    running: boolean;
  };
  let { request, response, error, running }: Props = $props();

  const pct = (n: number): string => `${Math.round(n * 100)}%`;
  const llmCount = $derived(
    response?.scores.filter((s) => s.type === "llm" && !s.error).length ?? 0,
  );
</script>

<div class="scores" aria-live="polite" aria-busy={running}>
  {#if error}
    <Notice tone="err" title="The evaluation failed.">{error}</Notice>
  {/if}

  {#if response}
    <div class="overall">
      <StatCard
        title="Overall"
        value={response.overallScore.toFixed(2)}
        subtitle="{response.aggregationMethod} of {response.scores
          .length} scorers · pass at {response.passThreshold.toFixed(2)}"
      >
        {#snippet headerRight()}
          <StatusPill
            tone={response.passed ? "ok" : "err"}
            label={response.passed ? "Passed" : "Failed"}
          />
        {/snippet}
      </StatCard>
      <div class="overall__facts">
        <span
          >{response.pipeline.name ?? "custom"}{response.pipeline.description
            ? ` · ${response.pipeline.description}`
            : ""}</span
        >
        <span class="dim">
          {formatMs(response.totalComputeTime)}
          {#if response.judge}
            · {llmCount} judge {llmCount === 1 ? "call" : "calls"} on {response.judge.model}
          {/if}
          {#if response.usage}
            · {formatTokens(response.usage.inputTokens + response.usage.outputTokens)} tokens
          {/if}
        </span>
      </div>
    </div>

    {#if response.errors.length}
      <Notice
        tone="warn"
        title="{response.errors.length} scorer{response.errors.length === 1
          ? ''
          : 's'} could not run."
      >
        {response.errors.map((e) => `${e.scorerId}: ${e.error}`).join(" · ")} — a missing input is reported,
        never scored as zero in silence.
      </Notice>
    {/if}

    <ol class="rows" aria-label="Scores per scorer">
      {#each response.scores as s (s.scorerId)}
        <li class="row" class:row--error={s.error}>
          <div class="row__head">
            <span class="row__name">{s.scorerName}</span>
            <StatusPill
              tone={s.type === "llm" ? "live" : "neutral"}
              label={s.type === "llm" ? "judge" : "rule"}
            />
            <span class="row__value" class:row__value--fail={!s.passed && !s.error}>
              {s.error ? "—" : s.normalizedScore.toFixed(2)}
            </span>
          </div>
          <div class="row__bar" class:row__bar--fail={!s.passed && !s.error}>
            <Progress
              value={s.error ? 0 : Math.round(s.normalizedScore * 100)}
              ariaLabel="{s.scorerName} {pct(s.normalizedScore)}"
            />
          </div>
          <p class="row__why">
            {#if s.error}
              <span class="row__err">{s.error}</span>
            {:else}
              {s.reasoning}
            {/if}
          </p>
          <span class="row__meta">
            threshold {s.threshold.toFixed(2)}
            {#if s.confidence !== undefined}
              · confidence {pct(s.confidence)}{/if}
            · {formatMs(s.computeTime)}
          </span>
        </li>
      {/each}
    </ol>

    {#if preferences.developerMode}
      <div class="raw">
        {#if request}<RawJson label="request" value={request} />{/if}
        <RawJson label="response" value={response} />
      </div>
    {/if}
  {:else if !error}
    <EmptyPanel
      icon="evaluate"
      title={running ? "Scoring…" : "No evaluation yet"}
      body={running
        ? "Rule scorers run locally; llm scorers each ask the judge model once."
        : "Paste a prompt and the response it got, pick a preset or scorers, then press Evaluate. Each scorer returns a 0–1 score and says why."}
    />
  {/if}
</div>

<style>
  .scores {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
  }
  .overall {
    display: grid;
    gap: var(--nl-space-2);
    --statcard-width: 100%;
    --statcard-value-font-size: var(--nl-text-3xl);
  }
  .overall__facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-1) var(--nl-space-3);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
  }
  .dim {
    color: var(--nl-ink-3);
    font-variant-numeric: tabular-nums;
  }
  .rows {
    display: grid;
    gap: var(--nl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .row {
    display: grid;
    gap: var(--nl-space-2);
    padding: var(--nl-space-3) var(--nl-space-4);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface-2);
    min-width: 0;
  }
  .row--error {
    border-style: dashed;
  }
  .row__head {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .row__name {
    flex: 1 1 auto;
    min-width: 0;
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-semibold);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row__value {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-semibold);
    font-variant-numeric: tabular-nums;
  }
  .row__value--fail {
    color: var(--nl-err-ink);
  }
  .row__bar {
    --progress-container-width: 100%;
    --progress-track-height: 5px;
    --progress-track-background: var(--nl-surface-3);
    --progress-bar-background: var(--nl-ok);
  }
  .row__bar--fail {
    --progress-bar-background: var(--nl-err);
  }
  .row__why {
    margin: 0;
    max-width: none;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    line-height: var(--nl-leading-normal);
  }
  .row__err {
    color: var(--nl-err-ink);
  }
  .row__meta {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
  }
  .raw {
    display: grid;
    gap: var(--nl-space-4);
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
  }
</style>
