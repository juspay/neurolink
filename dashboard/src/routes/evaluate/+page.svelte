<script lang="ts">
  import { onMount } from "svelte";
  import { Button, Input, Select, Shimmer, Slider } from "@juspay/svelte-ui-components";
  import type {
    DashboardEvaluatePresetInfo,
    DashboardEvaluateRequest,
    DashboardEvaluateResponse,
    DashboardEvaluateScorerInfo,
  } from "@nl-types";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import ScorerPicker from "$lib/components/evaluate/ScorerPicker.svelte";
  import ScoreRows from "$lib/components/evaluate/ScoreRows.svelte";
  import { describeError, isRouteMissing } from "$lib/api";
  import NotOnServer from "$lib/components/common/NotOnServer.svelte";
  import { evaluate as evaluateApi } from "$lib/api/evaluate";
  import { evaluateCliCode, evaluateSdkCode } from "$lib/components/evaluate/evaluateCode";
  import {
    buildRequest,
    DEFAULT_PASS_THRESHOLD,
    type EvaluateDraft,
    EXAMPLE,
    newDraft,
    presentFields,
  } from "$lib/components/evaluate/evaluateMeta";
  import { preferences } from "$lib/state/preferences.svelte";
  import { session } from "$lib/state/session.svelte";

  /**
   * Evaluate: score a response with the RAGAS-style scorers — a preset pipeline or a hand-picked set —
   * and read each scorer's 0–1 score and its reasoning. The form persists per browser so a pasted
   * response survives a reload.
   */
  const STORAGE_KEY = "nl.evaluate.draft";
  const CUSTOM = "__custom";

  let draft = $state<EvaluateDraft>(newDraft());
  let scorers = $state<DashboardEvaluateScorerInfo[]>([]);
  let presets = $state<DashboardEvaluatePresetInfo[]>([]);
  let rosterLoading = $state(true);
  let rosterError = $state<string | null>(null);
  /** The server has no route for this feature yet. */
  let unavailable = $state(false);

  let running = $state(false);
  let error = $state<string | null>(null);
  let result = $state<DashboardEvaluateResponse | null>(null);
  let sent = $state<DashboardEvaluateRequest | null>(null);
  let controller: AbortController | null = null;

  const preset = $derived(presets.find((p) => p.id === draft.preset));
  const presetItems = $derived([
    ...presets.map((p) => ({ id: p.id, label: `${p.id} · ${p.scorers.length} scorers` })),
    { id: CUSTOM, label: "Custom · pick scorers" },
  ]);
  const present = $derived(presentFields(draft));
  const selectedIds = $derived(preset ? preset.scorers.map((s) => s.id) : draft.scorers);
  const built = $derived(buildRequest(draft, scorers, presets));
  const canRun = $derived(!running && built.request !== null);
  const threshold = $derived(
    draft.passThreshold ?? preset?.passThreshold ?? DEFAULT_PASS_THRESHOLD,
  );
  const judgeCalls = $derived(
    selectedIds.filter((id) => scorers.find((s) => s.id === id)?.type === "llm").length,
  );

  const codeRequest = $derived<DashboardEvaluateRequest>(
    built.request ??
      sent ?? {
        query: draft.query.trim() || EXAMPLE.query,
        response: draft.response.trim() || EXAMPLE.response,
        ...(preset
          ? { preset: preset.id }
          : { scorers: draft.scorers.length ? draft.scorers : ["hallucination", "toxicity"] }),
      },
  );
  const sdk = $derived(evaluateSdkCode(codeRequest));
  const cli = $derived(evaluateCliCode(codeRequest));

  function restore(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<EvaluateDraft>;
      const base = newDraft();
      draft = {
        ...base,
        ...saved,
        scorers: Array.isArray(saved.scorers)
          ? saved.scorers.filter((s) => typeof s === "string")
          : [],
        passThreshold: typeof saved.passThreshold === "number" ? saved.passThreshold : null,
      };
    } catch {
      /* a stale draft starts fresh */
    }
  }

  function persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(draft));
    } catch {
      /* private mode */
    }
  }

  function update(patch: Partial<EvaluateDraft>): void {
    draft = { ...draft, ...patch };
    persist();
  }

  async function loadRoster(): Promise<void> {
    rosterLoading = true;
    rosterError = null;
    try {
      [scorers, presets] = await Promise.all([evaluateApi.scorers(), evaluateApi.presets()]);
      if (draft.preset && !presets.some((p) => p.id === draft.preset)) update({ preset: "" });
    } catch (e) {
      if (isRouteMissing(e)) unavailable = true;
      rosterError = describeError(e);
    } finally {
      rosterLoading = false;
    }
  }

  onMount(() => {
    restore();
    void loadRoster();
    return () => controller?.abort();
  });

  function loadExample(): void {
    update({ ...EXAMPLE, preset: "rag" });
  }

  function reset(): void {
    controller?.abort();
    draft = newDraft();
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
      result = await evaluateApi.run(request, own.signal);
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
  <title>Evaluate · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Evaluate"
    lead="Score a response the way the auto-evaluation engine does: RAGAS-style scorers, a preset pipeline or your own set, each returning a 0–1 score and the reason for it."
  >
    {#snippet actions()}
      <Button
        text="Load example"
        variant="ghost"
        size="sm"
        onclick={loadExample}
        disabled={running}
      />
      <Button text="Reset" variant="ghost" size="sm" onclick={reset} disabled={running} />
    {/snippet}
  </PageHeader>
  {#if unavailable}
    <NotOnServer feature="Evaluate" />
  {:else}
    <div class="evaluate">
      <div class="evaluate__form">
        <Panel title="Inputs" hint="what the scorers read">
          <div class="form">
            <div class="field">
              <Input
                label="Prompt"
                value={draft.query}
                placeholder={EXAMPLE.query}
                useTextArea={true}
                rows={2}
                autoResize={true}
                maxRows={8}
                maxLength={20000}
                oninput={(v: string) => update({ query: v })}
                disable={running}
              />
            </div>
            <div class="field">
              <Input
                label="Response"
                value={draft.response}
                placeholder="The model's answer to score"
                useTextArea={true}
                rows={5}
                autoResize={true}
                maxRows={16}
                maxLength={40000}
                showCount={true}
                oninput={(v: string) => update({ response: v })}
                disable={running}
              />
            </div>
            <div class="field">
              <Input
                label="Context (optional)"
                value={draft.context}
                placeholder="Retrieved passages the response was grounded in — one per blank line"
                useTextArea={true}
                rows={3}
                autoResize={true}
                maxRows={12}
                maxLength={60000}
                oninput={(v: string) => update({ context: v })}
                disable={running}
              />
              <span class="field__hint"
                >Needed by faithfulness, context relevancy and precision, summarization.</span
              >
            </div>
            <div class="field">
              <Input
                label="Reference answer (optional)"
                value={draft.groundTruth}
                placeholder="The expected answer, for content similarity"
                useTextArea={true}
                rows={2}
                autoResize={true}
                maxRows={8}
                maxLength={20000}
                oninput={(v: string) => update({ groundTruth: v })}
                disable={running}
              />
            </div>
          </div>
        </Panel>

        <Panel title="Scorers" hint={preset ? `${preset.description}` : "pick what to measure"}>
          {#if rosterLoading}
            <div class="loading" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /></div>
          {:else if rosterError}
            <Notice tone="err" title="Could not load the scorers.">
              {rosterError}
              {#snippet action()}
                <Button text="Retry" variant="ghost" size="sm" onclick={() => void loadRoster()} />
              {/snippet}
            </Notice>
          {:else}
            <div class="form">
              <div class="field">
                <span class="field__label" id="eval-preset">Preset</span>
                <Select
                  items={presetItems}
                  value={[draft.preset || CUSTOM]}
                  onchange={(v: string[]) =>
                    update({ preset: v[0] === CUSTOM ? "" : (v[0] ?? "") })}
                  ariaLabelledby="eval-preset"
                  disabled={running}
                />
                {#if preset}
                  <span class="field__hint">
                    {preset.aggregation} aggregation · passes at {preset.passThreshold?.toFixed(
                      2,
                    ) ?? "0.70"}
                    {preset.executionMode === "sequential" ? " · runs sequentially" : ""}
                    · {judgeCalls} judge {judgeCalls === 1 ? "call" : "calls"}
                  </span>
                {:else}
                  <span class="field__hint">
                    Average of the ticked scorers · {judgeCalls} judge {judgeCalls === 1
                      ? "call"
                      : "calls"}
                  </span>
                {/if}
              </div>

              <ScorerPicker
                {scorers}
                selected={selectedIds}
                {present}
                locked={preset !== undefined}
                disabled={running}
                onchange={(next) => update({ scorers: next })}
              />

              {#if preferences.developerMode}
                <div class="advanced">
                  <span class="advanced__title">Advanced</span>
                  <div class="field">
                    <span class="field__label"
                      >Pass threshold <span class="field__value"
                        >{threshold.toFixed(2)}{draft.passThreshold === null
                          ? " · default"
                          : ""}</span
                      ></span
                    >
                    <Slider
                      value={threshold}
                      min={0}
                      max={1}
                      step={0.05}
                      ariaLabel="Pass threshold"
                      onchange={(v: number) => update({ passThreshold: v })}
                      disabled={running}
                    />
                  </div>
                </div>
              {/if}
            </div>
          {/if}
        </Panel>

        {#if built.warnings.length}
          <Notice tone="warn" title="Some scorers lack an input.">
            {built.warnings.join(" ")} They run anyway and report the gap as an error, as the pipeline
            does.
          </Notice>
        {/if}

        <div class="run">
          <Button
            text={running ? "Scoring…" : "Evaluate"}
            variant="primary"
            loading={running}
            disabled={!canRun}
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

      <aside class="evaluate__aside" aria-label="Scores">
        <Panel title="Scores" hint={result ? "one row per scorer" : undefined}>
          <ScoreRows request={sent} response={result} {error} {running} />
        </Panel>
      </aside>
    </div>
  {/if}
</div>

<style>
  .evaluate {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(360px, 480px);
    gap: var(--nl-space-5);
    align-items: start;
  }
  .evaluate__form,
  .evaluate__aside {
    display: grid;
    gap: var(--nl-space-5);
    min-width: 0;
  }
  .form {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
    --select-width: 100%;
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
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
  .loading {
    display: grid;
    gap: var(--nl-space-3);
    --shimmer-width: 100%;
    --shimmer-height: 22px;
    --shimmer-border-radius: var(--nl-radius-sm);
  }
  .run {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-3);
  }
  .run__problem {
    flex: 1 1 12ch;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  @media (max-width: 1100px) {
    .evaluate {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
