<script lang="ts">
  import type {
    DashboardDecideRequest,
    DashboardDecideResponse,
    DashboardDecisionProviderInfo,
  } from "@nl-types";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import AnswerRow from "./AnswerRow.svelte";
  import { formatMs, formatTokens } from "$lib/utils/format";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * What the decision model answered, one row per question in the order asked, then the facts of the
   * call: provider, resolved model, latency, tokens. Developer mode adds the wire objects.
   */
  type Props = {
    request: DashboardDecideRequest | null;
    response: DashboardDecideResponse | null;
    error: string | null;
    running: boolean;
    providers: DashboardDecisionProviderInfo[];
  };
  let { request, response, error, running, providers }: Props = $props();

  const providerName = $derived(
    response ? (providers.find((p) => p.id === response.provider)?.name ?? response.provider) : "",
  );
  const order = $derived(
    response
      ? [
          ...Object.keys(request?.questions ?? {}).filter((k) => k in response.answers),
          ...Object.keys(response.answers).filter((k) => !(k in (request?.questions ?? {}))),
        ]
      : [],
  );
  const usageLine = $derived(
    response?.usage
      ? `${formatTokens(response.usage.inputTokens)} in · ${formatTokens(response.usage.outputTokens)} out`
      : "",
  );
</script>

<div class="result" aria-live="polite" aria-busy={running}>
  {#if error}
    <Notice tone="err" title="The decision failed.">{error}</Notice>
  {/if}

  {#if response}
    <div class="result__meta">
      <StatusPill tone="ok" label={providerName} detail={response.model} />
      <span class="result__fact">{formatMs(response.latencyMs)}</span>
      {#if response.upstreamMs !== undefined}
        <span class="result__fact result__fact--dim">{formatMs(response.upstreamMs)} upstream</span>
      {/if}
      {#if usageLine}<span class="result__fact">{usageLine} tokens</span>{/if}
    </div>
    <div class="result__answers">
      {#each order as name (name)}
        {@const answer = response.answers[name]}
        {#if answer}
          <AnswerRow {name} question={request?.questions[name]} {answer} />
        {/if}
      {/each}
    </div>
    {#if preferences.developerMode}
      <div class="result__raw">
        {#if request}<RawJson label="request" value={request} />{/if}
        <RawJson label="response" value={response} />
      </div>
    {/if}
  {:else if !error}
    <EmptyPanel
      icon="decide"
      title={running ? "Deciding…" : "No decision yet"}
      body={running
        ? "One request, every question answered in a single pass."
        : "Fill the state and the questions, then press Decide. Each answer comes back with its probability or confidence."}
    />
  {/if}
</div>

<style>
  .result {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
  }
  .result__meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2) var(--nl-space-3);
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-2);
  }
  .result__fact {
    font-variant-numeric: tabular-nums;
  }
  .result__fact--dim {
    color: var(--nl-ink-3);
  }
  .result__answers {
    display: grid;
    min-width: 0;
  }
  .result__raw {
    display: grid;
    gap: var(--nl-space-4);
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
  }
</style>
