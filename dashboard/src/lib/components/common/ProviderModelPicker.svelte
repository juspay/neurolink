<script lang="ts">
  import { onMount } from "svelte";
  import { Button, Input, Select } from "@juspay/svelte-ui-components";
  import AppIcon from "./AppIcon.svelte";
  import Notice from "./Notice.svelte";
  import StatusPill from "./StatusPill.svelte";
  import { activeProviders, type ProviderChoice } from "$lib/state/activeProviders.svelte";

  /**
   * Provider and model, chosen from what is active right now. Only providers whose credentials are present
   * (house or the user's own) and whose live check passed are offered, grouped "Yours" and "Server"; a
   * provider that answered but refuses this key is shown disabled with the reason, and one that could not
   * be reached is listed beneath with why. Models are what the provider itself reports; a provider that
   * cannot list shows the package's known models, labelled so, and any model id can be typed instead.
   * With nothing chosen, the first active provider and its default model are chosen for the caller.
   */
  type Props = {
    provider?: string;
    model?: string;
    onchange: (next: { provider?: string; model?: string }) => void;
    disabled?: boolean;
    /** Name the controls for screen readers when several pickers share a page. */
    label?: string;
    /** Choose the first active provider when none is chosen (or the chosen one is gone). */
    autoSelect?: boolean;
    /** Offer only these provider ids, e.g. the ones the server holds keys for (server-wide settings). */
    only?: string[];
  };
  let {
    provider,
    model,
    onchange,
    disabled = false,
    label = "Provider",
    autoSelect = true,
    only,
  }: Props = $props();

  const CUSTOM_MODEL = "__type_a_model__";
  let typing = $state(false);

  onMount(() => {
    void activeProviders.load();
  });

  const offered = (id: string): boolean => !only || only.includes(id);
  const yours = $derived(
    activeProviders.active.filter((c) => c.info.origin === "yours" && offered(c.info.id)),
  );
  const server = $derived(
    activeProviders.active.filter((c) => c.info.origin !== "yours" && offered(c.info.id)),
  );

  const providerItems = $derived.by(() => {
    const items: { id: string; label: string; disabled?: boolean }[] = [];
    if (yours.length) {
      items.push({ id: "__group_yours__", label: "Yours", disabled: true });
      for (const c of yours)
        items.push({
          id: c.info.id,
          label: `${c.info.name}${c.models.verified ? "" : " · unverified"}`,
        });
    }
    if (server.length) {
      items.push({ id: "__group_server__", label: "Server", disabled: true });
      for (const c of server)
        items.push({
          id: c.info.id,
          label: `${c.info.name}${c.models.verified ? "" : " · unverified"}`,
        });
    }
    for (const c of activeProviders.refused)
      items.push({ id: c.info.id, label: `${c.info.name} · unavailable`, disabled: true });
    if (provider && !items.some((i) => i.id === provider))
      items.unshift({ id: provider, label: `${provider} · not available now`, disabled: true });
    return items;
  });

  const selectedModels = $derived(activeProviders.modelsOf(provider));
  const selectedActive = $derived(activeProviders.isActive(provider));
  const listed = $derived(selectedModels?.models ?? []);
  const freeEntry = $derived(
    typing || listed.length === 0 || (model !== undefined && !listed.includes(model)),
  );

  const modelItems = $derived([
    ...listed.map((m) => ({
      id: m,
      label: m === selectedModels?.defaultModel ? `${m} · default` : m,
    })),
    { id: CUSTOM_MODEL, label: "Type another model id…" },
  ]);

  // The default selection: the first active provider with its reported default model, never an inactive one.
  $effect(() => {
    if (!autoSelect || !activeProviders.loaded) return;
    if (provider && activeProviders.isActive(provider)) {
      const models = activeProviders.modelsOf(provider);
      const preferred = models?.defaultModel ?? models?.models[0];
      if (!model && preferred) onchange({ provider, model: preferred });
      return;
    }
    const first = activeProviders.firstChoice();
    if (first && first.provider !== provider) onchange(first);
  });

  function chooseProvider(ids: string[]): void {
    const id = ids[0];
    if (!id || id.startsWith("__group_")) return;
    typing = false;
    const models = activeProviders.modelsOf(id);
    const next: ProviderChoice = { provider: id };
    const preferred = models?.defaultModel ?? models?.models[0];
    onchange(preferred ? { ...next, model: preferred } : next);
  }

  function chooseModel(ids: string[]): void {
    const id = ids[0];
    if (!id) return;
    if (id === CUSTOM_MODEL) {
      typing = true;
      return;
    }
    typing = false;
    onchange({ provider, model: id });
  }
</script>

<div class="picker">
  <div class="field">
    <span class="field__label">{label}</span>
    {#if activeProviders.loading && !activeProviders.loaded}
      <span class="field__hint"
        ><StatusPill tone="live" pulse={true} label="Checking providers…" /></span
      >
    {:else if activeProviders.active.length === 0}
      <Notice tone="warn" title="No provider is available right now.">
        Nothing configured on this server answered, and you have no key of your own that works.
        <a href="/settings#keys">Add your own key or endpoint in Settings →</a>
      </Notice>
    {:else}
      <Select
        items={providerItems}
        value={provider ? [provider] : []}
        placeholder="Choose a provider"
        searchable={providerItems.length > 8}
        onchange={chooseProvider}
        ariaLabel={label}
        {disabled}
      />
      {#if provider}
        <span class="field__hint">
          {#if !selectedModels}
            <StatusPill tone="live" pulse={true} label="Checking…" />
          {:else if !selectedActive}
            <StatusPill tone="err" label="Unavailable" detail={selectedModels.reason} />
          {:else if selectedModels.verified}
            <StatusPill
              tone="ok"
              label="Active"
              detail={selectedModels.source === "live" ? "models listed live" : undefined}
            />
          {:else}
            <StatusPill
              tone="neutral"
              label="Unverified"
              detail="no live check for this provider"
            />
          {/if}
          {#if activeProviders.modelsOf(provider) && yours.some((c) => c.info.id === provider)}
            <span class="field__note">your key · not budgeted</span>
          {/if}
        </span>
      {/if}
    {/if}
    {#if activeProviders.refused.length || activeProviders.unreachable.length}
      <ul class="unavailable" aria-label="Providers not available now">
        {#each [...activeProviders.refused, ...activeProviders.unreachable] as c (c.info.id)}
          <li><strong>{c.info.name}</strong> — {c.models.reason ?? "not available now"}</li>
        {/each}
      </ul>
    {/if}
  </div>

  {#if provider && selectedActive}
    <div class="field">
      <span class="field__label">Model</span>
      {#if !freeEntry}
        <Select
          items={modelItems}
          value={model ? [model] : []}
          placeholder="Choose a model"
          searchable={true}
          onchange={chooseModel}
          ariaLabel={`${label} model`}
          {disabled}
        />
      {:else}
        <div class="free">
          <Input
            value={model ?? ""}
            placeholder={selectedModels?.defaultModel ?? "model id, e.g. gpt-4o-mini"}
            oninput={(v: string) => onchange({ provider, model: v.trim() || undefined })}
            disable={disabled}
            ariaLabel={`${label} model id`}
          />
          {#if listed.length}
            <Button
              text="Pick from the list"
              variant="ghost"
              size="sm"
              onclick={() => {
                typing = false;
                onchange({ provider, model: selectedModels?.defaultModel ?? listed[0] });
              }}
              {disabled}
            />
          {/if}
        </div>
      {/if}
      {#if selectedModels?.source === "catalog"}
        <span class="field__hint"
          ><AppIcon name="info" size={14} />Known models from the package; this provider cannot list
          its own.</span
        >
      {:else if selectedModels?.source === "none"}
        <span class="field__hint"
          ><AppIcon name="info" size={14} />{selectedModels.detail ??
            "This provider listed no models; type the model id."}</span
        >
      {/if}
    </div>
  {/if}
</div>

<style>
  .picker {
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
  .field__label {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .field__hint {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .field__note {
    color: var(--nl-accent-soft-ink);
  }
  .free {
    display: grid;
    gap: var(--nl-space-1);
    justify-items: start;
  }
  .unavailable {
    margin: 0;
    padding: 0;
    list-style: none;
    display: grid;
    gap: var(--nl-space-1);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .unavailable strong {
    color: var(--nl-ink-2);
    font-weight: var(--nl-weight-medium);
  }
</style>
