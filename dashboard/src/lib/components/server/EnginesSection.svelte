<script lang="ts">
  import type { DashboardServerSetting, DashboardServerStatus } from "@nl-types";
  import { Button } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { formatMs, formatRelative } from "$lib/utils/format";
  import SettingControl from "./SettingControl.svelte";
  import SettingRow from "./SettingRow.svelte";

  /**
   * The STT engines: which one a transcription that names none goes to, which one takes over when it is
   * unsure, voice activity detection, and every LAN endpoint with its health and latency (probed at
   * `<baseURL>/models` when the page loads or on Check again). The endpoint list itself is read at
   * startup, so a change waits for a restart.
   */
  type Props = {
    settings: DashboardServerSetting[];
    status: DashboardServerStatus | null;
    statusLoading: boolean;
    statusError: string | null;
    busy: boolean;
    onsave: (key: string, value: string) => void;
    onreset: (key: string) => void;
    onrecheck: () => void;
  };
  let { settings, status, statusLoading, statusError, busy, onsave, onreset, onrecheck }: Props =
    $props();

  const find = (key: string): DashboardServerSetting | undefined =>
    settings.find((s) => s.key === key);
  const engine = $derived(find("NEUROLINK_STT_PROVIDER"));
  const fallback = $derived(find("NEUROLINK_STT_FALLBACK_PROVIDER"));
  const vad = $derived(find("NEUROLINK_STT_VAD"));
  const endpoints = $derived(find("NEUROLINK_STT_ENDPOINTS"));
</script>

<Panel title="Engines" hint="speech to text, for every caller that does not choose">
  <div class="health">
    <div class="health__head">
      <h3>LAN endpoints</h3>
      <div class="health__actions">
        {#if status}<span class="health__when">checked {formatRelative(status.checkedAt)}</span
          >{/if}
        <Button
          text="Check again"
          variant="ghost"
          size="sm"
          loading={statusLoading}
          disabled={statusLoading}
          onclick={onrecheck}
        >
          {#snippet icon()}<AppIcon name="refresh" size={14} />{/snippet}
        </Button>
      </div>
    </div>
    {#if statusError}
      <p class="health__err">Couldn't check the endpoints: {statusError}</p>
    {:else if status && status.engines.length === 0}
      <p class="health__none">No named endpoints are configured.</p>
    {:else if status}
      <ul class="engines" aria-label="Endpoint health">
        {#each status.engines as e (e.name)}
          <li class="engine">
            <div class="engine__name">
              <strong>{e.name}</strong>
              {#if e.name === status.defaultEngine}<StatusPill tone="live" label="Default" />{/if}
              {#if e.name === status.fallbackEngine}<StatusPill
                  tone="neutral"
                  label="Fallback"
                />{/if}
            </div>
            <span class="engine__model">{e.model ?? "—"}</span>
            <span class="engine__url">{e.baseURL}</span>
            <span class="engine__state">
              {#if e.ok}
                <StatusPill
                  tone="ok"
                  label="Up"
                  detail={e.latencyMs !== undefined ? formatMs(e.latencyMs) : undefined}
                />
                {#if e.modelListed === false}
                  <span class="engine__note">model not in its /models list</span>
                {/if}
              {:else}
                <StatusPill
                  tone="err"
                  label="Down"
                  detail={e.error ?? (e.status ? `HTTP ${e.status}` : undefined)}
                />
              {/if}
            </span>
          </li>
        {/each}
      </ul>
    {:else}
      <StatusPill tone="live" pulse={true} label="Checking endpoints…" />
    {/if}
  </div>

  {#if engine}
    <SettingRow setting={engine} {busy} {onreset}>
      <SettingControl setting={engine} {busy} {onsave} />
    </SettingRow>
  {/if}
  {#if fallback}
    <SettingRow setting={fallback} {busy} {onreset}>
      <SettingControl setting={fallback} {busy} {onsave} unsetLabel="No fallback" />
    </SettingRow>
  {/if}
  {#if vad}
    <SettingRow setting={vad} {busy} {onreset}>
      <SettingControl setting={vad} {busy} {onsave} />
    </SettingRow>
  {/if}
  {#if endpoints}
    <SettingRow setting={endpoints} {busy} {onreset}>
      <SettingControl setting={endpoints} {busy} {onsave} />
    </SettingRow>
  {/if}
</Panel>

<style>
  .health {
    display: grid;
    gap: var(--nl-space-3);
    padding-bottom: var(--nl-space-4);
    border-bottom: 1px solid var(--nl-line);
    margin-bottom: var(--nl-space-4);
  }
  .health__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--nl-space-2);
  }
  .health__head h3 {
    margin: 0;
    font-size: var(--nl-text-md);
    font-weight: var(--nl-weight-semibold);
  }
  .health__actions {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
  }
  .health__when,
  .health__none {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    margin: 0;
  }
  .health__err {
    margin: 0;
    color: var(--nl-err-ink);
    font-size: var(--nl-text-sm);
  }
  .engines {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
  }
  .engine {
    display: grid;
    grid-template-columns: minmax(140px, 1fr) minmax(160px, 1.2fr) minmax(200px, 1.6fr) auto;
    align-items: center;
    gap: var(--nl-space-2) var(--nl-space-4);
    padding: var(--nl-space-2) 0;
    border-top: 1px solid var(--nl-line);
    font-size: var(--nl-text-sm);
  }
  .engine:first-child {
    border-top: 0;
  }
  .engine__name {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-1);
  }
  .engine__name strong {
    font-weight: var(--nl-weight-semibold);
  }
  .engine__model,
  .engine__url {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-2xs);
    color: var(--nl-ink-2);
    overflow-wrap: anywhere;
  }
  .engine__url {
    color: var(--nl-ink-3);
  }
  .engine__state {
    display: grid;
    justify-items: end;
    gap: var(--nl-space-1);
  }
  .engine__note {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-2xs);
  }
  @media (max-width: 720px) {
    .engine {
      grid-template-columns: minmax(0, 1fr) auto;
    }
    .engine__model,
    .engine__url {
      grid-column: 1 / -1;
    }
    .engine__state {
      grid-row: 1;
      grid-column: 2;
    }
  }
</style>
