<script lang="ts">
  import type { DashboardServerSetting } from "@nl-types";
  import { untrack } from "svelte";
  import { Button, Input, Select, Toggle } from "@juspay/svelte-ui-components";

  /**
   * The control for one setting, by kind: a switch (boolean), a list (enum, engine), a number or an amount,
   * or a JSON text. A switch or list saves on change; text saves with its button. What is shown is the
   * value the server will use: the pending one for a restart-class setting that has one.
   */
  type Props = {
    setting: DashboardServerSetting;
    busy?: boolean;
    onsave: (key: string, value: string) => void;
    /** Shown for an engine that is unset, e.g. "No fallback". */
    unsetLabel?: string;
    label?: string;
  };
  let { setting, busy = false, onsave, unsetLabel, label }: Props = $props();

  const UNSET = "__unset__";
  const shown = $derived(setting.pending !== undefined ? setting.pending : setting.value);
  let draft = $state("");
  $effect(() => {
    const next = shown ?? "";
    untrack(() => {
      draft = setting.kind === "json" ? pretty(next) : next;
    });
  });

  function pretty(text: string): string {
    try {
      return text ? JSON.stringify(JSON.parse(text), null, 2) : "";
    } catch {
      return text;
    }
  }

  const on = $derived(shown === "1" || shown?.toLowerCase() === "true");
  const listItems = $derived.by(() => {
    const values = (setting.allowed ?? []).filter((v) => !(unsetLabel && v === "none"));
    const items = values.map((v) => ({ id: v, label: v }));
    if (unsetLabel) items.unshift({ id: UNSET, label: unsetLabel });
    if (shown && shown !== "none" && !values.includes(shown))
      items.push({ id: shown, label: `${shown} · not available now` });
    return items;
  });
  const changed = $derived(
    setting.kind === "json"
      ? draft.trim() !== pretty(shown ?? "").trim()
      : draft.trim() !== (shown ?? ""),
  );
  const name = $derived(label ?? setting.label);
</script>

{#if setting.kind === "boolean"}
  <Toggle
    checked={on}
    inputRole="switch"
    ariaLabel={name}
    text={on ? "On" : "Off"}
    disabled={busy || !setting.editable}
    onclick={(next: boolean) => onsave(setting.key, next ? "1" : "0")}
  />
{:else if setting.kind === "enum" || setting.kind === "engine"}
  <div class="select">
    <Select
      items={listItems}
      value={shown && !(unsetLabel && shown === "none") ? [shown] : unsetLabel ? [UNSET] : []}
      placeholder={`Unset · ${setting.unsetMeans}`}
      ariaLabel={name}
      disabled={busy || !setting.editable}
      onchange={(ids: string[]) => {
        const id = ids[0];
        if (!id || id === shown || (id === UNSET && (!shown || shown === "none"))) return;
        onsave(setting.key, id === UNSET ? "none" : id);
      }}
    />
  </div>
{:else if setting.kind === "integer" || setting.kind === "usd"}
  <div class="inline">
    <Input
      bind:value={draft}
      inputMode={setting.kind === "usd" ? "decimal" : "numeric"}
      placeholder={setting.kind === "usd" ? "No limit" : setting.unsetMeans}
      ariaLabel={name}
      maxLength={12}
      disable={busy || !setting.editable}
    />
    <Button
      text="Save"
      variant="secondary"
      size="sm"
      disabled={busy || !changed || !setting.editable}
      onclick={() => onsave(setting.key, draft.trim())}
    />
  </div>
  {#if setting.kind === "usd"}<span class="hint"
      >US dollars per person per UTC day; empty is no limit.</span
    >{/if}
{:else if setting.kind === "json"}
  {#if setting.editable}
    <div class="json">
      <Input
        bind:value={draft}
        useTextArea={true}
        autoResize={true}
        minRows={4}
        maxRows={16}
        spellcheck={false}
        maxLength={20000}
        ariaLabel={name}
        disable={busy}
      />
      <Button
        text="Save for next restart"
        variant="secondary"
        size="sm"
        disabled={busy || !changed}
        onclick={() => onsave(setting.key, draft.trim())}
      />
    </div>
  {/if}
{/if}

<style>
  .select {
    max-width: 360px;
    --select-width: 100%;
  }
  .inline {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
    --input-width: 160px;
    --input-container-width: 160px;
    --input-margin: 0;
    --input-container-margin: 0;
  }
  .json {
    display: grid;
    gap: var(--nl-space-2);
    justify-items: start;
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
    --input-font-family: var(--nl-font-mono);
    --input-font-size: var(--nl-text-code);
  }
  .json :global(> *:first-child) {
    width: 100%;
  }
  .hint {
    display: block;
    margin-top: var(--nl-space-1);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
</style>
