<script lang="ts">
  import { onMount } from "svelte";
  import { Button, Checkbox, Input, Select, Shimmer } from "@juspay/svelte-ui-components";
  import type {
    DashboardWorkflowKindInfo,
    DashboardWorkflowRunRequest,
    DashboardWorkflowRunResponse,
  } from "@nl-types";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import CandidatePicker from "$lib/components/workflows/CandidatePicker.svelte";
  import RunResults from "$lib/components/workflows/RunResults.svelte";
  import { describeError, isRouteMissing } from "$lib/api";
  import NotOnServer from "$lib/components/common/NotOnServer.svelte";
  import { workflows as workflowsApi } from "$lib/api/workflows";
  import { workflowSdkCode } from "$lib/components/workflows/workflowsCode";
  import {
    buildRequest,
    EXAMPLE_PROMPT,
    KIND_IDS,
    activeModelChoices,
    newDraft,
    type WorkflowDraft,
  } from "$lib/components/workflows/workflowsMeta";
  import { activeProviders } from "$lib/state/activeProviders.svelte";
  import { catalog } from "$lib/state/catalog.svelte";
  import { preferences } from "$lib/state/preferences.svelte";
  import { session } from "$lib/state/session.svelte";

  /**
   * Workflows: one prompt, several candidate models, a judge (or several, or none) — ensemble,
   * consensus, fallback, multi-judge or adaptive, each a shape of one SDK `WorkflowConfig`. The form
   * persists per browser so a candidate set survives a reload.
   */
  const STORAGE_KEY = "nl.workflows.draft";

  let draft = $state<WorkflowDraft>(newDraft());
  let kinds = $state<DashboardWorkflowKindInfo[]>([]);
  let kindsError = $state<string | null>(null);
  /** The server has no route for this feature yet. */
  let unavailable = $state(false);

  let running = $state(false);
  let error = $state<string | null>(null);
  let result = $state<DashboardWorkflowRunResponse | null>(null);
  let sent = $state<DashboardWorkflowRunRequest | null>(null);
  let controller: AbortController | null = null;

  const info = $derived(kinds.find((k) => k.id === draft.kind));
  const choices = $derived(activeModelChoices(activeProviders.active));
  const judgeItems = $derived([
    { id: "", label: "Choose a judge" },
    ...choices.map((c) => ({ id: c.key, label: c.label })),
  ]);
  const kindItems = $derived(
    kinds.length
      ? kinds.map((k) => ({ id: k.id, label: k.name }))
      : KIND_IDS.map((id) => ({ id, label: id })),
  );
  const built = $derived(buildRequest(draft, info, choices));
  const canRun = $derived(!running && built.request !== null);
  const tiered = $derived(info?.sdkType === "chain" || info?.sdkType === "adaptive");

  /** Code for the current form when complete, else the last request, else a sketch. */
  const codeRequest = $derived<DashboardWorkflowRunRequest>(
    built.request ??
      sent ?? {
        kind: draft.kind,
        prompt: draft.prompt.trim() || EXAMPLE_PROMPT,
        candidates: [
          { provider: "anthropic", model: "claude-sonnet-5-5" },
          { provider: "openai", model: "gpt-5.1" },
          { provider: "vertex", model: "gemini-3-pro" },
        ],
        ...(info?.judges === "none"
          ? {}
          : {
              judges: [
                { provider: "anthropic", model: "claude-haiku-5-5" },
                ...(info?.judges === "multi" ? [{ provider: "openai", model: "gpt-5.1" }] : []),
              ],
            }),
      },
  );
  const sdk = $derived(workflowSdkCode(codeRequest, info));

  function restore(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<WorkflowDraft>;
      const base = newDraft();
      draft = {
        ...base,
        ...saved,
        kind: saved.kind && KIND_IDS.includes(saved.kind) ? saved.kind : base.kind,
        candidates: Array.isArray(saved.candidates)
          ? saved.candidates.filter((c) => typeof c === "string")
          : [],
        judges: Array.isArray(saved.judges)
          ? saved.judges.filter((c) => typeof c === "string")
          : [],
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

  function update(patch: Partial<WorkflowDraft>): void {
    draft = { ...draft, ...patch };
    persist();
  }

  async function loadKinds(): Promise<void> {
    kindsError = null;
    try {
      kinds = await workflowsApi.kinds();
    } catch (e) {
      if (isRouteMissing(e)) unavailable = true;
      kindsError = describeError(e);
    }
  }

  onMount(() => {
    restore();
    void loadKinds();
    void activeProviders.load();
    return () => controller?.abort();
  });

  function loadExample(): void {
    const first = choices.slice(0, 3).map((c) => c.key);
    const judge =
      choices.find((c) => !first.slice(0, 2).includes(c.key))?.key ?? choices[0]?.key ?? "";
    update({
      prompt: EXAMPLE_PROMPT,
      candidates: first,
      judge,
      judges: choices.slice(-2).map((c) => c.key),
    });
  }

  function reset(): void {
    controller?.abort();
    draft = { ...newDraft(), kind: draft.kind };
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
      result = await workflowsApi.run(request.kind, request, own.signal);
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
  <title>Workflows · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Workflows"
    lead="One prompt, several models, a judge: ensemble, consensus, fallback, multi-judge or adaptive runs across the providers this server has keys for, with every candidate's answer and score shown."
  >
    {#snippet actions()}
      <Button
        text="Load example"
        variant="ghost"
        size="sm"
        onclick={loadExample}
        disabled={running || choices.length === 0}
      />
      <Button text="Reset" variant="ghost" size="sm" onclick={reset} disabled={running} />
    {/snippet}
  </PageHeader>
  {#if unavailable}
    <NotOnServer feature="Workflows" />
  {:else}
    <div class="workflows">
      <div class="workflows__form">
        <Panel title="Workflow" hint="which shape of run">
          <div class="form">
            <div class="field">
              <span class="field__label" id="wf-kind">Kind</span>
              <Select
                items={kindItems}
                value={[draft.kind]}
                onchange={(v: string[]) => {
                  const next = KIND_IDS.find((k) => k === v[0]);
                  if (next) update({ kind: next });
                }}
                ariaLabelledby="wf-kind"
                disabled={running}
              />
              {#if kindsError}
                <Notice tone="warn" title="Could not load the kinds.">
                  {kindsError}
                  {#snippet action()}
                    <Button
                      text="Retry"
                      variant="ghost"
                      size="sm"
                      onclick={() => void loadKinds()}
                    />
                  {/snippet}
                </Notice>
              {:else if info}
                <p class="field__explain">{info.description}</p>
                {#if info.prebuilt.length}
                  <span class="field__hint">
                    Prebuilt of this shape: {info.prebuilt.map((p) => `\`${p}\``).join(", ")} — the same
                    config, pre-registered.
                  </span>
                {/if}
              {/if}
            </div>

            <div class="field">
              <Input
                label="Prompt"
                value={draft.prompt}
                placeholder={EXAMPLE_PROMPT}
                useTextArea={true}
                rows={4}
                autoResize={true}
                maxRows={14}
                maxLength={20000}
                showCount={true}
                oninput={(v: string) => update({ prompt: v })}
                disable={running}
              />
            </div>

            {#if preferences.developerMode}
              <div class="advanced">
                <span class="advanced__title">Advanced</span>
                <div class="field">
                  <Input
                    label="System prompt (every candidate)"
                    value={draft.systemPrompt}
                    placeholder="defaultSystemPrompt — none"
                    useTextArea={true}
                    rows={2}
                    autoResize={true}
                    maxRows={8}
                    maxLength={8000}
                    oninput={(v: string) => update({ systemPrompt: v })}
                    disable={running}
                  />
                </div>
                <div class="field">
                  <Input
                    label="Timeout (ms)"
                    value={String(draft.timeoutMs)}
                    dataType="number"
                    min={1000}
                    max={300000}
                    oninput={(v: string) => {
                      const n = Number(v);
                      if (Number.isFinite(n) && n > 0) update({ timeoutMs: n });
                    }}
                    disable={running}
                  />
                </div>
              </div>
            {/if}
          </div>
        </Panel>

        <Panel
          title="Candidates"
          hint={tiered ? "tick in tier order — first tier runs first" : "all answer in parallel"}
        >
          {#if (catalog.loading || activeProviders.loading) && choices.length === 0}
            <div class="loading" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /></div>
          {:else if catalog.error && choices.length === 0}
            <Notice tone="err" title="Could not load the provider catalog.">
              {catalog.error}
              {#snippet action()}
                <Button
                  text="Retry"
                  variant="ghost"
                  size="sm"
                  onclick={() => void catalog.load(true)}
                />
              {/snippet}
            </Notice>
          {:else if choices.length === 0}
            <Notice tone="warn" title="No provider is available right now.">
              A workflow needs at least two models from providers that answer their check now.
              {#each [...activeProviders.refused, ...activeProviders.unreachable] as c (c.info.id)}
                <span>{c.info.name}: {c.models.reason ?? "not available"}.</span>
              {/each}
              <a href="/settings#keys">Add your own key or endpoint in Settings →</a>
            </Notice>
          {:else}
            <CandidatePicker
              {choices}
              selected={draft.candidates}
              ordered={tiered}
              disabled={running}
              onchange={(next) => update({ candidates: next })}
            />
            {#if info && draft.candidates.length < info.minModels}
              <span class="field__hint">{info.name} needs at least {info.minModels}.</span>
            {/if}
          {/if}
        </Panel>

        {#if info && info.judges !== "none"}
          <Panel
            title={info.judges === "multi" ? "Judges" : "Judge"}
            hint={info.judges === "multi"
              ? "two or more, scores averaged"
              : "scores every answer, picks one"}
          >
            <div class="form">
              {#if info.judges === "single"}
                <div class="field">
                  <span class="field__label" id="wf-judge">Judge model</span>
                  <Select
                    items={judgeItems}
                    value={[draft.judge]}
                    onchange={(v: string[]) => update({ judge: v[0] ?? "" })}
                    ariaLabelledby="wf-judge"
                    disabled={running || choices.length === 0}
                  />
                </div>
              {:else}
                <CandidatePicker
                  {choices}
                  selected={draft.judges}
                  disabled={running}
                  onchange={(next) => update({ judges: next })}
                />
              {/if}
              <div class="field">
                <Input
                  label="Criteria"
                  value={draft.criteria}
                  placeholder="accuracy, clarity, completeness"
                  maxLength={300}
                  oninput={(v: string) => update({ criteria: v })}
                  disable={running}
                />
                <span class="field__hint"
                  >Comma-separated; the judge scores 0–100 against them.</span
                >
              </div>
              {#if preferences.developerMode}
                <div class="field field--check">
                  <Checkbox
                    text="Blind evaluation (hide provider names from the judge)"
                    checked={draft.blindEvaluation}
                    onclick={(on: boolean) => update({ blindEvaluation: on })}
                    disabled={running}
                  />
                </div>
              {/if}
            </div>
          </Panel>
        {/if}

        <div class="run">
          <Button
            text={running ? "Running…" : "Run"}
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
          <ShowAsCode {sdk} />
        </div>
      </div>

      <aside class="workflows__aside" aria-label="Run results">
        <Panel title="Results" hint={result ? "every candidate, then the judge" : undefined}>
          <RunResults request={sent} response={result} {error} {running} />
        </Panel>
      </aside>
    </div>
  {/if}
</div>

<style>
  .workflows {
    display: grid;
    grid-template-columns: minmax(300px, 2fr) minmax(0, 3fr);
    gap: var(--nl-space-5);
    align-items: start;
  }
  .workflows__form,
  .workflows__aside {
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
  }
  .field {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .field--check {
    font-size: var(--nl-text-sm);
  }
  .field__label {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .field__explain {
    margin: 0;
    max-width: none;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    line-height: var(--nl-leading-normal);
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
    .workflows {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
