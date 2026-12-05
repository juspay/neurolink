<script lang="ts">
  import type { DashboardKnowledgeCollection } from "@nl-types";
  import { onMount } from "svelte";
  import { Button, Input, Select, Slider } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import ProviderModelPicker from "$lib/components/common/ProviderModelPicker.svelte";
  import { describeError } from "$lib/api";
  import {
    NOT_ACCEPTED_YET,
    STREAM_ROUTE_ACCEPTS,
    THINKING_LEVELS,
    parseSchema,
    supportsThinkingLevel,
    type ChatFallbackStep,
    type ChatSettings,
    type ChatThinkingLevel,
  } from "$lib/api/chat";
  import { knowledge as knowledgeApi } from "$lib/api/knowledge";
  import { skillLabel, skills as skillsApi, type SkillIndexItem } from "$lib/api/skills";
  import { tools as toolsApi, type ToolSummary } from "$lib/api/tools";
  import { activeProviders } from "$lib/state/activeProviders.svelte";
  import { catalog } from "$lib/state/catalog.svelte";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * The request a chat turn will make, as controls. Explorer mode shows provider, model, system prompt,
   * temperature, knowledge and skills; Developer mode adds an Advanced section. Every control is a real SDK
   * option; one the stream route does not take yet is shown disabled and says so, and nothing is sent for it.
   */
  type Props = {
    settings: ChatSettings;
    onchange: (next: ChatSettings) => void;
    disabled?: boolean;
  };
  let { settings, onchange, disabled = false }: Props = $props();

  const accepts = STREAM_ROUTE_ACCEPTS;

  type Remote<T> = { items: T[]; loading: boolean; error: string | null };
  let collections = $state<Remote<DashboardKnowledgeCollection>>({
    items: [],
    loading: true,
    error: null,
  });
  let skillList = $state<Remote<SkillIndexItem>>({ items: [], loading: true, error: null });
  let toolList = $state<Remote<ToolSummary>>({ items: [], loading: true, error: null });

  onMount(() => {
    void (async () => {
      const [k, s, t] = await Promise.allSettled([
        knowledgeApi.list(),
        skillsApi.list(),
        toolsApi.list(),
      ]);
      collections =
        k.status === "fulfilled"
          ? { items: k.value, loading: false, error: null }
          : { items: [], loading: false, error: describeError(k.reason) };
      skillList =
        s.status === "fulfilled"
          ? { items: s.value, loading: false, error: null }
          : { items: [], loading: false, error: describeError(s.reason) };
      toolList =
        t.status === "fulfilled"
          ? { items: t.value.tools, loading: false, error: null }
          : { items: [], loading: false, error: describeError(t.reason) };
    })();
  });

  const selected = $derived(settings.provider ? catalog.byId(settings.provider) : undefined);
  const temperature = $derived(settings.temperature ?? 0.7);

  /** Selected ids stay listed even when the server no longer has them, so they can be removed knowingly. */
  function withMissing(items: { id: string; label: string }[], chosen: string[] | undefined) {
    const extra = (chosen ?? [])
      .filter((id) => !items.some((i) => i.id === id))
      .map((id) => ({ id, label: `${id} · not on this server` }));
    return [...items, ...extra];
  }
  const collectionItems = $derived(
    withMissing(
      collections.items.map((c) => ({ id: c.id, label: c.name })),
      settings.collections,
    ),
  );
  const skillItems = $derived(
    withMissing(
      skillList.items.map((s) => ({ id: s.name, label: skillLabel(s) })),
      settings.skills,
    ),
  );

  const effectiveModel = $derived(
    settings.model ?? activeProviders.modelsOf(settings.provider)?.defaultModel,
  );
  const thinkingSupported = $derived(supportsThinkingLevel(settings.provider, effectiveModel));
  const thinkingItems = $derived([
    { id: "", label: "Provider default" },
    ...THINKING_LEVELS.map((l) => ({ id: l, label: l[0]?.toUpperCase() + l.slice(1) })),
  ]);

  const schemaState = $derived(parseSchema(settings.schema));

  const toolChoiceItems = $derived([
    { id: "", label: "Auto (default)" },
    { id: "none", label: "None · answer without tools" },
    { id: "required", label: "Required · must call a tool" },
    ...toolList.items.map((t) => ({ id: t.name, label: `Force ${t.name}` })),
  ]);

  // Fallback steps offer only what is active now, and a custom endpoint cannot be a fallback step:
  // the server resolves it for the first provider of a request only.
  const fallbackProviderItems = $derived(
    activeProviders.active
      .filter((c) => !c.info.custom)
      .map((c) => ({ id: c.info.id, label: c.info.name })),
  );
  const fallback = $derived(settings.fallback ?? []);

  function set<K extends keyof ChatSettings>(key: K, value: ChatSettings[K]): void {
    onchange({ ...settings, [key]: value });
  }
  function setChoice(next: { provider?: string; model?: string }): void {
    onchange({ ...settings, provider: next.provider, model: next.model });
  }
  function positiveInt(v: string): number | undefined {
    return /^\d+$/.test(v) && Number(v) > 0 ? Number(v) : undefined;
  }
  function setFallback(next: ChatFallbackStep[]): void {
    set("fallback", next.length ? next : undefined);
  }
  function setStep(index: number, step: ChatFallbackStep): void {
    setFallback(fallback.map((s, i) => (i === index ? step : s)));
  }
  function modelsOf(provider: string): { id: string; label: string }[] {
    const listing = activeProviders.modelsOf(provider);
    return [
      {
        id: "",
        label: listing?.defaultModel ? `Default · ${listing.defaultModel}` : "Provider default",
      },
      ...(listing?.models ?? [])
        .filter((m) => m !== listing?.defaultModel)
        .map((m) => ({ id: m, label: m })),
    ];
  }
</script>

{#snippet pending(accepted: boolean)}
  {#if !accepted}
    <span class="field__pending"><AppIcon name="info" size={14} />{NOT_ACCEPTED_YET}</span>
  {/if}
{/snippet}

<div class="settings" aria-label="Request settings">
  <ProviderModelPicker
    provider={settings.provider}
    model={settings.model}
    onchange={setChoice}
    {disabled}
  />

  <div class="field">
    <Input
      label="System prompt"
      value={settings.systemPrompt ?? ""}
      placeholder="How the model should behave. Leave empty for the server's default."
      useTextArea={true}
      rows={4}
      autoResize={true}
      maxRows={12}
      maxLength={20000}
      oninput={(v: string) => set("systemPrompt", v || undefined)}
      disable={disabled}
    />
  </div>

  <div class="field">
    <span class="field__label"
      >Temperature <span class="field__value">{temperature.toFixed(1)}</span></span
    >
    <Slider
      value={temperature}
      min={0}
      max={2}
      step={0.1}
      ariaLabel="Temperature"
      onchange={(v: number) => set("temperature", v)}
      {disabled}
    />
    <span class="field__hint">0 is deterministic; above 1 gets inventive.</span>
  </div>

  <div class="field">
    <span class="field__label">Knowledge</span>
    <Select
      items={collectionItems}
      value={settings.collections ?? []}
      multiple={true}
      placeholder={collections.loading
        ? "Loading collections…"
        : collectionItems.length
          ? "No collection"
          : "No collections yet"}
      onchange={(v: string[]) => set("collections", v.length ? v : undefined)}
      ariaLabel="Knowledge collections"
      disabled={disabled || !accepts.collections || collectionItems.length === 0}
    />
    {#if collections.error}<span class="field__hint">{collections.error}</span>{/if}
    {@render pending(accepts.collections)}
  </div>

  <div class="field">
    <span class="field__label">Skills</span>
    <Select
      items={skillItems}
      value={settings.skills ?? []}
      multiple={true}
      placeholder={skillList.loading
        ? "Loading skills…"
        : skillItems.length
          ? "Found on demand"
          : "No skills on this server"}
      onchange={(v: string[]) => set("skills", v.length ? v : undefined)}
      ariaLabel="Skills to preload"
      disabled={disabled || !accepts.skills || skillItems.length === 0}
    />
    {#if skillList.error}<span class="field__hint">{skillList.error}</span>{/if}
    {#if settings.skills?.length && !accepts.skills}
      <span class="field__hint field__hint--wrap"
        >Chosen: {settings.skills.join(", ")}. The model can still find skills itself with
        list_skills.
        <Button
          text="Clear"
          variant="ghost"
          size="sm"
          onclick={() => set("skills", undefined)}
          {disabled}
        /></span
      >
    {/if}
    {@render pending(accepts.skills)}
  </div>

  {#if preferences.developerMode}
    <div class="advanced">
      <span class="advanced__title">Advanced</span>

      <div class="field">
        <Input
          label="Max output tokens"
          value={settings.maxTokens ? String(settings.maxTokens) : ""}
          placeholder="model ceiling"
          inputMode="numeric"
          oninput={(v: string) => set("maxTokens", positiveInt(v))}
          disable={disabled}
        />
      </div>

      <div class="field">
        <span class="field__label">Thinking level</span>
        {#if thinkingSupported}
          <Select
            items={thinkingItems}
            value={[settings.thinkingLevel ?? ""]}
            onchange={(v: string[]) =>
              set("thinkingLevel", (v[0] || undefined) as ChatThinkingLevel | undefined)}
            ariaLabel="Thinking level"
            disabled={disabled || !accepts.thinkingLevel}
          />
          {@render pending(accepts.thinkingLevel)}
        {:else}
          <span class="field__hint"
            >{settings.provider
              ? `${selected?.name ?? settings.provider}${effectiveModel ? ` · ${effectiveModel}` : ""} takes no thinking level (Claude and Gemini 2.5+ do).`
              : "Pick a provider: Claude and Gemini 2.5+ take a thinking level."}</span
          >
        {/if}
      </div>

      <div class="field field--code" class:field--off={!accepts.schema}>
        <Input
          label="Structured output (JSON Schema)"
          value={settings.schema ?? ""}
          placeholder={'{ "type": "object", "properties": { "answer": { "type": "string" } } }'}
          useTextArea={true}
          rows={4}
          autoResize={true}
          maxRows={14}
          maxLength={20000}
          spellcheck={false}
          oninput={(v: string) => set("schema", v || undefined)}
          onErrorMessage={schemaState.ok ? "" : schemaState.error}
          forceError={!schemaState.ok}
          disable={disabled || !accepts.schema}
        />
        {#if schemaState.ok && schemaState.value}
          <span class="field__hint"><AppIcon name="check" size={14} />Valid JSON object</span>
        {/if}
        {@render pending(accepts.schema)}
      </div>

      <div class="field" class:field--off={!accepts.maxSteps}>
        <Input
          label="Max steps"
          value={settings.maxSteps ? String(settings.maxSteps) : ""}
          placeholder="5 (SDK default)"
          inputMode="numeric"
          oninput={(v: string) => set("maxSteps", positiveInt(v))}
          disable={disabled || !accepts.maxSteps}
        />
        {@render pending(accepts.maxSteps)}
      </div>

      <div class="field">
        <span class="field__label">Tool choice</span>
        <Select
          items={toolChoiceItems}
          value={[settings.toolChoice ?? ""]}
          searchable={toolChoiceItems.length > 8}
          onchange={(v: string[]) => set("toolChoice", v[0] || undefined)}
          ariaLabel="Tool choice"
          disabled={disabled || !accepts.toolChoice}
        />
        {@render pending(accepts.toolChoice)}
      </div>

      <div class="field">
        <span class="field__label">Provider fallback</span>
        {#if fallback.length}
          <ol class="chain">
            {#each fallback as step, i (i)}
              <li class="chain__row">
                <span class="chain__n">{i + 1}</span>
                <div class="chain__selects">
                  <Select
                    items={fallbackProviderItems}
                    value={step.provider ? [step.provider] : []}
                    placeholder="Provider"
                    onchange={(v: string[]) => setStep(i, { provider: v[0] ?? "" })}
                    ariaLabel={`Fallback ${i + 1} provider`}
                    disabled={disabled || !accepts.fallback}
                  />
                  {#if step.provider && (activeProviders.modelsOf(step.provider)?.models.length ?? 0) > 0}
                    <Select
                      items={modelsOf(step.provider)}
                      value={[step.model ?? ""]}
                      onchange={(v: string[]) =>
                        setStep(i, { provider: step.provider, model: v[0] || undefined })}
                      ariaLabel={`Fallback ${i + 1} model`}
                      disabled={disabled || !accepts.fallback}
                    />
                  {/if}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly={true}
                  ariaLabel={`Remove fallback ${i + 1}`}
                  title="Remove"
                  onclick={() => setFallback(fallback.filter((_, j) => j !== i))}
                  disabled={disabled || !accepts.fallback}
                >
                  {#snippet icon()}<AppIcon name="trash" size={16} />{/snippet}
                </Button>
              </li>
            {/each}
          </ol>
        {/if}
        <div>
          <Button
            text="Add fallback"
            variant="ghost"
            size="sm"
            onclick={() => setFallback([...fallback, { provider: "" }])}
            disabled={disabled || !accepts.fallback || fallback.length >= 4}
          >
            {#snippet icon()}<AppIcon name="plus" size={16} />{/snippet}
          </Button>
        </div>
        {@render pending(accepts.fallback)}
      </div>

      <div class="field" class:field--off={!accepts.timeout}>
        <Input
          label="Timeout (seconds)"
          value={settings.timeoutSeconds ? String(settings.timeoutSeconds) : ""}
          placeholder="server default"
          inputMode="numeric"
          oninput={(v: string) => set("timeoutSeconds", positiveInt(v))}
          disable={disabled || !accepts.timeout}
        />
        {@render pending(accepts.timeout)}
      </div>
    </div>
  {/if}
</div>

<style>
  .settings {
    display: grid;
    gap: var(--nl-space-5);
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
    --select-width: 100%;
  }
  .field {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .field--code {
    --input-font-family: var(--nl-font-mono);
    --input-font-size: var(--nl-text-xs);
  }
  /* A control the stream route does not take yet reads as inert, like the library's disabled Select. */
  .field--off {
    --input-background: var(--nl-surface-2);
    --input-placeholder-color: var(--nl-ink-3);
    --input-text-color: var(--nl-ink-3);
  }
  .field__label {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
    display: flex;
    justify-content: space-between;
  }
  .field__value {
    color: var(--nl-ink);
    font-variant-numeric: tabular-nums;
  }
  .field__hint,
  .field__pending {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .field__hint--wrap {
    flex-wrap: wrap;
  }
  .field__pending {
    align-items: flex-start;
    gap: var(--nl-space-1);
  }
  .advanced {
    display: grid;
    gap: var(--nl-space-4);
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
  }
  .advanced__title {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .chain {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--nl-space-2);
  }
  .chain__row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: start;
    gap: var(--nl-space-2);
  }
  .chain__n {
    display: grid;
    place-items: center;
    width: 20px;
    height: var(--nl-control-h-sm);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
  }
  .chain__selects {
    display: grid;
    gap: var(--nl-space-1);
    min-width: 0;
  }
</style>
