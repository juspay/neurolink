<script lang="ts">
  /**
   * Files — a recording from disk through the same settings a live dictation uses: up to 7 MB as
   * JSON to `POST /api/agent/transcribe` with the full `transcriptionConfig`, larger files as multipart
   * to `POST /v1/audio/transcriptions` with Vaani's fallback fields (the server takes 50 MB). Whistle
   * transcribes in this browser. Every result also lands in History.
   */
  import { Button, FileInput } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { JSON_MAX_BYTES } from "$lib/api/voice";
  import { dictation } from "$lib/state/dictation.svelte";
  import DictationResult from "./DictationResult.svelte";
  import { engineInfo, SCRIPT_POLICIES, targetLabel, WHISTLE_ENGINE } from "./vaani";

  type Props = { ongo: (tab: string) => void };
  let { ongo }: Props = $props();

  const MAX_BYTES = 50 * 1024 * 1024;
  let error = $state<string | null>(null);

  const s = $derived(dictation.settings);
  const onWhistle = $derived(dictation.engine === WHISTLE_ENGINE);

  function size(n: number): string {
    return n >= 1024 * 1024
      ? `${(n / 1024 / 1024).toFixed(1)} MB`
      : `${Math.max(1, Math.round(n / 1024))} KB`;
  }

  function onfiles(files: File[]): void {
    error = null;
    for (const file of files) {
      if (file.size > MAX_BYTES) {
        error = `${file.name} is ${size(file.size)}; the server takes recordings up to 50 MB. Trim or compress it first.`;
        continue;
      }
      void dictation.transcribeUpload(file);
    }
  }

  function routeLabel(route: "json" | "multipart" | "whistle"): string {
    return route === "json"
      ? "POST /api/agent/transcribe · full settings"
      : route === "multipart"
        ? "POST /v1/audio/transcriptions · multipart"
        : "Whistle in this browser";
  }
</script>

<div class="files">
  <Panel title="Transcribe a recording" hint="WAV, MP3, M4A, OGG, FLAC, WebM — up to 50 MB">
    <FileInput
      accept="audio/*,video/webm,video/mp4,.m4a,.flac,.ogg,.opus"
      multiple
      maxSizeBytes={MAX_BYTES}
      {onfiles}
      onerror={(m) => (error = m)}
    >
      {#snippet trigger({ dragOver })}
        <div class="drop" class:drop--over={dragOver}>
          <AppIcon name="upload" size={22} />
          <strong>Drop a recording here, or choose one</strong>
          <span>It is transcribed with the settings below, exactly like a dictation.</span>
        </div>
      {/snippet}
    </FileInput>
    <p class="applied">
      <span>{engineInfo(dictation.engine).label}</span> ·
      <span>{SCRIPT_POLICIES.find((p) => p.id === s.script)?.title}</span> ·
      <span>{s.formatting ? targetLabel(s.target) : "Plain text"}</span> ·
      <span>{s.cleanup ? "cleaned up" : "verbatim"}</span> ·
      <span>{dictation.dictionary.length} dictionary terms</span>
      <button type="button" class="link" onclick={() => ongo("settings")}>Change</button>
    </p>
    {#if !onWhistle}
      <p class="note">
        Files up to {Math.round(JSON_MAX_BYTES / 1024 / 1024)} MB carry every setting. Larger ones go
        multipart, which cannot carry the script policy or smart formatting.
      </p>
    {/if}
  </Panel>

  {#if error}<Notice tone="err" title="Not sent.">{error}</Notice>{/if}
  {#if dictation.capsState === "failed" && !onWhistle}
    <Notice tone="err" title="Server unreachable.">
      {dictation.capsProblem?.message ?? "The voice server did not answer."}
      {#snippet action()}<Button
          variant="secondary"
          size="sm"
          text="Use Whistle"
          onclick={() => dictation.useWhistle()}
        />{/snippet}
    </Notice>
  {/if}

  {#if !dictation.files.length}
    <div class="empty">
      <EmptyPanel
        icon="upload"
        title="No recordings yet"
        body="Results show here and in History, with what was heard next to what was written."
      />
    </div>
  {:else}
    <ul class="jobs">
      {#each dictation.files as job (job.id)}
        {@const d = job.dictationId
          ? dictation.history.find((x) => x.id === job.dictationId)
          : undefined}
        <li class="job">
          <div class="job__head">
            <AppIcon name="voice" size={16} />
            <strong class="job__name">{job.name}</strong>
            <span class="job__size">{size(job.size)}</span>
            {#if job.status === "working"}
              <StatusPill tone="live" pulse label="Transcribing" detail={routeLabel(job.route)} />
            {:else if job.status === "done"}
              <StatusPill tone="ok" label="Done" detail={routeLabel(job.route)} />
            {:else}
              <StatusPill tone="err" label="Failed" />
            {/if}
            <span class="job__close">
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                ariaLabel={`Dismiss ${job.name}`}
                onclick={() => dictation.dismissFile(job.id)}
              >
                {#snippet icon()}<AppIcon name="x" size={14} />{/snippet}
              </Button>
            </span>
          </div>
          {#if job.status === "failed"}
            <p class="fail">{job.error}</p>
          {:else if d && d.text}
            <DictationResult {d} />
          {:else if d}
            <p class="fail">{d.note}</p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .files {
    display: grid;
    gap: var(--nl-space-5);
  }
  .drop {
    display: grid;
    justify-items: center;
    gap: var(--nl-space-1);
    padding: var(--nl-space-8) var(--nl-space-4);
    text-align: center;
    border: 1px dashed var(--nl-line-strong);
    border-radius: var(--nl-radius-lg);
    background: var(--nl-surface-2);
    color: var(--nl-ink-2);
    cursor: pointer;
  }
  .drop--over {
    border-color: var(--nl-accent);
    background: var(--nl-accent-soft);
  }
  .drop strong {
    color: var(--nl-ink);
    font-size: var(--nl-text-sm);
  }
  .drop span {
    font-size: var(--nl-text-xs);
  }
  .applied,
  .note {
    margin-top: var(--nl-space-3);
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
    max-width: none;
  }
  .applied span {
    color: var(--nl-ink-2);
  }
  .link {
    margin-left: var(--nl-space-2);
    padding: 0;
    font: inherit;
    color: var(--nl-accent);
    background: none;
    border: 0;
    cursor: pointer;
    text-decoration: underline;
  }
  .empty {
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
  }
  .jobs {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--nl-space-3);
  }
  .job {
    display: grid;
    gap: var(--nl-space-3);
    padding: var(--nl-space-4);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    min-width: 0;
  }
  .job__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .job__name {
    font-size: var(--nl-text-sm);
    overflow-wrap: anywhere;
  }
  .job__size {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
  }
  .job__close {
    margin-left: auto;
  }
  .fail {
    font-size: var(--nl-text-sm);
    color: var(--nl-err-ink);
    max-width: none;
  }
</style>
