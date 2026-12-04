<script lang="ts">
  import { onMount } from "svelte";
  import { Button, Shimmer } from "@juspay/svelte-ui-components";
  import type {
    DashboardDecideRequest,
    DashboardDecideResponse,
    DashboardDecisionProviderInfo,
  } from "@nl-types";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import ProviderPicker from "$lib/components/decide/ProviderPicker.svelte";
  import QuestionsEditor from "$lib/components/decide/QuestionsEditor.svelte";
  import ResultPanel from "$lib/components/decide/ResultPanel.svelte";
  import StateEditor from "$lib/components/decide/StateEditor.svelte";
  import { describeError } from "$lib/api";
  import { decide as decideApi } from "$lib/api/decide";
  import { decideCliCode, decideSdkCode } from "$lib/components/decide/decideCode";
  import {
    buildRequest,
    estimateTokens,
    EXAMPLE_STATE,
    exampleQuestions,
    newQuestion,
    parseState,
    type QuestionDraft,
    type StateDraft,
  } from "$lib/components/decide/decideDraft";
  import { formatCount } from "$lib/utils/format";
  import { session } from "$lib/state/session.svelte";

  /**
   * Decide: one state, named typed questions, one calibrated answer each — a real `neurolink.decide()`
   * through the server. The form persists per browser so a half-built question set survives a reload.
   */
  const STORAGE_KEY = "nl.decide.draft";
  type Saved = { state: StateDraft; questions: QuestionDraft[]; provider: string };

  let stateDraft = $state<StateDraft>({ mode: "text", text: "" });
  let questions = $state<QuestionDraft[]>([newQuestion()]);
  let providerId = $state("");
  let model = $state("");

  let providers = $state<DashboardDecisionProviderInfo[]>([]);
  let providersLoading = $state(false);
  let providersError = $state<string | null>(null);

  let running = $state(false);
  let error = $state<string | null>(null);
  let result = $state<DashboardDecideResponse | null>(null);
  let sent = $state<DashboardDecideRequest | null>(null);
  let controller: AbortController | null = null;

  const provider = $derived(providers.find((p) => p.id === providerId));
  const parsed = $derived(parseState(stateDraft));
  const estimate = $derived(estimateTokens(parsed.text));
  const built = $derived(buildRequest(stateDraft, questions, provider, model.trim() || undefined));
  const canDecide = $derived(!running && built.request !== null);

  /** The pre-flight check, as the SDK runs it: estimated state tokens against the provider's window. */
  const overLimit = $derived.by(() => {
    const max = provider?.limits?.maxStateTokens;
    if (!provider || max === undefined || estimate <= max) return null;
    return {
      max,
      advisory: provider.limits?.advisory === true,
      name: provider.name,
      model: provider.model,
    };
  });

  /** What the last answer said the provider reads; until then nothing is blocked, the server says no. */
  const lastLimits = $derived(result && result.provider === providerId ? result.limits : undefined);
  const supportsValue = $derived(lastLimits?.questionTypes?.includes("value") ?? true);
  const supportsUnknown = $derived(lastLimits?.questionTypes?.includes("choice-unknown") ?? true);

  /** Code for the current form when it is complete, else for the last request sent, else a sketch. */
  const codeRequest = $derived<DashboardDecideRequest>(
    built.request ??
      sent ?? {
        state: parsed.ok ? parsed.value : stateDraft.text || "The content to judge",
        questions: { urgent: { type: "boolean", question: "Is this urgent?" } },
        ...(providerId ? { provider: providerId } : {}),
      },
  );
  const sdk = $derived(decideSdkCode(codeRequest));
  const cli = $derived(decideCliCode(codeRequest));

  async function loadProviders(): Promise<void> {
    providersLoading = true;
    providersError = null;
    try {
      providers = await decideApi.providers();
      if (!providerId || !providers.some((p) => p.id === providerId)) {
        providerId =
          providers.find((p) => p.isDefault && p.configured)?.id ??
          providers.find((p) => p.configured)?.id ??
          providers[0]?.id ??
          "";
      }
    } catch (e) {
      providersError = describeError(e);
    } finally {
      providersLoading = false;
    }
  }

  function restore(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<Saved>;
      if (saved.state && (saved.state.mode === "json" || saved.state.mode === "text")) {
        stateDraft = { mode: saved.state.mode, text: String(saved.state.text ?? "") };
      }
      if (Array.isArray(saved.questions) && saved.questions.length) {
        questions = saved.questions.map(({ key: _key, ...rest }) => newQuestion(rest));
      }
      if (typeof saved.provider === "string") providerId = saved.provider;
    } catch {
      /* a stale or unreadable draft starts fresh */
    }
  }

  function persist(): void {
    try {
      const saved: Saved = { state: stateDraft, questions, provider: providerId };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch {
      /* private mode */
    }
  }

  onMount(() => {
    restore();
    void loadProviders();
    return () => controller?.abort();
  });

  function loadExample(): void {
    stateDraft = { ...EXAMPLE_STATE };
    questions = exampleQuestions();
    persist();
  }

  function reset(): void {
    controller?.abort();
    stateDraft = { mode: "text", text: "" };
    questions = [newQuestion()];
    model = "";
    result = null;
    sent = null;
    error = null;
    running = false;
    persist();
  }

  async function run(): Promise<void> {
    const request = built.request;
    if (!request || running) return;
    controller?.abort();
    const own = new AbortController();
    controller = own;
    running = true;
    error = null;
    try {
      const response = await decideApi.run(request, own.signal);
      result = response;
      sent = request;
    } catch (e) {
      if (!own.signal.aborted) error = describeError(e);
    } finally {
      if (controller === own) running = false;
      void session.refresh();
    }
  }

  function cancel(): void {
    controller?.abort();
    controller = null;
    running = false;
  }
</script>

<svelte:head>
  <title>Decide · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Decide"
    lead="One state, typed questions, calibrated answers in a single pass — a probability, a ranked choice, a level or a value, never free text."
  >
    {#snippet actions()}
      <Button text="Reset" variant="ghost" size="sm" onclick={reset} disabled={running} />
    {/snippet}
  </PageHeader>

  <div class="decide">
    <div class="decide__form">
      <Panel title="State" hint="what every question is asked about">
        <StateEditor
          draft={stateDraft}
          onchange={(next) => {
            stateDraft = next;
            persist();
          }}
          estimatedTokens={estimate}
          disabled={running}
        />
      </Panel>

      <Panel title="Questions" hint="one calibrated answer each">
        {#snippet actions()}
          <Button
            text="Load example"
            variant="ghost"
            size="sm"
            onclick={loadExample}
            disabled={running}
          />
        {/snippet}
        <QuestionsEditor
          {questions}
          rowProblems={built.rowProblems}
          {supportsValue}
          {supportsUnknown}
          maxQuestions={provider?.limits?.advisory ? undefined : provider?.limits?.maxQuestions}
          onchange={(next) => {
            questions = next;
            persist();
          }}
          disabled={running}
        />
      </Panel>
    </div>

    <aside class="decide__aside" aria-label="Decision provider and result">
      <Panel title="Decision provider" hint="which model answers, and what it can read">
        {#if providersLoading && providers.length === 0}
          <div class="loading" aria-busy="true">
            <Shimmer />
            <Shimmer />
          </div>
        {:else if providersError && providers.length === 0}
          <Notice tone="err" title="Could not load the roster.">
            {providersError}
            {#snippet action()}
              <Button text="Retry" variant="ghost" size="sm" onclick={() => void loadProviders()} />
            {/snippet}
          </Notice>
        {:else}
          <div class="provider">
            <ProviderPicker
              {providers}
              selectedId={providerId}
              {model}
              onselect={(id) => {
                providerId = id;
                persist();
              }}
              onmodel={(m) => (model = m)}
              disabled={running}
            />
            {#if providers.length && !providers.some((p) => p.configured)}
              <Notice tone="warn" title="No decision provider is configured.">
                Set a key on the server (TypeSafe, Laya, XOR, SubQ, Perplexity, Cloudflare Clef,
                OpenAI Decisions or ScaleDown). Until then every decision fails open.
              </Notice>
            {/if}
            {#if overLimit}
              <Notice tone="warn" title="The state is over the provider's window.">
                About {formatCount(estimate)} estimated tokens; {overLimit.name} reads at most
                {formatCount(overLimit.max)}{#if overLimit.model}&nbsp;on {overLimit.model}{/if}.
                {overLimit.advisory
                  ? "The figure is advisory, so the provider's server will refuse the request."
                  : "NeuroLink refuses the request before it is sent."}
              </Notice>
            {/if}
            <div class="run">
              <Button
                text={running ? "Deciding…" : "Decide"}
                variant="primary"
                loading={running}
                disabled={!canDecide}
                onclick={() => void run()}
              />
              {#if running}
                <Button text="Cancel" variant="ghost" size="sm" onclick={cancel} />
              {:else if built.problems[0]}
                <span class="run__problem">{built.problems[0]}</span>
              {/if}
              <ShowAsCode {sdk} {cli} />
            </div>
          </div>
        {/if}
      </Panel>

      <Panel title="Result" hint={result ? "as the model answered" : undefined}>
        <ResultPanel request={sent} response={result} {error} {running} {providers} />
      </Panel>
    </aside>
  </div>
</div>

<style>
  .decide {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(360px, 440px);
    gap: var(--nl-space-5);
    align-items: start;
  }
  .decide__form,
  .decide__aside {
    display: grid;
    gap: var(--nl-space-5);
    min-width: 0;
  }
  .provider {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
  }
  .loading {
    display: grid;
    gap: var(--nl-space-3);
    --shimmer-width: 100%;
    --shimmer-height: 36px;
    --shimmer-border-radius: var(--nl-radius-md);
  }
  .run {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-3);
    padding-top: var(--nl-space-2);
  }
  .run__problem {
    flex: 1 1 12ch;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  @media (max-width: 1100px) {
    .decide {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
