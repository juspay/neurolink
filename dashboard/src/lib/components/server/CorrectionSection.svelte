<script lang="ts">
  import type {
    DashboardServerRewriteTestResult,
    DashboardServerSetting,
    DashboardServerSettingInput,
  } from "@nl-types";
  import { untrack } from "svelte";
  import { Button, Toggle } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import ProviderModelPicker from "$lib/components/common/ProviderModelPicker.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { describeError } from "$lib/api";
  import { serverSettings } from "$lib/api/serverSettings";
  import { formatMs } from "$lib/utils/format";
  import SettingControl from "./SettingControl.svelte";
  import SettingRow from "./SettingRow.svelte";

  /**
   * The correction writer for everyone on this server: the second pass on or off, and when on, which
   * provider and model it runs on (only providers the server holds keys for, with their live models), a
   * one-click sample rewrite that reports latency, and the output-rendering writer beneath.
   */
  type Props = {
    settings: DashboardServerSetting[];
    busy: boolean;
    onapply: (key: string, input: DashboardServerSettingInput) => Promise<boolean>;
    onreset: (...keys: string[]) => void;
    /** The writer's newest call in the server's trace store, from the status route. */
    lastCallMs?: number;
  };
  let { settings, busy, onapply, onreset, lastCallMs }: Props = $props();

  const REWRITE_PROVIDER = "NEUROLINK_STT_REWRITE_PROVIDER";
  const REWRITE_MODEL = "NEUROLINK_STT_REWRITE_MODEL";
  const OUTPUT_PROVIDER = "NEUROLINK_STT_OUTPUT_PROVIDER";
  const OUTPUT_MODEL = "NEUROLINK_STT_OUTPUT_MODEL";

  const find = (key: string): DashboardServerSetting | undefined =>
    settings.find((s) => s.key === key);
  const provider = $derived(find(REWRITE_PROVIDER));
  const model = $derived(find(REWRITE_MODEL));
  const outputProvider = $derived(find(OUTPUT_PROVIDER));
  const outputModel = $derived(find(OUTPUT_MODEL));
  const whole = $derived(find("NEUROLINK_STT_CORRECT_WHOLE"));
  const writers = $derived((provider?.allowed ?? []).filter((id) => id !== "none"));

  const enabled = $derived(provider?.value?.toLowerCase() !== "none");
  /** The switch was turned on and the writer is not saved yet. */
  let choosing = $state(false);
  let draftProvider = $state<string | undefined>(undefined);
  let draftModel = $state<string | undefined>(undefined);
  let outProvider = $state<string | undefined>(undefined);
  let outModel = $state<string | undefined>(undefined);

  // Each new list from the server resets the drafts to what is running.
  $effect(() => {
    const running = provider?.value;
    const runningModel = model?.value;
    const def = provider?.serverDefault;
    const defModel = model?.serverDefault;
    const out = outputProvider?.value;
    const outM = outputModel?.value;
    untrack(() => {
      choosing = false;
      if (running && running !== "none") {
        draftProvider = running;
        draftModel = runningModel || undefined;
      } else if (def && def !== "none") {
        draftProvider = def;
        draftModel = defModel || undefined;
      } else {
        draftProvider = undefined;
        draftModel = undefined;
      }
      outProvider = out || undefined;
      outModel = outM || undefined;
    });
  });

  const writerChanged = $derived(
    draftProvider !== undefined &&
      (draftProvider !== provider?.value || (draftModel ?? "") !== (model?.value ?? "")),
  );
  const outputChanged = $derived(
    outProvider !== undefined &&
      (outProvider !== (outputProvider?.value ?? undefined) ||
        (outModel ?? "") !== (outputModel?.value ?? "")),
  );

  let testing = $state(false);
  let testResult = $state<DashboardServerRewriteTestResult | null>(null);
  let testError = $state<string | null>(null);

  async function toggle(next: boolean): Promise<void> {
    testResult = null;
    if (!next) {
      choosing = false;
      await onapply(REWRITE_PROVIDER, { value: "none" });
      return;
    }
    choosing = true;
  }

  async function saveWriter(): Promise<void> {
    if (!draftProvider) return;
    const ok = await onapply(REWRITE_PROVIDER, {
      value: draftProvider,
      model: draftModel ?? "",
    });
    if (ok) choosing = false;
  }

  async function runTest(): Promise<void> {
    testing = true;
    testError = null;
    testResult = null;
    try {
      testResult = await serverSettings.testRewrite(
        draftProvider ? { provider: draftProvider, model: draftModel } : {},
      );
    } catch (e) {
      testError = describeError(e);
    } finally {
      testing = false;
    }
  }

  const showPicker = $derived(enabled || choosing);
</script>

<Panel title="Correction" hint="the second pass every transcription on this server gets">
  {#if provider}
    <SettingRow setting={provider} {busy} onreset={() => onreset(REWRITE_PROVIDER, REWRITE_MODEL)}>
      <div class="writer">
        <Toggle
          checked={showPicker}
          inputRole="switch"
          text={showPicker ? (enabled ? "On" : "On · choose a writer") : "Off"}
          ariaLabel="Second pass (LLM rewrite & smart formatting)"
          disabled={busy}
          onclick={(next: boolean) => void toggle(next)}
        />
        {#if !showPicker}
          <p class="writer__off">
            Writing is off for everyone: corrected text arrives about 0.4 s after the final, with
            rule formatting and the decision model's choices only — no punctuation from engines that
            do not write it (such as the Indic engine in Latin letters).
          </p>
        {:else}
          <div class="writer__picker">
            <ProviderModelPicker
              provider={draftProvider}
              model={draftModel}
              label="Writer"
              only={writers}
              autoSelect={false}
              disabled={busy}
              onchange={(next) => {
                draftProvider = next.provider;
                draftModel = next.model;
                testResult = null;
              }}
            />
          </div>
          <div class="writer__actions">
            <Button
              text={enabled ? "Save writer" : "Turn the second pass on"}
              variant="primary"
              size="sm"
              disabled={busy || !draftProvider || (enabled && !writerChanged)}
              onclick={() => void saveWriter()}
            />
            {#if choosing && !enabled}
              <Button
                text="Cancel"
                variant="ghost"
                size="sm"
                disabled={busy}
                onclick={() => (choosing = false)}
              />
            {/if}
            <Button
              text="Test a sample rewrite"
              variant="secondary"
              size="sm"
              loading={testing}
              disabled={busy || testing || !draftProvider}
              onclick={() => void runTest()}
            >
              {#snippet icon()}<AppIcon name="play" size={14} />{/snippet}
            </Button>
            {#if lastCallMs !== undefined && enabled}
              <span class="writer__last">last live call {formatMs(lastCallMs)}</span>
            {/if}
          </div>
        {/if}
        {#if provider.help}
          <p class="writer__help"><AppIcon name="info" size={14} />{provider.help}</p>
        {/if}
        {#if testError}<Notice tone="err" title="The test did not run.">{testError}</Notice>{/if}
        {#if testResult}
          <div class="test" aria-live="polite">
            <div class="test__head">
              <StatusPill
                tone={testResult.status === "ok" ? "ok" : "warn"}
                label={testResult.status === "ok"
                  ? "Rewritten"
                  : `Kept the input · ${testResult.status}`}
                detail={formatMs(testResult.latencyMs)}
              />
              <span class="test__who"
                >{testResult.provider}{testResult.model ? ` · ${testResult.model}` : ""}</span
              >
            </div>
            <p class="test__line"><span>In</span>{testResult.input}</p>
            <p class="test__line test__line--out"><span>Out</span>{testResult.output}</p>
            {#if testResult.error}<p class="test__err">{testResult.error}</p>{/if}
          </div>
        {/if}
      </div>
    </SettingRow>
  {/if}

  {#if outputProvider && outputModel}
    <SettingRow
      setting={outputProvider}
      {busy}
      onreset={() => onreset(OUTPUT_PROVIDER, OUTPUT_MODEL)}
    >
      <div class="writer">
        <div class="writer__picker">
          <ProviderModelPicker
            provider={outProvider}
            model={outModel}
            label="Output writer"
            only={(outputProvider.allowed ?? []).filter((id) => id !== "none")}
            autoSelect={false}
            disabled={busy}
            onchange={(next) => {
              outProvider = next.provider;
              outModel = next.model;
            }}
          />
        </div>
        <div class="writer__actions">
          <Button
            text="Save output writer"
            variant="secondary"
            size="sm"
            disabled={busy || !outputChanged}
            onclick={() =>
              outProvider &&
              void onapply(OUTPUT_PROVIDER, { value: outProvider, model: outModel ?? "" })}
          />
          <span class="writer__last"> Unset, rendering uses the second pass's writer. </span>
        </div>
      </div>
    </SettingRow>
  {/if}

  {#if whole}
    <SettingRow setting={whole} {busy} {onreset}>
      <SettingControl
        setting={whole}
        {busy}
        onsave={(key, value) => void onapply(key, { value })}
      />
    </SettingRow>
  {/if}
</Panel>

<style>
  .writer {
    display: grid;
    gap: var(--nl-space-3);
    min-width: 0;
  }
  .writer__off {
    margin: 0;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    max-width: var(--nl-measure);
  }
  .writer__picker {
    display: grid;
    max-width: 640px;
  }
  .writer__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
  }
  .writer__last {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .writer__help {
    display: flex;
    gap: var(--nl-space-2);
    align-items: flex-start;
    margin: 0;
    padding: var(--nl-space-3);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface-2);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    line-height: var(--nl-leading-normal);
    max-width: var(--nl-measure);
  }
  .writer__help :global(svg) {
    flex: none;
    margin-top: 2px;
  }
  .test {
    display: grid;
    gap: var(--nl-space-2);
    padding: var(--nl-space-3);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    max-width: var(--nl-measure);
  }
  .test__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
  }
  .test__who {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-2xs);
    color: var(--nl-ink-3);
  }
  .test__line {
    display: grid;
    grid-template-columns: 32px minmax(0, 1fr);
    gap: var(--nl-space-2);
    margin: 0;
    font-size: var(--nl-text-sm);
    color: var(--nl-ink-2);
  }
  .test__line span {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-2xs);
    text-transform: uppercase;
    letter-spacing: var(--nl-tracking-caps);
    padding-top: 2px;
  }
  .test__line--out {
    color: var(--nl-ink);
  }
  .test__err {
    margin: 0;
    color: var(--nl-err-ink);
    font-size: var(--nl-text-xs);
  }
</style>
