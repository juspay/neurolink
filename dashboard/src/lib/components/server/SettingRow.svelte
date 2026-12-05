<script lang="ts">
  import type { DashboardServerSetting } from "@nl-types";
  import type { Snippet } from "svelte";
  import { Button } from "@juspay/svelte-ui-components";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { formatRelative } from "$lib/utils/format";

  /**
   * One server setting: its name, when a change takes effect (Live / Restart / Read-only), where the running
   * value comes from (an override, the server's environment, or nothing set), who changed it last, and
   * "Reset to server default" while an override exists. The control itself is the `children` snippet.
   */
  type Props = {
    setting: DashboardServerSetting;
    busy?: boolean;
    onreset?: (key: string) => void;
    /** Hide the description (a section that explains the setting itself). */
    compact?: boolean;
    children?: Snippet;
  };
  let { setting, busy = false, onreset, compact = false, children }: Props = $props();

  const classPill = $derived(
    setting.class === "live"
      ? { tone: "ok" as const, label: "Live", detail: "next call" }
      : setting.class === "restart"
        ? { tone: "warn" as const, label: "Restart", detail: "applies after a restart" }
        : { tone: "neutral" as const, label: "Read-only" },
  );
  const sourceText = $derived(
    setting.source === "override"
      ? "Override"
      : setting.source === "env"
        ? "Server environment"
        : "Not set",
  );
  /** A JSON default is summarised (its full text is in the editor after a reset). */
  const defaultText = $derived.by(() => {
    const value = setting.serverDefault;
    if (!value) return `unset (${setting.unsetMeans})`;
    if (setting.kind !== "json") return value;
    try {
      const count = Object.keys(JSON.parse(value) as Record<string, unknown>).length;
      return `${count} ${count === 1 ? "entry" : "entries"} in the server's environment`;
    } catch {
      return "set in the server's environment";
    }
  });
  const resettable = $derived(
    setting.editable &&
      setting.class !== "read-only" &&
      (setting.source === "override" || setting.pending !== undefined),
  );
</script>

<div class="row">
  <div class="row__head">
    <div class="row__title">
      <h3>{setting.label}</h3>
      <code class="row__key">{setting.key}</code>
    </div>
    <div class="row__pills">
      <StatusPill tone={classPill.tone} label={classPill.label} detail={classPill.detail} />
      {#if setting.class === "read-only"}
        <StatusPill tone={setting.set ? "ok" : "neutral"} label={setting.set ? "Set" : "Not set"} />
      {:else}
        <StatusPill tone={setting.source === "override" ? "live" : "neutral"} label={sourceText} />
      {/if}
      {#if setting.restartRequired}
        <StatusPill tone="warn" label="Restart required" />
      {/if}
    </div>
  </div>
  {#if !compact}<p class="row__desc">{setting.description}</p>{/if}
  {#if children}<div class="row__control">{@render children()}</div>{/if}
  {#if setting.notEditableReason}<p class="row__note">{setting.notEditableReason}</p>{/if}
  <div class="row__foot">
    <span>
      {#if setting.class === "read-only"}
        {setting.set
          ? "Set in the server's environment; its value never leaves the server."
          : `Unset: ${setting.unsetMeans}.`}
      {:else}
        Server default: <strong>{defaultText}</strong>
        {#if setting.lastChange}
          · changed {formatRelative(setting.lastChange.at)} by {setting.lastChange.by}
        {/if}
      {/if}
    </span>
    {#if resettable && onreset}
      <Button
        text="Reset to server default"
        variant="ghost"
        size="sm"
        disabled={busy}
        onclick={() => onreset?.(setting.key)}
      />
    {/if}
  </div>
</div>

<style>
  .row {
    display: grid;
    gap: var(--nl-space-2);
    padding: var(--nl-space-4) 0;
    border-top: 1px solid var(--nl-line);
    min-width: 0;
  }
  .row:first-child {
    border-top: 0;
    padding-top: 0;
  }
  .row__head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--nl-space-2) var(--nl-space-4);
  }
  .row__title {
    display: grid;
    gap: var(--nl-space-1);
    min-width: 0;
  }
  .row__title h3 {
    margin: 0;
    font-size: var(--nl-text-md);
    font-weight: var(--nl-weight-semibold);
    color: var(--nl-ink);
  }
  .row__key {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-2xs);
    color: var(--nl-ink-3);
    overflow-wrap: anywhere;
  }
  .row__pills {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-1);
  }
  .row__desc,
  .row__note {
    margin: 0;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    max-width: var(--nl-measure);
  }
  .row__note {
    color: var(--nl-warn-ink);
  }
  .row__control {
    min-width: 0;
  }
  .row__foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--nl-space-2);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    overflow-wrap: anywhere;
  }
  .row__foot strong {
    color: var(--nl-ink-2);
    font-weight: var(--nl-weight-medium);
  }
</style>
