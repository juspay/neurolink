<script lang="ts">
  import { MarkdownText, Progress } from "@juspay/svelte-ui-components";
  import type { DashboardWorkflowRunRequest, DashboardWorkflowRunResponse } from "@nl-types";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { formatMs, formatTokens, formatUsd } from "$lib/utils/format";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * What a run produced: the candidates side by side with the judge's score and the chosen one marked,
   * the judges' reasoning, and the timings. The chosen answer is also shown whole, since it is the
   * result a caller would get as `result.content`.
   */
  type Props = {
    request: DashboardWorkflowRunRequest | null;
    response: DashboardWorkflowRunResponse | null;
    error: string | null;
    running: boolean;
  };
  let { request, response, error, running }: Props = $props();

  const selected = $derived(response?.candidates.find((c) => c.selected));
  const judged = $derived((response?.judges.length ?? 0) > 0);

  function tone(status: string): "ok" | "warn" | "err" {
    return status === "success" ? "ok" : status === "partial" ? "warn" : "err";
  }
</script>

<div class="results" aria-live="polite" aria-busy={running}>
  {#if error}
    <Notice tone="err" title="The run failed.">{error}</Notice>
  {/if}

  {#if response}
    <div class="summary">
      <div class="summary__facts">
        <StatusPill tone="ok" label={response.workflowName} detail={response.sdkType} />
        <span class="fact">{formatMs(response.timings.totalTime)} total</span>
        <span class="fact fact--dim">{formatMs(response.timings.ensembleTime)} models</span>
        {#if response.timings.judgeTime !== undefined}
          <span class="fact fact--dim">{formatMs(response.timings.judgeTime)} judge</span>
        {/if}
        {#if response.usage}
          <span class="fact">{formatTokens(response.usage.totalTokens)} tokens</span>
        {/if}
        {#if response.cost !== undefined}
          <span class="fact">{formatUsd(response.cost, true)}</span>
        {/if}
      </div>
      <div class="summary__scores">
        {#if judged}
          <span class="score">
            <span class="score__label">Score</span>
            <span class="score__value">{Math.round(response.score)}</span>
            <span class="score__of">/ 100</span>
          </span>
        {/if}
        <span class="score">
          <span class="score__label">Confidence</span>
          <span class="score__value">{Math.round(response.confidence * 100)}%</span>
        </span>
        {#if response.consensus !== undefined}
          <span class="score">
            <span class="score__label">Consensus</span>
            <span class="score__value">{Math.round(response.consensus * 100)}%</span>
          </span>
        {/if}
      </div>
    </div>

    <ol class="cards" aria-label="Candidates">
      {#each response.candidates as c (c.id)}
        <li
          class="card"
          class:card--selected={c.selected}
          class:card--failed={c.status !== "success"}
        >
          <header class="card__head">
            <span class="card__model">
              <span class="card__name">{c.model}</span>
              <span class="card__provider">{c.provider}{c.tier ? ` · ${c.tier}` : ""}</span>
            </span>
            {#if c.selected}
              <span class="card__chosen"><AppIcon name="check" size={12} /> Chosen</span>
            {:else if c.status !== "success"}
              <StatusPill tone={tone(c.status)} label={c.status} />
            {/if}
          </header>
          {#if c.score !== undefined}
            <div class="card__score">
              <Progress value={c.score} ariaLabel="Judge score {c.score} of 100" />
              <span class="card__score-value">{Math.round(c.score)}</span>
            </div>
          {/if}
          {#if c.status === "success"}
            <div class="card__content">
              <MarkdownText markdown={c.content} />
            </div>
          {:else}
            <p class="card__error">{c.error ?? "No answer."}</p>
          {/if}
          <footer class="card__foot">
            <span>{formatMs(c.responseTime)}</span>
            {#if c.usage}<span>{formatTokens(c.usage.totalTokens)} tokens</span>{/if}
          </footer>
        </li>
      {/each}
    </ol>

    {#if response.judges.length}
      <div class="judges">
        {#each response.judges as j, i (i)}
          <div class="judge">
            <span class="judge__who">
              <AppIcon name="decide" size={14} />
              Judge {response.judges.length > 1 ? i + 1 : ""} · {j.judgeModel}
              <span class="judge__dim">({j.judgeProvider}) · {j.criteria.join(", ")}</span>
            </span>
            {#if j.reasoning}<p class="judge__why">{j.reasoning}</p>{/if}
            <span class="judge__dim">
              {j.ranking ? `ranking ${j.ranking.join(" › ")}` : ""}
              {j.confidenceInJudgment !== undefined
                ? ` · judge confidence ${Math.round(j.confidenceInJudgment * 100)}%`
                : ""}
              · {formatMs(j.judgeTime)}
            </span>
          </div>
        {/each}
      </div>
    {:else}
      <p class="reasoning">{response.reasoning}</p>
    {/if}

    {#if selected}
      <section class="chosen" aria-label="Chosen answer">
        <span class="chosen__label">Result · {selected.model}</span>
        <div class="chosen__content"><MarkdownText markdown={response.content} /></div>
      </section>
    {/if}

    {#if preferences.developerMode}
      <div class="raw">
        {#if request}<RawJson label="request" value={request} />{/if}
        <RawJson label="WorkflowConfig" value={response.config} />
        <RawJson label="response" value={response} />
      </div>
    {/if}
  {:else if !error}
    <EmptyPanel
      icon="workflows"
      title={running ? "Running…" : "No run yet"}
      body={running
        ? "Every candidate is answering; then the judge reads them all."
        : "Pick a kind, write the prompt, tick the candidates, then press Run. Each candidate's answer comes back with its score and the chosen one marked."}
    />
  {/if}
</div>

<style>
  .results {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
  }
  .summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--nl-space-3) var(--nl-space-5);
  }
  .summary__facts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2) var(--nl-space-3);
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-2);
  }
  .fact {
    font-variant-numeric: tabular-nums;
  }
  .fact--dim {
    color: var(--nl-ink-3);
  }
  .summary__scores {
    display: flex;
    gap: var(--nl-space-5);
  }
  .score {
    display: grid;
    line-height: var(--nl-leading-tight);
  }
  .score__label {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-medium);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .score__value {
    font-size: var(--nl-text-xl);
    font-weight: var(--nl-weight-semibold);
    font-variant-numeric: tabular-nums;
  }
  .score__of {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: var(--nl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .card {
    display: grid;
    grid-template-rows: auto auto 1fr auto;
    gap: var(--nl-space-2);
    padding: var(--nl-space-3) var(--nl-space-4);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface-2);
    min-width: 0;
  }
  .card--selected {
    border-color: var(--nl-accent);
    box-shadow: var(--nl-shadow-1);
    background: var(--nl-surface);
  }
  .card--failed {
    opacity: 0.8;
  }
  .card__head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .card__model {
    display: grid;
    min-width: 0;
  }
  .card__name {
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-semibold);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card__provider {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .card__chosen {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    flex: none;
    padding: 2px var(--nl-space-2);
    border-radius: var(--nl-radius-pill);
    background: var(--nl-accent);
    color: var(--nl-ink-inverse);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-semibold);
  }
  .card__score {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    --progress-container-width: 100%;
    --progress-track-height: 5px;
    --progress-track-background: var(--nl-surface-3);
    --progress-bar-background: var(--nl-accent);
  }
  .card__score-value {
    flex: none;
    width: 3ch;
    text-align: right;
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-semibold);
    font-variant-numeric: tabular-nums;
  }
  .card__content {
    max-height: 260px;
    overflow: auto;
    font-size: var(--nl-text-sm);
    color: var(--nl-ink-2);
    --markdown-font-size: var(--nl-text-sm);
  }
  .card__error {
    margin: 0;
    color: var(--nl-err-ink);
    font-size: var(--nl-text-sm);
  }
  .card__foot {
    display: flex;
    gap: var(--nl-space-3);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
  }
  .judges {
    display: grid;
    gap: var(--nl-space-3);
  }
  .judge {
    display: grid;
    gap: var(--nl-space-1);
    padding: var(--nl-space-3) var(--nl-space-4);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface-2);
    font-size: var(--nl-text-sm);
  }
  .judge__who {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-1);
    color: var(--nl-ink);
    font-weight: var(--nl-weight-medium);
  }
  .judge__why {
    margin: 0;
    max-width: none;
    color: var(--nl-ink-2);
  }
  .judge__dim {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-regular);
  }
  .reasoning {
    margin: 0;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .chosen {
    display: grid;
    gap: var(--nl-space-2);
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
  }
  .chosen__label {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-medium);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .chosen__content {
    font-size: var(--nl-text-base);
  }
  .raw {
    display: grid;
    gap: var(--nl-space-4);
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
  }
</style>
