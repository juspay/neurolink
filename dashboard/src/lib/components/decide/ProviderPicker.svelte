<script lang="ts">
  import { Input, KeyValue, Select } from "@juspay/svelte-ui-components";
  import type { DashboardDecisionProviderInfo } from "@nl-types";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { formatCount } from "$lib/utils/format";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * Which decision model answers, and what it can read: the roster in descriptor order with the
   * configured ones first, then the chosen provider's `decisionLimits` as facts, not a guess.
   */
  type Props = {
    providers: DashboardDecisionProviderInfo[];
    selectedId: string;
    model: string;
    onselect: (id: string) => void;
    onmodel: (model: string) => void;
    disabled?: boolean;
  };
  let { providers, selectedId, model, onselect, onmodel, disabled = false }: Props = $props();

  const sorted = $derived(
    [...providers].sort((a, b) => Number(b.configured) - Number(a.configured)),
  );
  const items = $derived(
    sorted.map((p) => ({
      id: p.id,
      label: p.isDefault
        ? `${p.name} · default`
        : p.configured
          ? p.name
          : `${p.name} · not configured`,
    })),
  );
  const selected = $derived(providers.find((p) => p.id === selectedId));

  type Row = { label: string; value: string };
  const limitRows = $derived.by<Row[]>(() => {
    const limits = selected?.limits;
    if (!selected) return [];
    if (!limits) return [{ label: "Limits", value: "none declared · refused by the server only" }];
    const rows: Row[] = [];
    if (limits.maxStateTokens !== undefined) {
      rows.push({
        label: "State",
        value: `≤ ${formatCount(limits.maxStateTokens)} tokens${limits.advisory ? " · advisory" : ""}`,
      });
    }
    rows.push({
      label: "Questions",
      value: limits.maxQuestions !== undefined ? `≤ ${limits.maxQuestions}` : "no count cap",
    });
    const media = limits.media;
    rows.push({
      label: "Media",
      value: media
        ? [
            media.maxImages ? `${media.maxImages} image${media.maxImages === 1 ? "" : "s"}` : "",
            media.video ? "video" : "",
            media.audio ? "audio" : "",
          ]
            .filter(Boolean)
            .join(" · ") || "text only"
        : "text only",
    });
    rows.push({
      label: "Enforced",
      value: limits.advisory ? "by the provider" : "locally, before any request",
    });
    return rows;
  });
</script>

<div class="picker">
  <div class="field">
    <span class="field__label" id="decide-provider-label">Decision provider</span>
    <Select
      {items}
      value={selectedId ? [selectedId] : []}
      onchange={(v: string[]) => onselect(v[0] ?? "")}
      ariaLabelledby="decide-provider-label"
      placeholder={providers.length ? "Choose" : "Loading…"}
      disabled={disabled || providers.length === 0}
    />
    {#if selected}
      <span class="field__status">
        {#if selected.configured}
          <StatusPill tone="ok" label="Configured" detail={selected.model} />
        {:else}
          <StatusPill tone="neutral" label="No key" />
          <span class="field__note">set its key on the server to use it</span>
        {/if}
      </span>
    {/if}
  </div>

  {#if selected && limitRows.length}
    <div class="limits">
      <KeyValue items={limitRows} columns={2} size="sm" />
    </div>
  {/if}

  {#if preferences.developerMode}
    <div class="field">
      <Input
        label="Model override"
        value={model}
        placeholder={selected?.model ?? "provider default"}
        spellcheck={false}
        maxLength={120}
        oninput={(v: string) => onmodel(v)}
        disable={disabled}
      />
    </div>
  {/if}
</div>

<style>
  .picker {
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
  }
  .field__label {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .field__status {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
    font-size: var(--nl-text-xs);
  }
  .field__note {
    color: var(--nl-ink-3);
  }
  .limits {
    padding: var(--nl-space-3) var(--nl-space-4);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface-2);
  }
</style>
